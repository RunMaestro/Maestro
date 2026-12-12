/**
 * Source B1 Ingestor: Electron-free CrewFlashMob `board.md` & `plan.json` Parser.
 *
 * Enforces EdgeLord Hard Floor #2 (board.md Post #11 & Post #18):
 * - Reads `.crew/flashmob/<slug>/board.md` (`1 MB` cap / `256 KB` live tail) and
 *   `plan.json` (`512 KB` cap) strictly via FD-pinned `path-safety.ts`.
 * - Scans at most `MAX_FLASHMOB_DIRS = 64` directories per workspace.
 * - Parses closed-marker posts (`<!-- crew-board:v1 ... -->`,
 *   `<!-- post N from=... to=... --> ... <!-- /post -->`), extracts roster,
 *   wire envelopes, review round counts, and evaluates the 3 deterministic
 *   CrewFlashMob landing gates (`disjointOwnership`, `verified1to4`, `idempotentBoard`).
 * - Sanitizes all parsed text (strips bidi/control chars, strips/flags raw HTML
 *   and external Markdown image URLs).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
	MAX_BOARD_BYTES,
	MAX_BOARD_LIVE_TAIL_BYTES,
	MAX_FLASHMOB_DIRS,
	MAX_SIDECAR_BYTES,
} from '../../../shared/crew/constants';
import {
	stripHtmlTagsLinear,
	stripMarkdownImagesAndDangerousLinksLinear,
} from '../../../shared/crew/textSanitize';
import type {
	CrewAcceptanceAuthority,
	CrewBoardAuditGates,
	CrewGateAuditState,
} from '../../../shared/crew/types';
import { redactCrewText } from '../dlp-redactor';
import {
	assertPathContainedInRoot,
	readBoundedFileSync,
	readBoundedJsonSync,
	sanitizeUntrustedText,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Constants & Patterns
// ---------------------------------------------------------------------------

export const MAX_BOARD_POSTS = 200;

const BOARD_HEADER_RE = /<!--\s*crew-board:v1\s+flashmob=([A-Za-z0-9._-]+)\s*-->/;
const POST_OPEN_RE =
	/<!--\s*post\s+(\d+)\s+from=([A-Za-z0-9._-]+)\s+to=([A-Za-z0-9._-]+)([ \t]+[^\r\n>]{1,200})?\s*-->/g;
const POST_ATTR_TS_RE = /\b(?:ts|at|timestamp)=([^\s>]+)/i;
const POST_CLOSE_MARKER = '<!-- /post -->';

/** Matches `Roster: @handle role @handle2 role2 ...` from Post #1. */
const ROSTER_ENTRY_RE = /@([A-Za-z0-9._-]+)\s+([A-Za-z0-9._-]+)/g;

/** Matches Crew wire envelopes (`[RAINMAKER-TASK]`, `[CREW-PUSHBACK id=... severity=...]`, etc.). */
const WIRE_ENVELOPE_RE =
	/\[([A-Z][A-Z0-9_]{2,31}-[A-Z][A-Z0-9_-]{1,31})(?:[ \t]+[^\s\]][^\r\n\]]{0,255})?\]/g;

/** Matches zero-failure tallies like "61 pass / 0 fail" or "0 failed" so they never count as rejections. */
const ZERO_FAIL_TALLY_RE = /\b(?:0|zero|no)\s+fail(?:ed|s|ures?)?\b/gi;

/** Matches explicit rejection/verdict lines aligned with CrewFlashMob `board-audit.js`. */
const REJECTION_VERDICT_RE = /\b(?:CHANGES\s+REQUESTED|REJECTED|NEEDS\s+REVISION|FAIL(?:ED)?)\b/i;
const APPROVAL_VERDICT_RE =
	/\b(?:APPROVED(?:\s+WITH\s+(?:CUTLINE|RECONCILIATION\s+NOTES))?|VERIFIED|PASS(?:ED)?|LGTM)\b/i;

/** Matches explicit signed Tier B VV tag (`vv=12.5 signed_by=rainmaker` or `accepted_by=executive`). */
const EXPLICIT_VV_TAG_RE =
	/\bvv\s*=\s*(\d+(?:\.\d+)?)\b[^\n]{0,80}\b(?:signed_by|accepted_by)\s*=\s*(executive|rainmaker)\b/i;

