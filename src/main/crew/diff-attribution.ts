/**
 * Phase 7A: Electron-Free Diff-to-Persona Attribution Resolver & Canonical Containment Guard
 * (`src/main/crew/diff-attribution.ts`).
 *
 * Enforces EdgeLord Hard Floor #11 (`expansion-board.md` Post #18) & MeasureUp Section 7:
 * - Strictly 100% Electron-free (`src/main/crew/` shared by Electron main and `maestro-cli`).
 * - Bounded per-diff file cap (`<= 200` files); zero per-line `git blame` storms.
 * - Strict 4-tier fail-closed precedence:
 *   1. `ledger_verified`: requires matching `commitSha` OR canonical repo-relative `path`
 *      corroborated across Tier A `ledger.db` (non-Go-Fast, gate-passed, accepted) AND
 *      Tier B `board.md` / `plan.json` (NEVER bare timestamp matching).
 *   2. `board_slice`: disjoint `plan.json` `owns[]` or `board.md` `You own:` ownership
 *      (strictly unique owner across all workspace boards) + `board.md` post/verifier match.
 *   3. `git_trailer_unverified`: bounded `git log` `Crew:` trailer parsing (`<= 128` chars/trailer,
 *      `<= 16` trailers/commit, stripped of bidi/control chars and HTML).
 *   4. `unattributed`: explicit unattributed state (never guesses from extensions or timestamps).
 * - Canonical repo-root containment guard (`resolveSafeRepoFilePath`) using `realpathSync`,
 *   `isPathWithin` (trailing separator safe), and per-segment `lstatSync` symlink rejection.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
	DIFF_ATTRIBUTION_GIT_TIMEOUT_MS,
	DIFF_ATTRIBUTION_MAX_FILES,
	DIFF_ATTRIBUTION_MAX_GIT_COMMITS,
	DIFF_ATTRIBUTION_MAX_GIT_STDOUT_BYTES,
	DIFF_ATTRIBUTION_MAX_TRAILER_CHARS,
	DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT,
	isValidCrewPersonaId,
} from '../../shared/crew/constants';
import type {
	CrewDiffAttributionMap,
	CrewDiffUnattributedReason,
	CrewDiffVerifierVerdict,
	CrewFileAttribution,
	CrewSafeRepoPathCheckResult,
} from '../../shared/crew/types';
import { foldPathCase, isPathWithin } from '../utils/real-path-containment';
import { redactCrewPayload, redactCrewText } from './dlp-redactor';
import type { ParsedBoardBrief, ParsedFlashMobBoard } from './ingestors/board-parser';
import type {
	CrewLedgerPersonaStatRow,
	CrewLedgerReleaseRow,
	CrewLedgerRunRow,
	CrewLedgerSnapshot,
} from './ingestors/crew-ledger-reader';
import type { CrewWaveTelemetryEvent } from './ingestors/wave-telemetry-reader';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Constants & Patterns
// ---------------------------------------------------------------------------

/** Valid git ref pattern (rejects leading `-` to block git option injection). */
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^@+][A-Za-z0-9._/~^@+-]{0,127}$/;

/** URL schemes rejected before filesystem path resolution. */
const URL_SCHEME_RE =
	/^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|(?:file|javascript|data|vbscript|mailto|about|blob):)/i;

/** Windows drive prefix (`C:\...`, `C:/...`, `C:foo`) or UNC path (`\\server\share`). */
const WINDOWS_ABS_OR_DRIVE_RE = /^(?:[A-Za-z]:|\\\\)/;

/** Raw HTML tag stripping pattern for untrusted trailer/subject text. */
const RAW_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]{0,512})?\/?>/g;

/** Extracts canonical persona URL slug or leading persona token from a `Crew:` trailer value. */
const CREW_TRAILER_URL_SLUG_RE = /https?:\/\/thecrewis\.here\/([a-z0-9][a-z0-9_-]{1,47})\b/i;

/** Matches `Crew:` prefix on a raw trailer line (case-insensitive). */
const CREW_TRAILER_PREFIX_RE = /^\s*crew\s*:\s*/i;

/** Matches hex git commit SHA (7..40 chars) inside text fields. */
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi;

/** Known display/alter-ego aliases mapped to canonical built-in persona IDs. */
const KNOWN_PERSONA_ALIASES: Readonly<Record<string, string>> = {
	headhoncho: 'headhoncho',
	'head-honcho': 'headhoncho',
	rainmaker: 'rainmaker',
	'value-val': 'rainmaker',
	propellerhead: 'propellerhead',
	'decomp-danny': 'propellerhead',
	neckbeard: 'neckbeard',
	'ashy-larry': 'neckbeard',
	hipster: 'hipster',
	'slick-sammy': 'hipster',
	edgelord: 'edgelord',
	'ruckus-ronnie': 'edgelord',
	tinfoil: 'tinfoil',
	redline: 'redline',
	infrasmith: 'infrasmith',
	pacemaker: 'pacemaker',
	userchamp: 'userchamp',
	measureup: 'measureup',
	'delta-dave': 'measureup',
	'delta-dana': 'measureup',
	storyteller: 'storyteller',
	cloutchaser: 'cloutchaser',
	dealmaker: 'dealmaker',
	domaincraft: 'domaincraft',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ParsedGitCommitAttribution {
	commitSha: string;
	timestampMs: number;
	subject: string;
	rawCrewTrailers: string[];
	files: string[];
}

export interface GitCommandOutput {
	stdout: string;
	exitCode: number;
}

export type DiffGitRunner = (args: string[], cwd: string) => Promise<GitCommandOutput>;

export interface ResolveDiffAttributionInput {
	workspaceRoot?: string;
	workspaceHash: string;
	workspaceLabel?: string;
	ref?: string | null;
	files?: readonly string[];
	boards?: readonly ParsedFlashMobBoard[];
	ledger?: CrewLedgerSnapshot | null;
	waveTelemetry?: readonly CrewWaveTelemetryEvent[];
	/** Optional pre-parsed git commits (skips spawning `git log` when supplied). */
	gitLogEntries?: readonly ParsedGitCommitAttribution[];
	/** Optional injectable git runner for deterministic tests. */
	runGit?: DiffGitRunner;
	sanitized?: boolean;
	nowMs?: number;
}

// ---------------------------------------------------------------------------
// Canonical Repo-Root Containment Guard (Floor #11)
// ---------------------------------------------------------------------------

function isMissingErrno(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

function isSymlinkErrno(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	return code === 'ELOOP' || code === 'EMLINK';
}

/**
 * Pure lexical normalization and validation of a repo-relative file path.
 * Rejects empty strings, NUL bytes, URL schemes, absolute POSIX/Windows paths,
 * `..` traversal segments, and Windows dot/space-only segments.
 */
export function normalizeSafeRepoRelPath(rawRelPath: string):
	| { ok: true; relPath: string; segments: string[] }
	| {
			ok: false;
			reason: 'invalid_path' | 'absolute_path' | 'traversal' | 'url_scheme';
			detail: string;
	  } {
	if (typeof rawRelPath !== 'string') {
		return { ok: false, reason: 'invalid_path', detail: 'Path must be a string' };
	}
	if (rawRelPath.includes('\0')) {
		return { ok: false, reason: 'invalid_path', detail: 'Path contains NUL byte' };
	}
	const trimmed = rawRelPath.trim();
	if (!trimmed) {
		return { ok: false, reason: 'invalid_path', detail: 'Path is empty' };
	}
	if (URL_SCHEME_RE.test(trimmed)) {
		return {
			ok: false,
			reason: 'url_scheme',
			detail: 'URL schemes are forbidden in repo file paths',
		};
	}
	if (
		trimmed.startsWith('/') ||
		trimmed.startsWith('\\') ||
		WINDOWS_ABS_OR_DRIVE_RE.test(trimmed) ||
		path.isAbsolute(trimmed)
	) {
		return { ok: false, reason: 'absolute_path', detail: 'Absolute paths are forbidden' };
	}

	const rawSegments = trimmed.split(/[/\\]/);
	const segments: string[] = [];
	for (const seg of rawSegments) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') {
			return {
				ok: false,
				reason: 'traversal',
				detail: 'Parent directory traversal (..) is forbidden',
			};
		}
		if (/^[. ]+$/.test(seg)) {
			return {
				ok: false,
				reason: 'invalid_path',
				detail: 'Dot/space-only path segment is forbidden',
			};
		}
		segments.push(seg);
	}

	if (segments.length === 0) {
		return { ok: false, reason: 'invalid_path', detail: 'Path resolves to repository root' };
	}

	return { ok: true, relPath: segments.join('/'), segments };
}

