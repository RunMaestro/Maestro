/**
 * Pure Node (Electron-free) atomic, symlink-safe reader & writer for
 * CrewFlashMob v0.8.4-v0.8.11 runtime configuration files under `$CREW_CONFIG_DIR`:
 * - `turn-cap.json` (`CrewFlashMob/lib/turn-cap-control.js`)
 * - `auto-update.json` (`CrewFlashMob/lib/auto-update.js`)
 * - `user-style.json` (`CrewFlashMob/lib/user-style.js`)
 *
 * Security & Correctness Invariants:
 * - Zero `electron` imports.
 * - Bounded `<= 16 KiB` (`CREW_FLASHMOB_CONFIG_MAX_BYTES`) reads & writes.
 * - Fail-closed symlink rejection on configDir, parent dir (on create), lockfile,
 *   temp file, and target file (`O_NOFOLLOW`, `lstatSync`, `assertPathContainedInRoot`).
 * - Atomic `O_CREAT | O_EXCL | O_NOFOLLOW` cross-process lock + `0o600` temp file +
 *   `fsyncSync` + `renameSync`.
 * - Preserves read-only status & learned telemetry fields (`auto-update.json` status
 *   fields, `user-style.json` `stats`/`exemplars`/`signaturePhrases`/`updatedAt`) on
 *   partial writes.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
	CREW_FLASHMOB_AUTO_UPDATE_BOUNDS,
	CREW_FLASHMOB_CONFIG_MAX_BYTES,
	CREW_FLASHMOB_TURN_CAP_BOUNDS,
	CREW_FLASHMOB_USER_STYLE_BOUNDS,
	CREW_USER_STYLE_DEPTHS,
	CREW_USER_STYLE_SKEPTICISM_LEVELS,
	isValidCrewPersonaId,
} from '../../../shared/crew/constants';
import type {
	CrewFlashMobAutoUpdateConfig,
	CrewFlashMobRuntimeConfig,
	CrewFlashMobRuntimeConfigPatch,
	CrewFlashMobTurnCapConfig,
	CrewFlashMobUserStyleConfig,
} from '../../../shared/crew/types';
import {
	PROTO_POLLUTION_KEYS,
	assertPathContainedInRoot,
	parseSafeJson,
	readBoundedFileSync,
	sanitizeUntrustedText,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------

const TURN_CAP_FILENAME = 'turn-cap.json';
const AUTO_UPDATE_FILENAME = 'auto-update.json';
const USER_STYLE_FILENAME = 'user-style.json';

const CONFIG_LOCK_FILENAME = '.flashmob-config.lock';
const CONFIG_RECLAIM_LOCK_FILENAME = '.flashmob-config.lock.reclaim';
const CONFIG_LOCK_TIMEOUT_MS = 5_000;
const CONFIG_STALE_LOCK_MS = 15_000;
const CONFIG_DEAD_PID_MIN_AGE_MS = 250;

const ALLOWED_PATCH_TOP_KEYS: ReadonlySet<string> = new Set(['turnCap', 'autoUpdate', 'userStyle']);

const ALLOWED_TURN_CAP_PATCH_KEYS: ReadonlySet<string> = new Set([
	'default_quit',
	'promptTimeoutSeconds',
	'raiseStepTurns',
	'maxCapTurns',
]);

const ALLOWED_AUTO_UPDATE_PATCH_KEYS: ReadonlySet<string> = new Set([
	'enabled',
	'updatePersonas',
	'intervalHours',
]);

const AUTO_UPDATE_PRESERVED_STATUS_KEYS: readonly string[] = [
	'installedVersion',
	'latestVersion',
	'lastCheckedAt',
	'lastCheckStatus',
	'lastUpdatedAt',
	'lastUpdatedFrom',
	'lastPersonasUpdatedAt',
	'lastPersonasUpdated',
	'lastPersonasCheckedCount',
	'lastHarness',
	'lastError',
	'sourceRepo',
];

const ALLOWED_USER_STYLE_PATCH_KEYS: ReadonlySet<string> = new Set([
	'enabled',
	'scope',
	'maxDirectiveBytes',
	'thinkingStyle',
	'writingVoice',
]);

const ALLOWED_USER_STYLE_SCOPE_KEYS: ReadonlySet<string> = new Set(['thinking', 'voice']);

const ALLOWED_USER_STYLE_THINKING_KEYS: ReadonlySet<string> = new Set([
	'depth',
	'skepticism',
	'heuristics',
]);

const ALLOWED_USER_STYLE_VOICE_KEYS: ReadonlySet<string> = new Set([
	'tone',
	'useContractions',
	'useBullets',
	'useEmoji',
	'useExclamation',
	'avoid',
]);

const USER_STYLE_PRESERVED_TOP_KEYS: readonly string[] = [
	'stats',
	'exemplars',
	'signaturePhrases',
	'updatedAt',
];

const USER_STYLE_PRESERVED_VOICE_KEYS: readonly string[] = [
	'exemplars',
	'signaturePhrases',
	'avgWordsPerSentence',
];

const MAX_SCOPE_PERSONA_LIST = 32;
const MAX_LIST_ITEM_CHARS = 80;

const lockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

// ---------------------------------------------------------------------------
// Default Builders & Env Helpers
// ---------------------------------------------------------------------------

export function createDefaultTurnCapConfig(): CrewFlashMobTurnCapConfig {
	return {
		schemaVersion: 1,
		default_quit: true,
		promptTimeoutSeconds: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultPromptTimeoutSeconds,
		raiseStepTurns: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultRaiseStepTurns,
		maxCapTurns: CREW_FLASHMOB_TURN_CAP_BOUNDS.defaultMaxCapTurns,
	};
}

export function createDefaultAutoUpdateConfig(): CrewFlashMobAutoUpdateConfig {
	return {
		schemaVersion: 1,
		enabled: true,
		updatePersonas: true,
		intervalHours: CREW_FLASHMOB_AUTO_UPDATE_BOUNDS.defaultIntervalHours,
		installedVersion: null,
		latestVersion: null,
		lastCheckedAt: null,
		lastCheckStatus: null,
	};
}

export function createDefaultUserStyleConfig(enabled = false): CrewFlashMobUserStyleConfig {
	return {
		schemaVersion: 1,
		enabled,
		scope: {
			thinking: 'all',
			voice: 'comms',
		},
		maxDirectiveBytes: CREW_FLASHMOB_USER_STYLE_BOUNDS.defaultDirectiveBytes,
		thinkingStyle: {
			depth: 'balanced',
			skepticism: 'medium',
			heuristics: [],
		},
		writingVoice: {
			tone: '',
			useContractions: true,
			useBullets: true,
			useEmoji: false,
			useExclamation: false,
			avoid: [],
		},
	};
}

function parseEnvBoolStrict(raw: string | undefined): boolean | null {
	if (raw === undefined || raw === null) return null;
	const norm = String(raw).trim().toLowerCase();
	if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true;
	if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false;
	return null;
}

function parseEnvBoundedInt(raw: string | undefined, min: number, max: number): number | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = String(raw).trim();
	if (!/^\d{1,6}$/.test(trimmed)) return null;
	const n = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(n) || n < min || n > max) return null;
	return n;
}

/**
 * True when `CREW_ENCLAVE` or `CREW_NO_NETWORK` blocks outbound auto-updates
 * (matching `CrewFlashMob/lib/auto-update.js`).
 */
export function isEnclaveBlockedAutoUpdate(env: NodeJS.ProcessEnv = process.env): boolean {
	return (
		parseEnvBoolStrict(env.CREW_ENCLAVE) === true ||
		parseEnvBoolStrict(env.CREW_NO_NETWORK) === true
	);
}