/** Matches public Crew wire-protocol `[CREW-SYNC ... from=rainmaker|headhoncho|measureup ... vv=12.4]`. */
const CREW_SYNC_VV_RE =
	/\[CREW-SYNC\b[^\]]{0,200}\bfrom=(rainmaker|headhoncho|measureup)\b[^\]]{0,200}\bvv=(\d+(?:\.\d+)?)\b[^\]]*\]/i;

/** Strict single-segment allowlist for FlashMob directory slugs (no `.`, `..`, `/`, or `\`). */
const SAFE_FLASHMOB_SLUG_RE = /^[A-Za-z0-9._-]+$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParsedBoardRosterEntry {
	handle: string;
	role: string;
	kind: 'worker' | 'verifier' | 'monitor';
}

export interface ParsedBoardBrief {
	handle: string;
	personaName: string | null;
	goal: string | null;
	ownedPaths: string[];
	checkedPaths: string[];
	mustNotTouchPaths: string[];
	checksWorkers: string[];
}

export interface ParsedBoardPost {
	postNumber: number;
	from: string;
	to: string;
	body: string;
	wireTags: string[];
	verdict: 'pass' | 'reject' | 'blocked' | 'info';
	explicitVvAward: {
		vv: number;
		acceptedBy: CrewAcceptanceAuthority;
	} | null;
	rawHtmlStrippedCount: number;
	externalImagesBlockedCount: number;
	/** Optional parsed post timestamp (ms since epoch) from post marker `ts=`/`at=` attributes. */
	timestampMs?: number;
}

export interface ParsedFlashMobPlan {
	slug: string | null;
	title: string | null;
	host?: string | null;
	wavesCount: number;
	slices: Array<{
		sliceId: string;
		personaId: string | null;
		handle: string | null;
		role?: string | null;
		kind?: 'worker' | 'verifier' | 'monitor' | null;
		ownedPaths: string[];
		checkerHandle: string | null;
	}>;
}

export interface ParsedFlashMobBoard {
	slug: string;
	hasValidHeader: boolean;
	roster: ParsedBoardRosterEntry[];
	briefs: Record<string, ParsedBoardBrief>;
	posts: ParsedBoardPost[];
	reviewRoundsByWorker: Record<string, number>;
	auditGates: CrewBoardAuditGates;
	truncated: boolean;
	liveTailOnly: boolean;
	boardParseWarning: string | null;
	rawHtmlStrippedCount: number;
	externalImagesBlockedCount: number;
	plan: ParsedFlashMobPlan | null;
	/** File creation timestamp (`birthtimeMs`, clamped <= `updatedAtMs`) when read from disk. */
	createdAtMs?: number;
	/** File modification timestamp (`mtimeMs`) when read from disk; undefined for raw string parses. */
	updatedAtMs?: number;
}

export interface WorkspaceFlashMobScanResult {
	boards: ParsedFlashMobBoard[];
	dirsScanned: number;
	dirsOmitted: number;
	warnings: string[];
}

export interface ParseBoardOptions {
	fallbackSlug?: string;
	truncated?: boolean;
	liveTailOnly?: boolean;
	plan?: ParsedFlashMobPlan | null;
	createdAtMs?: number;
	updatedAtMs?: number;
}

// ---------------------------------------------------------------------------
// Sanitization Helpers
// ---------------------------------------------------------------------------

/**
 * Sanitize untrusted board body text:
 * 1. Strip bidi overrides and unsafe C0/C1 control characters.
 * 2. Block external Markdown image URLs (`![alt](https://...)`).
 * 3. Strip raw HTML tags (`<script>`, `<svg onload=...>`, `<img ...>`, etc.).
 * 4. Apply shared Crew DLP scrubber (secrets, PANs, SSNs, emails, raw home paths).
 */
export function sanitizeBoardText(raw: string): {
	text: string;
	rawHtmlStrippedCount: number;
	externalImagesBlockedCount: number;
} {
	let text = sanitizeUntrustedText(raw, { preserveNewlines: true });

	const mdRes = stripMarkdownImagesAndDangerousLinksLinear(text, { mode: 'board' });
	text = mdRes.text;
	const externalImagesBlockedCount = mdRes.blockedCount;

	const htmlRes = stripHtmlTagsLinear(text);
	text = htmlRes.text;
	const rawHtmlStrippedCount = htmlRes.strippedCount;

	text = redactCrewText(text, { preserveNewlines: true }).text;
	return { text: text.trim(), rawHtmlStrippedCount, externalImagesBlockedCount };
}

