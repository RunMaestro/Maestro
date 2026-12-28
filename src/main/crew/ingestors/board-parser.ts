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
	CrewTurnCapAlert,
} from '../../../shared/crew/types';
import { isRecord } from '../../../shared/typeGuards';
import { parseTimestampMs } from '../crew-math-utils';
import { redactCrewText } from '../dlp-redactor';
import { matchesOwnershipPath } from '../diff-attribution';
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
const MAX_TURN_CAP_ALERTS = 12;
const MAX_PLAN_SLICES = 256;
const MAX_OWNERSHIP_AUDIT_CLAIMS = 200_000;
const MAX_OWNERSHIP_WILDCARD_CHECKS = 4096;

/** Bounded literal turn-cap phrases aligned with CrewFlashMob `report-aggregate.js`. */
const TURN_CAP_PHRASES: readonly string[] = [
	'error_max_turns',
	'reached max turns',
	'reached the maximum number of turns',
	'max_turns exceeded',
	'max turns exceeded',
	'hit turn limit',
	'hit its turn limit',
	'turn cap hit',
	'turn cap reached',
	'turn limit reached',
	'stopped at max turns',
	'exhausted turn cap',
	'exhausted turn limit',
];

const SAFE_ALERT_HANDLE_RE = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TURN_RATIO_RE = /\b(\d{1,5})\s*\/\s*(\d{1,5})\s*turns?\b/i;
const TURN_COUNT_RE = /\bturns?\s*[=:]\s*(\d{1,5})\b/i;
const TURN_LIMIT_RE = /\b(?:limit|cap|max_turns|maxturns)\s*[=:]\s*(\d{1,5})\b/i;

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
/** Tentative / non-final phrases that must NOT be classified as a final approval verdict. */
const TENTATIVE_VERDICT_RE =
	/\b(?:review\s+pending|pending\s+review|ready\s+for\s+review|awaiting\s+review|needs\s+review|work\s+in\s+progress)\b/i;
/** Negated approval phrases that must NOT be classified as approval. */
const NEGATED_APPROVAL_RE = /\bnot\s+(?:approved|verified|passed|lgtm)\b/i;
/** Explicit board-protocol approval verdicts (never prose like "Tests pass; review pending"). */
const APPROVAL_VERDICT_RE =
	/(?:\b(?:APPROVED(?:\s+WITH\s+(?:CUTLINE|RECONCILIATION\s+NOTES|NOTES))?|PASS\s+WITH\s+NOTES|LGTM)\b|(?:^|[\r\n])\s*(?:\[[^\]]+\]\s*)?(?:VERDICT|STATUS)\s*[:=]\s*(?:PASS(?:ED)?|VERIFIED|APPROVED)\b)/i;
/** Case-sensitive uppercase protocol verdict markers (`PASS` / `VERIFIED` at line start or after `:`/`/`). */
const APPROVAL_UPPER_PROTOCOL_RE =
	/(?:(?:^|[\r\n])\s*(?:\[[^\]]+\]\s*)?(?:PASS|VERIFIED)(?:$|[\s.,!(:;-])|(?:\/|:)\s*PASS\b)/;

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
	recommendedMaxTurns?: number;
	/** Set true when plan.json slice count (`> MAX_PLAN_SLICES`) or per-worker `ownedPaths` (`> 64`) was truncated. */
	incompletePlan?: boolean;
	slices: Array<{
		sliceId: string;
		personaId: string | null;
		handle: string | null;
		role?: string | null;
		kind?: 'worker' | 'verifier' | 'monitor' | null;
		ownedPaths: string[];
		checkerHandle: string | null;
		recommendedMaxTurns?: number;
	}>;
}

/** Same shape Crew HQ and the CLI show on a task (`CrewTaskSession.turnCapAlerts`). */
export type ParsedBoardTurnCapAlert = CrewTurnCapAlert;

export interface ParsedBoardSliceVerdictSummary {
	/** Latest decisive verifier verdict for this slice across all audited closed posts. */
	lastVerdict: 'pass' | 'reject' | 'blocked' | null;
	lastVerdictPostNumber: number;
	approvals: number;
	rejections: number;
	verifierVerdictPosts: number;
	reworkOpenAfterLastReject: boolean;
	explicitVvu: number;
	explicitVvAcceptedBy: CrewAcceptanceAuthority | null;
}