// ---------------------------------------------------------------------------
// Generic Object & Prototype-Pollution Safety Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNoProtoPollutionDeep(value: unknown, depth = 0): void {
	if (value === null || typeof value !== 'object') return;
	if (depth > 16) {
		throw new Error('FlashMob config patch exceeds maximum nesting depth');
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			assertNoProtoPollutionDeep(item, depth + 1);
		}
		return;
	}
	for (const key of Object.getOwnPropertyNames(value)) {
		if (PROTO_POLLUTION_KEYS.has(key)) {
			throw new Error(`Disallowed prototype-pollution key '${key}' in FlashMob config patch`);
		}
		assertNoProtoPollutionDeep((value as Record<string, unknown>)[key], depth + 1);
	}
}

function assertAllowedKeys(
	obj: Record<string, unknown>,
	allowed: ReadonlySet<string>,
	sectionLabel: string
): void {
	for (const key of Object.getOwnPropertyNames(obj)) {
		if (PROTO_POLLUTION_KEYS.has(key) || !allowed.has(key)) {
			throw new Error(`Unknown or disallowed field '${key}' in ${sectionLabel}`);
		}
	}
}

function cleanOptionalStatusString(raw: unknown, maxChars = 160): string | null {
	if (typeof raw !== 'string') return null;
	const cleaned = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars }).trim();
	return cleaned.length > 0 ? cleaned : null;
}

function sanitizeStringArrayForRead(raw: unknown, maxItems: number, maxItemLen: number): string[] {
	const arr = Array.isArray(raw) ? raw : [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of arr) {
		if (typeof item !== 'string') continue;
		const clean = sanitizeUntrustedText(item, {
			preserveNewlines: false,
			maxChars: maxItemLen,
		}).trim();
		if (!clean) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= maxItems) break;
	}
	return out;
}

function validateStringArrayPatch(raw: unknown, fieldName: string): string[] {
	if (!Array.isArray(raw)) {
		throw new Error(`Invalid ${fieldName}: expected array of strings`);
	}
	if (raw.length > CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems) {
		throw new Error(
			`Invalid ${fieldName}: at most ${CREW_FLASHMOB_USER_STYLE_BOUNDS.maxListItems} items allowed`
		);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== 'string') {
			throw new Error(`Invalid ${fieldName}: every item must be a string`);
		}
		const clean = sanitizeUntrustedText(item, {
			preserveNewlines: false,
			maxChars: MAX_LIST_ITEM_CHARS,
		}).trim();
		if (!clean) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
	}
	return out;
}

function normalizeThinkingScopeRead(
	raw: unknown
): CrewFlashMobUserStyleConfig['scope']['thinking'] {
	if (raw === 'all' || raw === 'none') return raw;
	if (typeof raw === 'string') {
		const norm = raw.trim().toLowerCase();
		if (norm === 'all' || norm === 'none') return norm;
		const list = norm
			.split(',')
			.map((s) => s.trim())
			.filter((s) => isValidCrewPersonaId(s));
		if (list.length > 0) return Array.from(new Set(list)).slice(0, MAX_SCOPE_PERSONA_LIST);
		return 'all';
	}
	if (Array.isArray(raw)) {
		const list: string[] = [];
		const seen = new Set<string>();
		for (const item of raw) {
			if (typeof item !== 'string') continue;
			const norm = item.trim().toLowerCase();
			if (norm === 'all') return 'all';
			if (norm === 'none') return 'none';
			if (isValidCrewPersonaId(norm) && !seen.has(norm)) {
				seen.add(norm);
				list.push(norm);
				if (list.length >= MAX_SCOPE_PERSONA_LIST) break;
			}
		}
		return list.length > 0 ? list : 'none';
	}
	return 'all';
}

function normalizeVoiceScopeRead(raw: unknown): CrewFlashMobUserStyleConfig['scope']['voice'] {
	if (raw === 'comms' || raw === 'all' || raw === 'none') return raw;
	if (typeof raw === 'string') {
		const norm = raw.trim().toLowerCase();
		if (norm === 'comms' || norm === 'all' || norm === 'none') return norm;
		const list = norm
			.split(',')
			.map((s) => s.trim())
			.filter((s) => isValidCrewPersonaId(s));
		if (list.length > 0) return Array.from(new Set(list)).slice(0, MAX_SCOPE_PERSONA_LIST);
		return 'comms';
	}
	if (Array.isArray(raw)) {
		const list: string[] = [];
		const seen = new Set<string>();
		for (const item of raw) {
			if (typeof item !== 'string') continue;
			const norm = item.trim().toLowerCase();
			if (norm === 'all') return 'all';
			if (norm === 'none') return 'none';
			if (norm === 'comms') return 'comms';
			if (isValidCrewPersonaId(norm) && !seen.has(norm)) {
				seen.add(norm);
				list.push(norm);
				if (list.length >= MAX_SCOPE_PERSONA_LIST) break;
			}
		}
		return list.length > 0 ? list : 'none';
	}
	return 'comms';
}

function validateScopePatch(
	raw: unknown,
	kind: 'thinking' | 'voice'
): 'all' | 'none' | 'comms' | string[] {
	if (typeof raw === 'string') {
		const norm = raw.trim().toLowerCase();
		if (norm === 'all' || norm === 'none') return norm;
		if (kind === 'voice' && norm === 'comms') return 'comms';
		throw new Error(
			`Invalid userStyle.scope.${kind} '${raw}': expected ${kind === 'voice' ? "'comms', 'all', 'none'" : "'all', 'none'"}, or array of valid persona IDs`
		);
	}
	if (Array.isArray(raw)) {
		if (raw.length > MAX_SCOPE_PERSONA_LIST) {
			throw new Error(
				`Invalid userStyle.scope.${kind}: at most ${MAX_SCOPE_PERSONA_LIST} persona IDs allowed`
			);
		}
		const out: string[] = [];
		const seen = new Set<string>();
		for (const item of raw) {
			if (typeof item !== 'string') {
				throw new Error(`Invalid userStyle.scope.${kind}: every persona ID must be a string`);
			}
			const norm = item.trim().toLowerCase();
			if (!isValidCrewPersonaId(norm)) {
				throw new Error(`Invalid persona ID '${item}' in userStyle.scope.${kind}`);
			}
			if (!seen.has(norm)) {
				seen.add(norm);
				out.push(norm);
			}
		}
		return out;
	}
	throw new Error(
		`Invalid userStyle.scope.${kind}: expected ${kind === 'voice' ? "'comms', 'all', 'none'" : "'all', 'none'"}, or array of valid persona IDs`
	);
}

// ---------------------------------------------------------------------------
// Normalizers (On-Disk -> Typed DTO)
// ---------------------------------------------------------------------------

function normalizeTurnCapStored(raw: unknown): CrewFlashMobTurnCapConfig {
	const defaults = createDefaultTurnCapConfig();
	if (!isPlainObject(raw)) return defaults;
	const b = CREW_FLASHMOB_TURN_CAP_BOUNDS;
	return {
		schemaVersion: 1,
		default_quit: typeof raw.default_quit === 'boolean' ? raw.default_quit : defaults.default_quit,
		promptTimeoutSeconds:
			typeof raw.promptTimeoutSeconds === 'number' &&
			Number.isInteger(raw.promptTimeoutSeconds) &&
			raw.promptTimeoutSeconds >= b.minPromptTimeoutSeconds &&
			raw.promptTimeoutSeconds <= b.maxPromptTimeoutSeconds
				? raw.promptTimeoutSeconds
				: defaults.promptTimeoutSeconds,
		raiseStepTurns:
			typeof raw.raiseStepTurns === 'number' &&
			Number.isInteger(raw.raiseStepTurns) &&
			raw.raiseStepTurns >= b.minRaiseStepTurns &&
			raw.raiseStepTurns <= b.maxRaiseStepTurns
				? raw.raiseStepTurns
				: defaults.raiseStepTurns,
		maxCapTurns:
			typeof raw.maxCapTurns === 'number' &&
			Number.isInteger(raw.maxCapTurns) &&
			raw.maxCapTurns >= b.minMaxCapTurns &&
			raw.maxCapTurns <= b.maxMaxCapTurns
				? raw.maxCapTurns
				: defaults.maxCapTurns,
	};
}

