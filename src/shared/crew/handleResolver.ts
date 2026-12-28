/**
 * Canonical Crew Handle-to-Persona Resolution & Board Post Classification.
 *
 * Shared between `CrewService.syncLocalRunLedger()`, `unifier.ts`, and
 * `projection-engine.ts` so Tier B `board.md` ingestion, `localRuns` dedup,
 * and UML graph projection always agree on:
 * - System non-persona handles skipped (`coordinator`, `monitor`, `all`, `user`, etc.)
 * - Case-insensitive `board.briefs` and `board.roster` lookups
 * - Dynamic open-string persona resolution against built-ins + loaded registry/roster
 *   (preserving `cipherpunk` and arbitrary DomainCraft / plugin persona IDs without
 *   narrowing to a closed hardcoded allowlist)
 * - Exact worker-vs-verifier post direction (never inverting worker-to-verifier handoffs)
 * - Canonical `tierB:board:...` localRunId formatting so `seenTierBLocalRunIds` never misses.
 *
 * 100% pure and bundle-safe: zero Electron, zero Node built-ins, zero React imports.
 */

import { CREW_BUILTIN_PERSONA_MAP, isValidCrewPersonaId } from './constants';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Non-persona system/routing handles that never own slices or earn persona VVU. */
export const CREW_SYSTEM_HANDLES: ReadonlySet<string> = new Set([
	'coordinator',
	'monitor',
	'all',
	'user',
	'human',
	'system',
	'board',
]);

/**
 * Generic positional worker/verifier role prefixes that should NOT be promoted
 * to open-string persona IDs when no `brief.personaName` or registry match exists.
 */
const GENERIC_POSITIONAL_HANDLE_RE =
	/^(?:worker|slice|verifier|reviewer|auditor|checker|monitor|lane|agent|task|step|code|ux|ui|sec|qa|ops|test|docs|perf|build|verify|design|infra|data|ml|ai|api|web|cli|core|app|backend|frontend|fullstack)(?:[-_][a-z0-9._-]+)?$/i;

/** Trailing role tokens stripped when matching suffixed handles like `neckbeard-s1` or `cipherpunk-verifier`. */
const TRAILING_ROLE_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
	'verifier',
	'reviewer',
	'auditor',
	'postmortem',
	'checker',
	'worker',
	'critic',
	'guard',
]);

function isNumericSlotSuffix(token: string): boolean {
	if (token.length < 2) return false;
	const first = token.charCodeAt(0);
	// 's' (115), 'w' (119), 'r' (114)
	if (first !== 115 && first !== 119 && first !== 114) return false;
	for (let i = 1; i < token.length; i++) {
		const code = token.charCodeAt(i);
		if (code < 48 || code > 57) return false;
	}
	return true;
}

/**
 * Strip trailing role/slice suffixes (`-s1`, `_verifier`, `-s1-verifier`, etc.)
 * in O(N) time with a right-to-left token scan to prevent regex backtracking.
 */
function stripTrailingRoleOrSliceSuffixes(input: string): string {
	let end = input.length;
	while (end > 0) {
		let sepIdx = end - 1;
		while (sepIdx >= 0 && input[sepIdx] !== '-' && input[sepIdx] !== '_') {
			sepIdx--;
		}
		if (sepIdx < 0) break;
		const token = input.slice(sepIdx + 1, end).toLowerCase();
		if (TRAILING_ROLE_SUFFIX_TOKENS.has(token) || isNumericSlotSuffix(token)) {
			end = sepIdx;
		} else {
			break;
		}
	}
	return end === input.length ? input : input.slice(0, end);
}

/** Handle suffixes that identify a pure verifier/reviewer lane. */
const PURE_REVIEWER_SUFFIX_RE = /(?:verifier|reviewer|auditor|postmortem)$/i;

// ---------------------------------------------------------------------------
// Structural Interfaces (keeps `src/shared/crew/` decoupled from `src/main/crew/`)
// ---------------------------------------------------------------------------

