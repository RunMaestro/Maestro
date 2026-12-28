/**
 * Phase 2C: Electron-Free Roster Management Service for Maestro Crew (`com.maestro.crew`).
 *
 * All management mutations are explicit set verbs stored strictly in Maestro's
 * `<userData>/crew-cache.sqlite` (never mutating `$CREW_CONFIG_DIR` or workspace sidecars):
 * - `hire(personaId, workspaceId)` / `bench(personaId, workspaceId)`
 * - `setAlterEgo(personaId, variant, workspaceId)`
 * - `setNickname(personaId, nickname | null, workspaceId)`
 * - `setBanterLevel(personaId, level, workspaceId)` (`'off' | 'playful' | 'unhinged-lite'`)
 * - `addKudos(personaId, note, stamp?)` (Non-VV commendation + Manager Stamp, INV-CREW-FUN-01)
 * - Read-only posture badge extraction (`rigorLevel` & `autonomyLevel` read-only in MVP).
 */

import {
	isCrewBanterLevel,
	isValidCrewPersonaId,
	MAX_COMMENDATION_CHARS,
	MAX_NICKNAME_CHARS,
} from '../../shared/crew/constants';
import type {
	CrewAutonomyLevel,
	CrewBanterEvent,
	CrewBanterLevel,
	CrewCommendation,
	CrewDossierSocialStats,
	CrewEngagementStatus,
	CrewManagerStamp,
	CrewPersonaProfile,
	CrewRewardReinforcementReceipt,
	CrewRigorLevel,
} from '../../shared/crew/types';
import { generateUUID } from '../../shared/uuid';
import { extractBanterWorkspaceHash } from './banter-engine';
import type { CrewCacheDB, CrewRosterPrefRow } from './crew-cache-db';
import { redactCrewText } from './dlp-redactor';
import type { WorkspaceSidecarsSnapshot } from './ingestors/sidecar-reader';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

export const GLOBAL_ROSTER_SCOPE = 'global' as const;

export const CREW_MANAGER_STAMP_PRESETS = ['MVP', 'Needs Coffee', 'On Watch', 'Promoted'] as const;

export type CrewManagerStampPreset = (typeof CREW_MANAGER_STAMP_PRESETS)[number];

export interface CrewReadOnlyPostureBadges {
	rigorLevel: CrewRigorLevel;
	autonomyLevel: CrewAutonomyLevel;
}

export interface AddKudosOptions {
	stamp?: CrewManagerStampPreset | null;
	workspaceHash?: string | null;
	taskId?: string | null;
	taskTitle?: string | null;
	reinforcement?: CrewRewardReinforcementReceipt | null;
	nowMs?: number;
}

export interface GetSocialStatsOptions {
	/** Workspace hashes belonging to withheld/regulated compartments that must never appear. */
	excludeWorkspaceHashes?: ReadonlySet<string>;
	/** Optional commercial workspace hash filter (keeps matching workspace rows and unscoped rows). */
	workspaceHash?: string | null;
}

function isWorkspaceHashExcluded(
	workspaceHash: string | null | undefined,
	excluded?: ReadonlySet<string>
): boolean {
	if (!workspaceHash || !excluded || excluded.size === 0) return false;
	const trimmed = workspaceHash.trim();
	if (!trimmed) return false;
	const lower = trimmed.toLowerCase();
	return excluded.has(trimmed) || excluded.has(lower) || excluded.has(lower.slice(0, 16));
}

function matchesWorkspaceHash(
	candidate: string | null | undefined,
	targetWorkspaceHash: string
): boolean {
	if (!candidate) return false;
	const c = candidate.trim().toLowerCase();
	const t = targetWorkspaceHash.trim().toLowerCase();
	return c === t || c.slice(0, 16) === t.slice(0, 16);
}