function applyTurnCapEnvOverrides(
	base: CrewFlashMobTurnCapConfig,
	env: NodeJS.ProcessEnv = process.env
): CrewFlashMobTurnCapConfig {
	const out: CrewFlashMobTurnCapConfig = { ...base };
	const b = CREW_FLASHMOB_TURN_CAP_BOUNDS;

	const envQuit = parseEnvBoolStrict(env.CREW_TURN_CAP_DEFAULT_QUIT);
	if (envQuit !== null) {
		out.default_quit = envQuit;
	}
	const envTimeout = parseEnvBoundedInt(
		env.CREW_TURN_CAP_TIMEOUT_SEC,
		b.minPromptTimeoutSeconds,
		b.maxPromptTimeoutSeconds
	);
	if (envTimeout !== null) {
		out.promptTimeoutSeconds = envTimeout;
	}
	const envRaise = parseEnvBoundedInt(
		env.CREW_TURN_CAP_RAISE_STEP,
		b.minRaiseStepTurns,
		b.maxRaiseStepTurns
	);
	if (envRaise !== null) {
		out.raiseStepTurns = envRaise;
	}
	return out;
}

function normalizeAutoUpdateStored(raw: unknown): CrewFlashMobAutoUpdateConfig {
	const defaults = createDefaultAutoUpdateConfig();
	if (!isPlainObject(raw)) return defaults;
	const b = CREW_FLASHMOB_AUTO_UPDATE_BOUNDS;
	return {
		schemaVersion: 1,
		enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
		updatePersonas:
			typeof raw.updatePersonas === 'boolean' ? raw.updatePersonas : defaults.updatePersonas,
		intervalHours:
			typeof raw.intervalHours === 'number' &&
			Number.isInteger(raw.intervalHours) &&
			raw.intervalHours >= b.minIntervalHours &&
			raw.intervalHours <= b.maxIntervalHours
				? raw.intervalHours
				: defaults.intervalHours,
		installedVersion: cleanOptionalStatusString(raw.installedVersion, 64),
		latestVersion: cleanOptionalStatusString(raw.latestVersion, 64),
		lastCheckedAt: cleanOptionalStatusString(raw.lastCheckedAt, 64),
		lastCheckStatus: cleanOptionalStatusString(raw.lastCheckStatus, 64),
	};
}

function normalizeUserStyleStored(raw: unknown, fileExists: boolean): CrewFlashMobUserStyleConfig {
	const defaults = createDefaultUserStyleConfig(fileExists);
	if (!isPlainObject(raw)) return defaults;

	const rawScope = isPlainObject(raw.scope) ? raw.scope : {};
	const rawThinking = isPlainObject(raw.thinkingStyle) ? raw.thinkingStyle : {};
	const rawVoice = isPlainObject(raw.writingVoice) ? raw.writingVoice : {};
	const b = CREW_FLASHMOB_USER_STYLE_BOUNDS;

	const rawDepth =
		typeof rawThinking.depth === 'string' ? rawThinking.depth.trim().toLowerCase() : '';
	const depth: CrewFlashMobUserStyleConfig['thinkingStyle']['depth'] = (
		CREW_USER_STYLE_DEPTHS as readonly string[]
	).includes(rawDepth)
		? (rawDepth as CrewFlashMobUserStyleConfig['thinkingStyle']['depth'])
		: defaults.thinkingStyle.depth;

	const rawSkepticism =
		typeof rawThinking.skepticism === 'string' ? rawThinking.skepticism.trim().toLowerCase() : '';
	const skepticism: CrewFlashMobUserStyleConfig['thinkingStyle']['skepticism'] = (
		CREW_USER_STYLE_SKEPTICISM_LEVELS as readonly string[]
	).includes(rawSkepticism)
		? (rawSkepticism as CrewFlashMobUserStyleConfig['thinkingStyle']['skepticism'])
		: defaults.thinkingStyle.skepticism;

	return {
		schemaVersion: 1,
		enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
		scope: {
			thinking: normalizeThinkingScopeRead(rawScope.thinking),
			voice: normalizeVoiceScopeRead(rawScope.voice),
		},
		maxDirectiveBytes:
			typeof raw.maxDirectiveBytes === 'number' &&
			Number.isInteger(raw.maxDirectiveBytes) &&
			raw.maxDirectiveBytes >= b.minDirectiveBytes &&
			raw.maxDirectiveBytes <= b.maxDirectiveBytes
				? raw.maxDirectiveBytes
				: defaults.maxDirectiveBytes,
		thinkingStyle: {
			depth,
			skepticism,
			heuristics: sanitizeStringArrayForRead(
				rawThinking.heuristics,
				b.maxListItems,
				MAX_LIST_ITEM_CHARS
			),
		},
		writingVoice: {
			tone:
				typeof rawVoice.tone === 'string'
					? sanitizeUntrustedText(rawVoice.tone, {
							preserveNewlines: false,
							maxChars: b.maxToneChars,
						}).trim()
					: defaults.writingVoice.tone,
			useContractions:
				typeof rawVoice.useContractions === 'boolean'
					? rawVoice.useContractions
					: defaults.writingVoice.useContractions,
			useBullets:
				typeof rawVoice.useBullets === 'boolean'
					? rawVoice.useBullets
					: defaults.writingVoice.useBullets,
			useEmoji:
				typeof rawVoice.useEmoji === 'boolean' ? rawVoice.useEmoji : defaults.writingVoice.useEmoji,
			useExclamation:
				typeof rawVoice.useExclamation === 'boolean'
					? rawVoice.useExclamation
					: defaults.writingVoice.useExclamation,
			avoid: sanitizeStringArrayForRead(rawVoice.avoid, b.maxListItems, MAX_LIST_ITEM_CHARS),
		},
	};
}

// ---------------------------------------------------------------------------
// Strict Patch Validation (Fail-Closed Before Any Disk Write)
// ---------------------------------------------------------------------------

interface ValidatedFlashMobConfigPatch {
	turnCap?: Partial<Omit<CrewFlashMobTurnCapConfig, 'schemaVersion'>>;
	autoUpdate?: Partial<
		Pick<CrewFlashMobAutoUpdateConfig, 'enabled' | 'updatePersonas' | 'intervalHours'>
	>;
	userStyle?: {
		enabled?: boolean;
		scope?: Partial<CrewFlashMobUserStyleConfig['scope']>;
		maxDirectiveBytes?: number;
		thinkingStyle?: Partial<CrewFlashMobUserStyleConfig['thinkingStyle']>;
		writingVoice?: Partial<CrewFlashMobUserStyleConfig['writingVoice']>;
	};
}