export interface CrewPersonaHandleDescriptor {
	id: string;
	handle?: string | null;
	displayName?: string | null;
	alterEgos?: ReadonlyArray<{ id: string; name: string }>;
}

export interface CrewHandleResolverContext {
	/** Known canonical persona IDs (built-ins + dynamically loaded registry/roster), sorted longest-first. */
	knownIdsSorted: readonly string[];
	knownIdSet: ReadonlySet<string>;
	/** Lowercased alias (handle, displayName, alter-ego id/name, compact slug) -> canonical persona ID. */
	aliasToId: ReadonlyMap<string, string>;
}

export interface CrewBoardBriefLike {
	handle: string;
	personaName: string | null;
	ownedPaths?: readonly string[];
	checksWorkers?: readonly string[];
}

export interface CrewBoardRosterEntryLike {
	handle: string;
	role?: string;
	kind: 'worker' | 'verifier' | 'monitor';
}

export interface CrewBoardPostLike {
	postNumber: number;
	from: string;
	to: string;
	verdict: 'pass' | 'reject' | 'blocked' | 'info';
	explicitVvAward?: { vv: number; acceptedBy: string } | null;
}

export interface CrewBoardLike {
	slug: string;
	roster: readonly CrewBoardRosterEntryLike[];
	briefs: Readonly<Record<string, CrewBoardBriefLike>>;
	reviewRoundsByWorker?: Readonly<Record<string, number>>;
}

export type ClassifiedBoardPost =
	| { kind: 'skip' }
	| {
			kind: 'verifier_review';
			workerHandle: string;
			workerPersonaId: string | null;
			reviewerHandle: string;
			reviewerPersonaId: string | null;
	  }
	| {
			kind: 'worker_post';
			workerHandle: string;
			workerPersonaId: string | null;
	  };

// ---------------------------------------------------------------------------
// Normalization & Context Builders
// ---------------------------------------------------------------------------

export function normalizeCrewHandle(raw: string | null | undefined): string {
	return (raw ?? '').trim().replace(/^@+/, '').toLowerCase();
}

export function isCrewSystemHandle(raw: string | null | undefined): boolean {
	const cleaned = normalizeCrewHandle(raw);
	return cleaned.length === 0 || CREW_SYSTEM_HANDLES.has(cleaned);
}

function cleanCandidateLabel(raw: string): string {
	// Strip parenthetical role annotations like "NeckBeard (code)" or "CipherPunk (verify)"
	const withoutParens = raw.replace(/\([^)]*\)/g, ' ').trim();
	return withoutParens.replace(/^@+/, '').trim().toLowerCase();
}

function toCompactSlug(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/\s+/g, '')
		.replace(/[^a-z0-9_-]/g, '');
}

function trimEdgeHyphens(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) === 45) start += 1;
	while (end > start && value.charCodeAt(end - 1) === 45) end -= 1;
	return start === 0 && end === value.length ? value : value.slice(start, end);
}

function toHyphenSlug(raw: string): string {
	const slug = raw
		.trim()
		.toLowerCase()
		.replace(/\s+/g, '-')
		.replace(/[^a-z0-9_-]/g, '');
	return trimEdgeHyphens(slug);
}

/**
 * Build a dynamic handle-resolution context combining built-in Crew personas with
 * any dynamically loaded registry, DomainCraft, or plugin persona descriptors.
 */
