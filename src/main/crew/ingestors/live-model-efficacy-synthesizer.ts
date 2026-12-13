/**
 * Pure, Electron-free Live FlashMob -> Model Efficacy Synthesizer.
 *
 * Bridges the gap between interactive FlashMob boards (`.crew/flashmob/<slug>/board.md`
 * + `plan.json` correlated with read-only `sessions_cache` model/token/cost records) and
 * `CrewModelRunRecord[]` consumed by `computeModelEfficacyReport()`.
 *
 * Contract & Data-Honesty Invariants (aligned with `CrewFlashMob` live telemetry spec):
 * - Deterministic `runId` keys identical to `CrewFlashMob`:
 *   - Multi-slice board: `live-fm:<workspaceHash16>:<slug>:<sliceHandle>`
 *   - Single-slice / board-level: `live-fm:<workspaceHash16>:<slug>`
 * - Zero Double-Counting: if `existingRuns` from `crew-hq.sqlite` ALREADY contains the
 *   authoritative `runId` or any `live_flashmob` record for `(workspaceHash16, slug)` / `slug`,
 *   Maestro yields to `CrewFlashMob`'s SQLite row and skips synthesis.
 * - Strict Honesty on In-Flight Runs: active/unclosed boards without verifier approval posts
 *   emit `outcome: 'in_progress'` (NEVER fabricated `'passed'` or `'failed'`), so the engine
 *   displays live activity without polluting completed pass rates or earning unverified VVU.
 * - Privacy Safe: zero raw workspace paths or prompt bodies ever enter emitted records.
 */

import { findBoardBriefCaseInsensitive } from '../../../shared/crew/handleResolver';
import type { CrewModelRunOutcome, CrewModelRunRecord } from '../../../shared/crew/types';
import { round4 } from '../crew-math-utils';
import { resolvePlanSliceKind, type ParsedFlashMobBoard } from './board-parser';
import { type CrewRawSessionRecord, normalizeModelRunRow } from './model-efficacy-reader';

export interface LiveBoardWorkspaceInput {
	workspaceHash: string;
	workspaceLabel: string;
	boards: readonly ParsedFlashMobBoard[];
}

export interface SynthesizeLiveModelRunsInput {
	existingRuns: readonly CrewModelRunRecord[];
	workspaces: readonly LiveBoardWorkspaceInput[];
	sessions: readonly CrewRawSessionRecord[];
	nowMs?: number;
}

const SESSION_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_SYNTHESIZED_SLICES_PER_BOARD = 24;
const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

function validEpochMs(ts: number | undefined | null): number {
	return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && ts <= MAX_VALID_EPOCH_MS
		? ts
		: 0;
}

function distributeInteger(total: number, parts: number, index: number): number {
	if (parts <= 0 || total <= 0) return 0;
	const safeTotal = Math.floor(total);
	const base = Math.floor(safeTotal / parts);
	const rem = safeTotal - base * parts;
	return base + (index < rem ? 1 : 0);
}

function distributeCost4(totalUsd: number, parts: number, index: number): number {
	if (parts <= 0 || !Number.isFinite(totalUsd) || totalUsd <= 0) return 0;
	const units = Math.round(totalUsd * 10_000);
	return round4(distributeInteger(units, parts, index) / 10_000);
}

function extractFlashmobSliceFromNotes(notes: string): string {
	const match = /\bslice=([a-z0-9._-]{1,64})\b/i.exec(notes);
	return match ? normalizeSlugToken(match[1]) : '';
}

const WORKSPACE_HASH_HEX_RE = /^[0-9a-f]{16,64}$/i;
const NOTES_WORKSPACE_HASH_RE = /\b(?:workspace|workspace_hash|ws)=([0-9a-f]{16,64})\b/i;

function normalizeSlugToken(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
}

/**
 * Normalize a board handle for exact lookup against `board-parser.ts` (`sliceVerdicts`,
 * `reviewRoundsByWorker`, `posts.from`/`to`) WITHOUT truncating to 48 chars.
 */
function normalizeBoardHandle(raw: string | null | undefined): string {
	return (raw ?? '').trim().replace(/^@+/, '').toLowerCase();
}

function extractFlashmobSlugFromNotes(notes: string): string {
	const match = /\bflashmob=([a-z0-9._-]{1,64})\b/i.exec(notes);
	return match ? match[1].toLowerCase() : '';
}

