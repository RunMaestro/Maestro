/**
 * Quoting for the `maestro-cli` commands Cue policy shows for the user to paste
 * into a shell. A subscription name comes from a cue.yaml that may be somebody
 * else's (a cloned project, an imported bundle), so it must stay plain text in
 * the shell it is pasted into.
 */

import { shellEscape } from '../../utils/shell-escape';

const BARE_ARG = /^[A-Za-z0-9._/][A-Za-z0-9._:/@-]*$/;
/** A pasted line break or terminal control code can act before any quoting does. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Characters that end or expand inside double quotes in cmd.exe or PowerShell. */
const WINDOWS_UNQUOTABLE = /["\u201c-\u201e$`%!]/;

/**
 * `value` as one literal shell argument, or null when no quoting makes it safe
 * to paste. The caller then offers no command at all.
 */
export function quotePastedArg(
	value: string,
	platform: NodeJS.Platform = process.platform
): string | null {
	if (BARE_ARG.test(value)) return value;
	if (CONTROL_CHARS.test(value)) return null;
	if (platform !== 'win32') return shellEscape(value);
	if (WINDOWS_UNQUOTABLE.test(value)) return null;
	return `"${value.replace(/\\+$/, (slashes) => slashes + slashes)}"`;
}

/** Joins literal words and quoted `{ value }` arguments; undefined when one cannot be quoted. */
export function buildPastedCommand(
	parts: ReadonlyArray<string | { value: string }>,
	platform?: NodeJS.Platform
): string | undefined {
	const words: string[] = [];
	for (const part of parts) {
		const word = typeof part === 'string' ? part : quotePastedArg(part.value, platform);
		if (word === null) return undefined;
		words.push(word);
	}
	return words.join(' ');
}
