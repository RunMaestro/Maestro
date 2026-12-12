/**
 * Shared Electron-free DLP redactor for Maestro Crew (`com.maestro.crew`).
 *
 * Applied across ALL IPC, CLI, Spotlight, Banter, and Export outputs (EdgeLord Floor #4,
 * board.md Post #11 & Post #18). Builds on Maestro's canonical `redactSecrets()`
 * (`src/shared/redactSecrets.ts`) and adds:
 * - Stripe-style underscore keys (`sk_live_...`, `sk_test_...`, `rk_live_...`, `whsec_...`)
 * - US SSNs
 * - Email addresses
 * - Raw host home/user paths (`/Users/<name>/...`, `/home/<name>/...`, `C:\Users\<name>\...`)
 * - Deterministic `--sanitized` Share Card project codenames (`Project-Cobalt`, `Project-Cedar`, ...)
 * - `REDACTION VERIFIED` metadata stamp
 * - Defense-in-depth stripping of forbidden `workspace_root_canonical` keys (INV-13)
 */

import * as crypto from 'crypto';
import * as os from 'os';
import { FORBIDDEN_CREW_DTO_KEYS, MAX_SIDECAR_BYTES } from '../../shared/crew/constants';
import { redactSecrets } from '../../shared/redactSecrets';
import { MAX_WALK_DEPTH, PROTO_POLLUTION_KEYS, sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Constants & Placeholders
// ---------------------------------------------------------------------------

export const CREW_REDACTION_VERIFIED_STAMP = 'REDACTION VERIFIED' as const;

export const CREW_DLP_PLACEHOLDERS = {
	apiKey: '[REDACTED_API_KEY]',
	ssn: '[REDACTED_SSN]',
	email: '[REDACTED_EMAIL]',
	path: '[REDACTED_PATH]',
	regulated: '[REDACTED_REGULATED]',
} as const;

/**
 * Curated deterministic Share Card codenames (`--sanitized` mode).
 * Stable order so the same workspace hash always maps to the same codename.
 */
export const SANITIZED_PROJECT_CODENAMES: readonly string[] = [
	'Project-Cobalt',
	'Project-Cedar',
	'Project-Granite',
	'Project-Harbor',
	'Project-Juniper',
	'Project-Kestrel',
	'Project-Lantern',
	'Project-Maple',
	'Project-Obsidian',
	'Project-Quartz',
	'Project-Redwood',
	'Project-Saffron',
	'Project-Summit',
	'Project-Timber',
	'Project-Vanguard',
	'Project-Willow',
	'Project-Alder',
	'Project-Basalt',
	'Project-Compass',
	'Project-Falcon',
	'Project-Glacier',
	'Project-Horizon',
	'Project-Indigo',
	'Project-Keystone',
	'Project-Meridian',
	'Project-Osprey',
	'Project-Pinnacle',
	'Project-Sequoia',
	'Project-Solstice',
	'Project-Topaz',
	'Project-Veridian',
	'Project-Zephyr',
] as const;

/** Keys treated as project/workspace display labels when `--sanitized` is enabled. */
const WORKSPACE_LABEL_KEYS = new Set(['workspaceLabel', 'projectName', 'workspace_label']);

/** Keys whose strictly validated raster `data:image/(png|webp);base64,...` payloads are preserved without regex mangling. */
const SAFE_DATA_URL_KEYS = new Set(['avatarDataUrl']);

/** Anchored raster-only base64 data URL allowlist (never exempts arbitrary svg+xml or trailing prose). */
const SAFE_DLP_EXEMPT_RASTER_DATA_URL_RE = /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_DLP_EXEMPT_ARTWORK_BYTES = MAX_SIDECAR_BYTES;

// ---------------------------------------------------------------------------
// Additional Crew DLP Regex Rules (Linear / Non-Backtracking)
// ---------------------------------------------------------------------------

/** Stripe / webhook underscore-delimited secret keys not covered by dash-only `sk-`. */
const UNDERSCORE_API_KEY_RE =
	/\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/g;

/** US Social Security Numbers (excludes invalid SSA area/group/serial zeros and 666/9xx). */
const US_SSN_RE = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g;

/** Standard email addresses (bounded classes to stay strictly linear). */
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,24}\b/g;