export function validateFlashMobRuntimeConfigPatch(patch: unknown): ValidatedFlashMobConfigPatch {
	if (!isPlainObject(patch)) {
		throw new Error('FlashMob config patch must be a plain JSON object');
	}
	assertNoProtoPollutionDeep(patch);
	assertAllowedKeys(patch, ALLOWED_PATCH_TOP_KEYS, 'FlashMob config patch');

	const out: ValidatedFlashMobConfigPatch = {};

	if (patch.turnCap !== undefined) {
		if (!isPlainObject(patch.turnCap)) {
			throw new Error('Invalid turnCap patch: expected plain object');
		}
		assertAllowedKeys(patch.turnCap, ALLOWED_TURN_CAP_PATCH_KEYS, 'turnCap');
		const tc: Partial<Omit<CrewFlashMobTurnCapConfig, 'schemaVersion'>> = {};
		const b = CREW_FLASHMOB_TURN_CAP_BOUNDS;

		if (patch.turnCap.default_quit !== undefined) {
			if (typeof patch.turnCap.default_quit !== 'boolean') {
				throw new Error('Invalid turnCap.default_quit: expected boolean');
			}
			tc.default_quit = patch.turnCap.default_quit;
		}
		if (patch.turnCap.promptTimeoutSeconds !== undefined) {
			const n = patch.turnCap.promptTimeoutSeconds;
			if (
				typeof n !== 'number' ||
				!Number.isInteger(n) ||
				n < b.minPromptTimeoutSeconds ||
				n > b.maxPromptTimeoutSeconds
			) {
				throw new Error(
					`Invalid turnCap.promptTimeoutSeconds '${String(n)}': expected integer between ${b.minPromptTimeoutSeconds} and ${b.maxPromptTimeoutSeconds}`
				);
			}
			tc.promptTimeoutSeconds = n;
		}
		if (patch.turnCap.raiseStepTurns !== undefined) {
			const n = patch.turnCap.raiseStepTurns;
			if (
				typeof n !== 'number' ||
				!Number.isInteger(n) ||
				n < b.minRaiseStepTurns ||
				n > b.maxRaiseStepTurns
			) {
				throw new Error(
					`Invalid turnCap.raiseStepTurns '${String(n)}': expected integer between ${b.minRaiseStepTurns} and ${b.maxRaiseStepTurns}`
				);
			}
			tc.raiseStepTurns = n;
		}
		if (patch.turnCap.maxCapTurns !== undefined) {
			const n = patch.turnCap.maxCapTurns;
			if (
				typeof n !== 'number' ||
				!Number.isInteger(n) ||
				n < b.minMaxCapTurns ||
				n > b.maxMaxCapTurns
			) {
				throw new Error(
					`Invalid turnCap.maxCapTurns '${String(n)}': expected integer between ${b.minMaxCapTurns} and ${b.maxMaxCapTurns}`
				);
			}
			tc.maxCapTurns = n;
		}
		if (Object.keys(tc).length > 0) {
			out.turnCap = tc;
		}
	}

	if (patch.autoUpdate !== undefined) {
		if (!isPlainObject(patch.autoUpdate)) {
			throw new Error('Invalid autoUpdate patch: expected plain object');
		}
		assertAllowedKeys(patch.autoUpdate, ALLOWED_AUTO_UPDATE_PATCH_KEYS, 'autoUpdate');
		const au: Partial<
			Pick<CrewFlashMobAutoUpdateConfig, 'enabled' | 'updatePersonas' | 'intervalHours'>
		> = {};
		const b = CREW_FLASHMOB_AUTO_UPDATE_BOUNDS;

		if (patch.autoUpdate.enabled !== undefined) {
			if (typeof patch.autoUpdate.enabled !== 'boolean') {
				throw new Error('Invalid autoUpdate.enabled: expected boolean');
			}
			au.enabled = patch.autoUpdate.enabled;
		}
		if (patch.autoUpdate.updatePersonas !== undefined) {
			if (typeof patch.autoUpdate.updatePersonas !== 'boolean') {
				throw new Error('Invalid autoUpdate.updatePersonas: expected boolean');
			}
			au.updatePersonas = patch.autoUpdate.updatePersonas;
		}
		if (patch.autoUpdate.intervalHours !== undefined) {
			const n = patch.autoUpdate.intervalHours;
			if (
				typeof n !== 'number' ||
				!Number.isInteger(n) ||
				n < b.minIntervalHours ||
				n > b.maxIntervalHours
			) {
				throw new Error(
					`Invalid autoUpdate.intervalHours '${String(n)}': expected integer between ${b.minIntervalHours} and ${b.maxIntervalHours}`
				);
			}
			au.intervalHours = n;
		}
		if (Object.keys(au).length > 0) {
			out.autoUpdate = au;
		}
	}

	if (patch.userStyle !== undefined) {
		if (!isPlainObject(patch.userStyle)) {
			throw new Error('Invalid userStyle patch: expected plain object');
		}
		assertAllowedKeys(patch.userStyle, ALLOWED_USER_STYLE_PATCH_KEYS, 'userStyle');
		const us: NonNullable<ValidatedFlashMobConfigPatch['userStyle']> = {};
		const b = CREW_FLASHMOB_USER_STYLE_BOUNDS;

		if (patch.userStyle.enabled !== undefined) {
			if (typeof patch.userStyle.enabled !== 'boolean') {
				throw new Error('Invalid userStyle.enabled: expected boolean');
			}
			us.enabled = patch.userStyle.enabled;
		}
		if (patch.userStyle.maxDirectiveBytes !== undefined) {
			const n = patch.userStyle.maxDirectiveBytes;
			if (
				typeof n !== 'number' ||
				!Number.isInteger(n) ||
				n < b.minDirectiveBytes ||
				n > b.maxDirectiveBytes
			) {
				throw new Error(
					`Invalid userStyle.maxDirectiveBytes '${String(n)}': expected integer between ${b.minDirectiveBytes} and ${b.maxDirectiveBytes}`
				);
			}
			us.maxDirectiveBytes = n;
		}
		if (patch.userStyle.scope !== undefined) {
			if (!isPlainObject(patch.userStyle.scope)) {
				throw new Error('Invalid userStyle.scope: expected plain object');
			}
			assertAllowedKeys(patch.userStyle.scope, ALLOWED_USER_STYLE_SCOPE_KEYS, 'userStyle.scope');
			const sc: Partial<CrewFlashMobUserStyleConfig['scope']> = {};
			if (patch.userStyle.scope.thinking !== undefined) {
				sc.thinking = validateScopePatch(
					patch.userStyle.scope.thinking,
					'thinking'
				) as CrewFlashMobUserStyleConfig['scope']['thinking'];
			}
			if (patch.userStyle.scope.voice !== undefined) {
				sc.voice = validateScopePatch(
					patch.userStyle.scope.voice,
					'voice'
				) as CrewFlashMobUserStyleConfig['scope']['voice'];
			}
			if (Object.keys(sc).length > 0) {
				us.scope = sc;
			}
		}
		if (patch.userStyle.thinkingStyle !== undefined) {
			if (!isPlainObject(patch.userStyle.thinkingStyle)) {
				throw new Error('Invalid userStyle.thinkingStyle: expected plain object');
			}
			assertAllowedKeys(
				patch.userStyle.thinkingStyle,
				ALLOWED_USER_STYLE_THINKING_KEYS,
				'userStyle.thinkingStyle'
			);
			const ts: Partial<CrewFlashMobUserStyleConfig['thinkingStyle']> = {};
			if (patch.userStyle.thinkingStyle.depth !== undefined) {
				if (typeof patch.userStyle.thinkingStyle.depth !== 'string') {
					throw new Error('Invalid userStyle.thinkingStyle.depth: expected string');
				}
				const d = patch.userStyle.thinkingStyle.depth.trim().toLowerCase();
				if (!(CREW_USER_STYLE_DEPTHS as readonly string[]).includes(d)) {
					throw new Error(
						`Invalid userStyle.thinkingStyle.depth '${patch.userStyle.thinkingStyle.depth}': expected ${CREW_USER_STYLE_DEPTHS.join(', ')}`
					);
				}
				ts.depth = d as CrewFlashMobUserStyleConfig['thinkingStyle']['depth'];
			}
			if (patch.userStyle.thinkingStyle.skepticism !== undefined) {
				if (typeof patch.userStyle.thinkingStyle.skepticism !== 'string') {
					throw new Error('Invalid userStyle.thinkingStyle.skepticism: expected string');
				}
				const s = patch.userStyle.thinkingStyle.skepticism.trim().toLowerCase();
				if (!(CREW_USER_STYLE_SKEPTICISM_LEVELS as readonly string[]).includes(s)) {
					throw new Error(
						`Invalid userStyle.thinkingStyle.skepticism '${patch.userStyle.thinkingStyle.skepticism}': expected ${CREW_USER_STYLE_SKEPTICISM_LEVELS.join(', ')}`
					);
				}
				ts.skepticism = s as CrewFlashMobUserStyleConfig['thinkingStyle']['skepticism'];
			}
			if (patch.userStyle.thinkingStyle.heuristics !== undefined) {
				ts.heuristics = validateStringArrayPatch(
					patch.userStyle.thinkingStyle.heuristics,
					'userStyle.thinkingStyle.heuristics'
				);
			}
			if (Object.keys(ts).length > 0) {
				us.thinkingStyle = ts;
			}
		}
		if (patch.userStyle.writingVoice !== undefined) {
			if (!isPlainObject(patch.userStyle.writingVoice)) {
				throw new Error('Invalid userStyle.writingVoice: expected plain object');
			}
			assertAllowedKeys(
				patch.userStyle.writingVoice,
				ALLOWED_USER_STYLE_VOICE_KEYS,
				'userStyle.writingVoice'
			);
			const wv: Partial<CrewFlashMobUserStyleConfig['writingVoice']> = {};
			if (patch.userStyle.writingVoice.tone !== undefined) {
				if (typeof patch.userStyle.writingVoice.tone !== 'string') {
					throw new Error('Invalid userStyle.writingVoice.tone: expected string');
				}
				const cleanTone = sanitizeUntrustedText(patch.userStyle.writingVoice.tone, {
					preserveNewlines: false,
				}).trim();
				if (cleanTone.length > b.maxToneChars) {
					throw new Error(
						`Invalid userStyle.writingVoice.tone: exceeds ${b.maxToneChars} characters`
					);
				}
				wv.tone = cleanTone;
			}
			if (patch.userStyle.writingVoice.useContractions !== undefined) {
				if (typeof patch.userStyle.writingVoice.useContractions !== 'boolean') {
					throw new Error('Invalid userStyle.writingVoice.useContractions: expected boolean');
				}
				wv.useContractions = patch.userStyle.writingVoice.useContractions;
			}
			if (patch.userStyle.writingVoice.useBullets !== undefined) {
				if (typeof patch.userStyle.writingVoice.useBullets !== 'boolean') {
					throw new Error('Invalid userStyle.writingVoice.useBullets: expected boolean');
				}
				wv.useBullets = patch.userStyle.writingVoice.useBullets;
			}
			if (patch.userStyle.writingVoice.useEmoji !== undefined) {
				if (typeof patch.userStyle.writingVoice.useEmoji !== 'boolean') {
					throw new Error('Invalid userStyle.writingVoice.useEmoji: expected boolean');
				}
				wv.useEmoji = patch.userStyle.writingVoice.useEmoji;
			}
			if (patch.userStyle.writingVoice.useExclamation !== undefined) {
				if (typeof patch.userStyle.writingVoice.useExclamation !== 'boolean') {
					throw new Error('Invalid userStyle.writingVoice.useExclamation: expected boolean');
				}
				wv.useExclamation = patch.userStyle.writingVoice.useExclamation;
			}
			if (patch.userStyle.writingVoice.avoid !== undefined) {
				wv.avoid = validateStringArrayPatch(
					patch.userStyle.writingVoice.avoid,
					'userStyle.writingVoice.avoid'
				);
			}
			if (Object.keys(wv).length > 0) {
				us.writingVoice = wv;
			}
		}
		if (Object.keys(us).length > 0) {
			out.userStyle = us;
		}
	}

	return out;
}

