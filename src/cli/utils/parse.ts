// Argument parsing helpers shared by CLI commands.
//
// These exist so every verb spells the same value the same way: `--bookmark
// true`, `tab read-only yes`, and `--sync-history-to-remote 1` all accept the
// same vocabulary. Three near-identical copies of the boolean parser had
// already drifted (one accepted on/off, the others didn't).

import * as fs from 'fs';
import * as path from 'path';
import { expandTilde } from '../../shared/pathUtils';
import { isWindows } from '../../shared/platformDetection';
import { errorText } from '../../shared/serializeError';

/** Values that read as `true` / `false` on the command line. */
const TRUE_WORDS = new Set(['true', '1', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'off']);

/**
 * Parse a CLI boolean argument. Accepts true/false, 1/0, yes/no, on/off
 * (case-insensitive). Throws with the offending flag named so the caller can
 * report it however it reports its other errors.
 */
export function parseCliBool(value: string, flag: string): boolean {
	const v = String(value).trim().toLowerCase();
	if (TRUE_WORDS.has(v)) return true;
	if (FALSE_WORDS.has(v)) return false;
	throw new Error(`${flag} expects true or false, got "${value}"`);
}

/**
 * Parse a TCP port argument: a whole number from 0 to 65535 (0 lets the OS
 * pick). Throws with the flag named, like {@link parseCliBool}.
 */
export function parseCliPort(value: string, flag: string): number {
	const v = String(value).trim();
	const port = /^\d+$/.test(v) ? Number(v) : NaN;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error(`${flag} expects a port number from 0 to 65535, got "${value}"`);
	}
	return port;
}

/**
 * Parse a whole number of seconds, 0 or more. Throws with the flag named, like
 * {@link parseCliBool}.
 */
export function parseCliSeconds(value: string, flag: string): number {
	const v = String(value).trim();
	const seconds = /^\d+$/.test(v) ? Number(v) : NaN;
	if (!Number.isSafeInteger(seconds)) {
		throw new Error(`${flag} expects a whole number of seconds (0 or more), got "${value}"`);
	}
	return seconds;
}

/**
 * Parse a point in time typed as `--since`:
 *   - ISO-8601 ("2026-04-28T10:00:00Z"), the natural cursor a previous
 *     `--json` run hands back.
 *   - A bare epoch number, ms or seconds, told apart by magnitude.
 * Returns epoch ms, or null when the input is unparseable so the caller can
 * fail loudly rather than silently filter everything out.
 */