export interface MergeRosterOptions {
	scopeKey?: string;
	defaultBanterLevel?: CrewBanterLevel;
	engagedStatusByPersona?: Readonly<Record<string, CrewEngagementStatus>>;
	sidecars?: WorkspaceSidecarsSnapshot | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function scrubRosterText(raw: string, maxChars: number): string {
	// Run DLP redaction on original text WITH line boundaries intact BEFORE flattening and clipping
	// so multi-line secrets (PEM keys) and secrets extending past `maxChars` are completely scrubbed.
	const withLines = sanitizeUntrustedText(raw, { preserveNewlines: true });
	const redacted = redactCrewText(withLines, { preserveNewlines: true }).text;
	const flattened = sanitizeUntrustedText(redacted, {
		preserveNewlines: false,
		maxChars,
	}).trim();
	return flattened.slice(0, maxChars).trim();
}

function normalizeScopeKey(scopeKey?: string | null): string {
	const cleaned = (scopeKey ?? '').trim();
	return cleaned.length > 0 ? cleaned : GLOBAL_ROSTER_SCOPE;
}

function assertValidPersonaId(personaId: string): string {
	const id = personaId.trim().toLowerCase();
	if (!isValidCrewPersonaId(id)) {
		throw new Error(`Invalid Crew persona ID: "${personaId}"`);
	}
	return id;
}

function normalizeRigorLevel(raw: string | null | undefined): CrewRigorLevel {
	const val = (raw ?? '').trim().toLowerCase();
	if (val === 'lite' || val === 'full' || val === 'paranoid' || val === 'off') {
		return val;
	}
	return 'full';
}

function normalizeAutonomyLevel(raw: string | null | undefined): CrewAutonomyLevel {
	const val = (raw ?? '').trim().toLowerCase();
	if (
		val === 'autopilot' ||
		val === 'critical_only' ||
		val === 'strategic' ||
		val === 'boardroom'
	) {
		return val;
	}
	return 'strategic';
}

/**
 * Extract read-only Rigor and Autonomy posture badges from `.crew.json` sidecars.
 * Editing rigor/autonomy is deferred to Phase 2 per RainMaker's MVP cutline.
 */
export function extractReadOnlyPostureBadges(
	sidecars?: WorkspaceSidecarsSnapshot | null,
	fallback: Partial<CrewReadOnlyPostureBadges> = {}
): CrewReadOnlyPostureBadges {
	return {
		rigorLevel: normalizeRigorLevel(sidecars?.crewConfig?.rigorLevel ?? fallback.rigorLevel),
		autonomyLevel: normalizeAutonomyLevel(
			sidecars?.crewConfig?.autonomyLevel ?? fallback.autonomyLevel
		),
	};
}

// ---------------------------------------------------------------------------
// CrewRosterService
// ---------------------------------------------------------------------------

const FIELD_SCOPE_HIRED = '::field:hired';
const FIELD_SCOPE_BANTER = '::field:banter';
const FIELD_SCOPE_NICKNAME = '::field:nickname';
const FIELD_SCOPE_ALTER_EGO = '::field:alter_ego';

function fieldScopeKey(scopeKey: string, suffix: string): string {
	return `${scopeKey}${suffix}`;
}

export class CrewRosterService {
	constructor(private readonly cacheDb: CrewCacheDB) {}

