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
import { mediaSubtype, parseBase64DataUrl } from '../../shared/dataUrl';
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

const MAX_DLP_EXEMPT_ARTWORK_BYTES = MAX_SIDECAR_BYTES;

/** Strictly linear character-code check ensuring a base64 payload contains no whitespace or trailing prose. */
function isStrictBase64Payload(payload: string): boolean {
	if (!payload) return false;
	for (let i = 0; i < payload.length; i++) {
		const code = payload.charCodeAt(i);
		const ok =
			(code >= 0x41 && code <= 0x5a) || // A-Z
			(code >= 0x61 && code <= 0x7a) || // a-z
			(code >= 0x30 && code <= 0x39) || // 0-9
			code === 0x2b || // +
			code === 0x2f || // /
			code === 0x3d; // =
		if (!ok) return false;
	}
	return true;
}

/** Validate a raster `data:image/(png|webp);base64,...` URL using canonical `parseBase64DataUrl()` (no payload regex). */
function isSafeDlpExemptRasterDataUrl(value: string): boolean {
	if (value.length > MAX_DLP_EXEMPT_ARTWORK_BYTES) return false;
	const parsed = parseBase64DataUrl(value);
	if (!parsed) return false;
	const subtype = mediaSubtype(parsed.mediaType.toLowerCase(), 'image');
	if (subtype !== 'png' && subtype !== 'webp') return false;
	return isStrictBase64Payload(parsed.base64);
}

// ---------------------------------------------------------------------------
// Additional Crew DLP Rules (Linear / Non-Backtracking)
// ---------------------------------------------------------------------------

/** PGP private key blocks (PEM private key blocks are handled by canonical `redactSecrets()`). */
const PGP_PRIVATE_KEY_BLOCK_RE =
	/-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END PGP PRIVATE KEY BLOCK-----|$)/g;

/** Extra provider keys not covered by canonical `redactSecrets()`. */
const EXTRA_PROVIDER_KEY_PATTERNS: readonly RegExp[] = [
	// Stripe / webhook underscore-delimited secret keys not covered by dash-only `sk-`.
	/\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/g,
	// Google Cloud / Firebase API keys (`AIza` + 35 base64url chars, including trailing hyphen).
	/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
	// npm access tokens (`npm_...`).
	/\bnpm_[A-Za-z0-9]{20,}\b/g,
	// Hugging Face access tokens (`hf_...`).
	/\bhf_[A-Za-z0-9]{20,}\b/g,
	// PyPI API tokens (`pypi-...`).
	/\bpypi-[A-Za-z0-9_-]{20,}\b/g,
];

function isUriSchemeChar(code: number): boolean {
	return (
		(code >= 0x61 && code <= 0x7a) || // a-z
		(code >= 0x41 && code <= 0x5a) || // A-Z
		(code >= 0x30 && code <= 0x39) || // 0-9
		code === 0x2b || // +
		code === 0x2d || // -
		code === 0x2e // .
	);
}

function isUriAuthorityTerminator(code: number): boolean {
	return (
		code <= 0x20 ||
		code === 0x2f || // /
		code === 0x3f || // ?
		code === 0x23 || // #
		code === 0x22 || // "
		code === 0x3c || // <
		code === 0x3e || // >
		code === 0x2c || // ,
		code === 0x3b || // ;
		code === 0x29 || // )
		code === 0x5d || // ]
		code === 0x7d || // }
		code === 0x7c || // |
		code === 0x00a0 ||
		code === 0xfeff ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029
	);
}

/**
 * Determine whether a single quote at `quoteIndex` closes/terminates a URI rather
 * than appearing as an RFC 3986 apostrophe inside URI userinfo (`demo:pa'ss@host`).
 * Runs in O(1) so URI scanning stays strictly linear.
 */
function isClosingSingleQuote(text: string, quoteIndex: number): boolean {
	const nextIdx = quoteIndex + 1;
	if (nextIdx >= text.length) return true;
	const next = text.charCodeAt(nextIdx);
	if (isUriAuthorityTerminator(next) || next === 0x26 /* & */) {
		return true;
	}
	// Key-value delimiter such as {'https://example.com:8443':'dev@example.com'}
	if (next === 0x3a) {
		const afterColonIdx = nextIdx + 1;
		if (afterColonIdx >= text.length) return true;
		const afterColon = text.charCodeAt(afterColonIdx);
		return (
			isUriAuthorityTerminator(afterColon) ||
			afterColon === 0x27 || // '
			afterColon === 0x7b || // {
			afterColon === 0x5b // [
		);
	}
	return false;
}