/** macOS and Linux user home directory paths (case-insensitive, with optional subpath). */
const POSIX_HOME_PATH_RE =
	/(?:\/Users\/|\/home\/)[^\s"'`<>|)\]},;:/\\]{1,128}(?:\/[^\s"'`<>|)\]},;:]*)?/gi;

/** Windows user home directory paths (backslash or forward-slash forms). */
const WINDOWS_HOME_PATH_RE =
	/\b[A-Za-z]:(?:\\Users\\|\/Users\/)[^\s"'`<>|)\]},;:/\\]{1,128}(?:[\\/][^\s"'`<>|)\]},;:]*)?/gi;

/** Floor #12 regulated enclave markings (`CUI//...`, `PHI:...`, `ITAR...`) - redact entire line. */
const REGULATED_LINE_RE = /(?:\bCUI\/\/|\bPHI:|\bITAR\b)/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CrewDlpTextResult {
	text: string;
	redacted: boolean;
	redactionCount: number;
}

export interface CrewRedactionStamp {
	status: typeof CREW_REDACTION_VERIFIED_STAMP;
	sanitized: boolean;
	redactionCount: number;
	verifiedAtMs: number;
}

export interface CrewDlpTextOptions {
	homeDir?: string;
	preserveNewlines?: boolean;
	/**
	 * Whether to redact raw host home/user file paths (`/Users/...`, `/home/...`, `C:\Users\...`).
	 * Defaults to `true` (strict DLP for shareable, exported, and cross-host surfaces).
	 * Set to `false` for local desktop UI views so the user's own Maestro interface is not mangled.
	 */
	redactPaths?: boolean;
	/**
	 * Whether to redact email addresses. Defaults to `true` (strict DLP for shareable/exported
	 * surfaces). Set to `false` for local desktop UI views.
	 */
	redactEmails?: boolean;
}

export interface CrewDlpPayloadOptions {
	/** Enable Share Card `--sanitized` mode (replaces workspace labels with deterministic codenames). */
	sanitized?: boolean;
	/** Optional explicit workspace hash seed for codename resolution when object lacks `workspaceHash`. */
	workspaceHashSeed?: string;
	/** Optional custom home directory path override (useful in tests). */
	homeDir?: string;
	/** Optional timestamp override for deterministic tests. */
	nowMs?: number;
	/**
	 * Whether to redact raw host home/user file paths. Defaults to `true`.
	 * Forced `true` whenever `sanitized: true` is enabled.
	 */
	redactPaths?: boolean;
	/**
	 * Whether to redact email addresses. Defaults to `true`.
	 * Forced `true` whenever `sanitized: true` is enabled.
	 */
	redactEmails?: boolean;
}

export interface CrewDlpPayloadResult<T> {
	data: T;
	redactionCount: number;
	sanitized: boolean;
	stamp: CrewRedactionStamp;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildActiveHomeDirPattern(homeDir?: string): RegExp | null {
	const candidate = (homeDir ?? os.homedir() ?? '').trim();
	if (!candidate || candidate === '/' || candidate.length < 4) return null;
	const trimmed = candidate.replace(/[\\/]+$/, '');
	if (!trimmed || trimmed.length < 4) return null;
	const escaped = escapeRegExp(trimmed);
	const caseInsensitive =
		process.platform === 'darwin' ||
		process.platform === 'win32' ||
		/^[A-Za-z]:[\\/]/.test(trimmed);
	return new RegExp(`${escaped}(?:[\\\\/][^\\n\\r"'<>|]*)?`, caseInsensitive ? 'gi' : 'g');
}

/**
 * Compute a deterministic Share Card codename (`Project-Cobalt`, `Project-Cedar`, ...)
 * from a workspace hash or identifier. Never reverses back to the raw project name.
 */
export function getSanitizedProjectCodename(workspaceHashOrKey: string): string {
	const normalized = workspaceHashOrKey.trim() || 'default-workspace';
	const digest = crypto
		.createHash('sha256')
		.update(`maestro-crew-codename:v1:${normalized}`)
		.digest();
	const index = digest.readUInt32BE(0) % SANITIZED_PROJECT_CODENAMES.length;
	return SANITIZED_PROJECT_CODENAMES[index];
}

/**
 * Build the canonical `REDACTION VERIFIED` metadata stamp for Share Cards and exports.
 */
export function buildRedactionStamp(options: {
	sanitized: boolean;
	redactionCount: number;
	nowMs?: number;
}): CrewRedactionStamp {
	return {
		status: CREW_REDACTION_VERIFIED_STAMP,
		sanitized: options.sanitized,
		redactionCount: options.redactionCount,
		verifiedAtMs: options.nowMs ?? Date.now(),
	};
}

/**
 * Scrub secrets, Luhn-valid PANs, US SSNs, emails, regulated markings,
 * bidi/control characters, and (by default) raw home/user paths from any Crew text string.
 */
export function redactCrewText(input: string, options: CrewDlpTextOptions = {}): CrewDlpTextResult {
	if (!input) {
		return { text: '', redacted: false, redactionCount: 0 };
	}

	let redactionCount = 0;

	// 1. Strip bidi overrides and unsafe control characters first while keeping line boundaries
	//    intact so regulated-line redaction and multiline PEM blocks operate on real lines.
	let out = sanitizeUntrustedText(input, {
		preserveNewlines: true,
	});

	// 2. Compute multiline PEM/PGP private-key block spans AND regulated-line spans (`CUI//`,
	//    `PHI:`, `ITAR`) against the SAME pre-redacted text before replacing either. If a regulated
	//    marking and a PEM/PGP `BEGIN` or `END` line overlap, merging their spans guarantees that
	//    neither the regulated line nor the private-key body survives.
	const spanRedactions: Array<{ start: number; end: number; regulated: boolean }> = [];
	const privateKeyBlockPatterns = [
		/-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY-----|$)/g,
		/-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/g,
	];
	for (const pattern of privateKeyBlockPatterns) {
		pattern.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(out)) !== null) {
			spanRedactions.push({
				start: match.index,
				end: match.index + match[0].length,
				regulated: false,
			});
			if (match[0].length === 0) {
				pattern.lastIndex += 1;
			}
		}
	}

	if (REGULATED_LINE_RE.test(out)) {
		let lineStart = 0;
		while (lineStart <= out.length) {
			const nlIdx = out.indexOf('\n', lineStart);
			const lineEnd = nlIdx === -1 ? out.length : nlIdx;
			const line = out.slice(lineStart, lineEnd);
			if (REGULATED_LINE_RE.test(line)) {
				spanRedactions.push({
					start: lineStart,
					end: lineEnd,
					regulated: true,
				});
			}
			if (nlIdx === -1) break;
			lineStart = nlIdx + 1;
		}
	}

	if (spanRedactions.length > 0) {
		spanRedactions.sort((a, b) => a.start - b.start || b.end - a.end);
		const merged: Array<{ start: number; end: number; regulated: boolean }> = [];
		for (const span of spanRedactions) {
			const prev = merged[merged.length - 1];
			if (prev && span.start <= prev.end) {
				prev.end = Math.max(prev.end, span.end);
				prev.regulated = prev.regulated || span.regulated;
			} else {
				merged.push({ ...span });
			}
		}
		let rebuilt = '';
		let cursor = 0;
		for (const span of merged) {
			rebuilt += out.slice(cursor, span.start);
			rebuilt += span.regulated ? CREW_DLP_PLACEHOLDERS.regulated : '[REDACTED_SECRET]';
			cursor = span.end;
			redactionCount += 1;
		}
		rebuilt += out.slice(cursor);
		out = rebuilt;
	}

	// 3. Delegate core cloud keys, GitHub/Anthropic/OpenAI keys, Bearer tokens, PEM blocks, JWTs,
	//    key=value secrets, and Luhn-valid credit-card PANs to Maestro's canonical `redactSecrets()`.
	const coreResult = redactSecrets(out);
	if (coreResult.redacted) {
		out = coreResult.text;
		redactionCount += 1;
	}

	// 4. Stripe/webhook underscore-prefixed keys (`sk_live_...`, `whsec_...`).
	out = out.replace(UNDERSCORE_API_KEY_RE, () => {
		redactionCount += 1;
		return CREW_DLP_PLACEHOLDERS.apiKey;
	});

	// 5. US Social Security Numbers.
	out = out.replace(US_SSN_RE, () => {
		redactionCount += 1;
		return CREW_DLP_PLACEHOLDERS.ssn;
	});

	// 6. Email addresses (preserved in local desktop UI views when `redactEmails: false`).
	if (options.redactEmails !== false) {
		out = out.replace(EMAIL_RE, () => {
			redactionCount += 1;
			return CREW_DLP_PLACEHOLDERS.email;
		});
	}

	// 7. Raw host home/user paths (active HOME first so spaces in home paths are redacted whole,
	//    followed by generic POSIX + Windows patterns), unless preserved for local host-only surfaces.
	if (options.redactPaths !== false) {
		const activeHomeRe = buildActiveHomeDirPattern(options.homeDir);
		if (activeHomeRe) {
			out = out.replace(activeHomeRe, () => {
				redactionCount += 1;
				return CREW_DLP_PLACEHOLDERS.path;
			});
		}
		out = out.replace(POSIX_HOME_PATH_RE, () => {
			redactionCount += 1;
			return CREW_DLP_PLACEHOLDERS.path;
		});
		out = out.replace(WINDOWS_HOME_PATH_RE, () => {
			redactionCount += 1;
			return CREW_DLP_PLACEHOLDERS.path;
		});
	}

	// 8. Apply newline flattening policy after line-scoped redactions have completed.
	if (options.preserveNewlines === false) {
		out = sanitizeUntrustedText(out, { preserveNewlines: false });
	}

	return {
		text: out,
		redacted: redactionCount > 0,
		redactionCount,
	};
}