/**
 * Canonical repo-root containment guard for `GitDiffViewer` and Crew file opens (Floor #11).
 *
 * Guarantees:
 * 1. Rejects empty paths, NUL bytes, URL schemes (`file://`, `http://`, etc.),
 *    absolute POSIX/Windows paths, and ANY `..` traversal segment.
 * 2. Resolves `repoRoot` with `fs.realpathSync` and verifies lexical containment via
 *    `isPathWithin` (trailing separator safe) with platform case-folding.
 * 3. Walks every path segment under `repoRoot` with `fs.lstatSync` to reject symlinks.
 * 4. Resolves the target with `fs.realpathSync` and re-verifies `isPathWithin` against
 *    `realRoot` so symlink escapes can never open files outside the repository.
 */
export function resolveSafeRepoFilePath(
	repoRoot: string,
	relPath: string,
	options: { platform?: NodeJS.Platform; allowMissing?: boolean } = {}
): CrewSafeRepoPathCheckResult {
	const platform = options.platform ?? process.platform;

	if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
		return {
			ok: false,
			relPath: typeof relPath === 'string' ? relPath : '',
			reason: 'invalid_path',
			detail: 'Repository root is empty or contains NUL byte',
		};
	}

	const normalized = normalizeSafeRepoRelPath(relPath);
	if (!normalized.ok) {
		return {
			ok: false,
			relPath: typeof relPath === 'string' ? relPath : '',
			reason: normalized.reason,
			detail: normalized.detail,
		};
	}

	let realRoot: string;
	try {
		realRoot = fs.realpathSync(repoRoot);
	} catch (err) {
		return {
			ok: false,
			relPath: normalized.relPath,
			reason: isMissingErrno(err) ? 'missing' : 'io_error',
			detail: `Unable to resolve repository root: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
		};
	}

	const candidate = path.resolve(realRoot, ...normalized.segments);
	if (!isPathWithin(foldPathCase(candidate, platform), foldPathCase(realRoot, platform))) {
		return {
			ok: false,
			relPath: normalized.relPath,
			reason: 'outside_root',
			detail: 'Candidate path escapes repository root',
		};
	}

	// Walk every intermediate directory and leaf with lstatSync to reject symlinks.
	let cursor = realRoot;
	for (const seg of normalized.segments) {
		cursor = path.join(cursor, seg);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(cursor);
		} catch (err) {
			if (isMissingErrno(err)) {
				if (options.allowMissing) {
					return {
						ok: true,
						relPath: normalized.relPath,
						resolvedPath: candidate,
					};
				}
				return {
					ok: false,
					relPath: normalized.relPath,
					reason: 'missing',
					detail: 'Target file does not exist',
				};
			}
			return {
				ok: false,
				relPath: normalized.relPath,
				reason: isSymlinkErrno(err) ? 'symlink' : 'io_error',
				detail: `Failed to stat path segment: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
			};
		}
		if (stat.isSymbolicLink()) {
			return {
				ok: false,
				relPath: normalized.relPath,
				reason: 'symlink',
				detail: 'Symbolic link segment rejected inside repository root',
			};
		}
	}

	let realTarget: string;
	try {
		realTarget = fs.realpathSync(candidate);
	} catch (err) {
		if (isMissingErrno(err)) {
			if (options.allowMissing) {
				return { ok: true, relPath: normalized.relPath, resolvedPath: candidate };
			}
			return {
				ok: false,
				relPath: normalized.relPath,
				reason: 'missing',
				detail: 'Target file does not exist',
			};
		}
		return {
			ok: false,
			relPath: normalized.relPath,
			reason: isSymlinkErrno(err) ? 'symlink' : 'io_error',
			detail: `Failed to resolve target realpath: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
		};
	}

	if (!isPathWithin(foldPathCase(realTarget, platform), foldPathCase(realRoot, platform))) {
		return {
			ok: false,
			relPath: normalized.relPath,
			reason: 'outside_root',
			detail: 'Resolved realpath escapes repository root',
		};
	}

	return {
		ok: true,
		relPath: normalized.relPath,
		resolvedPath: realTarget,
	};
}

// ---------------------------------------------------------------------------
// Trailer & Text Sanitization Helpers
// ---------------------------------------------------------------------------

/**
 * Strip bidi overrides, control chars, raw HTML tags, and residual angle brackets
 * from untrusted git trailer or subject text, enforcing a hard char cap.
 */
export function sanitizeTrailerText(
	raw: string,
	maxChars = DIFF_ATTRIBUTION_MAX_TRAILER_CHARS
): string {
	if (typeof raw !== 'string' || !raw) return '';
	// Slice raw input with small headroom BEFORE regexes to bound work on 50KB+ crafted inputs.
	const bounded = raw.length > maxChars * 4 ? raw.slice(0, maxChars * 4) : raw;
	let out = sanitizeUntrustedText(bounded, { preserveNewlines: false });
	out = out.replace(RAW_HTML_TAG_RE, '');
	out = out.replace(/[<>]/g, '');
	out = redactCrewText(out, { preserveNewlines: false }).text;
	out = out.replace(/\s+/g, ' ').trim();
	if (out.length > maxChars) {
		out = out.slice(0, maxChars).trim();
	}
	return out;
}

/**
 * Normalize a persona handle, display name, or slug into a validated canonical persona ID.
 * Returns `null` when the token does not yield a safe canonical slug.
 */
export function normalizePersonaToken(raw: string | null | undefined): string | null {
	if (!raw || typeof raw !== 'string') return null;
	const cleaned = sanitizeTrailerText(raw, 64)
		.replace(/^@/, '')
		.replace(/\([^)]*\)/g, ' ')
		.trim();
	if (!cleaned) return null;

	const firstWord = cleaned.split(/[\s,;:]+/)[0]?.toLowerCase() ?? '';
	if (!firstWord) return null;

	const joinedHyphen = cleaned
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '');

	if (KNOWN_PERSONA_ALIASES[joinedHyphen]) {
		return KNOWN_PERSONA_ALIASES[joinedHyphen];
	}
	if (KNOWN_PERSONA_ALIASES[firstWord]) {
		return KNOWN_PERSONA_ALIASES[firstWord];
	}
	if (isValidCrewPersonaId(firstWord)) {
		return firstWord;
	}
	return null;
}

export interface ParsedCrewTrailersResult {
	personas: string[];
	sanitizedTrailers: string[];
	truncatedTrailersCount: number;
}

/**
 * Parse bounded `Crew:` git trailer lines (`<= 128` chars/trailer, `<= 16` trailers/commit),
 * stripping bidi/control characters and raw HTML tags.
 */
export function parseCrewGitTrailers(rawTrailers: readonly string[]): ParsedCrewTrailersResult {
	const personas: string[] = [];
	const seenPersonas = new Set<string>();
	const sanitizedTrailers: string[] = [];
	let truncatedTrailersCount = 0;

	const limit = Math.min(rawTrailers.length, DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT);
	if (rawTrailers.length > DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT) {
		truncatedTrailersCount += rawTrailers.length - DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT;
	}

	for (let i = 0; i < limit; i++) {
		const rawLine = rawTrailers[i];
		if (typeof rawLine !== 'string' || !rawLine.trim()) continue;
		if (rawLine.length > DIFF_ATTRIBUTION_MAX_TRAILER_CHARS) {
			truncatedTrailersCount += 1;
		}
		// Hard cap raw input length first so 50KB payloads are truncated cleanly.
		const hardCapped = rawLine.slice(0, DIFF_ATTRIBUTION_MAX_TRAILER_CHARS);
		const withoutPrefix = hardCapped.replace(CREW_TRAILER_PREFIX_RE, '');

		// Check URL slug BEFORE angle-bracket stripping (e.g. `<https://thecrewis.here/neckbeard>`).
		const urlMatch = withoutPrefix.match(CREW_TRAILER_URL_SLUG_RE);
		const sanitizedLine = sanitizeTrailerText(withoutPrefix, DIFF_ATTRIBUTION_MAX_TRAILER_CHARS);
		if (!sanitizedLine) continue;
		sanitizedTrailers.push(sanitizedLine);

		const candidatePersona =
			(urlMatch ? normalizePersonaToken(urlMatch[1]) : null) ??
			normalizePersonaToken(sanitizedLine);
		if (candidatePersona && !seenPersonas.has(candidatePersona)) {
			seenPersonas.add(candidatePersona);
			personas.push(candidatePersona);
		}
	}

	return {
		personas,
		sanitizedTrailers,
		truncatedTrailersCount,
	};
}