export interface ParsedFlashMobBoard {
	slug: string;
	hasValidHeader: boolean;
	roster: ParsedBoardRosterEntry[];
	briefs: Record<string, ParsedBoardBrief>;
	posts: ParsedBoardPost[];
	reviewRoundsByWorker: Record<string, number>;
	/**
	 * Per-slice verdict summaries (keyed by lowercase target handle, plus `'*'` for board-wide)
	 * derived across ALL audited closed posts, including posts beyond `MAX_BOARD_POSTS`.
	 */
	sliceVerdicts?: Record<string, ParsedBoardSliceVerdictSummary>;
	/** Count of audited closed posts beyond `MAX_BOARD_POSTS` omitted from `posts`. */
	postsOmittedCount?: number;
	/** Optional bounded turn-cap alerts detected in closed board posts (`postNumber > 1`, capped at 12). */
	turnCapAlerts?: ParsedBoardTurnCapAlert[];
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
	planUnavailable?: boolean;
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

function normalizeOwnershipPattern(raw: string): string {
	return raw
		.trim()
		.replace(/^`|`$/g, '')
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.replace(/\/+$/, '');
}

function isValidOwnershipPattern(normalized: string): boolean {
	if (!normalized || normalized.startsWith('/')) return false;
	const segs = normalized.split('/');
	if (segs.length > 64) return false;
	return !segs.some((s) => s === '..');
}

function hasWildcardChars(pattern: string): boolean {
	return pattern.includes('*') || pattern.includes('?');
}

function literalPrefixSegments(pattern: string): string[] {
	const segs = pattern.split('/').filter((s) => s.length > 0);
	const out: string[] = [];
	for (const seg of segs) {
		if (hasWildcardChars(seg)) break;
		out.push(seg);
	}
	return out;
}

function compareOwnershipPatterns(a: string, b: string): 'overlap' | 'disjoint' | 'unknown' {
	if (a === b) return 'overlap';
	const aWild = hasWildcardChars(a);
	const bWild = hasWildcardChars(b);

	if (!aWild && !bWild) {
		return a.startsWith(`${b}/`) || b.startsWith(`${a}/`) ? 'overlap' : 'disjoint';
	}

	if (aWild !== bWild) {
		const glob = aWild ? a : b;
		const lit = aWild ? b : a;
		if (matchesOwnershipPath(lit, glob)) return 'overlap';

		const gPref = literalPrefixSegments(glob);
		const lSegs = lit.split('/').filter((s) => s.length > 0);
		const minLen = Math.min(gPref.length, lSegs.length);
		for (let i = 0; i < minLen; i++) {
			if (gPref[i] !== lSegs[i]) return 'disjoint';
		}

		// Every path matched by `glob` lives beneath `lit/`
		if (gPref.length >= lSegs.length) {
			return 'overlap';
		}

		// Check if any descendant of `lit` can match `glob`
		const gSegs = glob.split('/').filter((s) => s.length > 0);
		const hasGlobstar = gSegs.includes('**');
		if (!hasGlobstar && gSegs.length <= lSegs.length) {
			// `lit` itself did not match `glob`, and descendants have strictly more segments than `glob`
			return 'disjoint';
		}

		if (
			matchesOwnershipPath(`${lit}/__probe__`, glob) ||
			matchesOwnershipPath(`${lit}/__probe__/file.ts`, glob)
		) {
			return 'overlap';
		}
		return 'unknown';
	}

	// Both patterns contain wildcards
	const aPref = literalPrefixSegments(a);
	const bPref = literalPrefixSegments(b);
	const minLen = Math.min(aPref.length, bPref.length);
	for (let i = 0; i < minLen; i++) {
		if (aPref[i] !== bPref[i]) return 'disjoint';
	}
	if (a === '**' || b === '**') return 'overlap';
	if (a.endsWith('/**') && b.startsWith(a.slice(0, -2))) return 'overlap';
	if (b.endsWith('/**') && a.startsWith(b.slice(0, -2))) return 'overlap';
	return 'unknown';
}

interface OwnershipTrieNode {
	owner: string | null;
	subtreeOwner: string | '__MULTI__' | null;
	children: Map<string, OwnershipTrieNode>;
}

function evaluateDisjointOwnership(
	ownershipEntries: ReadonlyArray<{ handle: string; ownedPaths: readonly string[] }>
): CrewGateAuditState {
	if (ownershipEntries.length === 0) return 'unknown';

	const root: OwnershipTrieNode = { owner: null, subtreeOwner: null, children: new Map() };
	const wildcardClaims: Array<{ owner: string; pattern: string; prefix: string[] }> = [];
	let totalClaims = 0;
	let hasUnknown = false;

	for (const brief of ownershipEntries) {
		const owner = brief.handle.toLowerCase();
		const seenForOwner = new Set<string>();
		for (const rawPath of brief.ownedPaths) {
			const norm = normalizeOwnershipPattern(rawPath);
			if (!norm) continue;
			if (!isValidOwnershipPattern(norm)) {
				hasUnknown = true;
				continue;
			}
			if (seenForOwner.has(norm)) continue;
			seenForOwner.add(norm);

			totalClaims += 1;
			if (totalClaims > MAX_OWNERSHIP_AUDIT_CLAIMS) {
				hasUnknown = true;
				break;
			}

			if (hasWildcardChars(norm)) {
				wildcardClaims.push({ owner, pattern: norm, prefix: literalPrefixSegments(norm) });
				continue;
			}

			const segs = norm.split('/').filter((s) => s.length > 0);
			if (segs.length === 0) continue;

			let node = root;
			for (let i = 0; i < segs.length; i++) {
				if (node.owner !== null && node.owner !== owner) {
					return 'fail';
				}
				const seg = segs[i];
				let child = node.children.get(seg);
				if (!child) {
					child = { owner: null, subtreeOwner: owner, children: new Map() };
					node.children.set(seg, child);
				} else if (child.subtreeOwner !== owner) {
					child.subtreeOwner = '__MULTI__';
				}
				node = child;
			}

			if (node.owner !== null && node.owner !== owner) {
				return 'fail';
			}
			if (node.subtreeOwner !== null && node.subtreeOwner !== owner) {
				return 'fail';
			}
			node.owner = owner;
		}
		if (totalClaims > MAX_OWNERSHIP_AUDIT_CLAIMS) break;
	}

	// Check wildcard claims against literal trie entries (bounded)
	let wildcardChecks = 0;
	const hasLiteralTrieEntries = root.owner !== null || root.children.size > 0;
	if (hasLiteralTrieEntries) {
		for (let i = 0; i < wildcardClaims.length; i++) {
			const wc = wildcardClaims[i];

			// 1. Descend trie along wildcard's literal prefix; any ancestor owned by another owner overlaps
			let node: OwnershipTrieNode | undefined = root;
			for (const seg of wc.prefix) {
				if (!node) break;
				if (node.owner !== null && node.owner !== wc.owner) {
					return 'fail';
				}
				node = node.children.get(seg);
			}
			if (node) {
				if (node.owner !== null && node.owner !== wc.owner) {
					return 'fail';
				}
				// Walk candidate literals under this prefix subtree
				const stack: Array<{ cur: OwnershipTrieNode; pathSegs: string[] }> = [
					{ cur: node, pathSegs: [...wc.prefix] },
				];
				while (stack.length > 0) {
					const frame = stack.pop()!;
					if (frame.cur.owner !== null && frame.cur.owner !== wc.owner) {
						wildcardChecks += 1;
						if (wildcardChecks > MAX_OWNERSHIP_WILDCARD_CHECKS) {
							hasUnknown = true;
							break;
						}
						const litPath = frame.pathSegs.join('/');
						const cmp = compareOwnershipPatterns(wc.pattern, litPath);
						if (cmp === 'overlap') return 'fail';
						if (cmp === 'unknown') hasUnknown = true;
					}
					if (frame.cur.subtreeOwner === wc.owner) continue;
					for (const [seg, child] of frame.cur.children.entries()) {
						wildcardChecks += 1;
						if (wildcardChecks > MAX_OWNERSHIP_WILDCARD_CHECKS) {
							hasUnknown = true;
							break;
						}
						stack.push({ cur: child, pathSegs: [...frame.pathSegs, seg] });
					}
					if (wildcardChecks > MAX_OWNERSHIP_WILDCARD_CHECKS) break;
				}
			}
			if (wildcardChecks > MAX_OWNERSHIP_WILDCARD_CHECKS) break;
		}
	}

	// 2. Group wildcard claims by owner before comparing cross-owner pairs so same-owner
	//    wildcards require zero pair scans and every pair check counts against the budget.
	if (wildcardChecks <= MAX_OWNERSHIP_WILDCARD_CHECKS && wildcardClaims.length > 1) {
		const wildcardsByOwner = new Map<string, typeof wildcardClaims>();
		for (const wc of wildcardClaims) {
			let list = wildcardsByOwner.get(wc.owner);
			if (!list) {
				list = [];
				wildcardsByOwner.set(wc.owner, list);
			}
			list.push(wc);
		}
		if (wildcardsByOwner.size >= 2) {
			const ownerGroups = Array.from(wildcardsByOwner.values());
			outer: for (let g1 = 0; g1 < ownerGroups.length; g1++) {
				const groupA = ownerGroups[g1];
				for (let g2 = g1 + 1; g2 < ownerGroups.length; g2++) {
					const groupB = ownerGroups[g2];
					for (let a = 0; a < groupA.length; a++) {
						for (let b = 0; b < groupB.length; b++) {
							wildcardChecks += 1;
							if (wildcardChecks > MAX_OWNERSHIP_WILDCARD_CHECKS) {
								hasUnknown = true;
								break outer;
							}
							const cmp = compareOwnershipPatterns(groupA[a].pattern, groupB[b].pattern);
							if (cmp === 'overlap') return 'fail';
							if (cmp === 'unknown') hasUnknown = true;
						}
					}
				}
			}
		}
	}

	return hasUnknown ? 'unknown' : 'pass';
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

/**
 * Shared plan-slice role resolver used by both `board-parser.ts` and
 * `live-model-efficacy-synthesizer.ts` so `role: 'verify'` without `kind`
 * follows the exact same verifier path everywhere.
 */
export function resolvePlanSliceKind(slice: {
	handle?: string | null;
	sliceId?: string | null;
	kind?: 'worker' | 'verifier' | 'monitor' | null;
	role?: string | null;
}): 'worker' | 'verifier' | 'monitor' | null {
	if (slice.kind === 'worker' || slice.kind === 'verifier' || slice.kind === 'monitor') {
		return slice.kind;
	}
	const h = (slice.handle ?? slice.sliceId ?? '').trim().toLowerCase();
	if (slice.role && slice.role.trim().length > 0) {
		return classifyRosterKind(h, slice.role.trim());
	}
	return null;
}

function boardBodyMentionsHandle(body: string, handleLower: string): boolean {
	if (!body || !handleLower) return false;
	const hay = body.toLowerCase();
	let pos = hay.indexOf(handleLower);
	while (pos !== -1) {
		const before = pos === 0 ? ' ' : hay[pos - 1];
		const after = pos + handleLower.length >= hay.length ? ' ' : hay[pos + handleLower.length];
		const isWord = (c: string) =>
			(c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-' || c === '_';
		if (!isWord(before) && !isWord(after)) return true;
		pos = hay.indexOf(handleLower, pos + handleLower.length);
	}
	return false;
}

function parsePositiveInt(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
		return value;
	}
	return undefined;
}

function parseNonNegIntToken(raw: string | undefined): number | undefined {
	if (!raw || !/^\d{1,6}$/.test(raw)) return undefined;
	const n = Number.parseInt(raw, 10);
	return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function extractTurnCapAlertsFromPost(
	postNumber: number,
	from: string,
	to: string,
	sanitizedBody: string,
	seenAlertKeys: Set<string>,
	maxRemaining: number
): ParsedBoardTurnCapAlert[] {
	if (postNumber <= 1 || maxRemaining <= 0 || !sanitizedBody) return [];

	const alerts: ParsedBoardTurnCapAlert[] = [];
	const lines = sanitizedBody.split('\n');
	let foundStructuredInPost = false;

	for (const rawLine of lines) {
		if (alerts.length >= maxRemaining) break;
		const line = rawLine.trim();
		if (!line) continue;

		if (line.includes('|') && /\bTURN_CAP_HIT\b/.test(line)) {
			const parts = line.split('|');
			const markerIdx = parts.findIndex((p) => /\bTURN_CAP_HIT\b/.test(p));
			if (markerIdx === -1) continue;

			const kv: Record<string, string> = Object.create(null);
			let hasHandleKey = false;
			let hasInvalidHandleValue = false;
			for (let i = markerIdx + 1; i < parts.length; i += 1) {
				const part = parts[i];
				const eq = part.indexOf('=');
				if (eq <= 0) continue;
				const k = part.slice(0, eq).trim().toLowerCase();
				const v = part.slice(eq + 1).trim();
				if (k === 'handle') {
					hasHandleKey = true;
					if (!v || !SAFE_ALERT_HANDLE_RE.test(v)) {
						hasInvalidHandleValue = true;
					}
				}
				if (k && v && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
					kv[k] = v;
				}
			}

			// Ignore template instruction lines such as `handle=<handle>`, `handle=...`, or stripped empty `handle=`
			if (hasInvalidHandleValue) {
				continue;
			}
			// In coordinator per-worker briefs, ignore instruction lines mentioning `TURN_CAP_HIT` without a concrete handle + numeric cap
			const turns = parseNonNegIntToken(kv.turns);
			const parsedLimit = parseNonNegIntToken(kv.limit ?? kv.max_turns ?? kv.cap);
			const limit = parsedLimit !== undefined && parsedLimit > 0 ? parsedLimit : undefined;
			if (
				from.toLowerCase() === 'coordinator' &&
				to.toLowerCase() !== 'all' &&
				(!hasHandleKey || (turns === undefined && limit === undefined))
			) {
				continue;
			}

			const rawHandle = (kv.handle ?? from ?? 'unknown').replace(/^@/, '').trim() || 'unknown';
			const handle = sanitizeUntrustedText(rawHandle, {
				preserveNewlines: false,
				maxChars: 64,
			});
			const message = sanitizeUntrustedText(line, {
				preserveNewlines: false,
				maxChars: 240,
			});

			const dedupKey = `${handle.toLowerCase()}#${postNumber}`;
			if (!seenAlertKeys.has(dedupKey)) {
				seenAlertKeys.add(dedupKey);
				foundStructuredInPost = true;
				alerts.push({
					handle,
					postNumber,
					...(turns !== undefined ? { turns } : {}),
					...(limit !== undefined ? { limit } : {}),
					message,
				});
			}
		}
	}

	// Skip prose fallback on coordinator per-worker briefs to avoid instruction false positives.
	if (foundStructuredInPost || alerts.length >= maxRemaining) {
		return alerts;
	}
	if (from.toLowerCase() === 'coordinator' && to.toLowerCase() !== 'all') {
		return alerts;
	}

	for (const rawLine of lines) {
		if (alerts.length >= maxRemaining) break;
		const line = rawLine.trim();
		if (!line) continue;
		const lower = line.toLowerCase();
		if (!TURN_CAP_PHRASES.some((phrase) => lower.includes(phrase))) {
			continue;
		}

		const handle =
			sanitizeUntrustedText((from || 'unknown').replace(/^@/, ''), {
				preserveNewlines: false,
				maxChars: 64,
			}) || 'unknown';
		const dedupKey = `${handle.toLowerCase()}#${postNumber}`;
		if (seenAlertKeys.has(dedupKey)) continue;

		let turns: number | undefined;
		let limit: number | undefined;
		const ratioMatch = TURN_RATIO_RE.exec(line);
		if (ratioMatch) {
			turns = parseNonNegIntToken(ratioMatch[1]);
			const lim = parseNonNegIntToken(ratioMatch[2]);
			if (lim !== undefined && lim > 0) limit = lim;
		} else {
			const countMatch = TURN_COUNT_RE.exec(line);
			if (countMatch) turns = parseNonNegIntToken(countMatch[1]);
			const limMatch = TURN_LIMIT_RE.exec(line);
			if (limMatch) {
				const lim = parseNonNegIntToken(limMatch[1]);
				if (lim !== undefined && lim > 0) limit = lim;
			}
		}

		seenAlertKeys.add(dedupKey);
		alerts.push({
			handle,
			postNumber,
			...(turns !== undefined ? { turns } : {}),
			...(limit !== undefined ? { limit } : {}),
			message: sanitizeUntrustedText(line, { preserveNewlines: false, maxChars: 240 }),
		});
		break;
	}

	return alerts;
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
	const seenRosterHandles = new Set<string>();
	const briefs: Record<string, ParsedBoardBrief> = {};
	const reviewRoundsByWorker: Record<string, number> = {};
	const turnCapAlerts: ParsedBoardTurnCapAlert[] = [];
	const seenTurnCapAlertKeys = new Set<string>();

	let totalHtmlStripped = 0;
	let totalImagesBlocked = 0;
	let boardParseWarning: string | null = null;
	let hasDuplicateOrOutOfOrderPost = false;
	let hasUnclosedPost = false;

	const seenPostNumbers = new Set<number>();
	let lastPostNumber = 0;
	let auditedClosedPostsCount = 0;
	const auditedVerdictEvents: Array<{
		postNumber: number;
		from: string;
		to: string;
		verdict: ParsedBoardPost['verdict'];
		explicitVvAward: ParsedBoardPost['explicitVvAward'];
		bodyForMentionCheck: string | null;
	}> = [];

	const openMatches = Array.from(cleaned.matchAll(POST_OPEN_RE));
	// Single-pass close-marker cursor (strict O(N), never rescans past next opening marker)
	let cachedCloseIdx = cleaned.indexOf(POST_CLOSE_MARKER, 0);

	for (let i = 0; i < openMatches.length; i++) {
		const m = openMatches[i];
		const postNumber = Number(m[1]);
		const bodyStart = (m.index ?? 0) + m[0].length;
		const nextOpenStart =
			i + 1 < openMatches.length ? (openMatches[i + 1].index ?? cleaned.length) : cleaned.length;

		if (cachedCloseIdx !== -1 && cachedCloseIdx < bodyStart) {
			cachedCloseIdx = cleaned.indexOf(POST_CLOSE_MARKER, bodyStart);
		}
		if (
			cachedCloseIdx === -1 ||
			cachedCloseIdx >= nextOpenStart ||
			cachedCloseIdx + POST_CLOSE_MARKER.length > nextOpenStart
		) {
			hasUnclosedPost = true;
			boardParseWarning = 'partial_write_pending';
			continue;
		}
		const closeIdx = cachedCloseIdx;

		if (seenPostNumbers.has(postNumber) || postNumber <= lastPostNumber) {
			hasDuplicateOrOutOfOrderPost = true;
		}
		seenPostNumbers.add(postNumber);
		lastPostNumber = Math.max(lastPostNumber, postNumber);
		auditedClosedPostsCount += 1;

		const withinPostDtoCap = posts.length < MAX_BOARD_POSTS;

		const from = sanitizeUntrustedText(m[2], { preserveNewlines: false, maxChars: 64 });
		const to = sanitizeUntrustedText(m[3], { preserveNewlines: false, maxChars: 64 });
		let postTimestampMs: number | undefined;
		if (withinPostDtoCap && m[4]) {
			const tsMatch = POST_ATTR_TS_RE.exec(m[4]);
			if (tsMatch) {
				const rawTs = tsMatch[1].replace(/^['"]|['"]$/g, '');
				const parsedTs = parseTimestampMs(rawTs);
				if (parsedTs > 0) {
					postTimestampMs = parsedTs;
				}
			}
		}

		const rawBody = cleaned.slice(bodyStart, closeIdx);
		const sanitized = sanitizeBoardText(rawBody);
		totalHtmlStripped += sanitized.rawHtmlStrippedCount;
		totalImagesBlocked += sanitized.externalImagesBlockedCount;

		// Extract wire envelopes (only needed on retained DTO posts)
		const wireTags: string[] = [];
		if (withinPostDtoCap) {
			for (const wm of sanitized.text.matchAll(WIRE_ENVELOPE_RE)) {
				const tag = `[${wm[1]}]`;
				if (!wireTags.includes(tag)) wireTags.push(tag);
			}
		}

		// Determine verdict (uppercase BLOCKED status only, so prose like "vector blocked" never overrides APPROVED;
		// strip zero-failure tallies like "61 pass / 0 fail" before testing REJECTION_VERDICT_RE)
		const verdictText = sanitized.text.replace(ZERO_FAIL_TALLY_RE, '');
		let verdict: ParsedBoardPost['verdict'] = 'info';
		if (/\bBLOCKED\b/.test(verdictText)) {
			verdict = 'blocked';
		} else if (REJECTION_VERDICT_RE.test(verdictText)) {
			verdict = 'reject';
		} else if (
			!TENTATIVE_VERDICT_RE.test(verdictText) &&
			!NEGATED_APPROVAL_RE.test(verdictText) &&
			(APPROVAL_VERDICT_RE.test(verdictText) || APPROVAL_UPPER_PROTOCOL_RE.test(verdictText))
		) {
			verdict = 'pass';
		}

		// Optional explicit Tier B VV attestation tag or public [CREW-SYNC ... from=rainmaker|headhoncho|measureup ... vv=N].
		// Sender authority is enforced after `resolveBoardRoleSets()` so ordinary worker or unrecognized posts
		// cannot spoof `accepted_by=`, `signed_by=`, or `from=` text to mint scored VV.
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
					if (!seenRosterHandles.has(handle)) {
						seenRosterHandles.add(handle);
						roster.push({
							handle,
							role,
							kind: classifyRosterKind(handle, role),
						});
					}
				}
			}
		}

		// Coordinator brief extraction (never overwrite an existing brief on plain status posts)
		if (from === 'coordinator' && to !== 'all') {
			const personaMatch = sanitized.text.match(/^You are\s+([A-Za-z0-9_-]+)/im);
			const goalMatch = sanitized.text.match(/^Goal:\s*(.+)$/im);
			const ownMatch = sanitized.text.match(/^You own:\s*(.+)$/im);
			const checkMatch = sanitized.text.match(/^You check:\s*(.+)$/im);
			const forbidMatch = sanitized.text.match(/^You must not touch:\s*(.+)$/im);
			const checksWorkersMatch = sanitized.text.match(/^Check these workers:\s*(.+)$/im);

			const hasExplicitBriefDirective = Boolean(
				personaMatch || goalMatch || ownMatch || checkMatch || forbidMatch || checksWorkersMatch
			);

			if (hasExplicitBriefDirective) {
				const existingBrief = briefs[to];
				const checksWorkers = checksWorkersMatch
					? checksWorkersMatch[1]
							.split(/[,;\s]+/)
							.map((w) => w.trim().replace(/^@/, ''))
							.filter((w) => w.length > 0 && w.toLowerCase() !== 'none')
					: (existingBrief?.checksWorkers ?? []);

				briefs[to] = {
					handle: to,
					personaName: personaMatch ? personaMatch[1] : (existingBrief?.personaName ?? null),
					goal: goalMatch ? goalMatch[1].trim() : (existingBrief?.goal ?? null),
					ownedPaths: ownMatch ? splitPathList(ownMatch[1]) : (existingBrief?.ownedPaths ?? []),
					checkedPaths: checkMatch
						? splitPathList(checkMatch[1])
						: (existingBrief?.checkedPaths ?? []),
					mustNotTouchPaths: forbidMatch
						? splitPathList(forbidMatch[1])
						: (existingBrief?.mustNotTouchPaths ?? []),
					checksWorkers,
				};
			}
		}

		if (postNumber > 1 && turnCapAlerts.length < MAX_TURN_CAP_ALERTS) {
			const detected = extractTurnCapAlertsFromPost(
				postNumber,
				from,
				to,
				sanitized.text,
				seenTurnCapAlertKeys,
				MAX_TURN_CAP_ALERTS - turnCapAlerts.length
			);
			for (const alert of detected) {
				turnCapAlerts.push(alert);
			}
		}

		const toLower = to.trim().toLowerCase();
		auditedVerdictEvents.push({
			postNumber,
			from,
			to,
			verdict,
			explicitVvAward,
			bodyForMentionCheck:
				verdict !== 'info' && (toLower === 'all' || toLower === 'coordinator')
					? sanitized.text
					: null,
		});

		if (withinPostDtoCap) {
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
	}

	// Build resolved role sets (roster + plan + briefs) so only verifier posts count as review rounds,
	// strip spoofed VV tags from unauthorized senders, and derive per-slice verdict summaries across ALL audited closed posts.
	const roleSets = resolveBoardRoleSets(roster, briefs, options.plan ?? null);
	for (const ev of auditedVerdictEvents) {
		if (
			ev.explicitVvAward &&
			!isAuthorizedVvAwardSender(ev.from.trim().toLowerCase(), ev.to.trim().toLowerCase(), roleSets)
		) {
			ev.explicitVvAward = null;
		}
	}
	for (const post of posts) {
		if (
			post.explicitVvAward &&
			!isAuthorizedVvAwardSender(
				post.from.trim().toLowerCase(),
				post.to.trim().toLowerCase(),
				roleSets
			)
		) {
			post.explicitVvAward = null;
		}
	}
	const knownSliceTargets = new Set<string>(roleSets.workerHandles);
	for (const ev of auditedVerdictEvents) {
		const fromLower = ev.from.trim().toLowerCase();
		const toLower = ev.to.trim().toLowerCase();
		if (
			fromLower !== 'coordinator' &&
			fromLower !== 'director' &&
			toLower !== 'all' &&
			toLower !== 'coordinator' &&
			toLower !== fromLower &&
			(ev.verdict === 'pass' || ev.verdict === 'reject') &&
			roleSets.verifierHandles.has(fromLower) &&
			(roleSets.workerHandles.size === 0
				? !roleSets.verifierHandles.has(toLower) && !roleSets.monitorHandles.has(toLower)
				: roleSets.workerHandles.has(toLower))
		) {
			reviewRoundsByWorker[toLower] = (reviewRoundsByWorker[toLower] ?? 0) + 1;
			knownSliceTargets.add(toLower);
		}
	}

	// Single-pass O(P + W) verdict aggregation routed by direct target and broadcast mentions
	const createEmptySliceSummary = (): ParsedBoardSliceVerdictSummary => ({
		lastVerdict: null,
		lastVerdictPostNumber: 0,
		approvals: 0,
		rejections: 0,
		verifierVerdictPosts: 0,
		reworkOpenAfterLastReject: false,
		explicitVvu: 0,
		explicitVvAcceptedBy: null,
	});

	const wildcardSummary = createEmptySliceSummary();
	const summaryByTarget = new Map<string, ParsedBoardSliceVerdictSummary>();
	const dottedTargets: string[] = [];
	for (const targetHandle of knownSliceTargets) {
		summaryByTarget.set(targetHandle, createEmptySliceSummary());
		if (targetHandle.includes('.')) {
			dottedTargets.push(targetHandle);
		}
	}

	const singleWorkerBoard = roleSets.workerHandles.size <= 1;
	const singleWorkerBroadcastTargets: string[] = singleWorkerBoard
		? roleSets.workerHandles.size === 0
			? Array.from(knownSliceTargets)
			: Array.from(roleSets.workerHandles).filter((h) => summaryByTarget.has(h))
		: [];

	const applyVerifierVerdict = (
		summary: ParsedBoardSliceVerdictSummary,
		ev: (typeof auditedVerdictEvents)[number]
	): void => {
		if (ev.verdict === 'pass') {
			summary.verifierVerdictPosts += 1;
			summary.approvals += 1;
			summary.lastVerdict = 'pass';
			summary.lastVerdictPostNumber = ev.postNumber;
			summary.reworkOpenAfterLastReject = false;
		} else if (ev.verdict === 'reject' || ev.verdict === 'blocked') {
			summary.verifierVerdictPosts += 1;
			summary.rejections += 1;
			summary.lastVerdict = ev.verdict;
			summary.lastVerdictPostNumber = ev.postNumber;
			summary.reworkOpenAfterLastReject = false;
		}
	};

	const mentionTokenRe = /[a-z0-9_-]+/g;
	for (const ev of auditedVerdictEvents) {
		const fromLower = ev.from.trim().toLowerCase();
		const toLower = ev.to.trim().toLowerCase();
		const isCoordinator = fromLower === 'coordinator' || fromLower === 'director';
		const isKnownVerifier = roleSets.verifierHandles.has(fromLower);
		const isKnownWorker = roleSets.workerHandles.has(fromLower);
		const isKnownMonitor = roleSets.monitorHandles.has(fromLower) || fromLower === 'monitor';

		if (ev.explicitVvAward && ev.explicitVvAward.vv > 0) {
			wildcardSummary.explicitVvu += ev.explicitVvAward.vv;
			wildcardSummary.explicitVvAcceptedBy = ev.explicitVvAward.acceptedBy;
			const targetSummary = summaryByTarget.get(toLower);
			if (targetSummary) {
				targetSummary.explicitVvu += ev.explicitVvAward.vv;
				targetSummary.explicitVvAcceptedBy = ev.explicitVvAward.acceptedBy;
			}
		}

		// Rework-open tracking for wildcard summary
		if (isKnownWorker && !isKnownVerifier && !isKnownMonitor && !isCoordinator) {
			if (wildcardSummary.lastVerdict === 'reject' || wildcardSummary.lastVerdict === 'blocked') {
				wildcardSummary.reworkOpenAfterLastReject = true;
			}
		}

		// Rework-open tracking for specific target worker posting
		const senderSummary = summaryByTarget.get(fromLower);
		if (senderSummary) {
			if (senderSummary.lastVerdict === 'reject' || senderSummary.lastVerdict === 'blocked') {
				senderSummary.reworkOpenAfterLastReject = true;
			}
		}

		if (isCoordinator || isKnownMonitor) continue;
		const isEligibleVerifier = isKnownVerifier && !isKnownWorker && !isKnownMonitor;
		if (!isEligibleVerifier) continue;
		if (ev.verdict !== 'pass' && ev.verdict !== 'reject' && ev.verdict !== 'blocked') continue;

		// Wildcard summary always receives eligible verifier verdicts
		applyVerifierVerdict(wildcardSummary, ev);

		if (toLower !== 'coordinator' && toLower !== 'all') {
			// Direct verifier -> worker verdict (O(1) lookup, never self-addressed)
			if (toLower !== fromLower) {
				const targetSummary = summaryByTarget.get(toLower);
				if (targetSummary) {
					applyVerifierVerdict(targetSummary, ev);
				}
			}
			continue;
		}

		// Broadcast verifier verdict (`to=coordinator` or `to=all`):
		// Route only to mentioned targets (O(body length)) plus single-worker default target.
		const matchedTargets = new Set<string>();
		if (ev.bodyForMentionCheck !== null) {
			const hay = ev.bodyForMentionCheck.toLowerCase();
			mentionTokenRe.lastIndex = 0;
			let tokenMatch: RegExpExecArray | null;
			while ((tokenMatch = mentionTokenRe.exec(hay)) !== null) {
				const token = tokenMatch[0];
				if (token !== fromLower && summaryByTarget.has(token)) {
					matchedTargets.add(token);
				}
			}
			for (const dotted of dottedTargets) {
				if (dotted !== fromLower && boardBodyMentionsHandle(ev.bodyForMentionCheck, dotted)) {
					matchedTargets.add(dotted);
				}
			}
		}
		for (const singleTarget of singleWorkerBroadcastTargets) {
			if (singleTarget !== fromLower) {
				matchedTargets.add(singleTarget);
			}
		}
		for (const matchedHandle of matchedTargets) {
			const targetSummary = summaryByTarget.get(matchedHandle);
			if (targetSummary) {
				applyVerifierVerdict(targetSummary, ev);
			}
		}
	}

	const sliceVerdicts: Record<string, ParsedBoardSliceVerdictSummary> = {
		'*': wildcardSummary,
	};
	for (const [targetHandle, summary] of summaryByTarget.entries()) {
		sliceVerdicts[targetHandle] = summary;
	}

	const postsOmittedCount = Math.max(0, auditedClosedPostsCount - posts.length);

	// Evaluate the 3 deterministic CrewFlashMob landing gates
	const auditGates = evaluateBoardAuditGates({
		hasValidHeader,
		hasDuplicateOrOutOfOrderPost,
		hasUnclosedPost,
		auditedPostsCount: auditedClosedPostsCount,
		truncated: options.truncated ?? false,
		liveTailOnly: options.liveTailOnly ?? false,
		roster,
		briefs,
		plan: options.plan ?? null,
		planUnavailable: options.planUnavailable ?? false,
		roleSets,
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
		sliceVerdicts,
		postsOmittedCount,
		...(turnCapAlerts.length > 0 ? { turnCapAlerts } : {}),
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

interface BoardRoleSets {
	rosterKindByHandle: Map<string, 'worker' | 'verifier' | 'monitor'>;
	verifierHandles: Set<string>;
	workerHandles: Set<string>;
	monitorHandles: Set<string>;
}

function resolveBoardRoleSets(
	roster: readonly ParsedBoardRosterEntry[],
	briefs: Readonly<Record<string, ParsedBoardBrief>>,
	plan: ParsedFlashMobPlan | null
): BoardRoleSets {
	const rosterKindByHandle = new Map<string, 'worker' | 'verifier' | 'monitor'>();
	for (const r of roster) {
		rosterKindByHandle.set(r.handle.toLowerCase(), r.kind);
	}
	const candidateCheckers = new Set<string>();
	if (plan) {
		for (const s of plan.slices) {
			if (s.checkerHandle && s.checkerHandle.trim()) {
				candidateCheckers.add(s.checkerHandle.trim().toLowerCase());
			}
			const h = (s.handle ?? s.sliceId ?? '').trim().toLowerCase();
			if (!h || rosterKindByHandle.has(h)) continue;
			const resolvedKind = resolvePlanSliceKind(s);
			if (resolvedKind) {
				rosterKindByHandle.set(h, resolvedKind);
			}
		}
	}

	const verifierHandles = new Set<string>();
	const workerHandles = new Set<string>();
	const monitorHandles = new Set<string>();
	monitorHandles.add('monitor');

	for (const [h, kind] of rosterKindByHandle.entries()) {
		if (kind === 'verifier') verifierHandles.add(h);
		else if (kind === 'monitor') monitorHandles.add(h);
		else workerHandles.add(h);
	}
	for (const ch of candidateCheckers) {
		if (!workerHandles.has(ch) && !monitorHandles.has(ch)) {
			verifierHandles.add(ch);
		}
	}

	for (const b of Object.values(briefs)) {
		const h = b.handle.toLowerCase();
		const knownKind = rosterKindByHandle.get(h);
		if (knownKind) continue;
		if (b.ownedPaths.length > 0 && b.checksWorkers.length === 0) {
			workerHandles.add(h);
		} else if (
			b.checksWorkers.length > 0 &&
			b.ownedPaths.length === 0 &&
			classifyRosterKind(b.handle, '') === 'verifier'
		) {
			verifierHandles.add(h);
		}
	}

	return { rosterKindByHandle, verifierHandles, workerHandles, monitorHandles };
}

const VV_ACCEPTANCE_AUTHORITY_HANDLES = new Set([
	'rainmaker',
	'measureup',
	'headhoncho',
	'executive',
	'maintainer',
	'user',
	'coordinator',
	'director',
]);

function isAuthorizedVvAwardSender(
	fromLower: string,
	toLower: string,
	roleSets: BoardRoleSets
): boolean {
	if (!fromLower || fromLower === toLower) return false;
	if (roleSets.workerHandles.has(fromLower)) return false;
	if (roleSets.monitorHandles.has(fromLower) || fromLower === 'monitor') return false;
	return roleSets.verifierHandles.has(fromLower) || VV_ACCEPTANCE_AUTHORITY_HANDLES.has(fromLower);
}

function evaluateBoardAuditGates(input: {
	hasValidHeader: boolean;
	hasDuplicateOrOutOfOrderPost: boolean;
	hasUnclosedPost: boolean;
	auditedPostsCount: number;
	truncated: boolean;
	liveTailOnly: boolean;
	roster: readonly ParsedBoardRosterEntry[];
	briefs: Readonly<Record<string, ParsedBoardBrief>>;
	plan: ParsedFlashMobPlan | null;
	planUnavailable: boolean;
	roleSets: BoardRoleSets;
}): CrewBoardAuditGates {
	// Gate 1: disjointOwnership (audit both brief ownedPaths and plan.json slice claims)
	const ownershipByOwner = new Map<string, string[]>();
	const addOwnerClaims = (ownerKey: string, paths: readonly string[]): void => {
		if (!ownerKey || paths.length === 0) return;
		let bucket = ownershipByOwner.get(ownerKey);
		if (!bucket) {
			bucket = [];
			ownershipByOwner.set(ownerKey, bucket);
		}
		for (const p of paths) {
			bucket.push(p);
		}
	};

	for (const brief of Object.values(input.briefs)) {
		if (brief.ownedPaths.length === 0) continue;
		const ownerKey = brief.handle.trim().toLowerCase();
		if (
			input.roleSets.verifierHandles.has(ownerKey) ||
			input.roleSets.monitorHandles.has(ownerKey)
		) {
			continue;
		}
		addOwnerClaims(ownerKey, brief.ownedPaths);
	}

	if (input.plan) {
		for (let i = 0; i < input.plan.slices.length; i += 1) {
			const slice = input.plan.slices[i];
			if (slice.ownedPaths.length === 0) continue;
			const sliceKind = resolvePlanSliceKind(slice);
			if (sliceKind === 'verifier' || sliceKind === 'monitor') continue;
			const ownerKey =
				(slice.handle ?? slice.sliceId ?? slice.personaId ?? '').trim().toLowerCase() ||
				`__plan_slice_${i}`;
			if (
				input.roleSets.verifierHandles.has(ownerKey) ||
				input.roleSets.monitorHandles.has(ownerKey)
			) {
				continue;
			}
			addOwnerClaims(ownerKey, slice.ownedPaths);
		}
	}

	const ownershipEntries: Array<{ handle: string; ownedPaths: string[] }> = Array.from(
		ownershipByOwner.entries(),
		([handle, ownedPaths]) => ({ handle, ownedPaths })
	);
	let disjointOwnership = evaluateDisjointOwnership(ownershipEntries);
	const planClaimsTruncated = Boolean(input.plan?.incompletePlan);
	const hasWorkerMissingClaims =
		input.roleSets.workerHandles.size > 0 &&
		Array.from(input.roleSets.workerHandles).some((w) => !ownershipByOwner.has(w));
	if (
		disjointOwnership === 'pass' &&
		(input.truncated ||
			input.liveTailOnly ||
			input.planUnavailable ||
			planClaimsTruncated ||
			hasWorkerMissingClaims)
	) {
		disjointOwnership = 'unknown';
	}

	// Gate 2: verified1to4 (every worker covered by a distinct verifier-role member checking 1..4 workers)
	let verified1to4: CrewGateAuditState = 'unknown';
	const { verifierHandles, workerHandles } = input.roleSets;
	const allCheckerBriefs = Object.values(input.briefs).filter((b) => b.checksWorkers.length > 0);
	const verifierBriefs = allCheckerBriefs.filter((b) =>
		verifierHandles.has(b.handle.toLowerCase())
	);

	if (workerHandles.size > 0 || allCheckerBriefs.length > 0) {
		const coveredWorkers = new Set<string>();
		let verifierRuleViolated = false;

		for (const vb of verifierBriefs) {
			const vbHandleLower = vb.handle.toLowerCase();
			const uniqueAllTargets = new Set(vb.checksWorkers.map((t) => t.toLowerCase()));
			if (uniqueAllTargets.has(vbHandleLower)) {
				verifierRuleViolated = true; // Self-verification forbidden
			}
			const uniqueWorkerTargets = new Set(
				Array.from(uniqueAllTargets).filter((t) => workerHandles.has(t))
			);
			if (uniqueWorkerTargets.size < 1 || uniqueWorkerTargets.size > 4) {
				verifierRuleViolated = true;
			}
			for (const target of uniqueWorkerTargets) {
				coveredWorkers.add(target);
			}
		}

		const allWorkersCovered =
			workerHandles.size > 0 &&
			verifierBriefs.length > 0 &&
			Array.from(workerHandles).every((w) => coveredWorkers.has(w));
		verified1to4 = !verifierRuleViolated && allWorkersCovered ? 'pass' : 'fail';
	}

	// Gate 3: idempotentBoard (never pass on incomplete/truncated boards or unchecked suffixes)
	let idempotentBoard: CrewGateAuditState = 'unknown';
	if (input.hasDuplicateOrOutOfOrderPost || input.hasUnclosedPost) {
		idempotentBoard = 'fail';
	} else if (input.auditedPostsCount > 0 && !input.hasValidHeader) {
		idempotentBoard = 'fail';
	} else if (input.truncated || input.liveTailOnly) {
		idempotentBoard = 'unknown';
	} else if (input.auditedPostsCount > 0) {
		idempotentBoard = 'pass';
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
	let rawSlices: unknown[] = Array.isArray(raw.slices)
		? raw.slices
		: Array.isArray(raw.workers)
			? raw.workers
			: Array.isArray(raw.members)
				? raw.members
				: [];

	if (rawSlices.length === 0 && Array.isArray(raw.waves)) {
		const flattened: unknown[] = [];
		for (const waveEntry of raw.waves) {
			if (!isRecord(waveEntry)) continue;
			const wave = waveEntry;
			const nestedPlan = isRecord(wave.plan) ? wave.plan : null;
			const waveEntries = Array.isArray(wave.members)
				? wave.members
				: Array.isArray(wave.slices)
					? wave.slices
					: Array.isArray(wave.workers)
						? wave.workers
						: nestedPlan && Array.isArray(nestedPlan.members)
							? nestedPlan.members
							: nestedPlan && Array.isArray(nestedPlan.slices)
								? nestedPlan.slices
								: [];
			for (const member of waveEntries) {
				flattened.push(member);
			}
		}
		rawSlices = flattened;
	}

	const slices: ParsedFlashMobPlan['slices'] = [];
	const seenSliceKeys = new Set<string>();
	let incompletePlan = false;
	for (const entry of rawSlices) {
		if (!isRecord(entry)) continue;
		const rec = entry;
		const handle = typeof rec.handle === 'string' && rec.handle.trim() ? rec.handle.trim() : null;
		const sliceId =
			typeof rec.sliceId === 'string' && rec.sliceId.trim()
				? rec.sliceId.trim()
				: typeof rec.id === 'string' && rec.id.trim()
					? rec.id.trim()
					: handle
						? handle
						: `slice-${slices.length + 1}`;
		const cleanSliceId = sanitizeUntrustedText(sliceId, { preserveNewlines: false, maxChars: 80 });
		const cleanHandle = handle
			? sanitizeUntrustedText(handle, { preserveNewlines: false, maxChars: 64 })
			: null;
		const dedupKey = `${(cleanHandle ?? '').toLowerCase()}||${cleanSliceId.toLowerCase()}`;
		if (seenSliceKeys.has(dedupKey)) continue;
		if (slices.length >= MAX_PLAN_SLICES) {
			incompletePlan = true;
			break;
		}
		seenSliceKeys.add(dedupKey);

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
		const stringOwnedPaths = rawOwned.filter((p): p is string => typeof p === 'string');
		if (stringOwnedPaths.length > 64) {
			incompletePlan = true;
		}
		const ownedPaths = stringOwnedPaths.slice(0, 64);
		const checkerHandle =
			typeof rec.checkerHandle === 'string'
				? rec.checkerHandle
				: typeof rec.checker === 'string'
					? rec.checker
					: null;
		const sliceRecommendedMaxTurns = parsePositiveInt(
			rec.recommendedMaxTurns ?? rec.recommended_max_turns
		);
		slices.push({
			sliceId: cleanSliceId,
			personaId: personaId
				? sanitizeUntrustedText(personaId, { preserveNewlines: false, maxChars: 64 })
				: null,
			handle: cleanHandle,
			role: rawRole
				? sanitizeUntrustedText(rawRole, { preserveNewlines: false, maxChars: 48 })
				: null,
			kind,
			ownedPaths,
			checkerHandle: checkerHandle
				? sanitizeUntrustedText(checkerHandle, { preserveNewlines: false, maxChars: 64 })
				: null,
			...(sliceRecommendedMaxTurns !== undefined
				? { recommendedMaxTurns: sliceRecommendedMaxTurns }
				: {}),
		});
	}
	const wavesCount = Array.isArray(raw.waves)
		? raw.waves.length
		: typeof raw.wavesCount === 'number'
			? raw.wavesCount
			: 1;
	const recommendedMaxTurns = parsePositiveInt(
		raw.recommendedMaxTurns ?? raw.recommended_max_turns
	);

	return {
		slug,
		title,
		host,
		wavesCount,
		...(recommendedMaxTurns !== undefined ? { recommendedMaxTurns } : {}),
		...(incompletePlan ? { incompletePlan: true } : {}),
		slices,
	};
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
	let planUnavailable = false;
	const planPath = path.join(dirCheck.realPath, 'plan.json');
	const planRead = readBoundedJsonSync<Record<string, unknown>>(planPath, {
		allowedRoot: rootCheck.realPath,
		maxBytes: MAX_SIDECAR_BYTES,
	});
	if (planRead.ok) {
		if (isRecord(planRead.value)) {
			plan = parsePlanJsonObject(planRead.value, slug);
		} else {
			planUnavailable = true;
		}
	} else if (planRead.reason !== 'missing') {
		planUnavailable = true;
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
		planUnavailable,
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