// ---------------------------------------------------------------------------
// Symlink-Safe Bounded File I/O & Cross-Process Atomic Lock
// ---------------------------------------------------------------------------

interface BoundedConfigJsonReadResult {
	status: 'ok' | 'missing' | 'unsafe_path' | 'error';
	data: Record<string, unknown> | null;
	errorDetail?: string;
}

function readBoundedConfigJson(configDir: string, filename: string): BoundedConfigJsonReadResult {
	const filePath = path.join(configDir, filename);
	const readRes = readBoundedFileSync(filePath, {
		allowedRoot: configDir,
		maxBytes: CREW_FLASHMOB_CONFIG_MAX_BYTES,
	});
	if (!readRes.ok) {
		if (readRes.reason === 'missing') {
			return { status: 'missing', data: null };
		}
		return {
			status:
				readRes.reason === 'symlink' ||
				readRes.reason === 'outside_root' ||
				readRes.reason === 'not_regular_file'
					? 'unsafe_path'
					: 'error',
			data: null,
			errorDetail: `${filename}: ${readRes.detail}`,
		};
	}
	if (readRes.truncated) {
		return {
			status: 'error',
			data: null,
			errorDetail: `${filename} exceeds ${CREW_FLASHMOB_CONFIG_MAX_BYTES} byte limit`,
		};
	}
	try {
		const parsed = parseSafeJson<unknown>(readRes.content);
		if (!isPlainObject(parsed)) {
			return {
				status: 'error',
				data: null,
				errorDetail: `${filename}: expected top-level JSON object`,
			};
		}
		return { status: 'ok', data: parsed };
	} catch (err) {
		return {
			status: 'error',
			data: null,
			errorDetail: `Failed to parse ${filename}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

function assertSafeConfigDirForRead(configDir: string): {
	status: 'ok' | 'missing' | 'unsafe';
	resolvedDir: string;
	detail?: string;
} {
	if (!configDir || configDir.includes('\0')) {
		return { status: 'unsafe', resolvedDir: '', detail: 'Invalid Crew config directory' };
	}
	const resolvedDir = path.resolve(configDir);
	try {
		const st = fs.lstatSync(resolvedDir);
		if (st.isSymbolicLink()) {
			return {
				status: 'unsafe',
				resolvedDir,
				detail: 'Refusing to read symlinked Crew config directory',
			};
		}
		if (!st.isDirectory()) {
			return {
				status: 'unsafe',
				resolvedDir,
				detail: 'Crew config path is not a directory',
			};
		}
		return { status: 'ok', resolvedDir };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === 'ENOENT') {
			return { status: 'missing', resolvedDir };
		}
		return {
			status: 'unsafe',
			resolvedDir,
			detail: `Unable to inspect Crew config directory: ${code ?? 'error'}`,
		};
	}
}

function assertSafeConfigDirForWrite(configDir: string): string {
	if (!configDir || configDir.includes('\0')) {
		throw new Error('Invalid Crew config directory');
	}
	const resolvedDir = path.resolve(configDir);
	let dirStat: fs.Stats | null = null;
	try {
		dirStat = fs.lstatSync(resolvedDir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') {
			throw new Error(`Unable to inspect Crew config directory: ${code ?? 'error'}`);
		}
	}

	if (dirStat) {
		if (dirStat.isSymbolicLink()) {
			throw new Error('Refusing to write inside symlinked Crew config directory');
		}
		if (!dirStat.isDirectory()) {
			throw new Error('Crew config path is not a directory');
		}
	} else {
		const parentDir = path.dirname(resolvedDir);
		try {
			const parentStat = fs.lstatSync(parentDir);
			if (parentStat.isSymbolicLink()) {
				throw new Error('Refusing to create Crew config directory under symlinked parent');
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'ENOENT') throw err;
		}
		fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
	}

	return fs.realpathSync(resolvedDir);
}

function assertSafeTargetFile(realDir: string, filename: string): string {
	const candidate = path.join(realDir, filename);
	const contained = assertPathContainedInRoot(candidate, realDir, { allowMissing: true });
	if (!contained.ok) {
		throw new Error(`Unsafe ${filename} target: ${contained.detail}`);
	}
	try {
		const st = fs.lstatSync(contained.realPath);
		if (st.isSymbolicLink()) {
			throw new Error(`Refusing to overwrite symlinked ${filename}`);
		}
		if (!st.isFile()) {
			throw new Error(`Refusing to overwrite non-regular ${filename}`);
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') throw err;
	}
	return contained.realPath;
}

function serializeBoundedConfigJson(value: unknown, filename: string): string {
	const pretty = `${JSON.stringify(value, null, 2)}\n`;
	if (Buffer.byteLength(pretty, 'utf8') <= CREW_FLASHMOB_CONFIG_MAX_BYTES) {
		return pretty;
	}
	const compact = `${JSON.stringify(value)}\n`;
	if (Buffer.byteLength(compact, 'utf8') <= CREW_FLASHMOB_CONFIG_MAX_BYTES) {
		return compact;
	}
	throw new Error(
		`Serialized ${filename} exceeds maximum allowed size (${CREW_FLASHMOB_CONFIG_MAX_BYTES} bytes)`
	);
}

function stageJsonTempNoFollow(realDir: string, filename: string, buf: Buffer): string {
	if (buf.length > CREW_FLASHMOB_CONFIG_MAX_BYTES) {
		throw new Error(
			`Serialized ${filename} exceeds maximum allowed size (${CREW_FLASHMOB_CONFIG_MAX_BYTES} bytes)`
		);
	}

	const tmpName = `.${filename}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const tmpPath = path.join(realDir, tmpName);
	const tmpContained = assertPathContainedInRoot(tmpPath, realDir, { allowMissing: true });
	if (!tmpContained.ok) {
		throw new Error(`Unsafe temp path for ${filename}: ${tmpContained.detail}`);
	}

	let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}

	let fd: number | null = null;
	try {
		fd = fs.openSync(tmpContained.realPath, flags, 0o600);
		const fstat = fs.fstatSync(fd);
		if (!fstat.isFile()) {
			throw new Error(`Temp file descriptor for ${filename} is not a regular file`);
		}
		let written = 0;
		while (written < buf.length) {
			const n = fs.writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) break;
			written += n;
		}
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		return tmpContained.realPath;
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
		try {
			fs.unlinkSync(tmpContained.realPath);
		} catch {
			// Best-effort cleanup
		}
		throw err;
	}
}