// ---------------------------------------------------------------------------
// Linear Ownership Path Matching (Zero User RegExp / ReDoS-Free)
// ---------------------------------------------------------------------------

/**
 * Linear two-pointer glob matcher supporting `*` (single segment) and `**` (any depth).
 * Zero RegExp compilation on untrusted patterns.
 */
function linearSegmentWildcardMatch(pattern: string, text: string): boolean {
	let p = 0;
	let t = 0;
	let starIdx = -1;
	let matchIdx = 0;

	while (t < text.length) {
		if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
			p += 1;
			t += 1;
		} else if (p < pattern.length && pattern[p] === '*') {
			starIdx = p;
			matchIdx = t;
			p += 1;
		} else if (starIdx !== -1) {
			p = starIdx + 1;
			matchIdx += 1;
			t = matchIdx;
		} else {
			return false;
		}
	}

	while (p < pattern.length && pattern[p] === '*') {
		p += 1;
	}
	return p === pattern.length;
}

/**
 * Match a POSIX normalized repo-relative `relPath` against an ownership entry from
 * `plan.json` `owns[]` or `board.md` `You own:`.
 */
export function matchesOwnershipPath(relPath: string, rawPattern: string): boolean {
	if (!relPath || !rawPattern) return false;
	const cleanPattern = rawPattern
		.trim()
		.replace(/^`|`$/g, '')
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.replace(/\/+$/, '');
	if (!cleanPattern || cleanPattern.includes('..') || cleanPattern.startsWith('/')) {
		return false;
	}

	if (!cleanPattern.includes('*') && !cleanPattern.includes('?')) {
		return relPath === cleanPattern || relPath.startsWith(`${cleanPattern}/`);
	}

	const patSegs = cleanPattern.split('/').filter((s) => s.length > 0);
	const pathSegs = relPath.split('/').filter((s) => s.length > 0);

	// Bounded DP over path segments (max 64 segments to guarantee linear/tiny cost).
	if (patSegs.length > 64 || pathSegs.length > 64) return false;

	let prev = new Array<boolean>(pathSegs.length + 1).fill(false);
	prev[0] = true;

	for (let i = 0; i < patSegs.length; i++) {
		const curr = new Array<boolean>(pathSegs.length + 1).fill(false);
		const pSeg = patSegs[i];
		if (pSeg === '**') {
			curr[0] = prev[0];
			for (let j = 1; j <= pathSegs.length; j++) {
				curr[j] = prev[j] || curr[j - 1];
			}
		} else {
			for (let j = 1; j <= pathSegs.length; j++) {
				if (prev[j - 1] && linearSegmentWildcardMatch(pSeg, pathSegs[j - 1])) {
					curr[j] = true;
				}
			}
		}
		prev = curr;
	}

	return prev[pathSegs.length];
}

// ---------------------------------------------------------------------------
// Bounded Read-Only Git Log Reader
// ---------------------------------------------------------------------------

