/**
 * Roster, Kudos/Reinforcement, Watercooler/Banter, Local Inference Probe, and Persona Pack
 * operations extracted from `CrewService`.
 *
 * 100% Electron-free. Preserves `INV-CREW-FUN-01` social/VV separation and enclave compartment walls.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isValidCrewPersonaId } from '../../../shared/crew/constants';
import type { CrewPersonaHandleDescriptor } from '../../../shared/crew/handleResolver';
import type {
	CrewBanterHistoryFilter,
	CrewBanterRequest,
	CrewLocalInferenceProbeRequest,
	CrewPersonaPackToggleRequest,
	CrewRosterFilter,
} from '../../../shared/crew/ipc';
import type {
	CrewBanterEvent,
	CrewBanterLevel,
	CrewEngagementStatus,
	CrewLocalInferenceProbeResult,
	CrewPersonaPackSummary,
	CrewPersonaProfile,
	CrewRosterAction,
} from '../../../shared/crew/types';
import { extractBanterWorkspaceHash } from '../banter-engine';
import {
	applyLocalRepoAlterEgoArtwork,
	readCrewRegistry,
	type CrewPluginPersonaPackEntry,
} from '../ingestors/crew-registry-reader';
import { probeLoopbackLocalInference } from '../local-inference';
import { dispatchAwardToCrewReinforcement } from '../reward-reinforcement-bridge';
import { extractReadOnlyPostureBadges, type AddKudosOptions } from '../roster-service';
import type { CrewRegisteredPersonaPackSource, CrewServiceContext } from './crew-service-context';

export function collectOptedInPluginPersonaEntriesOp(
	ctx: CrewServiceContext
): CrewPluginPersonaPackEntry[] {
	const entries: CrewPluginPersonaPackEntry[] = [...ctx.getPluginPersonaPacks()];
	const optInMap = new Map(
		(ctx.cacheDb.isOpen() ? ctx.cacheDb.listPersonaPackOptIns() : []).map((row) => [
			row.packId,
			row,
		])
	);
	const seenPackIds = new Set<string>();
	for (const source of ctx.getRegisteredPersonaPacks()) {
		if (source.trustStatus === 'invalid') continue;
		if (seenPackIds.has(source.pack.id)) continue;
		seenPackIds.add(source.pack.id);
		const optRow = optInMap.get(source.pack.id);
		// Floor #8: unsigned/untrusted Tier-0 crewPersonaPacks NEVER auto-enable;
		// require explicit persisted opt-in in crew-cache.sqlite.
		const isActive =
			source.trustStatus === 'trusted'
				? source.pluginEnabled && optRow?.optedIn !== false
				: optRow?.optedIn === true;
		if (!isActive) continue;

		for (const persona of source.pack.personas) {
			entries.push({
				id: persona.localId,
				handle: persona.handle ?? persona.displayName,
				displayName: persona.displayName,
				squad: persona.squad ?? 'domaincraft',
				roleSummary: persona.roleSummary ?? '',
				accentColor: persona.accentColor,
				badgeIcon: persona.badgeIcon,
				alterEgos: persona.alterEgos,
				pluginId: source.pack.pluginId,
				packId: source.pack.id,
				trustStatus: source.trustStatus,
				optedIn: true,
			});
		}
	}
	return entries;
}

export function loadKnownPersonaDescriptorsOp(
	ctx: CrewServiceContext
): CrewPersonaHandleDescriptor[] {
	const registry = readCrewRegistry({
		configDirOverride: ctx.getEffectiveConfigDirOverride(),
		pluginPersonaPacks: ctx.cacheDb.isOpen()
			? collectOptedInPluginPersonaEntriesOp(ctx)
			: [...ctx.getPluginPersonaPacks()],
	});
	return registry.personas.map((p) => ({
		id: p.id,
		handle: p.handle,
		displayName: p.displayName,
		alterEgos: p.alterEgos,
	}));
}

export function buildMergedRosterOp(
	ctx: CrewServiceContext,
	filter: CrewRosterFilter = {},
	options: { skipSync?: boolean } = {}
): CrewPersonaProfile[] {
	ctx.ensureCacheOpen();
	const settings = ctx.readSettingsInternal();
	const effectiveReposDir =
		ctx.getEffectiveReposDirOverride() ??
		path.join(ctx.homeDir, '.local', 'share', 'crew-flashmob', 'repos');
	const registry = readCrewRegistry({
		configDirOverride: ctx.getEffectiveConfigDirOverride(),
		encodeRasterArtwork: ctx.encodeRasterArtwork,
		pluginPersonaPacks: collectOptedInPluginPersonaEntriesOp(ctx),
	});

	const effectiveScope = filter.workspaceScope ?? settings.workspaceScope;
	const targetWorkspaceHash = (filter.workspaceHash ?? '').trim();

	// Sync and attach real locally persisted VVU stats per agent (commercial compartment only)
	const ledger = ctx.getLedgerForCompartment(null);
	ctx.ensureFreshWorkspaceData();
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		null,
		ledger
	);
	const withheldHashes = ctx.collectWithheldRegulatedWorkspaceHashes(ledger);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);

	const engagedMap: Record<string, CrewEngagementStatus> = {};
	for (const obs of ctx.sessionTap.getRecentObservations(50)) {
		if (!ctx.isWorkspaceAllowedForCompartment(obs.workspaceHash, null, wsEnclaveMeta)) continue;
		if (effectiveScope === 'current') {
			if (!targetWorkspaceHash || obs.workspaceHash !== targetWorkspaceHash) continue;
		}
		engagedMap[obs.personaId] = 'engaged';
	}

	const activeSidecars =
		effectiveScope === 'current'
			? targetWorkspaceHash
				? (allowedWorkspaces.find((w) => w.workspaceHash === targetWorkspaceHash)?.sidecars ?? null)
				: null
			: (allowedWorkspaces[0]?.sidecars ?? null);

	let profiles: CrewPersonaProfile[];
	if (ctx.cacheDb.isOpen()) {
		profiles = ctx.rosterService.mergeRosterProfiles(registry.personas, {
			scopeKey: targetWorkspaceHash || undefined,
			defaultBanterLevel: settings.defaultBanterLevel,
			engagedStatusByPersona: engagedMap,
			sidecars: activeSidecars,
		});
	} else {
		const posture = extractReadOnlyPostureBadges(activeSidecars);
		const activeSquadSet = new Set(
			(activeSidecars?.crewConfig?.activeSquad ?? []).map((s) => s.trim().toLowerCase())
		);
		profiles = registry.personas.map((profile) => {
			const hired =
				activeSquadSet.size > 0
					? activeSquadSet.has(profile.id)
					: profile.hired || profile.installed;
			const liveStatus = engagedMap[profile.id];
			const engagementStatus: CrewEngagementStatus = !hired
				? 'benched'
				: (liveStatus ?? (hired ? 'hired' : 'idle'));
			return {
				...profile,
				hired,
				engagementStatus,
				banterLevel: settings.defaultBanterLevel ?? profile.banterLevel,
				rigorLevel: posture.rigorLevel,
			};
		});
	}

	// Resolve alter-ego-specific portraits AFTER merging persisted roster preferences so
	// switching any persona between male/female alter-egos immediately updates avatarDataUrl
	// across Roster, Dossier, Watercooler, Studio Diorama, Transactions, and CLI/WS.
	profiles = applyLocalRepoAlterEgoArtwork(profiles, {
		reposDir: effectiveReposDir,
		polarity: 'dark',
		encodeRasterArtwork: ctx.encodeRasterArtwork,
	});

	if (!ctx.getCachedMaestroStats()) {
		const persistedAttributions = ctx.cacheDb.isOpen()
			? ctx.cacheDb.listSessionAttributions({ limit: 500 })
			: [];
		ctx.setCachedMaestroStats(
			ctx.sessionTap.readStatsTelemetrySnapshot({
				explicitAttributions: persistedAttributions,
			})
		);
	}
	if (!options.skipSync) {
		ctx.syncLocalRunLedger(false, null);
	}
	const activeLedgerSourceKey = ctx.getActiveLedgerSourceKey();
	const vvuByPersona = ctx.cacheDb.isOpen()
		? effectiveScope === 'current'
			? targetWorkspaceHash
				? ctx.cacheDb.getPersonaVvuSummaryMap({
						workspaceHash: targetWorkspaceHash,
						enclaveId: null,
						excludeWorkspaceHashes: withheldHashes,
						activeLedgerSourceKey,
					})
				: {}
			: ctx.cacheDb.getPersonaVvuSummaryMap({
					enclaveId: null,
					excludeWorkspaceHashes: withheldHashes,
					activeLedgerSourceKey,
				})
		: {};
	profiles = profiles.map((p) => ({
		...p,
		vvuStats: vvuByPersona[p.id.toLowerCase()] ?? {
			totalVvu: 0,
			runsCount: 0,
			projectsCount: 0,
			sparkline: [],
			lastRunAtMs: null,
		},
	}));

	if (filter.installedOnly) {
		profiles = profiles.filter((p) => p.installed);
	}
	if (filter.squad) {
		const sq = filter.squad.trim().toLowerCase();
		profiles = profiles.filter((p) => p.squad.toLowerCase() === sq);
	}
	return profiles;
}

export function requirePersonaProfileOp(
	ctx: CrewServiceContext,
	personaId: string,
	scopeKey?: string
): CrewPersonaProfile {
	const id = personaId.trim().toLowerCase();
	const match = buildMergedRosterOp(ctx, { workspaceHash: scopeKey }).find((p) => p.id === id);
	if (!match) {
		throw new Error(`Unknown Crew persona: "${personaId}"`);
	}
	return ctx.scrub(match, false);
}

export function hirePersonaOp(
	ctx: CrewServiceContext,
	personaId: string,
	workspaceId?: string
): CrewPersonaProfile {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.rosterService.hire(personaId, workspaceId, ctx.now());
	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	return requirePersonaProfileOp(ctx, personaId, workspaceId);
}

export function benchPersonaOp(
	ctx: CrewServiceContext,
	personaId: string,
	workspaceId?: string
): CrewPersonaProfile {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.rosterService.bench(personaId, workspaceId, ctx.now());
	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	return requirePersonaProfileOp(ctx, personaId, workspaceId);
}

export function setPersonaAlterEgoOp(
	ctx: CrewServiceContext,
	personaId: string,
	variant: string,
	workspaceId?: string
): CrewPersonaProfile {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const profile = requirePersonaProfileOp(ctx, personaId, workspaceId);
	ctx.rosterService.setAlterEgo(personaId, variant, profile, workspaceId, ctx.now());
	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	return requirePersonaProfileOp(ctx, personaId, workspaceId);
}

export function setPersonaNicknameOp(
	ctx: CrewServiceContext,
	personaId: string,
	nickname: string | null,
	workspaceId?: string
): CrewPersonaProfile {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.rosterService.setNickname(personaId, nickname, workspaceId, ctx.now());
	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	return requirePersonaProfileOp(ctx, personaId, workspaceId);
}

export function setPersonaBanterLevelOp(
	ctx: CrewServiceContext,
	personaId: string,
	level: CrewBanterLevel,
	workspaceId?: string
): CrewPersonaProfile {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	ctx.rosterService.setBanterLevel(personaId, level, workspaceId, ctx.now());
	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	return requirePersonaProfileOp(ctx, personaId, workspaceId);
}

export async function addPersonaKudosOp(
	ctx: CrewServiceContext,
	personaId: string,
	note: string,
	options: AddKudosOptions = {}
): Promise<CrewPersonaProfile> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const effectiveReposDir =
		ctx.getEffectiveReposDirOverride() ??
		path.join(ctx.homeDir, '.local', 'share', 'crew-flashmob', 'repos');

	// Enrich task context from Maestro's known tasks & local runs when the user picked a task
	const trimmedTaskId = options.taskId?.trim() || null;
	let resolvedTaskTitle = options.taskTitle?.trim() || null;
	let resolvedFlashmobSlug: string | null = null;
	let resolvedWorkSummary: string | null = null;
	let resolvedWorkspaceHash = options.workspaceHash?.trim() || null;
	const commercialLedger = ctx.getLedgerForCompartment(null);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(commercialLedger);
	if (
		resolvedWorkspaceHash &&
		!ctx.isWorkspaceAllowedForCompartment(resolvedWorkspaceHash, null, wsEnclaveMeta)
	) {
		throw new Error('Cannot record commercial Crew kudos for a regulated enclave workspace.');
	}

	if (trimmedTaskId) {
		const matchedTask = ctx.listTasks({}).find((t) => t.taskId === trimmedTaskId) ?? null;
		if (matchedTask) {
			if (!resolvedTaskTitle) resolvedTaskTitle = matchedTask.title;
			resolvedFlashmobSlug = matchedTask.flashmobSlug ?? null;
			if (!resolvedWorkspaceHash) resolvedWorkspaceHash = matchedTask.workspaceHash;
		}
		const withheldHashes = ctx.collectWithheldRegulatedWorkspaceHashes(commercialLedger);
		const matchingRuns = ctx.cacheDb
			.listLocalPersonaRuns({
				personaId: personaId.trim().toLowerCase(),
				enclaveId: null,
				excludeWorkspaceHashes: withheldHashes,
				activeLedgerSourceKey: ctx.getActiveLedgerSourceKey(),
				limit: 50,
			})
			.filter((r) => r.taskId === trimmedTaskId || r.effortId === trimmedTaskId);
		if (matchingRuns.length > 0) {
			if (!resolvedTaskTitle && matchingRuns[0].effortLabel) {
				resolvedTaskTitle = matchingRuns[0].effortLabel;
			}
			if (!resolvedFlashmobSlug && matchingRuns[0].flashmobSlug) {
				resolvedFlashmobSlug = matchingRuns[0].flashmobSlug;
			}
			resolvedWorkSummary = matchingRuns[0].summary || null;
		}
	}

	if (
		resolvedWorkspaceHash &&
		!ctx.isWorkspaceAllowedForCompartment(resolvedWorkspaceHash, null, wsEnclaveMeta)
	) {
		throw new Error('Cannot record commercial Crew kudos for a regulated enclave workspace.');
	}

	// Validate and persist the commendation FIRST so invalid personaId/note/stamp inputs
	// throw immediately and never spawn external reinforcement scripts.
	const { commendation } = ctx.rosterService.addKudos(personaId, note, {
		...options,
		taskId: trimmedTaskId,
		taskTitle: resolvedTaskTitle,
		workspaceHash: resolvedWorkspaceHash,
		nowMs: ctx.now(),
	});

	// Asynchronously forward into the installed Crew persona's existing 3-tier memory & GRPO
	// self-learning engine (strictly non-VV per INV-CREW-FUN-01; gracefully reports `not_installed`).
	const rawReinforcement = await dispatchAwardToCrewReinforcement({
		personaId,
		stamp: options.stamp ?? null,
		note,
		taskId: trimmedTaskId,
		taskTitle: resolvedTaskTitle,
		flashmobSlug: resolvedFlashmobSlug,
		workSummary: resolvedWorkSummary,
		reposDir: effectiveReposDir,
		configDirOverride: ctx.getEffectiveConfigDirOverride(),
		homeDir: ctx.homeDir,
	});
	const reinforcement = ctx.scrub(rawReinforcement, false);
	ctx.rosterService.updateKudosReinforcement(commendation.commendationId, reinforcement);

	ctx.scheduleDelta({ kind: 'roster_updated', personaId });
	const profile = requirePersonaProfileOp(ctx, personaId, resolvedWorkspaceHash ?? undefined);
	return ctx.scrub({ ...profile, lastRewardReinforcement: reinforcement }, false);
}

export async function applyRosterActionOp(
	ctx: CrewServiceContext,
	action: CrewRosterAction
): Promise<CrewPersonaProfile> {
	ctx.requireCrew();
	switch (action.action) {
		case 'hire':
			return hirePersonaOp(ctx, action.personaId, action.scopeKey);
		case 'bench':
			return benchPersonaOp(ctx, action.personaId, action.scopeKey);
		case 'setAlterEgo':
			return setPersonaAlterEgoOp(ctx, action.personaId, action.alterEgoId, action.scopeKey);
		case 'setBanterLevel':
			return setPersonaBanterLevelOp(ctx, action.personaId, action.banterLevel, action.scopeKey);
		case 'setNickname':
			return setPersonaNicknameOp(ctx, action.personaId, action.nickname, action.scopeKey);
		case 'kudos':
			return addPersonaKudosOp(ctx, action.personaId, action.note, {
				stamp: action.stamp,
				taskId: action.taskId,
				taskTitle: action.taskTitle,
				workspaceHash: action.workspaceHash,
			});
		case 'pinHighlight': {
			const settings = ctx.readSettingsInternal();
			const windowMode = action.windowMode ?? settings.defaultWindowMode;
			const workspaceScopeKey =
				action.workspaceScopeKey?.trim() ||
				(action.workspaceScope === 'all'
					? 'all'
					: action.workspaceScope === 'current'
						? action.workspaceHash?.trim() || 'current'
						: action.workspaceHash?.trim() ||
							(settings.workspaceScope === 'all' ? 'all' : 'current'));
			ctx.pinHighlight(action.personaId, action.horizon, action.candidateId, {
				windowMode,
				workspaceScopeKey,
			});
			return requirePersonaProfileOp(ctx, action.personaId, action.workspaceHash);
		}
	}
}

function readPersonaSkillVoiceExcerpt(homeDir: string, personaId: string): string | null {
	if (!isValidCrewPersonaId(personaId)) return null;
	const candidates = [
		path.join(homeDir, '.gemini', 'config', 'plugins', personaId, 'skills', personaId, 'SKILL.md'),
		path.join(homeDir, '.claude', 'skills', personaId, 'SKILL.md'),
		path.join(homeDir, '.codex', 'skills', personaId, 'SKILL.md'),
	];
	for (const candidate of candidates) {
		try {
			if (!fs.existsSync(candidate)) continue;
			const stat = fs.lstatSync(candidate);
			if (!stat.isFile() || stat.size <= 0 || stat.size > 64 * 1024) continue;
			const raw = fs.readFileSync(candidate, 'utf8');
			// Strip YAML frontmatter if present and keep concise voice/mission excerpt
			const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
			if (body.length > 0) {
				return body.slice(0, 1200);
			}
		} catch {
			// Best-effort read-only lookup
		}
	}
	return null;
}

export async function triggerBanterOp(
	ctx: CrewServiceContext,
	req: CrewBanterRequest
): Promise<CrewBanterEvent> {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const ledger = ctx.getLedgerForCompartment(null);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const allowedWorkspaces = ctx.filterWorkspacesForCompartment(
		ctx.getCachedWorkspaces(),
		null,
		ledger
	);
	const requestedWorkspaceHash = req.workspaceHash?.trim() || null;
	if (
		requestedWorkspaceHash !== null &&
		!ctx.isWorkspaceAllowedForCompartment(requestedWorkspaceHash, null, wsEnclaveMeta)
	) {
		throw new Error(
			'Crew Watercooler banter is blocked for regulated enclave workspaces in commercial mode.'
		);
	}
	const roster = buildMergedRosterOp(ctx, {
		workspaceHash: requestedWorkspaceHash ?? undefined,
	});
	const persona = req.personaId
		? roster.find((p) => p.id === req.personaId?.trim().toLowerCase())
		: (roster.find((p) => p.hired) ?? roster[0]);
	if (!persona) {
		throw new Error(`Unknown Crew persona for banter: "${req.personaId ?? ''}"`);
	}
	const targetPersona = req.targetPersonaId
		? (roster.find((p) => p.id === req.targetPersonaId?.trim().toLowerCase()) ?? null)
		: null;

	const settings = ctx.readSettingsInternal();
	const unified = ctx.getUnifiedTelemetry({
		workspaceHash: requestedWorkspaceHash ?? undefined,
	});
	const metrics = unified.byPersona[persona.id]?.auditedMetrics ?? null;
	const userMessage = typeof req.userMessage === 'string' ? req.userMessage.trim() : '';
	const isInteractiveChat = req.kind === 'watercooler' && userMessage.length > 0;
	const matchedWorkspace = requestedWorkspaceHash
		? (allowedWorkspaces.find((w) => w.workspaceHash === requestedWorkspaceHash) ?? null)
		: (allowedWorkspaces[0] ?? null);
	const effectiveWorkspaceHash = requestedWorkspaceHash ?? matchedWorkspace?.workspaceHash ?? null;
	if (
		effectiveWorkspaceHash !== null &&
		!ctx.isWorkspaceAllowedForCompartment(effectiveWorkspaceHash, null, wsEnclaveMeta)
	) {
		throw new Error(
			'Crew Watercooler banter is blocked for regulated enclave workspaces in commercial mode.'
		);
	}
	const workspaceContext = matchedWorkspace?.workspaceLabel ?? null;

	const recentTurns = isInteractiveChat
		? ctx.cacheDb
				.listBanterHistory(persona.id, 50)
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
					return {
						promptLabel: b.promptLabel,
						reply: b.reply,
						workspaceHash: extractBanterWorkspaceHash(receiptRefs),
						receiptRefs,
					};
				})
				.filter((turn) => {
					if (
						turn.workspaceHash !== null &&
						!ctx.isWorkspaceAllowedForCompartment(turn.workspaceHash, null, wsEnclaveMeta)
					) {
						return false;
					}
					return effectiveWorkspaceHash !== null
						? turn.workspaceHash === effectiveWorkspaceHash
						: turn.workspaceHash === null;
				})
				.slice(0, 4)
				.reverse()
		: undefined;
	const aiBanterOptedIn = settings.banterMode === 'ai_spiced' || settings.localInference.enabled;
	const requestAi = aiBanterOptedIn && (req.ai === true || settings.localInference.enabled);
	const skillVoiceExcerpt = requestAi
		? readPersonaSkillVoiceExcerpt(ctx.homeDir, persona.id)
		: null;

	const result = await ctx.banterEngine.generate({
		kind: req.kind,
		persona,
		targetPersona,
		metrics,
		globalBanterLevel: settings.defaultBanterLevel,
		allowAiBanter: aiBanterOptedIn,
		requestAi,
		userMessage: userMessage || null,
		skillVoiceExcerpt,
		recentTurns,
		workspaceHash: effectiveWorkspaceHash,
		workspaceContext,
		nowMs: ctx.now(),
	});

	if (!result.ok) {
		throw new Error(result.detail);
	}

	ctx.scheduleDelta({ kind: 'banter_added', personaId: persona.id });
	return ctx.scrub(result.event, false);
}

export function getBanterHistoryOp(
	ctx: CrewServiceContext,
	filter: CrewBanterHistoryFilter = {}
): CrewBanterEvent[] {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const ledger = ctx.getLedgerForCompartment(null);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const requestedLimit = Math.max(1, Math.min(filter.limit ?? 50, 500));
	const fetchLimit = Math.min(500, Math.max(requestedLimit * 4, 100));
	const rows = ctx.cacheDb.listBanterHistory(filter.personaId, fetchLimit);
	const events: CrewBanterEvent[] = [];
	for (const b of rows) {
		let receiptRefs: string[] = [];
		try {
			const parsed: unknown = JSON.parse(b.receiptRefsJson);
			if (Array.isArray(parsed)) {
				receiptRefs = parsed.filter((x): x is string => typeof x === 'string');
			}
		} catch {
			receiptRefs = [];
		}
		const banterWorkspaceHash = extractBanterWorkspaceHash(receiptRefs);
		if (
			banterWorkspaceHash !== null &&
			!ctx.isWorkspaceAllowedForCompartment(banterWorkspaceHash, null, wsEnclaveMeta)
		) {
			continue;
		}
		events.push({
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
		});
		if (events.length >= requestedLimit) break;
	}
	return ctx.scrub(events, false);
}

export async function probeLocalInferenceOp(
	ctx: CrewServiceContext,
	req: CrewLocalInferenceProbeRequest = {}
): Promise<CrewLocalInferenceProbeResult> {
	ctx.requireCrew();
	const settings = ctx.readSettingsInternal();
	const res = await probeLoopbackLocalInference({
		endpoint: req.endpoint ?? settings.localInference.endpoint,
		protocol: req.protocol ?? settings.localInference.protocol,
		model: req.model ?? settings.localInference.model,
	});
	return ctx.scrub(res, false, undefined, { redactPaths: false });
}

function toPersonaPackSummary(
	source: CrewRegisteredPersonaPackSource,
	optInRow: { optedIn: boolean; updatedAtMs: number } | undefined
): CrewPersonaPackSummary {
	const optedIn = optInRow?.optedIn === true;
	const active =
		source.trustStatus === 'invalid'
			? false
			: source.trustStatus === 'trusted'
				? source.pluginEnabled && optInRow?.optedIn !== false
				: optedIn;
	return {
		packId: source.pack.id,
		localId: source.pack.localId,
		pluginId: source.pack.pluginId,
		pluginName: source.pluginName,
		label: source.pack.label,
		...(source.pack.description ? { description: source.pack.description } : {}),
		trustStatus: source.trustStatus,
		provenanceBadge:
			source.trustStatus === 'trusted' ? 'Verified Plugin' : 'Community / Unverified',
		optedIn,
		active,
		personaCount: source.pack.personas.length,
		personas: source.pack.personas.map((persona) => {
			const allBanter = Object.values(persona.banter).flatMap((lines) => lines ?? []);
			return {
				id: persona.id,
				localId: persona.localId,
				displayName: persona.displayName,
				accentColor: persona.accentColor,
				badgeIcon: {
					path: persona.badgeIcon.path,
					viewBox: persona.badgeIcon.viewBox,
				},
				banterCount: allBanter.length,
				sampleBanter: allBanter.slice(0, 3),
			};
		}),
		updatedAtMs: optInRow?.updatedAtMs ?? null,
	};
}

export function listPersonaPacksOp(ctx: CrewServiceContext): CrewPersonaPackSummary[] {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const optInMap = new Map(ctx.cacheDb.listPersonaPackOptIns().map((row) => [row.packId, row]));
	const summaries = ctx
		.getRegisteredPersonaPacks()
		.filter((source) => source.trustStatus !== 'invalid')
		.map((source) => toPersonaPackSummary(source, optInMap.get(source.pack.id)));
	return ctx.scrub(summaries, false);
}

export function setPersonaPackOptInOp(
	ctx: CrewServiceContext,
	req: CrewPersonaPackToggleRequest,
	optedIn: boolean,
	updatedBy = 'human-desktop'
): CrewPersonaPackSummary {
	ctx.requireCrew();
	ctx.ensureCacheOpen();
	const packId = typeof req?.packId === 'string' ? req.packId.trim() : '';
	if (!packId) {
		throw new Error('packId is required');
	}
	const source = ctx.getRegisteredPersonaPacks().find((entry) => entry.pack.id === packId);
	if (!source) {
		throw new Error(`Crew persona pack not found: ${packId}`);
	}
	if (source.trustStatus === 'invalid') {
		throw new Error(`Crew persona pack "${packId}" has an invalid signature and cannot be enabled`);
	}
	const row = ctx.cacheDb.setPersonaPackOptIn({
		packId: source.pack.id,
		pluginId: source.pack.pluginId,
		optedIn,
		updatedAtMs: ctx.now(),
		updatedBy,
	});
	ctx.scheduleDelta({ kind: 'roster_updated' });
	return ctx.scrub(toPersonaPackSummary(source, row), false);
}