function assertTargetStillSafePriorToRename(targetPath: string, filename: string): void {
	try {
		const targetStat = fs.lstatSync(targetPath);
		if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
			throw new Error(`Target ${filename} became unsafe prior to rename`);
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') throw err;
	}
}

function writeBufferAtomicNoFollow(
	realDir: string,
	targetPath: string,
	filename: string,
	buf: Buffer
): void {
	const tmpPath = stageJsonTempNoFollow(realDir, filename, buf);
	try {
		assertTargetStillSafePriorToRename(targetPath, filename);
		fs.renameSync(tmpPath, targetPath);
		if (process.platform !== 'win32') {
			try {
				fs.chmodSync(targetPath, 0o600);
			} catch {
				// Best-effort permission hardening
			}
		}
	} catch (err) {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Best-effort cleanup
		}
		throw err;
	}
}

function readExistingBytesForRollback(targetPath: string, filename: string): Buffer | null {
	try {
		const stat = fs.lstatSync(targetPath);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			throw new Error(`Refused non-regular file for ${filename}`);
		}
		if (stat.size > CREW_FLASHMOB_CONFIG_MAX_BYTES) {
			throw new Error(
				`${filename} exceeds maximum allowed size (${CREW_FLASHMOB_CONFIG_MAX_BYTES} bytes)`
			);
		}
		return fs.readFileSync(targetPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === 'ENOENT') {
			return null;
		}
		throw err;
	}
}

function sleepSyncBounded(ms: number): void {
	const clamped = Math.max(1, Math.min(200, Math.floor(ms)));
	try {
		Atomics.wait(lockSleepBuffer, 0, 0, clamped);
	} catch {
		const deadline = Date.now() + clamped;
		while (Date.now() < deadline) {
			// Fallback spin only if Atomics.wait is unavailable
		}
	}
}

function isDefinitelyDeadPid(pid: unknown): boolean {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return code === 'ESRCH';
	}
}

function readLockTokenSafe(lockPath: string): { pid?: number; token?: string } | null {
	try {
		const stat = fs.lstatSync(lockPath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null;
		const raw = fs.readFileSync(lockPath, 'utf8');
		const parsed = JSON.parse(raw) as unknown;
		if (!isPlainObject(parsed)) return null;
		return parsed as { pid?: number; token?: string };
	} catch {
		return null;
	}
}

function isConfigLockMetadataStale(
	meta: { pid?: number; token?: string } | null,
	ageMs: number
): boolean {
	if (meta !== null && typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0) {
		// Never reclaim a lock solely due to age while its recorded owner PID is still alive.
		return isDefinitelyDeadPid(meta.pid);
	}
	// Corrupt or unparseable lock metadata is only eligible for reclamation after stale grace.
	return ageMs >= CONFIG_STALE_LOCK_MS;
}

function tryReclaimStaleConfigLock(params: {
	lockPath: string;
	reclaimLockPath: string;
	flags: number;
	observedIno: number;
	observedMtimeMs: number;
	observedToken: string | undefined;
}): boolean {
	const reclaimToken = crypto.randomBytes(12).toString('hex');
	let reclaimFd: number | null = null;
	try {
		reclaimFd = fs.openSync(params.reclaimLockPath, params.flags, 0o600);
		const fstat = fs.fstatSync(reclaimFd);
		if (!fstat.isFile()) {
			throw new Error('Unsafe non-regular FlashMob config reclaim lock descriptor');
		}
		const payload = JSON.stringify({
			pid: process.pid,
			token: reclaimToken,
			acquiredAtMs: Date.now(),
		});
		fs.writeSync(reclaimFd, payload, 0, 'utf8');
		fs.closeSync(reclaimFd);
		reclaimFd = null;
	} catch (err) {
		if (reclaimFd !== null) {
			try {
				fs.closeSync(reclaimFd);
			} catch {
				// Ignore close error
			}
			try {
				fs.unlinkSync(params.reclaimLockPath);
			} catch {
				// Best-effort cleanup of lock created by this attempt
			}
		}
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'EEXIST') {
			throw err;
		}
		try {
			const reclaimStat = fs.lstatSync(params.reclaimLockPath);
			if (reclaimStat.isSymbolicLink() || !reclaimStat.isFile()) {
				throw new Error('Unsafe non-regular FlashMob config reclaim lock file');
			}
			const reclaimAgeMs = Date.now() - reclaimStat.mtimeMs;
			const reclaimMeta =
				reclaimAgeMs >= CONFIG_DEAD_PID_MIN_AGE_MS
					? readLockTokenSafe(params.reclaimLockPath)
					: null;
			const reclaimIsStale =
				reclaimAgeMs >= CONFIG_DEAD_PID_MIN_AGE_MS &&
				isConfigLockMetadataStale(reclaimMeta, reclaimAgeMs);
			if (reclaimIsStale) {
				try {
					fs.unlinkSync(params.reclaimLockPath);
				} catch (unlinkErr) {
					const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
					if (unlinkCode !== 'ENOENT') {
						throw unlinkErr;
					}
				}
			}
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode !== 'ENOENT') {
				throw statErr;
			}
		}
		return false;
	}

	try {
		let currentStat: fs.Stats;
		try {
			currentStat = fs.lstatSync(params.lockPath);
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode === 'ENOENT') {
				return false;
			}
			throw statErr;
		}
		if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
			throw new Error('Unsafe non-regular FlashMob config lock file');
		}
		const currentMeta = readLockTokenSafe(params.lockPath);
		const currentAgeMs = Date.now() - currentStat.mtimeMs;
		const stillStale = isConfigLockMetadataStale(currentMeta, currentAgeMs);
		const sameIno =
			params.observedIno !== 0 && currentStat.ino !== 0
				? currentStat.ino === params.observedIno
				: true;
		const sameMtime = currentStat.mtimeMs === params.observedMtimeMs;
		const sameToken = currentMeta?.token === params.observedToken;
		if (!stillStale || !sameIno || !sameMtime || !sameToken) {
			return false;
		}
		try {
			fs.unlinkSync(params.lockPath);
			return true;
		} catch (unlinkErr) {
			const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
			if (unlinkCode === 'ENOENT') {
				return false;
			}
			throw unlinkErr;
		}
	} finally {
		try {
			const meta = readLockTokenSafe(params.reclaimLockPath);
			if (meta && meta.token === reclaimToken) {
				fs.unlinkSync(params.reclaimLockPath);
			}
		} catch {
			// Best-effort reclaim lock cleanup
		}
	}
}