const DEFAULT_GIT_RUNNER: DiffGitRunner = (args, cwd) =>
	new Promise((resolve) => {
		execFile(
			'git',
			args,
			{
				cwd,
				timeout: DIFF_ATTRIBUTION_GIT_TIMEOUT_MS,
				maxBuffer: DIFF_ATTRIBUTION_MAX_GIT_STDOUT_BYTES,
				windowsHide: true,
			},
			(error, stdout) => {
				if (error) {
					const code =
						typeof (error as { code?: unknown }).code === 'number'
							? (error as { code: number }).code
							: 1;
					resolve({ stdout: typeof stdout === 'string' ? stdout : '', exitCode: code });
					return;
				}
				resolve({ stdout: typeof stdout === 'string' ? stdout : '', exitCode: 0 });
			}
		);
	});

/**
 * Validate a git ref string to block option injection (e.g., `--ref=-evil`).
 */
export function isSafeGitRef(ref: string | null | undefined): ref is string {
	return typeof ref === 'string' && SAFE_GIT_REF_RE.test(ref.trim());
}

/**
 * Parse bounded `git log` output emitted with custom ASCII record/unit separators.
 */
export function parseBoundedGitLogOutput(rawStdout: string): ParsedGitCommitAttribution[] {
	if (!rawStdout) return [];
	const capped =
		rawStdout.length > DIFF_ATTRIBUTION_MAX_GIT_STDOUT_BYTES
			? rawStdout.slice(0, DIFF_ATTRIBUTION_MAX_GIT_STDOUT_BYTES)
			: rawStdout;

	const commits: ParsedGitCommitAttribution[] = [];
	const blocks = capped.split('\x1e');

	for (const block of blocks) {
		if (commits.length >= DIFF_ATTRIBUTION_MAX_GIT_COMMITS) break;
		const trimmed = block.trim();
		if (!trimmed) continue;

		const parts = trimmed.split('\x1f');
		if (parts.length < 4) continue;

		const commitSha = parts[0].trim();
		if (!/^[0-9a-f]{7,40}$/i.test(commitSha)) continue;

		const unixSeconds = Number(parts[1].trim());
		const timestampMs =
			Number.isFinite(unixSeconds) && unixSeconds > 0 ? Math.round(unixSeconds * 1000) : 0;

		const rawTrailerBlob = parts[2] ?? '';
		const rawCrewTrailers = rawTrailerBlob
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0)
			.slice(0, DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT);

		// Part 3 holds `<subject>\n<file1>\n<file2>...`
		const subjectAndFiles = parts[3].split(/\r?\n/);
		const subject = sanitizeTrailerText(subjectAndFiles[0] ?? '', 200);
		const files: string[] = [];
		const seenFiles = new Set<string>();

		for (let i = 1; i < subjectAndFiles.length && files.length < DIFF_ATTRIBUTION_MAX_FILES; i++) {
			const line = subjectAndFiles[i].trim();
			if (!line) continue;
			const norm = normalizeSafeRepoRelPath(line);
			if (norm.ok && !seenFiles.has(norm.relPath)) {
				seenFiles.add(norm.relPath);
				files.push(norm.relPath);
			}
		}

		commits.push({
			commitSha,
			timestampMs,
			subject,
			rawCrewTrailers,
			files,
		});
	}

	return commits;
}

async function readBoundedGitLog(
	workspaceRoot: string,
	ref: string | null,
	runGit: DiffGitRunner
): Promise<{ headSha: string | null; commits: ParsedGitCommitAttribution[] }> {
	const args = [
		'log',
		'-n',
		String(DIFF_ATTRIBUTION_MAX_GIT_COMMITS),
		'--no-ext-diff',
		'--format=%x1e%H%x1f%at%x1f%(trailers:key=Crew,valueonly)%x1f%s',
		'--name-only',
	];
	if (ref && isSafeGitRef(ref)) {
		args.push(ref.trim());
	}
	args.push('--');

	const res = await runGit(args, workspaceRoot);
	if (res.exitCode !== 0 || !res.stdout) {
		return { headSha: null, commits: [] };
	}

	const commits = parseBoundedGitLogOutput(res.stdout);
	return {
		headSha: commits[0]?.commitSha ?? null,
		commits,
	};
}

// ---------------------------------------------------------------------------
// Board & Ledger Indexing Helpers
// ---------------------------------------------------------------------------

interface BoardOwnershipClaim {
	flashmobSlug: string;
	authorPersonaId: string;
	workerHandle: string;
	sliceId: string | null;
	ownedPaths: string[];
	verifierPersonaId: string | null;
	verifierVerdict: CrewDiffVerifierVerdict;
	boardPostNumber: number | null;
	receiptRef: string;
	commitShasMentioned: Set<string>;
}

function resolveHandleToPersonaId(
	handle: string,
	briefs: Record<string, ParsedBoardBrief>
): string | null {
	const brief = briefs[handle];
	if (brief?.personaName) {
		const fromName = normalizePersonaToken(brief.personaName);
		if (fromName) return fromName;
	}
	return normalizePersonaToken(handle);
}

function extractShasFromText(text: string): string[] {
	const out: string[] = [];
	if (!text) return out;
	for (const m of text.matchAll(HEX_SHA_RE)) {
		out.push(m[1].toLowerCase());
	}
	return out;
}