export function parseCliTimestamp(value: string): number | null {
	const trimmed = value.trim();
	if (!trimmed) return null;

	if (/^-?\d+$/.test(trimmed)) {
		const num = Number(trimmed);
		if (!Number.isFinite(num)) return null;
		// Timestamps after ~2001 are above 1e9 in seconds and 1e12 in ms, so a
		// bare integer below 1e12 is seconds. Right for both `Date.now()` and
		// `Date.now() / 1000`.
		return num >= 1e12 ? num : num * 1000;
	}

	const parsed = Date.parse(trimmed);
	return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Words that clear a per-tab or per-agent override so the value is inherited
 * again (from the agent, or from the global setting). Distinct from `false`:
 * clearing enter-to-send returns the tab to the `enterToSendAI` setting rather
 * than pinning it off.
 */
const INHERIT_WORDS = new Set(['', 'inherit', 'default', 'none', 'clear', 'unset']);

/** True when an argument means "drop the override and inherit". */
export function isInheritValue(value: string): boolean {
	return INHERIT_WORDS.has(String(value).trim().toLowerCase());
}

/**
 * Resolve a path the user typed: `~` expanded, then made absolute against the
 * CLI's cwd. The desktop app's cwd is unrelated (`/` for a Finder launch), so
 * a path must be absolute before it crosses the bridge.
 */
export function resolveCliPath(input: string): string {
	return path.resolve(process.cwd(), expandTilde(input.trim()));
}

/**
 * Resolve an agent working directory the user typed (`--cwd`). Same as
 * `resolveCliPath()`, except on Windows a POSIX absolute path such as
 * `/home/me/repo` is kept as typed: it names a directory on an SSH remote
 * (Linux, WSL), and `path.resolve` would turn it into `C:\home\me\repo`.
 * `--ssh-cwd` is already passed through verbatim for the same reason. It is
 * not normalized either: on the remote, `link/..` follows the symlink, so
 * collapsing `..` locally could name a different directory. A UNC path
 * (`//server/share`) still resolves with the Windows rules.
 */
export function resolveAgentCwdArg(input: string): string {
	const trimmed = input.trim();
	if (isWindows() && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
		return trimmed;
	}
	return resolveCliPath(trimmed);
}

/**
 * Parse a CLI setting value string into the appropriate JS type, or parse
 * explicit JSON when `raw` (`--raw`) is supplied.
 * - "true"/"false" -> boolean
 * - "null" -> null
 * - numeric strings (without leading zeros like "007") -> number
 * - JSON arrays/objects -> parsed
 * - everything else -> string
 */
export function parseCliCoercedValue(input: string, raw?: string): unknown {
	if (raw !== undefined) {
		try {
			return JSON.parse(raw);
		} catch (error) {
			throw new Error(`Invalid JSON in --raw: ${errorText(error)}`);
		}
	}
	if (input === 'true') return true;
	if (input === 'false') return false;
	if (input === 'null') return null;

	// Try number (but not empty string or strings with leading zeros like "007")
	if (input !== '' && !/^0\d/.test(input)) {
		const num = Number(input);
		if (!isNaN(num) && isFinite(num)) return num;
	}

	// Try JSON for arrays/objects
	if (input.startsWith('[') || input.startsWith('{')) {
		try {
			return JSON.parse(input);
		} catch {
			// Fall through to string
		}
	}

	return input;
}

/**
 * Parse repeatable `--env KEY=VALUE` flags into a record. Throws on malformed
 * entries (missing `=` or empty key).
 */
export function parseCliEnvVars(
	entries: readonly string[],
	flag = '--env'
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of entries) {
		const eqIndex = entry.indexOf('=');
		if (eqIndex <= 0) {
			throw new Error(`Invalid ${flag} format "${entry}". Expected KEY=VALUE`);
		}
		const key = entry.slice(0, eqIndex).trim();
		if (!key) {
			throw new Error(`Invalid ${flag} format "${entry}". Expected KEY=VALUE`);
		}
		out[key] = entry.slice(eqIndex + 1);
	}
	return out;
}

/**
 * Resolve content from an inline flag (`--body`) or a file path (`--body-file`).
 * Throws a descriptive error if reading the file fails.
 */
export function resolveInlineOrFileBody(
	body: string | undefined,
	bodyFile: string | undefined,
	flag = '--body-file'
): string | undefined {
	if (!bodyFile) return body;
	try {
		return fs.readFileSync(bodyFile, 'utf8');
	} catch (error) {
		throw new Error(`could not read ${flag}: ${errorText(error)}`);
	}
}

export const NOTIFICATION_COLORS = ['green', 'yellow', 'orange', 'red', 'theme'] as const;
export type NotificationColor = (typeof NOTIFICATION_COLORS)[number];

/** Parse a notification `--color` flag (defaults to `'theme'`). Throws on invalid values. */
export function parseNotificationColor(raw: string | undefined): NotificationColor {
	if (raw === undefined) return 'theme';
	const candidate = raw.toLowerCase();
	if (!(NOTIFICATION_COLORS as readonly string[]).includes(candidate)) {
		throw new Error(`--color must be one of: ${NOTIFICATION_COLORS.join(', ')}`);
	}
	return candidate as NotificationColor;
}

export interface NotificationTimeoutOptions {
	/** Optional hint appended to the non-positive error message. */
	positiveHint?: string;
	/** Optional hint appended to the max-exceeded error message. */
	maxHint?: string;
}

/**
 * Parse a positive `--timeout` value in seconds, capped at `maxSeconds`.
 * Returns `undefined` when omitted; throws with a clear message on invalid input.
 */
export function parseNotificationTimeoutSeconds(
	raw: string | undefined,
	maxSeconds: number,
	options: NotificationTimeoutOptions = {}
): number | undefined {
	if (raw === undefined) return undefined;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error(
			`--timeout must be a positive number of seconds${options.positiveHint ? ` ${options.positiveHint}` : ''}`
		);
	}
	if (seconds > maxSeconds) {
		throw new Error(
			`--timeout cannot exceed ${maxSeconds} seconds${options.maxHint ? ` ${options.maxHint}` : ''}`
		);
	}
	return seconds;
}