function withFlashMobConfigLock<T>(realDir: string, fn: () => T): T {
	const lockCandidate = path.join(realDir, CONFIG_LOCK_FILENAME);
	const lockContained = assertPathContainedInRoot(lockCandidate, realDir, { allowMissing: true });
	if (!lockContained.ok) {
		throw new Error(`Unsafe FlashMob config lock path: ${lockContained.detail}`);
	}
	const reclaimCandidate = path.join(realDir, CONFIG_RECLAIM_LOCK_FILENAME);
	const reclaimContained = assertPathContainedInRoot(reclaimCandidate, realDir, {
		allowMissing: true,
	});
	if (!reclaimContained.ok) {
		throw new Error(`Unsafe FlashMob config reclaim lock path: ${reclaimContained.detail}`);
	}
	const lockPath = lockContained.realPath;
	const reclaimLockPath = reclaimContained.realPath;
	const token = crypto.randomBytes(12).toString('hex');

	let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}

	const deadline = Date.now() + CONFIG_LOCK_TIMEOUT_MS;
	let backoffMs = 5;
	let reclaimAttempts = 0;
	let acquired = false;

	while (!acquired) {
		let fd: number | null = null;
		try {
			fd = fs.openSync(lockPath, flags, 0o600);
			const fstat = fs.fstatSync(fd);
			if (!fstat.isFile()) {
				throw new Error('FlashMob config lock descriptor is not a regular file');
			}
			const payload = JSON.stringify({
				pid: process.pid,
				token,
				acquiredAtMs: Date.now(),
			});
			fs.writeSync(fd, payload, 0, 'utf8');
			fs.closeSync(fd);
			fd = null;
			acquired = true;
		} catch (err) {
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error
				}
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Best-effort cleanup of lock created by this attempt
				}
			}
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'EEXIST') throw err;

			let reclaimedStale = false;
			try {
				const existingStat = fs.lstatSync(lockPath);
				if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
					throw new Error('Unsafe non-regular FlashMob config lock file');
				}
				const ageMs = Date.now() - existingStat.mtimeMs;
				const meta = ageMs >= CONFIG_DEAD_PID_MIN_AGE_MS ? readLockTokenSafe(lockPath) : null;
				const isStale =
					ageMs >= CONFIG_DEAD_PID_MIN_AGE_MS && isConfigLockMetadataStale(meta, ageMs);
				if (isStale) {
					reclaimedStale = tryReclaimStaleConfigLock({
						lockPath,
						reclaimLockPath,
						flags,
						observedIno: existingStat.ino,
						observedMtimeMs: existingStat.mtimeMs,
						observedToken: meta?.token,
					});
					if (reclaimedStale) {
						reclaimAttempts += 1;
					}
				}
			} catch (statErr) {
				const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
				if (statCode !== 'ENOENT') {
					throw statErr;
				}
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				throw new Error('Timed out acquiring FlashMob config lock');
			}
			if (!reclaimedStale || reclaimAttempts > 1) {
				sleepSyncBounded(Math.min(backoffMs, remainingMs));
				backoffMs = Math.min(40, backoffMs * 2);
			}
		}
	}

	try {
		return fn();
	} finally {
		try {
			const meta = readLockTokenSafe(lockPath);
			if (meta && meta.token === token) {
				fs.unlinkSync(lockPath);
			}
		} catch {
			// Best-effort lock cleanup
		}
	}
}

// ---------------------------------------------------------------------------
// Public API: Read & Atomic Update
// ---------------------------------------------------------------------------

export interface FlashMobConfigStoreOptions {
	env?: NodeJS.ProcessEnv;
}

/**
 * Bounded, symlink-safe read of `$CREW_CONFIG_DIR/{turn-cap,auto-update,user-style}.json`.
 */
export function readFlashMobRuntimeConfig(
	configDir: string,
	options: FlashMobConfigStoreOptions = {}
): CrewFlashMobRuntimeConfig {
	const env = options.env ?? process.env;
	const enclaveBlockedAutoUpdate = isEnclaveBlockedAutoUpdate(env);
	const warnings: string[] = [];

	const dirCheck = assertSafeConfigDirForRead(configDir);
	if (dirCheck.status !== 'ok') {
		if (dirCheck.status === 'unsafe' && dirCheck.detail) {
			warnings.push(dirCheck.detail);
		}
		return {
			configDir: dirCheck.resolvedDir || configDir,
			turnCap: applyTurnCapEnvOverrides(createDefaultTurnCapConfig(), env),
			autoUpdate: createDefaultAutoUpdateConfig(),
			userStyle: createDefaultUserStyleConfig(false),
			enclaveBlockedAutoUpdate,
			warnings,
		};
	}

	const tcRes = readBoundedConfigJson(dirCheck.resolvedDir, TURN_CAP_FILENAME);
	if (tcRes.status === 'unsafe_path' || tcRes.status === 'error') {
		if (tcRes.errorDetail) warnings.push(tcRes.errorDetail);
	}
	const turnCap = applyTurnCapEnvOverrides(normalizeTurnCapStored(tcRes.data), env);

	const auRes = readBoundedConfigJson(dirCheck.resolvedDir, AUTO_UPDATE_FILENAME);
	if (auRes.status === 'unsafe_path' || auRes.status === 'error') {
		if (auRes.errorDetail) warnings.push(auRes.errorDetail);
	}
	const autoUpdate = normalizeAutoUpdateStored(auRes.data);

	const usRes = readBoundedConfigJson(dirCheck.resolvedDir, USER_STYLE_FILENAME);
	if (usRes.status === 'unsafe_path' || usRes.status === 'error') {
		if (usRes.errorDetail) warnings.push(usRes.errorDetail);
	}
	const userStyle = normalizeUserStyleStored(usRes.data, usRes.status === 'ok');

	return {
		configDir: dirCheck.resolvedDir,
		turnCap,
		autoUpdate,
		userStyle,
		enclaveBlockedAutoUpdate,
		warnings,
	};
}

/**
 * Validate and atomically write one or more CrewFlashMob runtime config files under `configDir`,
 * preserving read-only status fields in `auto-update.json` and learned metadata fields in
 * `user-style.json`.
 */