function buildBoardOwnershipClaims(
	boards: readonly ParsedFlashMobBoard[],
	waveTelemetry: readonly CrewWaveTelemetryEvent[]
): BoardOwnershipClaim[] {
	const claims: BoardOwnershipClaim[] = [];

	// Index wave telemetry verifier verdicts by (slug, sliceId, personaId), keeping the newest event.
	const waveVerifierMap = new Map<
		string,
		{ verifierPersonaId: string; verdict: CrewDiffVerifierVerdict; recordedAtMs: number }
	>();
	for (const ev of waveTelemetry) {
		const writer = normalizePersonaToken(ev.personaId);
		const checker = normalizePersonaToken(ev.checkerHandle);
		if (!writer || !checker || writer === checker) continue;
		const key = `${ev.flashmobSlug}::${ev.sliceId}::${writer}`;
		const recordedAtMs = Number.isFinite(ev.recordedAtMs) ? ev.recordedAtMs : 0;
		const existing = waveVerifierMap.get(key);
		if (existing && recordedAtMs <= existing.recordedAtMs) {
			continue;
		}
		const verdict: CrewDiffVerifierVerdict =
			ev.checkerVerdict === 'pass'
				? 'pass'
				: ev.checkerVerdict === 'reject' || ev.checkerVerdict === 'error'
					? 'reject'
					: 'pending';
		waveVerifierMap.set(key, { verifierPersonaId: checker, verdict, recordedAtMs });
	}

	for (const board of boards) {
		// Find verifier handles checking each worker handle
		const verifierByWorkerHandle = new Map<string, string>();
		for (const brief of Object.values(board.briefs)) {
			for (const checkedWorker of brief.checksWorkers) {
				verifierByWorkerHandle.set(checkedWorker, brief.handle);
			}
		}

		// Collect latest posts from/to each handle and commit SHAs mentioned
		const latestWorkerPost = new Map<string, number>();
		const latestVerifierPost = new Map<
			string,
			{ verifierPersonaId: string; verdict: CrewDiffVerifierVerdict; postNumber: number }
		>();
		const shasByHandle = new Map<string, Set<string>>();

		for (const post of board.posts) {
			if (post.from !== 'coordinator') {
				latestWorkerPost.set(post.from, post.postNumber);
				const shaSet = shasByHandle.get(post.from) ?? new Set<string>();
				for (const sha of extractShasFromText(post.body)) {
					shaSet.add(sha);
				}
				shasByHandle.set(post.from, shaSet);
			}
			const fromEntry = board.roster.find((r) => r.handle === post.from);
			if (fromEntry?.kind === 'verifier' && post.to !== 'all' && post.to !== 'coordinator') {
				const vPersona = resolveHandleToPersonaId(post.from, board.briefs);
				if (vPersona) {
					const verdict: CrewDiffVerifierVerdict =
						post.verdict === 'pass'
							? 'pass'
							: post.verdict === 'reject' || post.verdict === 'blocked'
								? 'reject'
								: 'pending';
					latestVerifierPost.set(post.to, {
						verifierPersonaId: vPersona,
						verdict,
						postNumber: post.postNumber,
					});
				}
			}
		}

		const seenSliceKeys = new Set<string>();

		// 1. Prefer plan.json slices when present (explicit owns[] + checkerHandle)
		if (board.plan && board.plan.slices.length > 0) {
			for (const slice of board.plan.slices) {
				if (slice.ownedPaths.length === 0) continue;
				const handle = slice.handle ?? slice.personaId ?? '';
				const authorPersonaId =
					normalizePersonaToken(slice.personaId) ?? resolveHandleToPersonaId(handle, board.briefs);
				if (!authorPersonaId) continue;

				const verifierPost = handle ? latestVerifierPost.get(handle) : undefined;
				const waveVer = waveVerifierMap.get(`${board.slug}::${slice.sliceId}::${authorPersonaId}`);
				let verifierPersonaId =
					verifierPost?.verifierPersonaId ??
					waveVer?.verifierPersonaId ??
					(slice.checkerHandle
						? resolveHandleToPersonaId(slice.checkerHandle, board.briefs)
						: null) ??
					(handle && verifierByWorkerHandle.has(handle)
						? resolveHandleToPersonaId(verifierByWorkerHandle.get(handle)!, board.briefs)
						: null);
				if (verifierPersonaId === authorPersonaId) {
					verifierPersonaId = null;
				}

				const verifierVerdict: CrewDiffVerifierVerdict =
					verifierPersonaId === null
						? null
						: (verifierPost?.verdict ?? waveVer?.verdict ?? 'pending');

				const boardPostNumber =
					verifierPost?.postNumber ?? (handle ? (latestWorkerPost.get(handle) ?? null) : null);
				const receiptRef =
					boardPostNumber !== null
						? `flashmob:${board.slug}#post-${boardPostNumber}`
						: `flashmob:${board.slug}:slice:${slice.sliceId}`;

				const dedupKey = `${board.slug}::${authorPersonaId}::${slice.ownedPaths.join('|')}`;
				seenSliceKeys.add(dedupKey);
				claims.push({
					flashmobSlug: board.slug,
					authorPersonaId,
					workerHandle: handle || authorPersonaId,
					sliceId: slice.sliceId || null,
					ownedPaths: slice.ownedPaths,
					verifierPersonaId,
					verifierVerdict,
					boardPostNumber,
					receiptRef,
					commitShasMentioned: shasByHandle.get(handle) ?? new Set<string>(),
				});
			}
		}

		// 2. Also include board.md briefs (`You own:`) not already covered by plan.json
		for (const brief of Object.values(board.briefs)) {
			if (brief.ownedPaths.length === 0) continue;
			const rosterEntry = board.roster.find((r) => r.handle === brief.handle);
			if (rosterEntry?.kind === 'verifier' || rosterEntry?.kind === 'monitor') continue;

			const authorPersonaId = resolveHandleToPersonaId(brief.handle, board.briefs);
			if (!authorPersonaId) continue;

			const dedupKey = `${board.slug}::${authorPersonaId}::${brief.ownedPaths.join('|')}`;
			if (seenSliceKeys.has(dedupKey)) continue;
			seenSliceKeys.add(dedupKey);

			const verifierPost = latestVerifierPost.get(brief.handle);
			let verifierPersonaId =
				verifierPost?.verifierPersonaId ??
				(verifierByWorkerHandle.has(brief.handle)
					? resolveHandleToPersonaId(verifierByWorkerHandle.get(brief.handle)!, board.briefs)
					: null);
			if (verifierPersonaId === authorPersonaId) {
				verifierPersonaId = null;
			}

			const verifierVerdict: CrewDiffVerifierVerdict =
				verifierPersonaId === null ? null : (verifierPost?.verdict ?? 'pending');
			const boardPostNumber =
				verifierPost?.postNumber ?? latestWorkerPost.get(brief.handle) ?? null;
			const receiptRef =
				boardPostNumber !== null
					? `flashmob:${board.slug}#post-${boardPostNumber}`
					: `flashmob:${board.slug}`;

			claims.push({
				flashmobSlug: board.slug,
				authorPersonaId,
				workerHandle: brief.handle,
				sliceId: null,
				ownedPaths: brief.ownedPaths,
				verifierPersonaId,
				verifierVerdict,
				boardPostNumber,
				receiptRef,
				commitShasMentioned: shasByHandle.get(brief.handle) ?? new Set<string>(),
			});
		}
	}

	return claims;
}

interface VerifiedLedgerIndex {
	/** Matching verified stats by personaId for this workspace (non-Go-Fast, gatePassed, acceptedBy != null). */
	verifiedStatsByPersona: Map<string, CrewLedgerPersonaStatRow[]>;
	/** Explicit commit SHAs confirmed in Tier A ledger records (stat focus / run session ref / release notes). */
	commitShaMatchesByPersona: Map<string, Array<{ sha: string; receiptRef: string }>>;
	/** Explicit canonical repo-relative paths or slice IDs confirmed in Tier A ledger records. */
	pathAndSliceMatchesByPersona: Map<
		string,
		Array<{ sliceId: string | null; focusPaths: string[]; receiptRef: string }>
	>;
	/** Whether the workspace has any Tier A records with timestamps only (no SHA / path match). */
	hasTimestampOnlyRecords: boolean;
}