function extractBoardIdFromRunId(
	runId: string
): { wsHash16: string; slug: string; sliceHandle: string | null } | null {
	if (!runId.startsWith('live-fm:')) return null;
	const parts = runId.split(':');
	if (parts.length < 3) return null;
	const wsHash16 = parts[1].trim().toLowerCase().slice(0, 16);
	const slug = parts[2].trim().toLowerCase();
	if (!slug) return null;
	const rawSlice = parts.length >= 4 ? parts.slice(3).join(':').trim().toLowerCase() : '';
	return { wsHash16, slug, sliceHandle: rawSlice || null };
}

/**
 * Resolve a run's 16-char workspace hash from trusted provenance (`workspaceHash`,
 * `live-fm:<wsHash16>:<slug>` `runId`, or explicit `workspace=<hex>` notes tag).
 * Returns `''` when workspace identity is unresolved.
 */
export function resolveTrustedRunWorkspaceHash16(
	run: Pick<CrewModelRunRecord, 'runId' | 'workspaceHash' | 'notes'>
): string {
	const direct = (run.workspaceHash ?? '').trim().toLowerCase();
	if (direct) {
		return direct.slice(0, 16);
	}
	const fromId = extractBoardIdFromRunId(run.runId);
	if (fromId && WORKSPACE_HASH_HEX_RE.test(fromId.wsHash16)) {
		return fromId.wsHash16.slice(0, 16);
	}
	if (run.notes) {
		const noteMatch = NOTES_WORKSPACE_HASH_RE.exec(run.notes);
		if (noteMatch && WORKSPACE_HASH_HEX_RE.test(noteMatch[1])) {
			return noteMatch[1].toLowerCase().slice(0, 16);
		}
	}
	return '';
}

/** Extract the normalized FlashMob board slug from a run's `runId` or `notes`, if any. */
export function extractFlashmobSlugFromRun(
	run: Pick<CrewModelRunRecord, 'runId' | 'notes'>
): string {
	const fromId = extractBoardIdFromRunId(run.runId);
	if (fromId?.slug) return fromId.slug;
	return extractFlashmobSlugFromNotes(run.notes);
}

interface SessionMatchCandidate {
	session: CrewRawSessionRecord;
	sessionId: string;
	score: number;
	overlapMs: number;
}

function getSessionClaimId(session: CrewRawSessionRecord, index: number): string {
	const key = session.sessionKey.trim();
	return key || `idx:${index}:${session.harness}:${session.model}:${session.mtimeMs}`;
}

function scoreSessionForBoard(
	wsHash16: string,
	board: ParsedFlashMobBoard,
	session: CrewRawSessionRecord,
	sessionIdx: number,
	nowMs: number
): SessionMatchCandidate | null {
	// Require verified workspace identity (workspaceHash) before attributing session telemetry
	const sessionWs16 = (session.workspaceHash ?? '').trim().toLowerCase().slice(0, 16);
	if (!sessionWs16 || sessionWs16 !== wsHash16) return null;

	const boardStart = validEpochMs(board.createdAtMs) || validEpochMs(board.updatedAtMs) || nowMs;
	const boardEnd = validEpochMs(board.updatedAtMs) || validEpochMs(board.createdAtMs) || nowMs;
	const boardHost = (board.plan?.host ?? '').trim().toLowerCase();

	const safeStart = validEpochMs(session.startedAtMs);
	const safeEnd = validEpochMs(session.endedAtMs);
	const safeMtime = validEpochMs(session.mtimeMs);
	const sStart = safeStart > 0 ? safeStart : safeMtime;
	const sEnd = Math.max(safeEnd, safeMtime, sStart);
	if (sEnd <= 0) return null;

	// Distance = 0 if intervals overlap, else gap between nearest endpoints
	let gapMs = 0;
	let overlapMs = 0;
	if (sEnd < boardStart) {
		gapMs = boardStart - sEnd;
	} else if (sStart > boardEnd) {
		gapMs = sStart - boardEnd;
	} else {
		overlapMs = Math.max(0, Math.min(sEnd, boardEnd) - Math.max(sStart, boardStart));
	}
	if (gapMs > SESSION_MATCH_WINDOW_MS) return null;

	// Prefer matching harness & real (non-fallback) model ID & closer timestamp
	const harnessPenalty =
		boardHost && session.harness && session.harness !== boardHost ? 30 * 60 * 1000 : 0;
	const fallbackPenalty = session.model.endsWith('-default') ? 15 * 60 * 1000 : 0;
	const score = gapMs + harnessPenalty + fallbackPenalty;

	return {
		session,
		sessionId: getSessionClaimId(session, sessionIdx),
		score,
		overlapMs,
	};
}