/**
 * Strictly O(n) single-pass scanner for URI embedded credentials (`scheme://user:pass@host`
 * or `scheme://:pass@host`). Always preserves `scheme://` and `@host` (including when a custom
 * `placeholder` is provided), stops at authority terminators `, ; ) ] } |` and closing `'`,
 * and skips `[REDACTED_...]` tokens emitted by canonical `redactSecrets()` so JWT/token
 * passwords inside URI userinfo still redact the full `user:pass` segment.
 */
function redactUriCredentials(text: string, label: string): { text: string; count: number } {
	let searchPos = 0;
	let out = '';
	let lastEmit = 0;
	let count = 0;

	while (searchPos < text.length) {
		const idx = text.indexOf('://', searchPos);
		if (idx === -1) break;

		let schemeStart = idx;
		while (schemeStart > 0 && isUriSchemeChar(text.charCodeAt(schemeStart - 1))) {
			schemeStart -= 1;
		}
		if (schemeStart === idx) {
			searchPos = idx + 3;
			continue;
		}

		const authStart = idx + 3;
		let colonPos = -1;
		let atPos = -1;
		let j = authStart;

		while (j < text.length) {
			const code = text.charCodeAt(j);
			// Skip `[REDACTED_...]` or custom placeholder tokens inserted by canonical `redactSecrets()`
			// so a closing `]` in a placeholder does not prematurely terminate URI authority scanning.
			if (label.length > 0 && text.startsWith(label, j)) {
				j += label.length;
				continue;
			}
			if (code === 0x5b /* [ */ && text.startsWith('[REDACTED_', j)) {
				const closeBracket = text.indexOf(']', j + 10);
				if (closeBracket !== -1) {
					j = closeBracket + 1;
					continue;
				}
			}
			if (isUriAuthorityTerminator(code)) break;
			if (code === 0x27 /* ' */ && isClosingSingleQuote(text, j)) break;
			if (code === 0x40 /* @ */) {
				// Track the final '@' in the authority so passwords containing '@' are redacted completely.
				atPos = j;
			}
			if (code === 0x3a /* : */ && colonPos === -1) {
				colonPos = j;
			}
			j += 1;
		}

		if (atPos !== -1 && colonPos !== -1 && atPos > colonPos + 1) {
			// Always replace starting at `authStart` (`idx + 3`) so `scheme://` is never corrupted.
			out += text.slice(lastEmit, authStart) + label;
			lastEmit = atPos;
			count += 1;
			searchPos = atPos + 1;
		} else {
			const nextPos =
				j > authStart && text.charCodeAt(j) === 0x2f && text.charCodeAt(j - 1) === 0x3a
					? j - 1
					: Math.max(authStart, j + 1);
			searchPos = Math.max(authStart, nextPos);
		}
	}

	if (count === 0) return { text, count: 0 };
	out += text.slice(lastEmit);
	return { text: out, count };
}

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
	/** Optional uniform replacement placeholder (preserves URI `scheme://` and `@host`). */
	placeholder?: string;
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

const MAX_HOME_DIR_REGEX_CACHE = 32;
const homeDirRegexCache = new Map<string, RegExp | null>();