function splitPathList(rawLine: string): string[] {
	return rawLine
		.split(/[,;]/)
		.map((s) => s.trim().replace(/^`|`$/g, '').replace(/\\/g, '/').replace(/\/+$/, ''))
		.filter((s) => s.length > 0 && s.toLowerCase() !== 'none');
}

function pathsOverlap(a: string, b: string): boolean {
	if (a === b) return true;
	if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
	return false;
}

function classifyRosterKind(handle: string, role: string): 'worker' | 'verifier' | 'monitor' {
	const r = role.toLowerCase();
	const h = handle.toLowerCase();
	if (r === 'monitor' || h === 'monitor') return 'monitor';
	if (
		r === 'verify' ||
		r === 'verifier' ||
		r === 'audit' ||
		h.includes('verifier') ||
		h.includes('auditor') ||
		h.includes('postmortem')
	) {
		return 'verifier';
	}
	return 'worker';
}

// ---------------------------------------------------------------------------
// Core Board Parser & 3-Gate Evaluator
// ---------------------------------------------------------------------------

/**
 * Parse a CrewFlashMob `board.md` text stream and evaluate the 3 deterministic
 * landing gates (`disjointOwnership`, `verified1to4`, `idempotentBoard`).
 */
export function parseBoardMarkdown(
	rawText: string,
	options: ParseBoardOptions = {}
): ParsedFlashMobBoard {
	const cleaned = sanitizeUntrustedText(rawText, { preserveNewlines: true });
	const headerMatch = cleaned.match(BOARD_HEADER_RE);
	const hasValidHeader = headerMatch !== null;
	const slug = headerMatch?.[1] ?? options.fallbackSlug ?? 'unknown-flashmob';

	const posts: ParsedBoardPost[] = [];
	const roster: ParsedBoardRosterEntry[] = [];
	const briefs: Record<string, ParsedBoardBrief> = {};
	const reviewRoundsByWorker: Record<string, number> = {};

	let totalHtmlStripped = 0;
	let totalImagesBlocked = 0;
	let boardParseWarning: string | null = null;
	let hasDuplicateOrOutOfOrderPost = false;
	let hasUnclosedPost = false;

	const seenPostNumbers = new Set<number>();
	let lastPostNumber = 0;

	const openMatches = Array.from(cleaned.matchAll(POST_OPEN_RE));
	for (let i = 0; i < openMatches.length && posts.length < MAX_BOARD_POSTS; i++) {
		const m = openMatches[i];
		const postNumber = Number(m[1]);
		const from = sanitizeUntrustedText(m[2], { preserveNewlines: false, maxChars: 64 });
		const to = sanitizeUntrustedText(m[3], { preserveNewlines: false, maxChars: 64 });
		let postTimestampMs: number | undefined;
		if (m[4]) {
			const tsMatch = POST_ATTR_TS_RE.exec(m[4]);
			if (tsMatch) {
				const rawTs = tsMatch[1].replace(/^['"]|['"]$/g, '');
				const asNum = Number(rawTs);
				if (Number.isFinite(asNum) && asNum > 0) {
					postTimestampMs = Math.round(asNum);
				} else {
					const parsedDate = Date.parse(rawTs);
					if (Number.isFinite(parsedDate) && parsedDate > 0) {
						postTimestampMs = Math.round(parsedDate);
					}
				}
			}
		}
		const bodyStart = (m.index ?? 0) + m[0].length;
		const nextOpenStart =
			i + 1 < openMatches.length ? (openMatches[i + 1].index ?? cleaned.length) : cleaned.length;

		const closeIdx = cleaned.indexOf(POST_CLOSE_MARKER, bodyStart);
		if (closeIdx === -1 || closeIdx > nextOpenStart) {
			hasUnclosedPost = true;
			boardParseWarning = 'partial_write_pending';
			continue;
		}

		if (seenPostNumbers.has(postNumber) || postNumber <= lastPostNumber) {
			hasDuplicateOrOutOfOrderPost = true;
		}
		seenPostNumbers.add(postNumber);
		lastPostNumber = Math.max(lastPostNumber, postNumber);

		const rawBody = cleaned.slice(bodyStart, closeIdx);
		const sanitized = sanitizeBoardText(rawBody);
		totalHtmlStripped += sanitized.rawHtmlStrippedCount;
		totalImagesBlocked += sanitized.externalImagesBlockedCount;

		// Extract wire envelopes
		const wireTags: string[] = [];
		for (const wm of sanitized.text.matchAll(WIRE_ENVELOPE_RE)) {
			const tag = `[${wm[1]}]`;
			if (!wireTags.includes(tag)) wireTags.push(tag);
		}

		// Determine verdict (uppercase BLOCKED status only, so prose like "vector blocked" never overrides APPROVED;
		// strip zero-failure tallies like "61 pass / 0 fail" before testing REJECTION_VERDICT_RE)
		const verdictText = sanitized.text.replace(ZERO_FAIL_TALLY_RE, '');
		let verdict: ParsedBoardPost['verdict'] = 'info';
		if (/\bBLOCKED\b/.test(verdictText)) {
			verdict = 'blocked';
		} else if (REJECTION_VERDICT_RE.test(verdictText)) {
			verdict = 'reject';
		} else if (APPROVAL_VERDICT_RE.test(verdictText)) {
			verdict = 'pass';
		}

		// Optional explicit signed Tier B VV tag or public [CREW-SYNC ... from=rainmaker|headhoncho|measureup ... vv=N]
		let explicitVvAward: ParsedBoardPost['explicitVvAward'] = null;
		if (verdict === 'pass') {
			const vvMatch = sanitized.text.match(EXPLICIT_VV_TAG_RE);
			if (vvMatch) {
				const vv = Number(vvMatch[1]);
				const acceptedBy = vvMatch[2].toLowerCase() as CrewAcceptanceAuthority;
				if (Number.isFinite(vv) && vv > 0) {
					explicitVvAward = { vv, acceptedBy };
				}
			} else {
				const syncMatch = sanitized.text.match(CREW_SYNC_VV_RE);
				if (syncMatch) {
					const issuer = syncMatch[1].toLowerCase();
					const vv = Number(syncMatch[2]);
					if (Number.isFinite(vv) && vv > 0) {
						const acceptedBy: CrewAcceptanceAuthority =
							issuer === 'headhoncho' ? 'executive' : 'rainmaker';
						explicitVvAward = { vv, acceptedBy };
					}
				}
			}
		}

		// Post #1 Roster line
		if (postNumber === 1 || /^Roster:/im.test(sanitized.text)) {
			const rosterLine = sanitized.text.match(/^Roster:\s*(.+)$/im);
			if (rosterLine) {
				for (const rm of rosterLine[1].matchAll(ROSTER_ENTRY_RE)) {
					const handle = rm[1];
					const role = rm[2];
					if (!roster.some((r) => r.handle === handle)) {
						roster.push({
							handle,
							role,
							kind: classifyRosterKind(handle, role),
						});
					}
				}
			}
		}

		// Coordinator brief extraction
		if (from === 'coordinator' && to !== 'all') {
			const personaMatch = sanitized.text.match(/^You are\s+([A-Za-z0-9_-]+)/im);
			const goalMatch = sanitized.text.match(/^Goal:\s*(.+)$/im);
			const ownMatch = sanitized.text.match(/^You own:\s*(.+)$/im);
			const checkMatch = sanitized.text.match(/^You check:\s*(.+)$/im);
			const forbidMatch = sanitized.text.match(/^You must not touch:\s*(.+)$/im);
			const checksWorkersMatch = sanitized.text.match(/^Check these workers:\s*(.+)$/im);

			const checksWorkers = checksWorkersMatch
				? checksWorkersMatch[1]
						.split(/[,;\s]+/)
						.map((w) => w.trim().replace(/^@/, ''))
						.filter(Boolean)
				: [];

			briefs[to] = {
				handle: to,
				personaName: personaMatch ? personaMatch[1] : null,
				goal: goalMatch ? goalMatch[1].trim() : null,
				ownedPaths: ownMatch ? splitPathList(ownMatch[1]) : [],
				checkedPaths: checkMatch ? splitPathList(checkMatch[1]) : [],
				mustNotTouchPaths: forbidMatch ? splitPathList(forbidMatch[1]) : [],
				checksWorkers,
			};
		}

		// Track review rounds from verifier/auditor posts targeting a worker slice (never coordinator status reports)
		if (
			from !== 'coordinator' &&
			to !== 'all' &&
			to !== 'coordinator' &&
			(verdict === 'pass' || verdict === 'reject')
		) {
			reviewRoundsByWorker[to] = (reviewRoundsByWorker[to] ?? 0) + 1;
		}

		posts.push({
			postNumber,
			from,
			to,
			body: sanitized.text,
			wireTags,
			verdict,
			explicitVvAward,
			rawHtmlStrippedCount: sanitized.rawHtmlStrippedCount,
			externalImagesBlockedCount: sanitized.externalImagesBlockedCount,
			...(postTimestampMs !== undefined ? { timestampMs: postTimestampMs } : {}),
		});
	}

	// Evaluate the 3 deterministic CrewFlashMob landing gates
	const auditGates = evaluateBoardAuditGates({
		hasValidHeader,
		hasDuplicateOrOutOfOrderPost,
		hasUnclosedPost,
		postsCount: posts.length,
		roster,
		briefs,
	});

	if (!boardParseWarning && options.truncated) {
		boardParseWarning = options.liveTailOnly ? 'live_tail_window' : 'board_size_capped';
	}

	return {
		slug,
		hasValidHeader,
		roster,
		briefs,
		posts,
		reviewRoundsByWorker,
		auditGates,
		truncated: options.truncated ?? false,
		liveTailOnly: options.liveTailOnly ?? false,
		boardParseWarning,
		rawHtmlStrippedCount: totalHtmlStripped,
		externalImagesBlockedCount: totalImagesBlocked,
		plan: options.plan ?? null,
		...(typeof options.createdAtMs === 'number' && Number.isFinite(options.createdAtMs)
			? { createdAtMs: options.createdAtMs }
			: {}),
		...(typeof options.updatedAtMs === 'number' && Number.isFinite(options.updatedAtMs)
			? { updatedAtMs: options.updatedAtMs }
			: {}),
	};
}

function evaluateBoardAuditGates(input: {
	hasValidHeader: boolean;
	hasDuplicateOrOutOfOrderPost: boolean;
	hasUnclosedPost: boolean;
	postsCount: number;
	roster: readonly ParsedBoardRosterEntry[];
	briefs: Readonly<Record<string, ParsedBoardBrief>>;
}): CrewBoardAuditGates {
	// Gate 1: disjointOwnership
	let disjointOwnership: CrewGateAuditState = 'unknown';
	const ownershipEntries = Object.values(input.briefs).filter((b) => b.ownedPaths.length > 0);
	if (ownershipEntries.length > 0) {
		let hasOverlap = false;
		for (let i = 0; i < ownershipEntries.length && !hasOverlap; i++) {
			for (let j = i + 1; j < ownershipEntries.length && !hasOverlap; j++) {
				for (const pathA of ownershipEntries[i].ownedPaths) {
					for (const pathB of ownershipEntries[j].ownedPaths) {
						if (pathsOverlap(pathA, pathB)) {
							hasOverlap = true;
							break;
						}
					}
					if (hasOverlap) break;
				}
			}
		}
		disjointOwnership = hasOverlap ? 'fail' : 'pass';
	}

	// Gate 2: verified1to4 (every worker covered by a distinct verifier, each verifier checks 1..4 workers)
	let verified1to4: CrewGateAuditState = 'unknown';
	const verifierBriefs = Object.values(input.briefs).filter((b) => b.checksWorkers.length > 0);
	const workerHandles = new Set<string>();
	for (const r of input.roster) {
		if (r.kind === 'worker') workerHandles.add(r.handle);
	}
	for (const b of Object.values(input.briefs)) {
		if (b.ownedPaths.length > 0 && b.checksWorkers.length === 0) {
			workerHandles.add(b.handle);
		}
	}

	if (workerHandles.size > 0 || verifierBriefs.length > 0) {
		const coveredWorkers = new Set<string>();
		let verifierRuleViolated = false;

		for (const vb of verifierBriefs) {
			const uniqueTargets = new Set(vb.checksWorkers);
			if (uniqueTargets.size < 1 || uniqueTargets.size > 4) {
				verifierRuleViolated = true;
			}
			if (uniqueTargets.has(vb.handle)) {
				verifierRuleViolated = true; // Self-verification forbidden
			}
			for (const target of uniqueTargets) {
				coveredWorkers.add(target);
			}
		}

		const allWorkersCovered =
			workerHandles.size > 0 && Array.from(workerHandles).every((w) => coveredWorkers.has(w));
		verified1to4 = !verifierRuleViolated && allWorkersCovered ? 'pass' : 'fail';
	}

	// Gate 3: idempotentBoard
	let idempotentBoard: CrewGateAuditState = 'unknown';
	if (input.postsCount > 0 || input.hasUnclosedPost || input.hasDuplicateOrOutOfOrderPost) {
		idempotentBoard =
			input.hasValidHeader && !input.hasDuplicateOrOutOfOrderPost && !input.hasUnclosedPost
				? 'pass'
				: 'fail';
	}

	return {
		disjointOwnership,
		verified1to4,
		idempotentBoard,
	};
}

// ---------------------------------------------------------------------------
// Workspace Disk Readers
// ---------------------------------------------------------------------------

function parsePlanJsonObject(
	raw: Record<string, unknown>,
	fallbackSlug: string
): ParsedFlashMobPlan {
	const slug =
		typeof raw.slug === 'string' && raw.slug.trim()
			? raw.slug.trim()
			: typeof raw.name === 'string' && raw.name.trim()
				? raw.name.trim()
				: fallbackSlug;
	const title =
		typeof raw.title === 'string' && raw.title.trim()
			? sanitizeUntrustedText(raw.title.trim(), { preserveNewlines: false, maxChars: 200 })
			: null;
	const host =
		typeof raw.host === 'string' && raw.host.trim()
			? sanitizeUntrustedText(raw.host.trim().toLowerCase(), {
					preserveNewlines: false,
					maxChars: 32,
				})
			: null;
	const rawSlices = Array.isArray(raw.slices)
		? raw.slices
		: Array.isArray(raw.workers)
			? raw.workers
			: Array.isArray(raw.members)
				? raw.members
				: [];
	const slices: ParsedFlashMobPlan['slices'] = [];
	for (const entry of rawSlices) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		const handle = typeof rec.handle === 'string' ? rec.handle : null;
		const sliceId =
			typeof rec.sliceId === 'string'
				? rec.sliceId
				: typeof rec.id === 'string'
					? rec.id
					: handle
						? handle
						: `slice-${slices.length + 1}`;
		const personaId =
			typeof rec.personaId === 'string'
				? rec.personaId
				: typeof rec.persona === 'string'
					? rec.persona
					: typeof rec.basisPersona === 'string'
						? rec.basisPersona
						: null;
		const rawRole = typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : null;
		const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
		const kind: 'worker' | 'verifier' | 'monitor' | null =
			rawKind === 'worker' || rawKind === 'verifier' || rawKind === 'monitor' ? rawKind : null;
		const rawOwned = Array.isArray(rec.ownedPaths)
			? rec.ownedPaths
			: Array.isArray(rec.owns)
				? rec.owns
				: [];
		const ownedPaths = rawOwned.filter((p): p is string => typeof p === 'string').slice(0, 64);
		const checkerHandle =
			typeof rec.checkerHandle === 'string'
				? rec.checkerHandle
				: typeof rec.checker === 'string'
					? rec.checker
					: null;
		slices.push({
			sliceId: sanitizeUntrustedText(sliceId, { preserveNewlines: false, maxChars: 80 }),
			personaId: personaId
				? sanitizeUntrustedText(personaId, { preserveNewlines: false, maxChars: 64 })
				: null,
			handle: handle
				? sanitizeUntrustedText(handle, { preserveNewlines: false, maxChars: 64 })
				: null,
			role: rawRole
				? sanitizeUntrustedText(rawRole, { preserveNewlines: false, maxChars: 48 })
				: null,
			kind,
			ownedPaths,
			checkerHandle: checkerHandle
				? sanitizeUntrustedText(checkerHandle, { preserveNewlines: false, maxChars: 64 })
				: null,
		});
	}
	const wavesCount = Array.isArray(raw.waves)
		? raw.waves.length
		: typeof raw.wavesCount === 'number'
			? raw.wavesCount
			: 1;

	return { slug, title, host, wavesCount, slices };
}

/**
 * Read a single FlashMob directory (`board.md` + optional `plan.json`) strictly
 * bounded and contained within `workspaceRoot`.
 */
export function readFlashMobBoard(
	workspaceRoot: string,
	slug: string,
	options: { liveTail?: boolean } = {}
): ParsedFlashMobBoard | null {
	if (
		typeof slug !== 'string' ||
		!SAFE_FLASHMOB_SLUG_RE.test(slug) ||
		slug === '.' ||
		slug === '..'
	) {
		return null;
	}

	const flashmobRoot = path.join(workspaceRoot, '.crew', 'flashmob');
	const rootCheck = assertPathContainedInRoot(flashmobRoot, workspaceRoot);
	if (!rootCheck.ok) return null;

	const flashmobDir = path.join(rootCheck.realPath, slug);
	const dirCheck = assertPathContainedInRoot(flashmobDir, rootCheck.realPath);
	if (!dirCheck.ok) return null;

	const boardPath = path.join(dirCheck.realPath, 'board.md');
	const maxBytes = options.liveTail ? MAX_BOARD_LIVE_TAIL_BYTES : MAX_BOARD_BYTES;
	const boardRead = readBoundedFileSync(boardPath, {
		allowedRoot: rootCheck.realPath,
		maxBytes,
		mode: options.liveTail ? 'tail' : 'head',
	});
	if (!boardRead.ok) return null;

	let plan: ParsedFlashMobPlan | null = null;
	const planPath = path.join(dirCheck.realPath, 'plan.json');
	const planRead = readBoundedJsonSync<Record<string, unknown>>(planPath, {
		allowedRoot: rootCheck.realPath,
		maxBytes: MAX_SIDECAR_BYTES,
	});
	if (planRead.ok && planRead.value && typeof planRead.value === 'object') {
		plan = parsePlanJsonObject(planRead.value, slug);
	}

	let createdAtMs: number | undefined;
	let updatedAtMs: number | undefined;
	try {
		const st = fs.lstatSync(boardPath);
		if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) {
			updatedAtMs = Math.round(st.mtimeMs);
		}
		if (Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0) {
			const birth = Math.round(st.birthtimeMs);
			createdAtMs = updatedAtMs !== undefined ? Math.min(birth, updatedAtMs) : birth;
		} else if (updatedAtMs !== undefined) {
			createdAtMs = updatedAtMs;
		}
	} catch {
		createdAtMs = undefined;
		updatedAtMs = undefined;
	}

	return parseBoardMarkdown(boardRead.content, {
		fallbackSlug: slug,
		truncated: boardRead.truncated,
		liveTailOnly: Boolean(options.liveTail && boardRead.truncated),
		plan,
		createdAtMs,
		updatedAtMs,
	});
}

