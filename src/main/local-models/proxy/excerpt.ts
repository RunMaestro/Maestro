/**
 * The token proxy's excerpt: the start, the end and the diagnostics of a long
 * output, with every gap named by its original line numbers.
 *
 * It leaves most of a text out, so it is only for a request whose model can ask
 * for the rest (`RetrieveToolCapability` in `compress.ts`). The numbers in the
 * notes are the `start_line` and `end_line` that tool takes, so one call brings
 * back exactly one gap.
 *
 * Pure and deterministic, like the compressors in `compressors.ts`: the same
 * text gives the same excerpt on every turn, or the provider's cached prefix
 * would not survive.
 */

import { TOKEN_PROXY_RETRIEVE_TOOL_NAME } from '../../../shared/local-models/token-proxy-retrieve-tool';
import { processCarriageReturns, stripAnsiCodes } from '../../../shared/stringUtils';
import { cutLine, isDiagnosticLine } from './compressors';

/**
 * A text under this many tokens is not excerpted. An excerpt is up to about
 * 1500 tokens, and a model that asks for a gap spends a whole request on it, so
 * a smaller text saves less than one such question costs.
 */
export const EXCERPT_MIN_TOKENS = 2500;

/** Characters kept from the start, and from the end. */
export const EXCERPT_EDGE_CHARS = 2000;
/** Characters and lines kept from between them, for diagnostics only. */
export const EXCERPT_DIAGNOSTIC_CHARS = 1500;
export const EXCERPT_DIAGNOSTIC_LINES = 20;
/** What is kept of one line. */
export const EXCERPT_LINE_CHARS = 400;

function omittedNote(first: number, last: number): string {
	return first === last
		? `[maestro: line ${first} omitted]`
		: `[maestro: lines ${first}-${last} omitted]`;
}

/** One line as a terminal would leave it, cut when it is long. */
function displayLine(raw: string): string {
	const plain = raw.includes('\x1b') || raw.includes('\x07') ? stripAnsiCodes(raw) : raw;
	return cutLine(plain.includes('\r') ? processCarriageReturns(plain) : plain, EXCERPT_LINE_CHARS);
}

/**
 * The excerpt of `text`, or `null` when its edges already hold all of it (a few
 * very long lines included: line numbers cannot address the inside of one).
 */
export function excerptLines(text: string): string | null {
	const lines = text.split('\n');
	if (lines.at(-1) === '') lines.pop();

	const shown = new Map<number, string>();
	const keepEdge = (from: number, step: 1 | -1): void => {
		let chars = 0;
		for (let index = from; index >= 0 && index < lines.length && !shown.has(index); index += step) {
			const line = displayLine(lines[index]);
			chars += line.length + 1;
			if (chars > EXCERPT_EDGE_CHARS) return;
			shown.set(index, line);
		}
	};
	keepEdge(0, 1);
	keepEdge(lines.length - 1, -1);
	if (shown.size === lines.length) return null;

	const seen = new Set<string>();
	let diagnosticChars = 0;
	let hiddenDiagnostics = 0;
	for (let index = 0; index < lines.length; index++) {
		if (shown.has(index)) continue;
		const line = displayLine(lines[index]);
		if (!isDiagnosticLine(line)) continue;
		if (
			seen.has(line) ||
			seen.size >= EXCERPT_DIAGNOSTIC_LINES ||
			diagnosticChars + line.length + 1 > EXCERPT_DIAGNOSTIC_CHARS
		) {
			hiddenDiagnostics++;
			continue;
		}
		seen.add(line);
		diagnosticChars += line.length + 1;
		shown.set(index, line);
	}

	const out = [
		`[maestro: excerpt of ${lines.length} lines; ${TOKEN_PROXY_RETRIEVE_TOOL_NAME} returns an omitted range by its line numbers]`,
	];
	for (let index = 0; index < lines.length; index++) {
		const line = shown.get(index);
		if (line !== undefined) {
			out.push(line);
			continue;
		}
		const first = index;
		while (index + 1 < lines.length && !shown.has(index + 1)) index++;
		out.push(omittedNote(first + 1, index + 1));
	}
	if (hiddenDiagnostics > 0) {
		out.push(
			`[maestro: the omitted ranges hold ${hiddenDiagnostics} more ${hiddenDiagnostics === 1 ? 'line that mentions' : 'lines that mention'} an error, a failure or a warning]`
		);
	}
	return out.join('\n');
}
