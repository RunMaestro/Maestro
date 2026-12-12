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

import type { CrewModelRunOutcome, CrewModelRunRecord } from '../../../shared/crew/types';
import type { ParsedFlashMobBoard } from './board-parser';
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

function normalizeSlugToken(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
}

function round4(n: number): number {
	return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function extractFlashmobSlugFromNotes(notes: string): string {
	const match = /\bflashmob=([a-z0-9._-]{1,64})\b/i.exec(notes);
	return match ? match[1].toLowerCase() : '';
}

function extractBoardIdFromRunId(runId: string): { wsHash16: string; slug: string } | null {
	if (!runId.startsWith('live-fm:')) return null;
	const parts = runId.split(':');
	if (parts.length < 3) return null;
	const wsHash16 = parts[1].trim().toLowerCase().slice(0, 16);
	const slug = parts[2].trim().toLowerCase();
	if (!slug) return null;
	return { wsHash16, slug };
}

function matchSessionForBoard(
	workspaceLabel: string,
	board: ParsedFlashMobBoard,
	sessions: readonly CrewRawSessionRecord[],
	nowMs: number
): CrewRawSessionRecord | null {
	const targetProj = workspaceLabel.trim().toLowerCase();
	if (!targetProj || sessions.length === 0) return null;

	const boardStart = board.createdAtMs ?? board.updatedAtMs ?? nowMs;
	const boardEnd = board.updatedAtMs ?? board.createdAtMs ?? nowMs;
	const boardHost = (board.plan?.host ?? '').trim().toLowerCase();

	let best: CrewRawSessionRecord | null = null;
	let bestScore = Number.POSITIVE_INFINITY;

	for (const s of sessions) {
		if (!s.project || s.project.trim().toLowerCase() !== targetProj) continue;
		const sStart = s.startedAtMs > 0 ? s.startedAtMs : s.mtimeMs;
		const sEnd = Math.max(s.endedAtMs, s.mtimeMs, sStart);
		if (sEnd <= 0) continue;

		// Distance = 0 if intervals overlap, else gap between nearest endpoints
		let gapMs = 0;
		if (sEnd < boardStart) {
			gapMs = boardStart - sEnd;
		} else if (sStart > boardEnd) {
			gapMs = sStart - boardEnd;
		}
		if (gapMs > SESSION_MATCH_WINDOW_MS) continue;

		// Prefer matching harness & real (non-fallback) model ID & closer timestamp
		const harnessPenalty = boardHost && s.harness && s.harness !== boardHost ? 30 * 60 * 1000 : 0;
		const fallbackPenalty = s.model.endsWith('-default') ? 15 * 60 * 1000 : 0;
		const score = gapMs + harnessPenalty + fallbackPenalty;

		if (score < bestScore) {
			bestScore = score;
			best = s;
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
	workerHandles: ReadonlySet<string>
): BoardOutcomeSummary {
	let approvals = 0;
	let rejections = 0;
	let lastVerdict: 'pass' | 'reject' | null = null;
	let verifierVerdictPosts = 0;
	let explicitVvu = 0;

	const targetHandle = sliceHandle ? sliceHandle.trim().toLowerCase() : null;
	const singleWorkerBoard = workerHandles.size <= 1;

	for (const post of board.posts) {
		const fromLower = post.from.trim().toLowerCase();
		const toLower = post.to.trim().toLowerCase();
		const isCoordinator = fromLower === 'coordinator' || fromLower === 'director';
		const isKnownVerifier = verifierHandles.has(fromLower);
		const isKnownWorker = workerHandles.has(fromLower);

		if (post.explicitVvAward && post.explicitVvAward.vv > 0) {
			if (
				!targetHandle ||
				toLower === targetHandle ||
				(fromLower === targetHandle && !isKnownVerifier)
			) {
				explicitVvu += post.explicitVvAward.vv;
			}
		}

		// Never allow coordinator posts or worker self-posts to approve/reject a slice
		if (isCoordinator) continue;
		if (targetHandle && fromLower === targetHandle) continue;
		const isEligibleVerifier = verifierHandles.size > 0 ? isKnownVerifier : !isKnownWorker;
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
		} else if (post.verdict === 'reject' || post.verdict === 'blocked') {
			verifierVerdictPosts += 1;
			rejections += 1;
			lastVerdict = 'reject';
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

	// Settled failure: explicit verifier rejection, failed gate on a verified slice, or structural board gate failure
	const structuralGateFail = gates.disjointOwnership === 'fail' || gates.idempotentBoard === 'fail';
	if (verifierVerdictPosts > 0 && (lastVerdict === 'reject' || anyGateFail)) {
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

	// Still active / awaiting worker posts or verifier closeout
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
	const existingBoardKeys = new Set<string>();
	const existingLiveSlugs = new Set<string>();

	for (const r of input.existingRuns) {
		existingRunIds.add(r.runId);
		const fromId = extractBoardIdFromRunId(r.runId);
		if (fromId) {
			if (fromId.wsHash16) {
				existingBoardKeys.add(`${fromId.wsHash16}||${fromId.slug}`);
			} else {
				existingLiveSlugs.add(fromId.slug);
			}
		}
		if (r.runSource === 'live_flashmob') {
			const noteSlug = extractFlashmobSlugFromNotes(r.notes);
			if (noteSlug) {
				if (r.workspaceHash) {
					existingBoardKeys.add(`${r.workspaceHash.toLowerCase().slice(0, 16)}||${noteSlug}`);
				} else {
					existingLiveSlugs.add(noteSlug);
				}
			}
		}
	}

	const synthesized: CrewModelRunRecord[] = [];

	for (const ws of input.workspaces) {
		const wsHash16 = ws.workspaceHash.trim().toLowerCase().slice(0, 16);
		if (!wsHash16) continue;

		for (const board of ws.boards) {
			const slug = normalizeSlugToken(board.slug);
			if (!slug) continue;

			// Yield to authoritative CrewFlashMob SQLite records for this board
			if (existingBoardKeys.has(`${wsHash16}||${slug}`) || existingLiveSlugs.has(slug)) {
				continue;
			}

			const matchedSession = matchSessionForBoard(ws.workspaceLabel, board, input.sessions, nowMs);
			const planHost = board.plan?.host ? board.plan.host.trim().toLowerCase() : '';
			// Do not fabricate an `unknown-default` model when neither sessions_cache nor plan.json identifies a harness/model
			if (!matchedSession && !planHost) {
				continue;
			}
			const harness = matchedSession?.harness || planHost || 'unknown';
			const modelId = matchedSession?.model || `${harness}-default`;

			// Collect worker slices (excluding monitors and verifiers) and track verifier handles separately
			const verifierHandles = new Set<string>();
			const workerHandles = new Set<string>();
			const rawSlices: Array<{
				handle: string;
				personaId: string;
				role: string;
			}> = [];

			if (board.plan && board.plan.slices.length > 0) {
				for (const s of board.plan.slices) {
					const handle = normalizeSlugToken(s.handle || s.sliceId);
					if (!handle) continue;
					if (s.kind === 'verifier') {
						verifierHandles.add(handle);
						continue;
					}
					if (s.kind === 'monitor') continue;
					workerHandles.add(handle);
					rawSlices.push({
						handle,
						personaId: (s.personaId ?? '').trim().toLowerCase(),
						role: (s.role ?? '').trim().toLowerCase(),
					});
					if (rawSlices.length >= MAX_SYNTHESIZED_SLICES_PER_BOARD) break;
				}
			}

			if (rawSlices.length === 0 && board.roster.length > 0) {
				for (const entry of board.roster) {
					const handle = normalizeSlugToken(entry.handle);
					if (!handle) continue;
					if (entry.kind === 'verifier') {
						verifierHandles.add(handle);
						continue;
					}
					if (entry.kind === 'monitor') continue;
					workerHandles.add(handle);
					const brief = board.briefs[entry.handle];
					rawSlices.push({
						handle,
						personaId: (brief?.personaName ?? '').trim().toLowerCase(),
						role: entry.role.trim().toLowerCase(),
					});
					if (rawSlices.length >= MAX_SYNTHESIZED_SLICES_PER_BOARD) break;
				}
			}
			// Always index verifier handles from board.roster even when plan.json lacked them
			for (const entry of board.roster) {
				const handle = normalizeSlugToken(entry.handle);
				if (handle && entry.kind === 'verifier') {
					verifierHandles.add(handle);
				}
			}

			// Fallback: single board-level record if plan/roster has no slices
			const slices = rawSlices.length > 0 ? rawSlices : [{ handle: '', personaId: '', role: '' }];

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
				board.updatedAtMs ?? 0,
				matchedSession?.mtimeMs ?? 0,
				board.createdAtMs ?? 0
			);
			if (recordedAtMs <= 0) continue;
			const recordedAt = new Date(recordedAtMs).toISOString();

			// Proportional session attribution across slices (zero fabricated pricing)
			const sessionHasCost = Boolean(matchedSession && matchedSession.costUsd > 0);
			const sessionHasTokens = Boolean(
				matchedSession && matchedSession.inputTokens + matchedSession.outputTokens > 0
			);
			const perSliceCost = sessionHasCost ? round4(matchedSession!.costUsd / sliceCount) : 0;
			const perSliceInTokens = sessionHasTokens
				? Math.round(matchedSession!.inputTokens / sliceCount)
				: 0;
			const perSliceOutTokens = sessionHasTokens
				? Math.round(matchedSession!.outputTokens / sliceCount)
				: 0;
			const perSliceCachedTokens = sessionHasTokens
				? Math.round(matchedSession!.cacheReadTokens / sliceCount)
				: 0;
			const totalWallMs =
				matchedSession && matchedSession.wallClockMs > 0
					? matchedSession.wallClockMs
					: matchedSession && matchedSession.agentComputeMs > 0
						? matchedSession.agentComputeMs
						: board.createdAtMs && board.updatedAtMs && board.updatedAtMs > board.createdAtMs
							? board.updatedAtMs - board.createdAtMs
							: 0;
			const perSliceWallMs = totalWallMs > 0 ? Math.round(totalWallMs / sliceCount) : 0;

			for (const slice of slices) {
				const runId = slice.handle
					? `live-fm:${wsHash16}:${slug}:${slice.handle}`
					: `live-fm:${wsHash16}:${slug}`;
				if (existingRunIds.has(runId)) continue;
				existingRunIds.add(runId);

				const evalRes = evaluateBoardOutcome(
					board,
					slice.handle || null,
					verifierHandles,
					workerHandles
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

				if (normalized) {
					synthesized.push(normalized);
				}
			}
		}
	}

	return synthesized;
}