/**
 * Scan `<workspaceRoot>/.crew/flashmob/` for FlashMob boards, strictly capped at
 * `MAX_FLASHMOB_DIRS = 64` directories per workspace (EdgeLord Floor #2).
 */
export function scanWorkspaceFlashMobs(
	workspaceRoot: string,
	options: { liveTail?: boolean; maxDirs?: number } = {}
): WorkspaceFlashMobScanResult {
	const flashmobRoot = path.join(workspaceRoot, '.crew', 'flashmob');
	const rootCheck = assertPathContainedInRoot(flashmobRoot, workspaceRoot);
	if (!rootCheck.ok) {
		return { boards: [], dirsScanned: 0, dirsOmitted: 0, warnings: [] };
	}

	const warnings: string[] = [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(rootCheck.realPath, { withFileTypes: true });
	} catch (err) {
		return {
			boards: [],
			dirsScanned: 0,
			dirsOmitted: 0,
			warnings: [
				`Failed to list .crew/flashmob: ${err instanceof Error ? err.message : String(err)}`,
			],
		};
	}

	const validDirs: string[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink()) {
			warnings.push(`Refused symlink directory inside .crew/flashmob: ${entry.name}`);
			continue;
		}
		if (entry.isDirectory()) {
			validDirs.push(entry.name);
		}
	}

	validDirs.sort((a, b) => a.localeCompare(b));
	const cap = Math.max(1, Math.min(options.maxDirs ?? MAX_FLASHMOB_DIRS, MAX_FLASHMOB_DIRS));
	const dirsToScan = validDirs.slice(0, cap);
	const dirsOmitted = Math.max(0, validDirs.length - dirsToScan.length);

	const boards: ParsedFlashMobBoard[] = [];
	for (const slug of dirsToScan) {
		const parsed = readFlashMobBoard(workspaceRoot, slug, { liveTail: options.liveTail });
		if (parsed) {
			boards.push(parsed);
		}
	}

	return {
		boards,
		dirsScanned: dirsToScan.length,
		dirsOmitted,
		warnings,
	};
}