export function buildCrewHandleResolverContext(
	options: {
		knownPersonas?: readonly CrewPersonaHandleDescriptor[];
		knownPersonaIds?: Iterable<string>;
	} = {}
): CrewHandleResolverContext {
	const knownIdSet = new Set<string>();
	const aliasToId = new Map<string, string>();

	const registerAlias = (alias: string | null | undefined, canonicalId: string): void => {
		if (!alias) return;
		const cleaned = cleanCandidateLabel(alias);
		if (!cleaned || CREW_SYSTEM_HANDLES.has(cleaned)) return;
		if (!aliasToId.has(cleaned)) aliasToId.set(cleaned, canonicalId);
		const compact = toCompactSlug(cleaned);
		if (compact && !CREW_SYSTEM_HANDLES.has(compact) && !aliasToId.has(compact)) {
			aliasToId.set(compact, canonicalId);
		}
		const hyphenated = toHyphenSlug(cleaned);
		if (hyphenated && !CREW_SYSTEM_HANDLES.has(hyphenated) && !aliasToId.has(hyphenated)) {
			aliasToId.set(hyphenated, canonicalId);
		}
	};

	const registerDescriptor = (desc: CrewPersonaHandleDescriptor): void => {
		const id = normalizeCrewHandle(desc.id);
		if (!id || CREW_SYSTEM_HANDLES.has(id) || !isValidCrewPersonaId(id)) return;
		knownIdSet.add(id);
		registerAlias(id, id);
		registerAlias(desc.handle, id);
		registerAlias(desc.displayName, id);
		if (desc.alterEgos) {
			for (const ae of desc.alterEgos) {
				registerAlias(ae.id, id);
				registerAlias(ae.name, id);
			}
		}
	};

	// 1. Seed dynamic registry/roster entries first so custom/plugin aliases take priority
	if (options.knownPersonas) {
		for (const p of options.knownPersonas) {
			registerDescriptor(p);
		}
	}
	if (options.knownPersonaIds) {
		for (const rawId of options.knownPersonaIds) {
			registerDescriptor({ id: rawId });
		}
	}

	// 2. Seed built-in Crew catalog entries
	for (const entry of Object.values(CREW_BUILTIN_PERSONA_MAP)) {
		registerDescriptor(entry);
	}

	// Sort longest-first so compound IDs match before shorter prefixes
	const knownIdsSorted = Array.from(knownIdSet).sort(
		(a, b) => b.length - a.length || a.localeCompare(b)
	);

	return {
		knownIdsSorted,
		knownIdSet,
		aliasToId,
	};
}

const DEFAULT_RESOLVER_CONTEXT: CrewHandleResolverContext = buildCrewHandleResolverContext();

/**
 * Case-insensitive lookup in `board.briefs` by handle (stripping any leading `@`).
 */
export function findBoardBriefCaseInsensitive<T extends CrewBoardBriefLike>(
	briefs: Readonly<Record<string, T>> | null | undefined,
	rawHandle: string | null | undefined
): T | undefined {
	if (!briefs || !rawHandle) return undefined;
	if (Object.prototype.hasOwnProperty.call(briefs, rawHandle)) {
		return briefs[rawHandle];
	}
	const target = normalizeCrewHandle(rawHandle);
	if (!target) return undefined;
	if (Object.prototype.hasOwnProperty.call(briefs, target)) {
		return briefs[target];
	}
	for (const [key, value] of Object.entries(briefs)) {
		if (normalizeCrewHandle(key) === target || normalizeCrewHandle(value.handle) === target) {
			return value;
		}
	}
	return undefined;
}

/**
 * Case-insensitive lookup in `board.reviewRoundsByWorker`.
 */
export function findBoardReviewRoundsCaseInsensitive(
	reviewRoundsByWorker: Readonly<Record<string, number>> | null | undefined,
	rawHandle: string | null | undefined
): number | undefined {
	if (!reviewRoundsByWorker || !rawHandle) return undefined;
	if (Object.prototype.hasOwnProperty.call(reviewRoundsByWorker, rawHandle)) {
		return reviewRoundsByWorker[rawHandle];
	}
	const target = normalizeCrewHandle(rawHandle);
	if (!target) return undefined;
	if (Object.prototype.hasOwnProperty.call(reviewRoundsByWorker, target)) {
		return reviewRoundsByWorker[target];
	}
	for (const [key, value] of Object.entries(reviewRoundsByWorker)) {
		if (normalizeCrewHandle(key) === target) return value;
	}
	return undefined;
}