function getActiveHomeDirPattern(homeDir?: string): RegExp | null {
	const candidate = (homeDir ?? os.homedir() ?? '').trim();
	if (!candidate || candidate === '/' || candidate.length < 4) return null;
	const trimmed = candidate.replace(/[\\/]+$/, '');
	if (!trimmed || trimmed.length < 4) return null;

	const cacheKey = `${process.platform}\0${trimmed}`;
	if (homeDirRegexCache.has(cacheKey)) {
		const cached = homeDirRegexCache.get(cacheKey) ?? null;
		if (cached) cached.lastIndex = 0;
		return cached;
	}

	const escaped = escapeRegExp(trimmed);
	const caseInsensitive =
		process.platform === 'darwin' ||
		process.platform === 'win32' ||
		/^[A-Za-z]:[\\/]/.test(trimmed);
	const compiled = new RegExp(
		`${escaped}(?:[\\\\/][^\\n\\r"'<>|]*)?`,
		caseInsensitive ? 'gi' : 'g'
	);
	if (homeDirRegexCache.size >= MAX_HOME_DIR_REGEX_CACHE) {
		const oldestKey = homeDirRegexCache.keys().next().value;
		if (oldestKey !== undefined) {
			homeDirRegexCache.delete(oldestKey);
		}
	}
	homeDirRegexCache.set(cacheKey, compiled);
	return compiled;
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
	const customPlaceholder = options.placeholder;

	// 1. Strip bidi overrides and unsafe control characters first while keeping line boundaries
	//    intact so multiline key blocks and regulated-line redaction operate on real lines.
	let out = sanitizeUntrustedText(input, {
		preserveNewlines: true,
	});

	// 2. Delegate core cloud keys, GitHub/Anthropic/OpenAI keys, Bearer tokens, PEM private key
	//    blocks, JWTs, key=value secrets, and Luhn-valid PANs to Maestro's canonical `redactSecrets()`.
	//    Running this BEFORE regulated-line redaction ensures a PEM block whose BEGIN line also
	//    carries a regulated marking (`CUI//... -----BEGIN RSA PRIVATE KEY-----`) has its entire
	//    private-key body scrubbed first, and then the regulated line becomes `[REDACTED_REGULATED]`.
	const coreResult = redactSecrets(
		out,
		customPlaceholder !== undefined ? { placeholder: customPlaceholder } : undefined
	);
	if (coreResult.redacted) {
		out = coreResult.text;
		redactionCount += 1;
	}

	// 3. Scrub PGP private key blocks (not in canonical `redactSecrets()`) before regulated-line pass.
	PGP_PRIVATE_KEY_BLOCK_RE.lastIndex = 0;
	out = out.replace(PGP_PRIVATE_KEY_BLOCK_RE, () => {
		redactionCount += 1;
		return customPlaceholder ?? '[REDACTED_SECRET]';
	});

	// 4. Scrub regulated enclave marking lines (`CUI//`, `PHI:`, `ITAR`) across the full line.
	if (REGULATED_LINE_RE.test(out)) {
		const lines = out.split('\n');
		for (let i = 0; i < lines.length; i++) {
			if (REGULATED_LINE_RE.test(lines[i])) {
				lines[i] = customPlaceholder ?? CREW_DLP_PLACEHOLDERS.regulated;
				redactionCount += 1;
			}
		}
		out = lines.join('\n');
	}

	// 5. Crew's strictly linear URI embedded credential pass (`scheme://user:pass@host`).
	const uriRes = redactUriCredentials(out, customPlaceholder ?? '[REDACTED_SECRET]');
	if (uriRes.count > 0) {
		out = uriRes.text;
		redactionCount += uriRes.count;
	}

	// 6. Extra provider tokens (Stripe/webhook underscore keys, GCP AIza, npm_, hf_, pypi-).
	for (const pattern of EXTRA_PROVIDER_KEY_PATTERNS) {
		pattern.lastIndex = 0;
		out = out.replace(pattern, () => {
			redactionCount += 1;
			return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.apiKey;
		});
	}

	// 7. US Social Security Numbers.
	out = out.replace(US_SSN_RE, () => {
		redactionCount += 1;
		return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.ssn;
	});

	// 8. Email addresses (preserved in local desktop UI views when `redactEmails: false`).
	if (options.redactEmails !== false) {
		out = out.replace(EMAIL_RE, () => {
			redactionCount += 1;
			return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.email;
		});
	}

	// 9. Raw host home/user paths (cached active HOME first so spaces in home paths are redacted
	//    whole, followed by generic POSIX + Windows patterns), unless preserved for local surfaces.
	if (options.redactPaths !== false) {
		const activeHomeRe = getActiveHomeDirPattern(options.homeDir);
		if (activeHomeRe) {
			out = out.replace(activeHomeRe, () => {
				redactionCount += 1;
				return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.path;
			});
		}
		out = out.replace(POSIX_HOME_PATH_RE, () => {
			redactionCount += 1;
			return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.path;
		});
		out = out.replace(WINDOWS_HOME_PATH_RE, () => {
			redactionCount += 1;
			return customPlaceholder ?? CREW_DLP_PLACEHOLDERS.path;
		});
	}

	// 10. Apply newline flattening policy after line-scoped redactions have completed.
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
			if (parentKey && SAFE_DATA_URL_KEYS.has(parentKey) && isSafeDlpExemptRasterDataUrl(value)) {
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
			let safeKey = keyRes.text;
			if (keyRes.redacted) {
				totalRedactions += keyRes.redactionCount;
			}
			if (PROTO_POLLUTION_KEYS.has(safeKey) || FORBIDDEN_CREW_DTO_KEYS.includes(safeKey)) {
				totalRedactions += 1;
				continue;
			}
			// Preserve distinct entries when two different raw keys redact to the same placeholder.
			if (Object.prototype.hasOwnProperty.call(outObj, safeKey)) {
				const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
				let candidate = `${safeKey}#${digest}`;
				let counter = 2;
				while (Object.prototype.hasOwnProperty.call(outObj, candidate)) {
					candidate = `${safeKey}#${digest}-${counter}`;
					counter += 1;
				}
				safeKey = candidate;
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