function compareSessionMatchQuality(a: SessionMatchCandidate, b: SessionMatchCandidate): number {
	if (a.score !== b.score) return a.score - b.score;
	if (a.overlapMs !== b.overlapMs) return b.overlapMs - a.overlapMs;
	return a.sessionId.localeCompare(b.sessionId);
}

function findBestSessionForBoard(
	wsHash16: string,
	board: ParsedFlashMobBoard,
	sessions: readonly CrewRawSessionRecord[],
	claimedSessionIds: ReadonlySet<string>,
	nowMs: number,
	allowClaimed: boolean
): SessionMatchCandidate | null {
	if (!wsHash16 || sessions.length === 0) return null;

	let best: SessionMatchCandidate | null = null;

	for (let idx = 0; idx < sessions.length; idx++) {
		const candidate = scoreSessionForBoard(wsHash16, board, sessions[idx], idx, nowMs);
		if (!candidate) continue;
		if (!allowClaimed && claimedSessionIds.has(candidate.sessionId)) continue;

		if (!best || compareSessionMatchQuality(candidate, best) < 0) {
			best = candidate;
		}
	}

	return best;
}

interface BoardOutcomeSummary {
	outcome: CrewModelRunOutcome;
	success: boolean;
	firstPass: boolean;
	checksPassed: number;
	checksTotal: number;
	retries: number;
	rejections: number;
	explicitVvu: number;
}