function shaMatches(a: string, b: string): boolean {
	const la = a.toLowerCase();
	const lb = b.toLowerCase();
	if (la.length < 7 || lb.length < 7) return false;
	return la === lb || la.startsWith(lb) || lb.startsWith(la);
}

function extractCanonicalPathsFromFocus(focus: string): string[] {
	if (!focus) return [];
	const results: string[] = [];
	// Extract whitespace/backtick-delimited tokens that look like repo-relative file paths (`src/...`, `docs/...`).
	const tokens = focus.split(/[\s,;`"'()[\]]+/);
	for (const tok of tokens) {
		if (!tok.includes('/') || tok.startsWith('http://') || tok.startsWith('https://')) continue;
		const norm = normalizeSafeRepoRelPath(tok);
		if (norm.ok) {
			results.push(norm.relPath);
		}
	}
	return results;
}

function textContainsToken(haystack: string, token: string): boolean {
	const needle = token.trim().toLowerCase();
	if (!haystack || needle.length < 2) return false;
	const hay = haystack.toLowerCase();
	const isTokenChar = (c: string): boolean =>
		(c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-' || c === '_' || c === '.';
	let pos = hay.indexOf(needle);
	while (pos !== -1) {
		const before = pos === 0 ? ' ' : hay[pos - 1];
		const after = pos + needle.length >= hay.length ? ' ' : hay[pos + needle.length];
		if (!isTokenChar(before) && !isTokenChar(after)) return true;
		pos = hay.indexOf(needle, pos + needle.length);
	}
	return false;
}

function isReleaseLinkedToStat(
	rel: CrewLedgerReleaseRow,
	stat: CrewLedgerPersonaStatRow,
	linkedRun: CrewLedgerRunRow | undefined,
	sliceId: string | null,
	focusPaths: string[]
): boolean {
	if (stat.runId && textContainsToken(rel.notes, stat.runId)) return true;
	if (sliceId && textContainsToken(rel.notes, sliceId)) return true;
	if (linkedRun?.harnessSessionRef && textContainsToken(rel.notes, linkedRun.harnessSessionRef)) {
		return true;
	}
	if (stat.milestoneId) {
		const ms = stat.milestoneId.trim().toLowerCase();
		if (
			ms &&
			(ms === rel.releaseId.trim().toLowerCase() ||
				ms === rel.versionLabel.trim().toLowerCase() ||
				textContainsToken(rel.notes, stat.milestoneId))
		) {
			return true;
		}
	}
	if (rel.releaseId && textContainsToken(stat.currentFocus, rel.releaseId)) return true;
	if (rel.versionLabel && textContainsToken(stat.currentFocus, rel.versionLabel)) return true;
	if (stat.statId > 0 && textContainsToken(rel.notes, `stat:${stat.statId}`)) return true;
	if (focusPaths.length > 0) {
		const relPaths = extractCanonicalPathsFromFocus(rel.notes);
		if (relPaths.some((rp) => focusPaths.some((fp) => fp === rp || matchesOwnershipPath(rp, fp)))) {
			return true;
		}
	}
	return false;
}

function buildVerifiedLedgerIndex(
	ledger: CrewLedgerSnapshot | null | undefined,
	workspaceHash: string
): VerifiedLedgerIndex {
	const verifiedStatsByPersona = new Map<string, CrewLedgerPersonaStatRow[]>();
	const commitShaMatchesByPersona = new Map<string, Array<{ sha: string; receiptRef: string }>>();
	const pathAndSliceMatchesByPersona = new Map<
		string,
		Array<{ sliceId: string | null; focusPaths: string[]; receiptRef: string }>
	>();
	let hasTimestampOnlyRecords = false;

	if (!ledger || ledger.ledgerStatus !== 'connected') {
		return {
			verifiedStatsByPersona,
			commitShaMatchesByPersona,
			pathAndSliceMatchesByPersona,
			hasTimestampOnlyRecords,
		};
	}

	const workspaceEffortIds = new Set<string>();
	for (const effort of ledger.efforts) {
		if (effort.workspaceHash === workspaceHash) {
			workspaceEffortIds.add(effort.effortId);
		}
	}

	const runsById = new Map<string, CrewLedgerRunRow>();
	for (const run of ledger.runs) {
		if (!workspaceEffortIds.has(run.effortId)) continue;
		if (run.workflowMode === 'fast') continue;
		runsById.set(run.runId, run);
	}

	const releasesByEffort = new Map<string, CrewLedgerReleaseRow[]>();
	for (const rel of ledger.effortReleases) {
		if (!workspaceEffortIds.has(rel.effortId)) continue;
		const list = releasesByEffort.get(rel.effortId) ?? [];
		list.push(rel);
		releasesByEffort.set(rel.effortId, list);
	}

	for (const stat of ledger.personaRunStats) {
		if (!workspaceEffortIds.has(stat.effortId)) continue;
		if (stat.workflowMode === 'fast') continue;
		if (!stat.gatePassed || stat.acceptedBy === null || stat.isRetryChurn) continue;

		const personaId = normalizePersonaToken(stat.personaId);
		if (!personaId) continue;

		const statsList = verifiedStatsByPersona.get(personaId) ?? [];
		statsList.push(stat);
		verifiedStatsByPersona.set(personaId, statsList);

		const receiptRef = `ledger:stat:${stat.statId}`;
		const linkedRun = stat.runId ? runsById.get(stat.runId) : undefined;
		const effortReleases = releasesByEffort.get(stat.effortId) ?? [];
		const focusPaths = extractCanonicalPathsFromFocus(stat.currentFocus);
		const sliceId = stat.sliceId ?? linkedRun?.sliceId ?? null;

		const shaCandidates = new Set<string>();
		for (const sha of extractShasFromText(stat.currentFocus)) shaCandidates.add(sha);
		if (linkedRun?.harnessSessionRef) {
			for (const sha of extractShasFromText(linkedRun.harnessSessionRef)) shaCandidates.add(sha);
		}
		// Only attach release-note SHAs when the release is explicitly linked to this stat or its run.
		for (const rel of effortReleases) {
			if (!isReleaseLinkedToStat(rel, stat, linkedRun, sliceId, focusPaths)) continue;
			for (const sha of extractShasFromText(rel.notes)) shaCandidates.add(sha);
		}

		if (shaCandidates.size > 0) {
			const shaList = commitShaMatchesByPersona.get(personaId) ?? [];
			for (const sha of shaCandidates) {
				shaList.push({ sha, receiptRef });
			}
			commitShaMatchesByPersona.set(personaId, shaList);
		}

		if (focusPaths.length > 0) {
			const psList = pathAndSliceMatchesByPersona.get(personaId) ?? [];
			psList.push({ sliceId, focusPaths, receiptRef });
			pathAndSliceMatchesByPersona.set(personaId, psList);
		} else if (shaCandidates.size === 0 && stat.createdAtMs > 0) {
			// Record exists with no commitSha and no canonical file path evidence.
			hasTimestampOnlyRecords = true;
		}
	}

	return {
		verifiedStatsByPersona,
		commitShaMatchesByPersona,
		pathAndSliceMatchesByPersona,
		hasTimestampOnlyRecords,
	};
}

// ---------------------------------------------------------------------------
// Main Diff-to-Persona Attribution Resolver
// ---------------------------------------------------------------------------

/**
 * Resolve per-file Crew attribution for a workspace/ref (capped at `<= 200` files/diff).
 *
 * Strict 4-tier fail-closed precedence:
 * 1. `ledger_verified` (Tier A `ledger.db` commitSha OR canonical path + Tier B `board.md` match;
 *    NEVER bare timestamp matching)
 * 2. `board_slice` (disjoint `plan.json` `owns[]` / `board.md` `You own:` + board post/verifier match)
 * 3. `git_trailer_unverified` (bounded `git log` `Crew:` trailer parsing)
 * 4. `unattributed` (explicit unattributed state; never guesses)
 */
export async function resolveDiffAttribution(
	input: ResolveDiffAttributionInput
): Promise<CrewDiffAttributionMap> {
	const nowMs = input.nowMs ?? Date.now();
	const sanitized = input.sanitized === true;
	const ref = isSafeGitRef(input.ref) ? input.ref.trim() : null;
	const workspaceLabel = input.workspaceLabel?.trim() || 'workspace';
	const boards = input.boards ?? [];
	const waveTelemetry = input.waveTelemetry ?? [];

	// 1. Gather bounded git commits (never per-line git blame).
	let headSha: string | null = null;
	let commits: ParsedGitCommitAttribution[] = [];
	if (input.gitLogEntries) {
		commits = input.gitLogEntries.slice(0, DIFF_ATTRIBUTION_MAX_GIT_COMMITS);
		headSha = commits[0]?.commitSha ?? null;
	} else if (input.workspaceRoot) {
		const gitRes = await readBoundedGitLog(
			input.workspaceRoot,
			ref,
			input.runGit ?? DEFAULT_GIT_RUNNER
		);
		headSha = gitRes.headSha;
		commits = gitRes.commits;
	}

	// Map each repo-relative file to its latest git commit touching it.
	const latestCommitByFile = new Map<
		string,
		{
			commit: ParsedGitCommitAttribution;
			parsedTrailers: ParsedCrewTrailersResult;
		}
	>();
	for (const commit of commits) {
		const parsedTrailers = parseCrewGitTrailers(commit.rawCrewTrailers);
		for (const file of commit.files) {
			const norm = normalizeSafeRepoRelPath(file);
			if (!norm.ok) continue;
			if (!latestCommitByFile.has(norm.relPath)) {
				latestCommitByFile.set(norm.relPath, { commit, parsedTrailers });
			}
		}
	}

	// 2. Build Tier B board/plan claims and Tier A verified ledger index.
	const boardClaims = buildBoardOwnershipClaims(boards, waveTelemetry);
	const ledgerIndex = buildVerifiedLedgerIndex(input.ledger, input.workspaceHash);

	// 3. Determine bounded list of candidate files (`<= DIFF_ATTRIBUTION_MAX_FILES = 200`).
	const rawFileList: string[] = [];
	if (input.files && input.files.length > 0) {
		for (const f of input.files) rawFileList.push(f);
	} else {
		for (const f of latestCommitByFile.keys()) rawFileList.push(f);
		for (const claim of boardClaims) {
			for (const p of claim.ownedPaths) {
				if (!p.includes('*') && !p.includes('?')) {
					rawFileList.push(p);
				}
			}
		}
	}

	// Deduplicate preserving order, then enforce the strict 200-file cap.
	const uniqueCandidates: string[] = [];
	const seenRaw = new Set<string>();
	for (const f of rawFileList) {
		if (seenRaw.has(f)) continue;
		seenRaw.add(f);
		uniqueCandidates.push(f);
	}

	const totalFilesInspected = uniqueCandidates.length;
	const cappedFiles = uniqueCandidates.slice(0, DIFF_ATTRIBUTION_MAX_FILES);
	const truncatedCount = Math.max(0, totalFilesInspected - cappedFiles.length);

	const filesMap: Record<string, CrewFileAttribution> = {};

	for (const rawFile of cappedFiles) {
		const norm = normalizeSafeRepoRelPath(rawFile);
		if (!norm.ok) {
			const safeKey = sanitizeTrailerText(rawFile, 128) || 'invalid-path';
			filesMap[safeKey] = {
				relPath: safeKey,
				provenance: 'unattributed',
				authorPersonaId: null,
				verifierPersonaId: null,
				verifierVerdict: null,
				receiptRef: null,
				unattributedReason: 'invalid_path',
			};
			continue;
		}

		const relPath = norm.relPath;
		const gitHit = latestCommitByFile.get(relPath);
		const matchingBoardClaims = boardClaims.filter((claim) =>
			claim.ownedPaths.some((pat) => matchesOwnershipPath(relPath, pat))
		);
		const uniqueBoardAuthors = Array.from(
			new Set(matchingBoardClaims.map((c) => c.authorPersonaId))
		);

		// Strict multi-owner ambiguity check across boards: never guess first-listed owner.
		if (uniqueBoardAuthors.length >= 2) {
			filesMap[relPath] = {
				relPath,
				provenance: 'unattributed',
				authorPersonaId: null,
				verifierPersonaId: null,
				verifierVerdict: null,
				receiptRef: null,
				commitSha: gitHit?.commit.commitSha ?? null,
				commitSubject: gitHit
					? sanitized
						? '[REDACTED_SUBJECT]'
						: sanitizeTrailerText(gitHit.commit.subject, 200)
					: null,
				unattributedReason: 'ambiguous_multi_owner',
			};
			continue;
		}

		const soleBoardClaim = uniqueBoardAuthors.length === 1 ? matchingBoardClaims[0] : null;

		// -------------------------------------------------------------------
		// Tier 1: `ledger_verified`
		// Requires matching `commitSha` OR canonical repo-relative `path`
		// confirmed across Tier A `ledger.db` AND Tier B `board.md`/`plan.json`.
		// NEVER bare timestamp matching!
		// -------------------------------------------------------------------
		let tier1Match: CrewFileAttribution | null = null;
		if (soleBoardClaim) {
			const author = soleBoardClaim.authorPersonaId;
			const commitSha = gitHit?.commit.commitSha ?? null;

			// Check 1A: Explicit commitSha match in Tier A ledger
			let matchedLedgerReceipt: string | null = null;
			if (commitSha) {
				const shaEntries = ledgerIndex.commitShaMatchesByPersona.get(author) ?? [];
				const hit = shaEntries.find((entry) => shaMatches(entry.sha, commitSha));
				if (hit) {
					matchedLedgerReceipt = hit.receiptRef;
				}
			}

			// Check 1B: Canonical repo-relative path match in Tier A ledger (requires file or
			// commitSha evidence; bare sliceId equality alone is insufficient across efforts).
			if (!matchedLedgerReceipt) {
				const psEntries = ledgerIndex.pathAndSliceMatchesByPersona.get(author) ?? [];
				const hit = psEntries.find((entry) =>
					entry.focusPaths.some((fp) => fp === relPath || matchesOwnershipPath(relPath, fp))
				);
				if (hit) {
					matchedLedgerReceipt = hit.receiptRef;
				}
			}

			if (matchedLedgerReceipt) {
				tier1Match = {
					relPath,
					provenance: 'ledger_verified',
					authorPersonaId: author,
					verifierPersonaId: soleBoardClaim.verifierPersonaId,
					verifierVerdict: soleBoardClaim.verifierVerdict,
					receiptRef: `${matchedLedgerReceipt}+${soleBoardClaim.receiptRef}`,
					flashmobSlug: soleBoardClaim.flashmobSlug,
					boardPostNumber: soleBoardClaim.boardPostNumber,
					commitSha,
					commitSubject: gitHit
						? sanitized
							? '[REDACTED_SUBJECT]'
							: sanitizeTrailerText(gitHit.commit.subject, 200)
						: null,
					unattributedReason: null,
				};
			}
		} else if (gitHit && gitHit.parsedTrailers.personas.length === 1) {
			// Also allow Tier 1 when commitSha matches BOTH Tier A ledger AND a board post mentioning that commitSha.
			const author = gitHit.parsedTrailers.personas[0];
			const shaEntries = ledgerIndex.commitShaMatchesByPersona.get(author) ?? [];
			const ledgerHit = shaEntries.find((entry) => shaMatches(entry.sha, gitHit.commit.commitSha));
			const boardShaClaim = boardClaims.find(
				(claim) =>
					claim.authorPersonaId === author &&
					Array.from(claim.commitShasMentioned).some((s) => shaMatches(s, gitHit.commit.commitSha))
			);
			if (ledgerHit && boardShaClaim) {
				tier1Match = {
					relPath,
					provenance: 'ledger_verified',
					authorPersonaId: author,
					verifierPersonaId: boardShaClaim.verifierPersonaId,
					verifierVerdict: boardShaClaim.verifierVerdict,
					receiptRef: `${ledgerHit.receiptRef}+${boardShaClaim.receiptRef}`,
					flashmobSlug: boardShaClaim.flashmobSlug,
					boardPostNumber: boardShaClaim.boardPostNumber,
					commitSha: gitHit.commit.commitSha,
					commitSubject: sanitized
						? '[REDACTED_SUBJECT]'
						: sanitizeTrailerText(gitHit.commit.subject, 200),
					unattributedReason: null,
				};
			}
		}

		if (tier1Match) {
			filesMap[relPath] = tier1Match;
			continue;
		}

		// -------------------------------------------------------------------
		// Tier 2: `board_slice`
		// Disjoint `plan.json` `owns[]` or `board.md` `You own:` + board post/verifier match.
		// -------------------------------------------------------------------
		if (soleBoardClaim) {
			filesMap[relPath] = {
				relPath,
				provenance: 'board_slice',
				authorPersonaId: soleBoardClaim.authorPersonaId,
				verifierPersonaId: soleBoardClaim.verifierPersonaId,
				verifierVerdict: soleBoardClaim.verifierVerdict,
				receiptRef: soleBoardClaim.receiptRef,
				flashmobSlug: soleBoardClaim.flashmobSlug,
				boardPostNumber: soleBoardClaim.boardPostNumber,
				commitSha: gitHit?.commit.commitSha ?? null,
				commitSubject: gitHit
					? sanitized
						? '[REDACTED_SUBJECT]'
						: sanitizeTrailerText(gitHit.commit.subject, 200)
					: null,
				unattributedReason: null,
			};
			continue;
		}

		// -------------------------------------------------------------------
		// Tier 3: `git_trailer_unverified`
		// Bounded `git log` `Crew:` trailer parsing (`<= 128` chars, `<= 16` trailers).
		// -------------------------------------------------------------------
		if (gitHit && gitHit.parsedTrailers.personas.length === 1) {
			const author = gitHit.parsedTrailers.personas[0];
			const shortSha = gitHit.commit.commitSha.slice(0, 7);
			filesMap[relPath] = {
				relPath,
				provenance: 'git_trailer_unverified',
				authorPersonaId: author,
				verifierPersonaId: null,
				verifierVerdict: null,
				receiptRef: `commit:${shortSha}`,
				flashmobSlug: null,
				boardPostNumber: null,
				commitSha: gitHit.commit.commitSha,
				commitSubject: sanitized
					? '[REDACTED_SUBJECT]'
					: sanitizeTrailerText(gitHit.commit.subject, 200),
				unattributedReason: null,
				trailerPersonas: [author],
			};
			continue;
		}

		// -------------------------------------------------------------------
		// Tier 4: `unattributed`
		// Explicit unattributed state (never guesses).
		// -------------------------------------------------------------------
		let reason: CrewDiffUnattributedReason = 'no_matching_evidence';
		let trailerPersonas: string[] | undefined;

		if (gitHit && gitHit.parsedTrailers.personas.length >= 2) {
			reason = 'multi_persona_commit';
			trailerPersonas = gitHit.parsedTrailers.personas;
		} else if (ledgerIndex.hasTimestampOnlyRecords) {
			reason = 'bare_timestamp_rejected';
		}

		filesMap[relPath] = {
			relPath,
			provenance: 'unattributed',
			authorPersonaId: null,
			verifierPersonaId: null,
			verifierVerdict: null,
			receiptRef: null,
			flashmobSlug: null,
			boardPostNumber: null,
			commitSha: gitHit?.commit.commitSha ?? null,
			commitSubject: gitHit
				? sanitized
					? '[REDACTED_SUBJECT]'
					: sanitizeTrailerText(gitHit.commit.subject, 200)
				: null,
			unattributedReason: reason,
			...(trailerPersonas ? { trailerPersonas } : {}),
		};
	}

	const rawReport: CrewDiffAttributionMap = {
		workspaceHash: input.workspaceHash,
		workspaceLabel,
		ref,
		headSha,
		generatedAtMs: nowMs,
		sanitized,
		fileCap: DIFF_ATTRIBUTION_MAX_FILES,
		totalFilesInspected,
		truncatedCount,
		files: filesMap,
	};

	return redactCrewPayload(rawReport, {
		sanitized,
		workspaceHashSeed: input.workspaceHash,
		nowMs,
	}).data;
}