/**
 * Resolve a FlashMob handle and optional brief `personaName` to a canonical open-string persona ID.
 *
 * - System handles (`coordinator`, `monitor`, `all`, `user`, etc.) always return `null`.
 * - Resolves built-in and dynamically registered personas (including `cipherpunk` and custom
 *   DomainCraft / plugin IDs) across exact IDs, handles, display names, alter egos, and
 *   suffixed worker/verifier handles (e.g. `neckbeard-s1` -> `neckbeard`,
 *   `cipherpunk-verifier` -> `cipherpunk`).
 * - Preserves unknown open-string DomainCraft personas declared via `briefPersonaName` or
 *   non-generic handles (e.g. `bio_ops`, `quantum_smith-s1` -> `quantum_smith`) while
 *   refusing to fabricate ghost persona IDs from generic positional handles (`worker-alpha`,
 *   `verifier-sec`) when no `briefPersonaName` is present.
 */
export function resolveCrewHandleToPersonaId(
	rawHandle: string | null | undefined,
	options: {
		briefPersonaName?: string | null;
		context?: CrewHandleResolverContext;
		knownPersonas?: readonly CrewPersonaHandleDescriptor[];
		knownPersonaIds?: Iterable<string>;
	} = {}
): string | null {
	const cleanedHandle = normalizeCrewHandle(rawHandle);
	if (cleanedHandle && CREW_SYSTEM_HANDLES.has(cleanedHandle)) {
		return null;
	}

	const ctx =
		options.context ??
		(options.knownPersonas || options.knownPersonaIds
			? buildCrewHandleResolverContext({
					knownPersonas: options.knownPersonas,
					knownPersonaIds: options.knownPersonaIds,
				})
			: DEFAULT_RESOLVER_CONTEXT);

	const matchKnown = (raw: string, allowAffixInference: boolean): string | null => {
		const cleaned = cleanCandidateLabel(raw);
		if (!cleaned || CREW_SYSTEM_HANDLES.has(cleaned)) return null;

		const compact = toCompactSlug(cleaned);
		const hyphenated = toHyphenSlug(cleaned);

		// Check exact canonical persona IDs BEFORE alias lookup so an opted-in pack whose
		// display name collides with a built-in persona ID never hijacks canonical ID lookups.
		if (ctx.knownIdSet.has(cleaned)) return cleaned;
		if (compact && ctx.knownIdSet.has(compact)) return compact;
		if (hyphenated && ctx.knownIdSet.has(hyphenated)) return hyphenated;

		const direct = ctx.aliasToId.get(cleaned);
		if (direct) return direct;

		if (compact) {
			const byCompact = ctx.aliasToId.get(compact);
			if (byCompact) return byCompact;
		}

		if (hyphenated) {
			const byHyphen = ctx.aliasToId.get(hyphenated);
			if (byHyphen) return byHyphen;

			if (allowAffixInference) {
				// Strip trailing slice/verifier suffixes (`neckbeard-s1`, `cipherpunk-verifier`)
				const stripped = stripTrailingRoleOrSliceSuffixes(hyphenated);
				if (stripped && stripped !== hyphenated) {
					if (ctx.knownIdSet.has(stripped)) return stripped;
					const byStripped = ctx.aliasToId.get(stripped);
					if (byStripped) return byStripped;
				}
			}
		}

		if (allowAffixInference) {
			// Prefix / suffix token match against dynamically known IDs (sorted longest-first)
			const slugForAffix = hyphenated || compact;
			if (slugForAffix) {
				for (const id of ctx.knownIdsSorted) {
					if (
						slugForAffix === id ||
						slugForAffix.startsWith(`${id}-`) ||
						slugForAffix.startsWith(`${id}_`) ||
						slugForAffix.endsWith(`-${id}`) ||
						slugForAffix.endsWith(`_${id}`)
					) {
						return id;
					}
				}
			}
		}

		return null;
	};

	// 1. Prefer explicit `briefPersonaName` when available: use exact ID/alias match first,
	//    then preserve valid custom persona IDs before falling back to affix inference.
	if (typeof options.briefPersonaName === 'string' && options.briefPersonaName.trim().length > 0) {
		const exactFromBrief = matchKnown(options.briefPersonaName, false);
		if (exactFromBrief) return exactFromBrief;

		// Open-string DomainCraft / custom persona explicitly named in brief ("You are BioOps (genomics)")
		const briefCleaned = cleanCandidateLabel(options.briefPersonaName);
		if (briefCleaned && !CREW_SYSTEM_HANDLES.has(briefCleaned)) {
			const briefCompact = toCompactSlug(briefCleaned);
			if (
				briefCompact &&
				!CREW_SYSTEM_HANDLES.has(briefCompact) &&
				isValidCrewPersonaId(briefCompact)
			) {
				return briefCompact;
			}
		}

		const inferredFromBrief = matchKnown(options.briefPersonaName, true);
		if (inferredFromBrief) return inferredFromBrief;
	}

	// 2. Match raw handle against known built-in + registry/roster personas
	if (cleanedHandle) {
		const knownFromHandle = matchKnown(cleanedHandle, true);
		if (knownFromHandle) return knownFromHandle;

		// 3. Open-string DomainCraft fallback for non-generic direct persona handles
		// (e.g. `cipherpunk`, `cipherpunk-verifier`, `quantum_smith-s1`), while refusing
		// generic positional handles (`worker-alpha`, `verifier-sec`, `code-arch`).
		const stripped = stripTrailingRoleOrSliceSuffixes(cleanedHandle);
		const candidate = stripped || cleanedHandle;
		if (
			candidate &&
			!CREW_SYSTEM_HANDLES.has(candidate) &&
			!GENERIC_POSITIONAL_HANDLE_RE.test(cleanedHandle) &&
			!GENERIC_POSITIONAL_HANDLE_RE.test(candidate) &&
			isValidCrewPersonaId(candidate)
		) {
			return candidate;
		}
	}

	return null;
}