function bodyMentionsHandle(body: string, handle: string): boolean {
	if (!body || !handle) return false;
	const hay = body.toLowerCase();
	const needle = handle.toLowerCase();
	let pos = hay.indexOf(needle);
	while (pos !== -1) {
		const before = pos === 0 ? ' ' : hay[pos - 1];
		const after = pos + needle.length >= hay.length ? ' ' : hay[pos + needle.length];
		const isWord = (c: string) =>
			(c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-' || c === '_';
		if (!isWord(before) && !isWord(after)) return true;
		pos = hay.indexOf(needle, pos + needle.length);
	}
	return false;
}

function evaluateBoardOutcome(
	board: ParsedFlashMobBoard,
	sliceHandle: string | null,
	verifierHandles: ReadonlySet<string>,
	workerHandles: ReadonlySet<string>,
	monitorHandles: ReadonlySet<string>
): BoardOutcomeSummary {
	let approvals = 0;
	let rejections = 0;
	let lastVerdict: 'pass' | 'reject' | null = null;
	let reworkOpenAfterLastReject = false;
	let verifierVerdictPosts = 0;
	let explicitVvu = 0;

	const targetHandle = sliceHandle ? sliceHandle.trim().toLowerCase() : null;
	const singleWorkerBoard = workerHandles.size <= 1;
	const hasOmittedPosts =
		typeof board.postsOmittedCount === 'number' && board.postsOmittedCount > 0;
	const fullBoardSummary = board.sliceVerdicts?.[targetHandle ?? '*'];

	// Always prefer the board parser's full-board slice verdict summary when available so
	// brief-discovered verifiers and verdict attribution stay identical on both sides of MAX_BOARD_POSTS.
	if (fullBoardSummary) {
		approvals = fullBoardSummary.approvals;
		rejections = fullBoardSummary.rejections;
		lastVerdict =
			fullBoardSummary.lastVerdict === 'pass'
				? 'pass'
				: fullBoardSummary.lastVerdict === 'reject' || fullBoardSummary.lastVerdict === 'blocked'
					? 'reject'
					: null;
		reworkOpenAfterLastReject = fullBoardSummary.reworkOpenAfterLastReject;
		verifierVerdictPosts = fullBoardSummary.verifierVerdictPosts;
		explicitVvu = fullBoardSummary.explicitVvu;
	} else if (!hasOmittedPosts) {
		for (const post of board.posts) {
			const fromLower = post.from.trim().toLowerCase();
			const toLower = post.to.trim().toLowerCase();
			const isCoordinator = fromLower === 'coordinator' || fromLower === 'director';
			const isKnownVerifier = verifierHandles.has(fromLower);
			const isKnownWorker = workerHandles.has(fromLower);
			const isKnownMonitor = monitorHandles.has(fromLower) || fromLower === 'monitor';

			if (post.explicitVvAward && post.explicitVvAward.vv > 0) {
				if (
					!targetHandle ||
					toLower === targetHandle ||
					(fromLower === targetHandle && !isKnownVerifier)
				) {
					explicitVvu += post.explicitVvAward.vv;
				}
			}

			// Track worker rework submitted after a verifier rejection so active rework stays in_progress
			const isTargetWorkerPost =
				targetHandle !== null
					? fromLower === targetHandle
					: isKnownWorker && !isKnownVerifier && !isKnownMonitor && !isCoordinator;
			if (isTargetWorkerPost) {
				if (lastVerdict === 'reject') {
					reworkOpenAfterLastReject = true;
				}
				continue;
			}

			// Never allow coordinator, monitor, or worker posts to approve/reject a slice;
			// require an explicitly declared verifier role or verified checker assignment.
			if (isCoordinator || isKnownMonitor) continue;
			const isEligibleVerifier = isKnownVerifier && !isKnownWorker && !isKnownMonitor;
			if (!isEligibleVerifier) continue;

			// Match verifier verdicts strictly targeting this slice (avoid to=all cross-slice contamination)
			let touchesSlice = false;
			if (!targetHandle) {
				touchesSlice = true;
			} else if (toLower === targetHandle) {
				touchesSlice = true;
			} else if (toLower === 'coordinator' || toLower === 'all') {
				touchesSlice =
					bodyMentionsHandle(post.body, targetHandle) ||
					(singleWorkerBoard && (workerHandles.size === 0 || workerHandles.has(targetHandle)));
			}
			if (!touchesSlice) continue;

			if (post.verdict === 'pass') {
				verifierVerdictPosts += 1;
				approvals += 1;
				lastVerdict = 'pass';
				reworkOpenAfterLastReject = false;
			} else if (post.verdict === 'reject' || post.verdict === 'blocked') {
				verifierVerdictPosts += 1;
				rejections += 1;
				lastVerdict = 'reject';
				reworkOpenAfterLastReject = false;
			}
		}
	}

	const gates = board.auditGates;
	const gateList = [gates.disjointOwnership, gates.verified1to4, gates.idempotentBoard];
	const checksTotal = gateList.filter((g) => g !== 'unknown').length;
	const checksPassed = gateList.filter((g) => g === 'pass').length;
	const allGatesPass =
		gates.disjointOwnership === 'pass' &&
		gates.verified1to4 === 'pass' &&
		gates.idempotentBoard === 'pass';
	const anyGateFail = gateList.includes('fail');

	const retries = targetHandle
		? Math.max(0, (board.reviewRoundsByWorker[targetHandle] ?? 1) - 1)
		: Math.max(0, rejections);

	// Settled pass: explicit verifier approval (and no unresolved later rejection) with passing board gates
	if (
		lastVerdict === 'pass' &&
		approvals > 0 &&
		!anyGateFail &&
		(allGatesPass || checksTotal === 0)
	) {
		return {
			outcome: 'passed',
			success: true,
			firstPass: rejections === 0 && retries === 0,
			checksPassed: checksTotal > 0 ? checksPassed : 1,
			checksTotal: checksTotal > 0 ? checksTotal : 1,
			retries,
			rejections,
			explicitVvu,
		};
	}

	// Settled failure: explicit verifier rejection with no subsequent worker rework,
	// failed gate on a verified slice, or structural board gate failure.
	const structuralGateFail = gates.disjointOwnership === 'fail' || gates.idempotentBoard === 'fail';
	if (
		verifierVerdictPosts > 0 &&
		((lastVerdict === 'reject' && !reworkOpenAfterLastReject) || anyGateFail)
	) {
		return {
			outcome: 'failed',
			success: false,
			firstPass: false,
			checksPassed,
			checksTotal,
			retries,
			rejections,
			explicitVvu: 0,
		};
	}
	if (structuralGateFail) {
		return {
			outcome: 'failed',
			success: false,
			firstPass: false,
			checksPassed,
			checksTotal,
			retries,
			rejections,
			explicitVvu: 0,
		};
	}

	// Still active / awaiting worker rework or verifier closeout
	return {
		outcome: 'in_progress',
		success: false,
		firstPass: false,
		checksPassed,
		checksTotal,
		retries,
		rejections,
		explicitVvu: 0,
	};
}

function inferBoardTaskType(
	board: ParsedFlashMobBoard,
	sliceCount: number,
	isAudit: boolean
): string {
	const slugLower = board.slug.toLowerCase();
	if (isAudit || slugLower.includes('audit') || slugLower.includes('security')) {
		return 'security-audit';
	}
	if (slugLower.includes('ux') || slugLower.includes('ui') || slugLower.includes('design')) {
		return 'ux-polish';
	}
	if (slugLower.includes('refactor')) return 'refactor';
	if (slugLower.includes('research') || slugLower.includes('spike')) return 'research';
	if (slugLower.includes('fix') || slugLower.includes('bug')) {
		return sliceCount <= 1 ? 'single-slice-bugfix' : 'multi-slice-feature';
	}
	return sliceCount <= 1 ? 'single-slice-feature' : 'multi-slice-feature';
}

/**
 * Synthesize deduplicated `live_flashmob` `CrewModelRunRecord` entries from watched
 * workspace boards + `sessions_cache`. Yields cleanly to authoritative SQLite rows
 * written by `CrewFlashMob` whenever the same `runId` or `(workspaceHash16, slug)` exists.
 */
export function synthesizeLiveModelRuns(input: SynthesizeLiveModelRunsInput): CrewModelRunRecord[] {
	const nowMs =
		typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

	const existingRunIds = new Set<string>();
	const existingFullBoardKeys = new Set<string>();
	const existingSliceKeys = new Set<string>();

	for (const r of input.existingRuns) {
		existingRunIds.add(r.runId);
		const fromId = extractBoardIdFromRunId(r.runId);
		if (fromId && fromId.wsHash16) {
			if (fromId.sliceHandle) {
				existingSliceKeys.add(`${fromId.wsHash16}||${fromId.slug}||${fromId.sliceHandle}`);
			} else {
				// Board-level authoritative row (`live-fm:<wsHash16>:<slug>`) covers the entire board
				existingFullBoardKeys.add(`${fromId.wsHash16}||${fromId.slug}`);
			}
		} else if (r.runSource === 'live_flashmob') {
			// Require a verified workspaceHash from trusted provenance before deduplicating legacy rows
			const ws16 = resolveTrustedRunWorkspaceHash16(r);
			const noteSlug = extractFlashmobSlugFromNotes(r.notes);
			if (ws16 && noteSlug) {
				const noteSlice = extractFlashmobSliceFromNotes(r.notes);
				if (noteSlice) {
					existingSliceKeys.add(`${ws16}||${noteSlug}||${noteSlice}`);
				} else {
					existingFullBoardKeys.add(`${ws16}||${noteSlug}`);
				}
			}
		}
	}

	interface PreparedBoard {
		wsHash16: string;
		slug: string;
		board: ParsedFlashMobBoard;
		slices: Array<{ handle: string; boardHandle: string; personaId: string; role: string }>;
		pendingSliceIndices: number[];
		verifierHandles: Set<string>;
		workerHandles: Set<string>;
		monitorHandles: Set<string>;
	}

	const preparedBoards: PreparedBoard[] = [];

	for (const ws of input.workspaces) {
		const wsHash16 = ws.workspaceHash.trim().toLowerCase().slice(0, 16);
		if (!wsHash16) continue;

		for (const board of ws.boards) {
			const slug = normalizeSlugToken(board.slug);
			if (!slug) continue;

			// Keep boards that already have authoritative rows in `preparedBoards` with empty
			// `pendingSliceIndices` so global session matching still reserves their best-matching
			// session and prevents worse-matching boards from inheriting its cost/tokens.
			if (existingFullBoardKeys.has(`${wsHash16}||${slug}`)) {
				preparedBoards.push({
					wsHash16,
					slug,
					board,
					slices: [],
					pendingSliceIndices: [],
					verifierHandles: new Set<string>(),
					workerHandles: new Set<string>(),
					monitorHandles: new Set<string>(),
				});
				continue;
			}

			// Collect worker slices (excluding monitors and verifiers) and keep discovering
			// all roles even after reaching MAX_SYNTHESIZED_SLICES_PER_BOARD.
			// Preserve full canonical board handles (up to 64 chars) for verdict/review-round lookups.
			const verifierHandles = new Set<string>();
			const workerHandles = new Set<string>();
			const monitorHandles = new Set<string>();
			monitorHandles.add('monitor');
			const candidateCheckers = new Set<string>();
			const rawSlices: Array<{
				handle: string;
				boardHandle: string;
				personaId: string;
				role: string;
			}> = [];

			if (board.plan && board.plan.slices.length > 0) {
				for (const s of board.plan.slices) {
					const rawHandle = s.handle || s.sliceId;
					const boardHandle = normalizeBoardHandle(rawHandle);
					const slugHandle = normalizeSlugToken(rawHandle);
					if (s.checkerHandle) {
						const ch = normalizeBoardHandle(s.checkerHandle);
						if (ch) candidateCheckers.add(ch);
					}
					if (!boardHandle || !slugHandle) continue;
					const resolvedKind = resolvePlanSliceKind(s);
					if (resolvedKind === 'verifier') {
						verifierHandles.add(boardHandle);
						continue;
					}
					if (resolvedKind === 'monitor') {
						monitorHandles.add(boardHandle);
						continue;
					}
					workerHandles.add(boardHandle);
					if (rawSlices.length < MAX_SYNTHESIZED_SLICES_PER_BOARD) {
						rawSlices.push({
							handle: slugHandle,
							boardHandle,
							personaId: (s.personaId ?? '').trim().toLowerCase(),
							role: (s.role ?? '').trim().toLowerCase(),
						});
					}
				}
			}

			if (rawSlices.length === 0 && board.roster.length > 0) {
				for (const entry of board.roster) {
					const boardHandle = normalizeBoardHandle(entry.handle);
					const slugHandle = normalizeSlugToken(entry.handle);
					if (!boardHandle || !slugHandle) continue;
					if (entry.kind === 'verifier') {
						verifierHandles.add(boardHandle);
						continue;
					}
					if (entry.kind === 'monitor') {
						monitorHandles.add(boardHandle);
						continue;
					}
					workerHandles.add(boardHandle);
					if (rawSlices.length < MAX_SYNTHESIZED_SLICES_PER_BOARD) {
						const brief = findBoardBriefCaseInsensitive(board.briefs, entry.handle);
						rawSlices.push({
							handle: slugHandle,
							boardHandle,
							personaId: (brief?.personaName ?? '').trim().toLowerCase(),
							role: entry.role.trim().toLowerCase(),
						});
					}
				}
			}
			// Always index verifier & monitor handles from board.roster even when plan.json was present
			for (const entry of board.roster) {
				const boardHandle = normalizeBoardHandle(entry.handle);
				if (!boardHandle) continue;
				if (entry.kind === 'verifier') {
					verifierHandles.add(boardHandle);
				} else if (entry.kind === 'monitor') {
					monitorHandles.add(boardHandle);
				}
			}
			// Add plan-declared checkerHandle assignments only if not workers or monitors
			for (const ch of candidateCheckers) {
				if (!workerHandles.has(ch) && !monitorHandles.has(ch)) {
					verifierHandles.add(ch);
				}
			}
			// Add brief-discovered verifiers (consistent with board-parser's resolveBoardRoleSets)
			for (const [briefHandle, brief] of Object.entries(board.briefs)) {
				const h = normalizeBoardHandle(briefHandle);
				if (!h || workerHandles.has(h) || monitorHandles.has(h)) continue;
				if (brief.checksWorkers.length > 0 || brief.checkedPaths.length > 0) {
					verifierHandles.add(h);
				}
			}

			// Fallback: single board-level record if plan/roster has no slices
			const slices =
				rawSlices.length > 0
					? rawSlices
					: [{ handle: '', boardHandle: '', personaId: '', role: '' }];

			// Check which slices still need synthesis (yield only slices already present in SQLite)
			const pendingSliceIndices: number[] = [];
			for (let idx = 0; idx < slices.length; idx++) {
				const slice = slices[idx];
				const runId = slice.handle
					? `live-fm:${wsHash16}:${slug}:${slice.handle}`
					: `live-fm:${wsHash16}:${slug}`;
				const sliceKey = slice.handle ? `${wsHash16}||${slug}||${slice.handle}` : '';
				if (existingRunIds.has(runId) || (sliceKey && existingSliceKeys.has(sliceKey))) {
					continue;
				}
				pendingSliceIndices.push(idx);
			}

			preparedBoards.push({
				wsHash16,
				slug,
				board,
				slices,
				pendingSliceIndices,
				verifierHandles,
				workerHandles,
				monitorHandles,
			});
		}
	}

	// Assign unclaimed session ownership globally by match quality (best temporal overlap /
	// smallest gap, matching harness, non-default model) instead of board directory-name order,
	// preserving at-most-once claims with a deterministic tie-breaker.
	interface BoardSessionPair {
		boardIdx: number;
		wsHash16: string;
		slug: string;
		candidate: SessionMatchCandidate;
	}
	const allCandidatePairs: BoardSessionPair[] = [];
	for (let boardIdx = 0; boardIdx < preparedBoards.length; boardIdx++) {
		const pb = preparedBoards[boardIdx];
		for (let sessionIdx = 0; sessionIdx < input.sessions.length; sessionIdx++) {
			const candidate = scoreSessionForBoard(
				pb.wsHash16,
				pb.board,
				input.sessions[sessionIdx],
				sessionIdx,
				nowMs
			);
			if (!candidate) continue;
			const recordedAtMs = Math.max(
				validEpochMs(pb.board.updatedAtMs),
				validEpochMs(candidate.session.mtimeMs),
				validEpochMs(pb.board.createdAtMs)
			);
			if (recordedAtMs <= 0) continue;
			allCandidatePairs.push({
				boardIdx,
				wsHash16: pb.wsHash16,
				slug: pb.slug,
				candidate,
			});
		}
	}
	allCandidatePairs.sort((a, b) => {
		const qualityCmp = compareSessionMatchQuality(a.candidate, b.candidate);
		if (qualityCmp !== 0) return qualityCmp;
		const wsCmp = a.wsHash16.localeCompare(b.wsHash16);
		if (wsCmp !== 0) return wsCmp;
		const slugCmp = a.slug.localeCompare(b.slug);
		if (slugCmp !== 0) return slugCmp;
		return a.boardIdx - b.boardIdx;
	});

	const synthesized: CrewModelRunRecord[] = [];
	const claimedSessionIds = new Set<string>();
	const unclaimedMatchByBoardIdx = new Map<number, SessionMatchCandidate>();

	for (const pair of allCandidatePairs) {
		if (unclaimedMatchByBoardIdx.has(pair.boardIdx)) continue;
		if (claimedSessionIds.has(pair.candidate.sessionId)) continue;
		unclaimedMatchByBoardIdx.set(pair.boardIdx, pair.candidate);
		claimedSessionIds.add(pair.candidate.sessionId);
	}

	for (let boardIdx = 0; boardIdx < preparedBoards.length; boardIdx++) {
		const {
			wsHash16,
			slug,
			board,
			slices,
			pendingSliceIndices,
			verifierHandles,
			workerHandles,
			monitorHandles,
		} = preparedBoards[boardIdx];

		// Skip emission for boards whose slices are already covered by authoritative SQLite rows
		// (their best-matching session was already reserved above).
		if (pendingSliceIndices.length === 0) {
			continue;
		}

		// Prefer the globally best unclaimed matching session so tokens/cost are allocated AT MOST ONCE across boards
		const unclaimedMatch = unclaimedMatchByBoardIdx.get(boardIdx) ?? null;
		const fallbackClaimedMatch = unclaimedMatch
			? null
			: findBestSessionForBoard(wsHash16, board, input.sessions, claimedSessionIds, nowMs, true);
		const matchedCandidate = unclaimedMatch ?? fallbackClaimedMatch;
		const matchedSession = matchedCandidate?.session ?? null;
		const ownsSessionTelemetry = unclaimedMatch !== null;

		const planHost = board.plan?.host ? board.plan.host.trim().toLowerCase() : '';
		// Do not fabricate an `unknown-default` model when neither sessions_cache nor plan.json identifies a harness/model
		if (!matchedSession && !planHost) {
			continue;
		}
		const harness = matchedSession?.harness || planHost || 'unknown';
		const modelId = matchedSession?.model || `${harness}-default`;

		const sliceCount = Math.max(1, slices.length);
		const isAudit =
			slug.includes('audit') ||
			slices.some(
				(s) => s.role === 'audit' || s.personaId === 'tinfoil' || s.personaId === 'edgelord'
			);
		const topology =
			sliceCount <= 1 ? 'single-freehand' : isAudit ? 'flashmob-audit' : 'flashmob-lean';
		const taskType = inferBoardTaskType(board, sliceCount, isAudit);

		const recordedAtMs = Math.max(
			validEpochMs(board.updatedAtMs),
			validEpochMs(matchedSession?.mtimeMs),
			validEpochMs(board.createdAtMs)
		);
		if (recordedAtMs <= 0) continue;
		const recordedAt = new Date(recordedAtMs).toISOString();

		// Proportional session attribution across slices (zero fabricated pricing, zero cross-board double-counting)
		const sessionHasCost = Boolean(
			ownsSessionTelemetry && matchedSession && matchedSession.costUsd > 0
		);
		const sessionHasTokens = Boolean(
			ownsSessionTelemetry &&
			matchedSession &&
			matchedSession.inputTokens + matchedSession.outputTokens > 0
		);
		const validBoardCreated = validEpochMs(board.createdAtMs);
		const validBoardUpdated = validEpochMs(board.updatedAtMs);
		const totalWallMs =
			ownsSessionTelemetry && matchedSession && matchedSession.wallClockMs > 0
				? matchedSession.wallClockMs
				: ownsSessionTelemetry && matchedSession && matchedSession.agentComputeMs > 0
					? matchedSession.agentComputeMs
					: validBoardCreated > 0 && validBoardUpdated > validBoardCreated
						? validBoardUpdated - validBoardCreated
						: 0;
		const perSliceWallMs = totalWallMs > 0 ? Math.round(totalWallMs / sliceCount) : 0;

		for (const sliceIdx of pendingSliceIndices) {
			const slice = slices[sliceIdx];
			const runId = slice.handle
				? `live-fm:${wsHash16}:${slug}:${slice.handle}`
				: `live-fm:${wsHash16}:${slug}`;
			if (existingRunIds.has(runId)) continue;

			const perSliceCost = sessionHasCost
				? distributeCost4(matchedSession!.costUsd, sliceCount, sliceIdx)
				: 0;
			const perSliceInTokens = sessionHasTokens
				? distributeInteger(matchedSession!.inputTokens, sliceCount, sliceIdx)
				: 0;
			const perSliceOutTokens = sessionHasTokens
				? distributeInteger(matchedSession!.outputTokens, sliceCount, sliceIdx)
				: 0;
			const perSliceCachedTokens = sessionHasTokens
				? distributeInteger(matchedSession!.cacheReadTokens, sliceCount, sliceIdx)
				: 0;

			const evalRes = evaluateBoardOutcome(
				board,
				slice.boardHandle || null,
				verifierHandles,
				workerHandles,
				monitorHandles
			);
			const notesParts = ['source=live_flashmob', `flashmob=${slug}`, `workspace=${wsHash16}`];
			if (slice.handle) notesParts.push(`slice=${slice.handle}`);
			if (evalRes.outcome === 'in_progress') notesParts.push('state=in_progress');
			notesParts.push('synthesized=maestro');

			const normalized = normalizeModelRunRow(
				{
					run_id: runId,
					recorded_at: recordedAt,
					model_id: modelId,
					harness,
					task_type: taskType,
					topology,
					prompt_weight: 'lean',
					slice_count: sliceCount,
					success: evalRes.success ? 1 : 0,
					first_pass: evalRes.firstPass ? 1 : 0,
					score:
						evalRes.outcome === 'in_progress'
							? 0
							: evalRes.checksTotal > 0
								? Math.round((evalRes.checksPassed / evalRes.checksTotal) * 100)
								: evalRes.success
									? 100
									: 0,
					checks_passed: evalRes.checksPassed,
					checks_total: evalRes.checksTotal,
					vvu: evalRes.explicitVvu,
					retries: evalRes.retries,
					rejections: evalRes.rejections,
					wall_clock_ms: perSliceWallMs,
					input_tokens: perSliceInTokens,
					output_tokens: perSliceOutTokens,
					cached_tokens: perSliceCachedTokens,
					cost_usd: perSliceCost,
					pricing_known: sessionHasCost ? 1 : 0,
					tokens_known: sessionHasTokens ? 1 : 0,
					outcome: evalRes.outcome,
					timed_out: 0,
					failure_reason: '',
					task_label: slice.handle ? `${slug}:${slice.handle}` : slug,
					benchmark_id: '',
					persona_id: slice.personaId,
					lane: slice.role,
					work_domain: '',
					run_source: 'live_flashmob',
					workspace_hash: wsHash16,
					notes: notesParts.join(' '),
				},
				true
			);

			if (normalized && !existingRunIds.has(normalized.runId)) {
				existingRunIds.add(runId);
				existingRunIds.add(normalized.runId);
				synthesized.push(normalized);
			}
		}
	}

	return synthesized;
}