/**
 * Recursively redact all strings in an arbitrary Crew DTO/payload, strip any forbidden
 * canonical workspace root keys (`workspace_root_canonical`, `workspaceRootCanonical`),
 * and optionally replace workspace display labels with deterministic `--sanitized` codenames.
 */
export function redactCrewPayload<T>(
	payload: T,
	options: CrewDlpPayloadOptions = {}
): CrewDlpPayloadResult<T> {
	const sanitized = options.sanitized ?? false;
	const redactPaths = sanitized ? true : (options.redactPaths ?? true);
	const redactEmails = sanitized ? true : (options.redactEmails ?? true);
	let totalRedactions = 0;
	const seen = new WeakMap<object, unknown>();

	const walk = (value: unknown, inheritedSeed: string, parentKey?: string, depth = 0): unknown => {
		if (value === null || value === undefined) return value;

		if (typeof value === 'string') {
			if (
				parentKey &&
				SAFE_DATA_URL_KEYS.has(parentKey) &&
				value.length <= MAX_DLP_EXEMPT_ARTWORK_BYTES &&
				SAFE_DLP_EXEMPT_RASTER_DATA_URL_RE.test(value)
			) {
				return value;
			}
			if (sanitized && parentKey && WORKSPACE_LABEL_KEYS.has(parentKey)) {
				const seed = inheritedSeed || value;
				totalRedactions += 1;
				return getSanitizedProjectCodename(seed);
			}
			const res = redactCrewText(value, {
				homeDir: options.homeDir,
				redactPaths,
				redactEmails,
			});
			totalRedactions += res.redactionCount;
			return res.text;
		}

		if (typeof value !== 'object') return value;

		if (depth >= MAX_WALK_DEPTH) {
			totalRedactions += 1;
			return Array.isArray(value) ? [] : {};
		}

		if (seen.has(value)) {
			return seen.get(value);
		}

		if (Array.isArray(value)) {
			const outArr: unknown[] = [];
			seen.set(value, outArr);
			for (const item of value) {
				outArr.push(walk(item, inheritedSeed, undefined, depth + 1));
			}
			return outArr;
		}

		const record = value as Record<string, unknown>;
		const localSeed =
			typeof record.workspaceHash === 'string' && record.workspaceHash.length > 0
				? record.workspaceHash
				: typeof record.workspace_hash === 'string' && record.workspace_hash.length > 0
					? record.workspace_hash
					: typeof record.effortId === 'string' && record.effortId.length > 0
						? record.effortId
						: inheritedSeed;

		const outObj: Record<string, unknown> = {};
		seen.set(value, outObj);

		for (const [key, entry] of Object.entries(record)) {
			// Defense in depth: never allow prototype pollution keys or workspace_root_canonical
			// to cross any boundary (INV-13).
			if (PROTO_POLLUTION_KEYS.has(key) || FORBIDDEN_CREW_DTO_KEYS.includes(key)) {
				totalRedactions += 1;
				continue;
			}
			const keyRes = redactCrewText(key, {
				homeDir: options.homeDir,
				preserveNewlines: false,
				redactPaths,
				redactEmails,
			});
			const safeKey = keyRes.text;
			if (keyRes.redacted) {
				totalRedactions += keyRes.redactionCount;
			}
			if (PROTO_POLLUTION_KEYS.has(safeKey) || FORBIDDEN_CREW_DTO_KEYS.includes(safeKey)) {
				totalRedactions += 1;
				continue;
			}
			Object.defineProperty(outObj, safeKey, {
				value: walk(entry, localSeed, safeKey, depth + 1),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}

		return outObj;
	};

	const data = walk(payload, options.workspaceHashSeed ?? '', undefined, 0) as T;
	return {
		data,
		redactionCount: totalRedactions,
		sanitized,
		stamp: buildRedactionStamp({
			sanitized,
			redactionCount: totalRedactions,
			nowMs: options.nowMs,
		}),
	};
}