// ---------------------------------------------------------------------------
// Canonical Board Post Direction & Tier B Local Run ID
// ---------------------------------------------------------------------------

/** Build a case-insensitive map of normalized board roster handles -> kind. */
export function buildBoardRosterKindMap(
	board: Pick<CrewBoardLike, 'roster'>
): Map<string, 'worker' | 'verifier' | 'monitor'> {
	const map = new Map<string, 'worker' | 'verifier' | 'monitor'>();
	for (const entry of board.roster) {
		const key = normalizeCrewHandle(entry.handle);
		if (key) map.set(key, entry.kind);
	}
	return map;
}

/**
 * Determine whether a board handle acts as a verifier/reviewer based on the
 * board roster, brief `checksWorkers`, or canonical reviewer suffixes.
 */
export function isBoardVerifierHandle(
	rawHandle: string,
	board: Pick<CrewBoardLike, 'roster' | 'briefs'>,
	rosterKindByHandle?: ReadonlyMap<string, 'worker' | 'verifier' | 'monitor'>
): boolean {
	const key = normalizeCrewHandle(rawHandle);
	if (!key || CREW_SYSTEM_HANDLES.has(key)) return false;
	const kindMap = rosterKindByHandle ?? buildBoardRosterKindMap(board);
	const kind = kindMap.get(key);
	if (kind === 'verifier') return true;
	const brief = findBoardBriefCaseInsensitive(board.briefs, key);
	if (brief && (brief.checksWorkers?.length ?? 0) > 0) return true;
	if (kind === 'worker' || kind === 'monitor') return false;
	return PURE_REVIEWER_SUFFIX_RE.test(key);
}

/**
 * Determine whether `reviewerHandle` explicitly checks `workerHandle` according to `board.briefs`.
 */