	private getOrInitPref(personaId: string, scopeKey: string, nowMs: number): CrewRosterPrefRow {
		const hiredRow =
			this.cacheDb.getRosterPref(fieldScopeKey(scopeKey, FIELD_SCOPE_HIRED), personaId) ??
			this.cacheDb.getRosterPref(scopeKey, personaId) ??
			(scopeKey !== GLOBAL_ROSTER_SCOPE
				? (this.cacheDb.getRosterPref(
						fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_HIRED),
						personaId
					) ?? this.cacheDb.getRosterPref(GLOBAL_ROSTER_SCOPE, personaId))
				: null);
		const banterRow =
			this.cacheDb.getRosterPref(fieldScopeKey(scopeKey, FIELD_SCOPE_BANTER), personaId) ??
			this.cacheDb.getRosterPref(scopeKey, personaId) ??
			(scopeKey !== GLOBAL_ROSTER_SCOPE
				? (this.cacheDb.getRosterPref(
						fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_BANTER),
						personaId
					) ?? this.cacheDb.getRosterPref(GLOBAL_ROSTER_SCOPE, personaId))
				: null);
		const nicknameRow =
			this.cacheDb.getRosterPref(fieldScopeKey(scopeKey, FIELD_SCOPE_NICKNAME), personaId) ??
			this.cacheDb.getRosterPref(scopeKey, personaId) ??
			(scopeKey !== GLOBAL_ROSTER_SCOPE
				? (this.cacheDb.getRosterPref(
						fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_NICKNAME),
						personaId
					) ?? this.cacheDb.getRosterPref(GLOBAL_ROSTER_SCOPE, personaId))
				: null);
		const alterEgoRow =
			this.cacheDb.getRosterPref(fieldScopeKey(scopeKey, FIELD_SCOPE_ALTER_EGO), personaId) ??
			this.cacheDb.getRosterPref(scopeKey, personaId) ??
			(scopeKey !== GLOBAL_ROSTER_SCOPE
				? (this.cacheDb.getRosterPref(
						fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_ALTER_EGO),
						personaId
					) ?? this.cacheDb.getRosterPref(GLOBAL_ROSTER_SCOPE, personaId))
				: null);

		return {
			scopeKey,
			personaId,
			hired: hiredRow ? hiredRow.hired : true,
			alterEgoId: alterEgoRow?.alterEgoId ?? null,
			nickname: nicknameRow?.nickname ?? null,
			banterLevel: banterRow?.banterLevel ?? 'playful',
			updatedAtMs: nowMs,
		};
	}

	/** Explicit set verb: mark a persona hired in the target workspace/scope. */
	hire(personaId: string, workspaceId?: string | null, nowMs = Date.now()): CrewRosterPrefRow {
		const id = assertValidPersonaId(personaId);
		const scopeKey = normalizeScopeKey(workspaceId);
		const snapshot: CrewRosterPrefRow = {
			...this.getOrInitPref(id, scopeKey, nowMs),
			hired: true,
			updatedAtMs: nowMs,
		};
		this.cacheDb.upsertRosterPref({
			...snapshot,
			scopeKey: fieldScopeKey(scopeKey, FIELD_SCOPE_HIRED),
		});
		return snapshot;
	}

	/** Explicit set verb: bench a persona in the target workspace/scope (never uninstalls skills). */
	bench(personaId: string, workspaceId?: string | null, nowMs = Date.now()): CrewRosterPrefRow {
		const id = assertValidPersonaId(personaId);
		const scopeKey = normalizeScopeKey(workspaceId);
		const snapshot: CrewRosterPrefRow = {
			...this.getOrInitPref(id, scopeKey, nowMs),
			hired: false,
			updatedAtMs: nowMs,
		};
		this.cacheDb.upsertRosterPref({
			...snapshot,
			scopeKey: fieldScopeKey(scopeKey, FIELD_SCOPE_HIRED),
		});
		return snapshot;
	}

	/**
	 * Explicit set verb: select an alter-ego variant validated against the persona's profile.
	 * Rejects unknown alter-ego variants loudly.
	 */
	setAlterEgo(
		personaId: string,
		variant: string,
		profile: Pick<CrewPersonaProfile, 'id' | 'alterEgos'>,
		workspaceId?: string | null,
		nowMs = Date.now()
	): CrewRosterPrefRow {
		const id = assertValidPersonaId(personaId);
		const requested = variant.trim().toLowerCase();
		const match = profile.alterEgos.find(
			(ego) => ego.id.toLowerCase() === requested || ego.name.toLowerCase() === requested
		);
		if (!match) {
			const allowed = profile.alterEgos.map((e) => e.id).join(', ') || 'none';
			throw new Error(
				`Unknown alter-ego "${variant}" for persona "${id}". Valid options: ${allowed}`
			);
		}
		const scopeKey = normalizeScopeKey(workspaceId);
		const snapshot: CrewRosterPrefRow = {
			...this.getOrInitPref(id, scopeKey, nowMs),
			alterEgoId: match.id,
			updatedAtMs: nowMs,
		};
		this.cacheDb.upsertRosterPref({
			...snapshot,
			scopeKey: fieldScopeKey(scopeKey, FIELD_SCOPE_ALTER_EGO),
		});
		return snapshot;
	}

	/**
	 * Explicit set verb: assign or clear a DLP-scrubbed nickname (`<= 40` chars).
	 * Stored independently so editing a nickname never sets hire or banter overrides.
	 */
	setNickname(
		personaId: string,
		nickname: string | null,
		workspaceId?: string | null,
		nowMs = Date.now()
	): CrewRosterPrefRow {
		const id = assertValidPersonaId(personaId);
		const scopeKey = normalizeScopeKey(workspaceId);

		let cleanedNickname: string | null = null;
		if (nickname !== null) {
			const scrubbed = scrubRosterText(nickname, MAX_NICKNAME_CHARS);
			cleanedNickname = scrubbed.length > 0 ? scrubbed : null;
		}

		const snapshot: CrewRosterPrefRow = {
			...this.getOrInitPref(id, scopeKey, nowMs),
			nickname: cleanedNickname,
			updatedAtMs: nowMs,
		};
		this.cacheDb.upsertRosterPref({
			...snapshot,
			scopeKey: fieldScopeKey(scopeKey, FIELD_SCOPE_NICKNAME),
		});
		return snapshot;
	}

	/**
	 * Explicit set verb: set canonical Banter Level (`'off' | 'playful' | 'unhinged-lite'`).
	 */
	setBanterLevel(
		personaId: string,
		level: CrewBanterLevel,
		workspaceId?: string | null,
		nowMs = Date.now()
	): CrewRosterPrefRow {
		const id = assertValidPersonaId(personaId);
		if (!isCrewBanterLevel(level)) {
			throw new Error(
				`Invalid banter level "${String(level)}". Expected one of: off, playful, unhinged-lite`
			);
		}
		const scopeKey = normalizeScopeKey(workspaceId);
		const snapshot: CrewRosterPrefRow = {
			...this.getOrInitPref(id, scopeKey, nowMs),
			banterLevel: level,
			updatedAtMs: nowMs,
		};
		this.cacheDb.upsertRosterPref({
			...snapshot,
			scopeKey: fieldScopeKey(scopeKey, FIELD_SCOPE_BANTER),
		});
		return snapshot;
	}

	/**
	 * Record a Non-VV Manager Kudos commendation and optional Manager Stamp
	 * (`MVP | Needs Coffee | On Watch | Promoted`) strictly in `crew_commendations`
	 * (`INV-CREW-FUN-01`: zero effect on VV, CIS, or audited metrics).
	 */
	addKudos(
		personaId: string,
		note: string,
		options: AddKudosOptions = {}
	): { commendation: CrewCommendation; stamp: CrewManagerStamp | null } {
		const id = assertValidPersonaId(personaId);
		const nowMs = options.nowMs ?? Date.now();

		const cleanedNote = scrubRosterText(note, MAX_COMMENDATION_CHARS);

		if (!cleanedNote) {
			throw new Error('Kudos note cannot be empty');
		}

		let stampLabel: CrewManagerStampPreset | null = null;
		if (options.stamp !== undefined && options.stamp !== null) {
			if (!(CREW_MANAGER_STAMP_PRESETS as readonly string[]).includes(options.stamp)) {
				throw new Error(
					`Invalid manager stamp "${String(options.stamp)}". Expected one of: ${CREW_MANAGER_STAMP_PRESETS.join(', ')}`
				);
			}
			stampLabel = options.stamp;
		}

		const cleanedTaskTitle = options.taskTitle
			? scrubRosterText(options.taskTitle, 140) || null
			: null;

		const commendationId = `kudos-${generateUUID()}`;
		const row = this.cacheDb.insertCommendation({
			commendationId,
			personaId: id,
			workspaceHash: options.workspaceHash?.trim() || null,
			taskId: options.taskId?.trim() || null,
			taskTitle: cleanedTaskTitle,
			note: cleanedNote,
			stampLabel,
			reinforcementJson: options.reinforcement ? JSON.stringify(options.reinforcement) : null,
			createdAtMs: nowMs,
		});

		const commendation: CrewCommendation = {
			commendationId: row.commendationId,
			personaId: row.personaId,
			workspaceHash: row.workspaceHash,
			taskId: row.taskId,
			taskTitle: row.taskTitle ?? null,
			note: row.note,
			reinforcement: options.reinforcement ?? null,
			nonVvBadge: true,
			createdAtMs: row.createdAtMs,
		};

		const stamp: CrewManagerStamp | null = row.stampLabel
			? {
					stampId: `stamp-${row.commendationId}`,
					label: row.stampLabel,
					note: row.note,
					nonVvBadge: true,
					createdAtMs: row.createdAtMs,
				}
			: null;

		return { commendation, stamp };
	}

	/**
	 * Persist a scrubbed reward reinforcement receipt onto an already-recorded commendation.
	 */
	updateKudosReinforcement(
		commendationId: string,
		reinforcement: CrewRewardReinforcementReceipt
	): void {
		this.cacheDb.updateCommendationReinforcement(commendationId, JSON.stringify(reinforcement));
	}

	/**
	 * Build `CrewDossierSocialStats` strictly from isolated `INV-CREW-FUN-01` tables
	 * (`crew_commendations` + `crew_banter_history`), excluding any rows tagged with
	 * withheld regulated workspaces.
	 */
	getSocialStats(
		personaId: string,
		limit = 20,
		options: GetSocialStatsOptions = {}
	): CrewDossierSocialStats {
		const id = assertValidPersonaId(personaId);
		const fetchCap = Math.max(limit, 500);
		const rawCommRows = this.cacheDb.listCommendations(id, fetchCap);
		const rawBanterRows = this.cacheDb.listBanterHistory(id, fetchCap);
		const excluded = options.excludeWorkspaceHashes;
		const targetWorkspaceHash = options.workspaceHash?.trim() || null;

		const commRows = rawCommRows.filter((row) => {
			if (isWorkspaceHashExcluded(row.workspaceHash, excluded)) {
				return false;
			}
			if (
				targetWorkspaceHash !== null &&
				row.workspaceHash !== null &&
				row.workspaceHash.trim().length > 0 &&
				!matchesWorkspaceHash(row.workspaceHash, targetWorkspaceHash)
			) {
				return false;
			}
			return true;
		});

		const parsedBanterRows = rawBanterRows
			.map((b) => {
				let receiptRefs: string[] = [];
				try {
					const parsed: unknown = JSON.parse(b.receiptRefsJson);
					if (Array.isArray(parsed)) {
						receiptRefs = parsed.filter((x): x is string => typeof x === 'string');
					}
				} catch {
					receiptRefs = [];
				}
				return { row: b, receiptRefs };
			})
			.filter(({ receiptRefs }) => {
				const banterWsHash = extractBanterWorkspaceHash(receiptRefs);
				if (isWorkspaceHashExcluded(banterWsHash, excluded)) {
					return false;
				}
				if (
					targetWorkspaceHash !== null &&
					banterWsHash !== null &&
					!matchesWorkspaceHash(banterWsHash, targetWorkspaceHash)
				) {
					return false;
				}
				return true;
			});

		const commendations: CrewCommendation[] = commRows.slice(0, limit).map((r) => {
			let reinforcement: CrewRewardReinforcementReceipt | null = null;
			if (r.reinforcementJson) {
				try {
					const parsed = JSON.parse(r.reinforcementJson) as CrewRewardReinforcementReceipt;
					if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
						reinforcement = parsed;
					}
				} catch {
					reinforcement = null;
				}
			}
			return {
				commendationId: r.commendationId,
				personaId: r.personaId,
				workspaceHash: r.workspaceHash,
				taskId: r.taskId,
				taskTitle: r.taskTitle ?? null,
				note: r.note,
				reinforcement,
				nonVvBadge: true,
				createdAtMs: r.createdAtMs,
			};
		});

		const latestStampRow = commRows.find((r) => r.stampLabel !== null) ?? null;
		const managerStamp: CrewManagerStamp | null = latestStampRow?.stampLabel
			? {
					stampId: `stamp-${latestStampRow.commendationId}`,
					label: latestStampRow.stampLabel,
					note: latestStampRow.note,
					nonVvBadge: true,
					createdAtMs: latestStampRow.createdAtMs,
				}
			: null;

		const recentBanter: CrewBanterEvent[] = parsedBanterRows
			.slice(0, limit)
			.map(({ row: b, receiptRefs }) => ({
				banterId: b.banterId,
				personaId: b.personaId,
				alterEgoId: b.alterEgoId,
				kind: b.kind,
				mode: b.mode,
				promptLabel: b.promptLabel,
				reply: b.reply,
				receiptRefs,
				nonVvBadge: true,
				createdAtMs: b.createdAtMs,
			}));

		const roastsSurvivedCount = parsedBanterRows.filter(({ row: b }) => b.kind === 'roast').length;

		return {
			kudosCount: commRows.length,
			roastsSurvivedCount,
			banterCount: parsedBanterRows.length,
			managerStamp,
			commendations,
			recentBanter,
		};
	}

	/**
	 * Merge persisted `crew_roster_prefs` (workspace scope over global fallback),
	 * live engagement states, and read-only posture badges onto registry personas.
	 */
	mergeRosterProfiles(
		registryPersonas: readonly CrewPersonaProfile[],
		options: MergeRosterOptions = {}
	): CrewPersonaProfile[] {
		const scopeKey = normalizeScopeKey(options.scopeKey);
		const loadScopeMap = (key: string): Map<string, CrewRosterPrefRow> => {
			const map = new Map<string, CrewRosterPrefRow>();
			for (const pref of this.cacheDb.listRosterPrefs(key)) {
				map.set(pref.personaId, pref);
			}
			return map;
		};

		const globalLegacy = loadScopeMap(GLOBAL_ROSTER_SCOPE);
		const globalHired = loadScopeMap(fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_HIRED));
		const globalBanter = loadScopeMap(fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_BANTER));
		const globalNickname = loadScopeMap(fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_NICKNAME));
		const globalAlterEgo = loadScopeMap(fieldScopeKey(GLOBAL_ROSTER_SCOPE, FIELD_SCOPE_ALTER_EGO));

		const isWsScope = scopeKey !== GLOBAL_ROSTER_SCOPE;
		const wsLegacy = isWsScope ? loadScopeMap(scopeKey) : new Map<string, CrewRosterPrefRow>();
		const wsHired = isWsScope
			? loadScopeMap(fieldScopeKey(scopeKey, FIELD_SCOPE_HIRED))
			: new Map<string, CrewRosterPrefRow>();
		const wsBanter = isWsScope
			? loadScopeMap(fieldScopeKey(scopeKey, FIELD_SCOPE_BANTER))
			: new Map<string, CrewRosterPrefRow>();
		const wsNickname = isWsScope
			? loadScopeMap(fieldScopeKey(scopeKey, FIELD_SCOPE_NICKNAME))
			: new Map<string, CrewRosterPrefRow>();
		const wsAlterEgo = isWsScope
			? loadScopeMap(fieldScopeKey(scopeKey, FIELD_SCOPE_ALTER_EGO))
			: new Map<string, CrewRosterPrefRow>();

		const posture = extractReadOnlyPostureBadges(options.sidecars);
		const activeSquadSet = new Set(
			(options.sidecars?.crewConfig?.activeSquad ?? []).map((s) => s.trim().toLowerCase())
		);

		return registryPersonas.map((profile) => {
			const hiredRow =
				wsHired.get(profile.id) ??
				wsLegacy.get(profile.id) ??
				globalHired.get(profile.id) ??
				globalLegacy.get(profile.id) ??
				null;
			const hired = hiredRow
				? hiredRow.hired
				: activeSquadSet.size > 0
					? activeSquadSet.has(profile.id)
					: profile.hired || profile.installed;
			const liveStatus = options.engagedStatusByPersona?.[profile.id];
			const engagementStatus: CrewEngagementStatus = !hired
				? 'benched'
				: (liveStatus ?? (hired ? 'hired' : 'idle'));

			const persistedAlterEgoId =
				wsAlterEgo.get(profile.id)?.alterEgoId ??
				wsLegacy.get(profile.id)?.alterEgoId ??
				globalAlterEgo.get(profile.id)?.alterEgoId ??
				globalLegacy.get(profile.id)?.alterEgoId ??
				null;
			const activeAlterEgoId =
				persistedAlterEgoId && profile.alterEgos.some((a) => a.id === persistedAlterEgoId)
					? persistedAlterEgoId
					: profile.activeAlterEgoId;

			let nickname = profile.nickname;
			if (wsNickname.has(profile.id)) {
				nickname = wsNickname.get(profile.id)!.nickname;
			} else if (wsLegacy.get(profile.id)?.nickname != null) {
				nickname = wsLegacy.get(profile.id)!.nickname;
			} else if (globalNickname.has(profile.id)) {
				nickname = globalNickname.get(profile.id)!.nickname;
			} else if (globalLegacy.get(profile.id)?.nickname != null) {
				nickname = globalLegacy.get(profile.id)!.nickname;
			}

			const banterLevel =
				wsBanter.get(profile.id)?.banterLevel ??
				wsLegacy.get(profile.id)?.banterLevel ??
				globalBanter.get(profile.id)?.banterLevel ??
				globalLegacy.get(profile.id)?.banterLevel ??
				options.defaultBanterLevel ??
				profile.banterLevel;

			return {
				...profile,
				hired,
				engagementStatus,
				activeAlterEgoId,
				nickname,
				banterLevel,
				rigorLevel: posture.rigorLevel,
			};
		});
	}
}