export function writeFlashMobRuntimeConfig(
	configDir: string,
	patch: CrewFlashMobRuntimeConfigPatch,
	options: FlashMobConfigStoreOptions = {}
): CrewFlashMobRuntimeConfig {
	const env = options.env ?? process.env;
	const validated = validateFlashMobRuntimeConfigPatch(patch);
	const hasAnySection =
		validated.turnCap !== undefined ||
		validated.autoUpdate !== undefined ||
		validated.userStyle !== undefined;

	if (!hasAnySection) {
		return readFlashMobRuntimeConfig(configDir, { env });
	}

	const realDir = assertSafeConfigDirForWrite(configDir);

	return withFlashMobConfigLock(realDir, () => {
		interface StagedConfigSection {
			filename: string;
			targetPath: string;
			tmpPath: string;
			priorBytes: Buffer | null;
		}
		const staged: StagedConfigSection[] = [];
		const cleanupStagedTemps = (entries: readonly StagedConfigSection[]): void => {
			for (const entry of entries) {
				try {
					fs.unlinkSync(entry.tmpPath);
				} catch {
					// Best-effort temp cleanup
				}
			}
		};

		try {
			// Phase 1: Validate, read, merge, and stage ALL requested sections before mutating any target.
			if (validated.turnCap !== undefined) {
				const targetPath = assertSafeTargetFile(realDir, TURN_CAP_FILENAME);
				const existing = readBoundedConfigJson(realDir, TURN_CAP_FILENAME);
				if (existing.status === 'unsafe_path' || existing.status === 'error') {
					throw new Error(existing.errorDetail ?? `Failed to read existing ${TURN_CAP_FILENAME}`);
				}
				const priorBytes =
					existing.status === 'ok'
						? readExistingBytesForRollback(targetPath, TURN_CAP_FILENAME)
						: null;
				const base = normalizeTurnCapStored(existing.data);
				const nextTurnCap: CrewFlashMobTurnCapConfig = {
					schemaVersion: 1,
					default_quit: validated.turnCap.default_quit ?? base.default_quit,
					promptTimeoutSeconds: validated.turnCap.promptTimeoutSeconds ?? base.promptTimeoutSeconds,
					raiseStepTurns: validated.turnCap.raiseStepTurns ?? base.raiseStepTurns,
					maxCapTurns: validated.turnCap.maxCapTurns ?? base.maxCapTurns,
				};
				const serialized = serializeBoundedConfigJson(nextTurnCap, TURN_CAP_FILENAME);
				const tmpPath = stageJsonTempNoFollow(
					realDir,
					TURN_CAP_FILENAME,
					Buffer.from(serialized, 'utf8')
				);
				staged.push({
					filename: TURN_CAP_FILENAME,
					targetPath,
					tmpPath,
					priorBytes,
				});
			}

			if (validated.autoUpdate !== undefined) {
				const targetPath = assertSafeTargetFile(realDir, AUTO_UPDATE_FILENAME);
				const existing = readBoundedConfigJson(realDir, AUTO_UPDATE_FILENAME);
				if (existing.status === 'unsafe_path' || existing.status === 'error') {
					throw new Error(
						existing.errorDetail ?? `Failed to read existing ${AUTO_UPDATE_FILENAME}`
					);
				}
				const priorBytes =
					existing.status === 'ok'
						? readExistingBytesForRollback(targetPath, AUTO_UPDATE_FILENAME)
						: null;
				const existingRaw = existing.data ?? {};
				const base = normalizeAutoUpdateStored(existingRaw);
				const nextDoc: Record<string, unknown> = {
					schemaVersion: 1,
					enabled: validated.autoUpdate.enabled ?? base.enabled,
					updatePersonas: validated.autoUpdate.updatePersonas ?? base.updatePersonas,
					intervalHours: validated.autoUpdate.intervalHours ?? base.intervalHours,
				};
				for (const statusKey of AUTO_UPDATE_PRESERVED_STATUS_KEYS) {
					if (Object.prototype.hasOwnProperty.call(existingRaw, statusKey)) {
						nextDoc[statusKey] = existingRaw[statusKey];
					}
				}
				const serialized = serializeBoundedConfigJson(nextDoc, AUTO_UPDATE_FILENAME);
				const tmpPath = stageJsonTempNoFollow(
					realDir,
					AUTO_UPDATE_FILENAME,
					Buffer.from(serialized, 'utf8')
				);
				staged.push({
					filename: AUTO_UPDATE_FILENAME,
					targetPath,
					tmpPath,
					priorBytes,
				});
			}

			if (validated.userStyle !== undefined) {
				const targetPath = assertSafeTargetFile(realDir, USER_STYLE_FILENAME);
				const existing = readBoundedConfigJson(realDir, USER_STYLE_FILENAME);
				if (existing.status === 'unsafe_path' || existing.status === 'error') {
					throw new Error(existing.errorDetail ?? `Failed to read existing ${USER_STYLE_FILENAME}`);
				}
				const priorBytes =
					existing.status === 'ok'
						? readExistingBytesForRollback(targetPath, USER_STYLE_FILENAME)
						: null;
				const existingRaw = existing.data ?? {};
				const existingVoiceRaw = isPlainObject(existingRaw.writingVoice)
					? existingRaw.writingVoice
					: {};
				const base = normalizeUserStyleStored(existingRaw, existing.status === 'ok');

				const nextVoice: Record<string, unknown> = {
					tone: validated.userStyle.writingVoice?.tone ?? base.writingVoice.tone,
					useContractions:
						validated.userStyle.writingVoice?.useContractions ?? base.writingVoice.useContractions,
					useBullets: validated.userStyle.writingVoice?.useBullets ?? base.writingVoice.useBullets,
					useEmoji: validated.userStyle.writingVoice?.useEmoji ?? base.writingVoice.useEmoji,
					useExclamation:
						validated.userStyle.writingVoice?.useExclamation ?? base.writingVoice.useExclamation,
					avoid: validated.userStyle.writingVoice?.avoid ?? base.writingVoice.avoid,
				};
				for (const voiceKey of USER_STYLE_PRESERVED_VOICE_KEYS) {
					if (Object.prototype.hasOwnProperty.call(existingVoiceRaw, voiceKey)) {
						nextVoice[voiceKey] = existingVoiceRaw[voiceKey];
					}
				}

				const nextDoc: Record<string, unknown> = {
					schemaVersion: 1,
					enabled: validated.userStyle.enabled ?? base.enabled,
					scope: {
						thinking: validated.userStyle.scope?.thinking ?? base.scope.thinking,
						voice: validated.userStyle.scope?.voice ?? base.scope.voice,
					},
					maxDirectiveBytes: validated.userStyle.maxDirectiveBytes ?? base.maxDirectiveBytes,
					thinkingStyle: {
						depth: validated.userStyle.thinkingStyle?.depth ?? base.thinkingStyle.depth,
						skepticism:
							validated.userStyle.thinkingStyle?.skepticism ?? base.thinkingStyle.skepticism,
						heuristics:
							validated.userStyle.thinkingStyle?.heuristics ?? base.thinkingStyle.heuristics,
					},
					writingVoice: nextVoice,
				};
				for (const topKey of USER_STYLE_PRESERVED_TOP_KEYS) {
					if (Object.prototype.hasOwnProperty.call(existingRaw, topKey)) {
						nextDoc[topKey] = existingRaw[topKey];
					}
				}
				const serialized = serializeBoundedConfigJson(nextDoc, USER_STYLE_FILENAME);
				const tmpPath = stageJsonTempNoFollow(
					realDir,
					USER_STYLE_FILENAME,
					Buffer.from(serialized, 'utf8')
				);
				staged.push({
					filename: USER_STYLE_FILENAME,
					targetPath,
					tmpPath,
					priorBytes,
				});
			}

			// Phase 2: Re-verify every target path before renaming any file, then commit all or roll back.
			for (const entry of staged) {
				assertTargetStillSafePriorToRename(entry.targetPath, entry.filename);
			}
		} catch (err) {
			cleanupStagedTemps(staged);
			throw err;
		}

		const committed: StagedConfigSection[] = [];
		try {
			for (let i = 0; i < staged.length; i += 1) {
				const entry = staged[i];
				try {
					assertTargetStillSafePriorToRename(entry.targetPath, entry.filename);
					fs.renameSync(entry.tmpPath, entry.targetPath);
				} catch (renameErr) {
					cleanupStagedTemps(staged.slice(i));
					throw renameErr;
				}
				if (process.platform !== 'win32') {
					try {
						fs.chmodSync(entry.targetPath, 0o600);
					} catch {
						// Best-effort permission hardening
					}
				}
				committed.push(entry);
			}
		} catch (commitErr) {
			const rollbackFailures: string[] = [];
			for (let i = committed.length - 1; i >= 0; i -= 1) {
				const prev = committed[i];
				try {
					if (prev.priorBytes !== null) {
						writeBufferAtomicNoFollow(realDir, prev.targetPath, prev.filename, prev.priorBytes);
					} else {
						try {
							fs.unlinkSync(prev.targetPath);
						} catch (unlinkErr) {
							const code = (unlinkErr as NodeJS.ErrnoException | null)?.code;
							if (code !== 'ENOENT') throw unlinkErr;
						}
					}
				} catch (rbErr) {
					rollbackFailures.push(
						`${prev.filename}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`
					);
				}
			}
			if (rollbackFailures.length > 0) {
				const baseMsg = commitErr instanceof Error ? commitErr.message : String(commitErr);
				throw new Error(
					`Failed to commit FlashMob runtime config (${baseMsg}); rollback failed for ${rollbackFailures.join('; ')}`
				);
			}
			throw commitErr;
		}

		return readFlashMobRuntimeConfig(realDir, { env });
	});
}