function doesHandleExplicitlyCheck(
	board: Pick<CrewBoardLike, 'briefs'>,
	reviewerHandle: string,
	workerHandle: string
): boolean {
	const brief = findBoardBriefCaseInsensitive(board.briefs, reviewerHandle);
	if (!brief?.checksWorkers?.length) return false;
	const target = normalizeCrewHandle(workerHandle);
	return brief.checksWorkers.some((w) => normalizeCrewHandle(w) === target);
}

/**
 * Canonical board post actor & direction classifier shared by `syncLocalRunLedger()`
 * and `unifier.ts`. Prevents inverted worker-to-verifier handoffs and ghost IDs.
 */
export function classifyBoardPostForTelemetry(
	board: CrewBoardLike,
	post: CrewBoardPostLike,
	options: {
		context?: CrewHandleResolverContext;
		rosterKindByHandle?: ReadonlyMap<string, 'worker' | 'verifier' | 'monitor'>;
	} = {}
): ClassifiedBoardPost {
	const fromKey = normalizeCrewHandle(post.from);
	const toKey = normalizeCrewHandle(post.to);
	if (!fromKey || isCrewSystemHandle(fromKey)) {
		return { kind: 'skip' };
	}

	const kindMap = options.rosterKindByHandle ?? buildBoardRosterKindMap(board);
	const fromKind = kindMap.get(fromKey);
	if (fromKind === 'monitor') {
		return { kind: 'skip' };
	}
	const toKind = !isCrewSystemHandle(toKey) ? kindMap.get(toKey) : undefined;
	const fromIsVerifier = isBoardVerifierHandle(fromKey, board, kindMap);
	const toIsVerifier = !isCrewSystemHandle(toKey) && isBoardVerifierHandle(toKey, board, kindMap);

	// Explicit checksWorkers relationships settle direction unambiguously when non-reciprocal:
	// - If `to` checks `from` (only), this post is a worker handoff to its verifier.
	// - If `from` checks `to` (only), this post is a verifier review of that worker.
	// - When brief links between A and B are reciprocal, use roster roles to distinguish
	//   verifier from worker so roster-confirmed verifier passes remain classified as
	//   `verifier_review` while keeping worker-to-verifier direction as a handoff (`worker_post`).
	const toChecksFrom =
		!isCrewSystemHandle(toKey) && doesHandleExplicitlyCheck(board, toKey, fromKey);
	const fromChecksTo =
		!isCrewSystemHandle(toKey) && doesHandleExplicitlyCheck(board, fromKey, toKey);
	const reciprocalChecks = fromChecksTo && toChecksFrom;

	const resolveHandle = (handleKey: string): string | null => {
		const brief = findBoardBriefCaseInsensitive(board.briefs, handleKey);
		return resolveCrewHandleToPersonaId(handleKey, {
			briefPersonaName: brief?.personaName,
			context: options.context,
		});
	};

	const isVerifierReviewPost =
		!isCrewSystemHandle(toKey) &&
		toKey !== fromKey &&
		(reciprocalChecks
			? fromKind === 'verifier' && toKind !== 'verifier' && toKind !== 'monitor'
			: !toChecksFrom && (fromChecksTo || (!toIsVerifier && fromIsVerifier)));

	if (isVerifierReviewPost) {
		return {
			kind: 'verifier_review',
			workerHandle: toKey,
			workerPersonaId: resolveHandle(toKey),
			reviewerHandle: fromKey,
			reviewerPersonaId: resolveHandle(fromKey),
		};
	}

	return {
		kind: 'worker_post',
		workerHandle: fromKey,
		workerPersonaId: resolveHandle(fromKey),
	};
}

/**
 * Canonical Tier B `board.md` `localRunId` format shared by `CrewService.syncLocalRunLedger()`
 * and `unifier.ts` (`seenTierBLocalRunIds`).
 */
export function formatTierBBoardLocalRunId(
	workspaceHash: string,
	boardSlug: string,
	postNumber: number,
	personaId: string
): string {
	return `tierB:board:${workspaceHash}:${boardSlug}:p${postNumber}:${normalizeCrewHandle(personaId)}`;
}
