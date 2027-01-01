/**
 * Shared string utility functions
 *
 * This module provides string manipulation utilities used across
 * multiple parts of the application (main, renderer, web).
 */

/**
 * Strip ANSI escape codes and terminal control sequences from text
 *
 * Web interfaces don't render terminal colors, so we remove ANSI codes
 * for clean display. This handles:
 * - Standard SGR (Select Graphic Rendition) escape sequences for terminal coloring
 * - OSC (Operating System Command) sequences with ESC prefix
 * - iTerm2/VSCode shell integration sequences (]1337;, ]133;, ]7;)
 *   Both with and without ESC prefix (SSH shells may emit bare sequences)
 *
 * @param text - The input text potentially containing escape sequences
 * @returns The text with all escape sequences removed
 *
 * @example
 * ```typescript
 * // Remove color codes from terminal output
 * const clean = stripAnsiCodes('\x1b[31mError:\x1b[0m Something went wrong');
 * // Returns: 'Error: Something went wrong'
 *
 * // Handle complex sequences
 * const text = stripAnsiCodes('\x1b[1;32mSuccess\x1b[0m');
 * // Returns: 'Success'
 *
 * // Handle iTerm2 shell integration (common in SSH connections)
 * const ssh = stripAnsiCodes(']1337;RemoteHost=user@host]1337;CurrentDir=/homeHello');
 * // Returns: 'Hello'
 * ```
 */
/**
 * `text` with every run of whitespace (spaces, tabs, line breaks) collapsed to one space, and
 * trimmed: two texts that differ only in how they were wrapped or indented compare equal.
 */
export function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

/**
 * A filter box's query as lowercase words, for a filter that needs ALL of them.
 * Blank gives an empty array, which callers read as "no filter".
 */
export function splitFilterTerms(query: string): string[] {
	return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Collapse whitespace to a single line and optionally cap its length with `...`.
 */
export function oneLine(text: string, maxChars?: number): string {
	const flat = collapseWhitespace(text);
	if (maxChars === undefined || flat.length <= maxChars) return flat;
	return `${flat.slice(0, Math.max(0, maxChars - 3))}...`;
}

/**
 * Escape HTML special characters so an untrusted string can be safely embedded
 * inside HTML text or double-/single-quoted attributes.
 */
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Format a count with its singular or plural noun (e.g. `1 file`, `3 files`).
 */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Escape special regex characters so a literal string can be embedded in a
 * `RegExp` without being interpreted as a pattern.
 *
 * @example
 * ```typescript
 * new RegExp(escapeRegExp('file (1).txt'), 'g'); // matches the literal name
 * ```
 */
export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Percent-decode a string, returning it unchanged when decoding would throw
 *
 * `decodeURIComponent` throws `URIError` on malformed percent encoding, which
 * is easy to hit with user-supplied input: a Windows path containing `%`, a
 * hand-typed deep link, or a markdown image src that was never encoded. Use
 * this wherever the input is not guaranteed to be well-formed.
 *
 * @param value - The possibly percent-encoded string
 * @returns The decoded string, or the original value if decoding fails
 *
 * @example
 * ```typescript
 * safeDecodeURIComponent('my%20file.md'); // 'my file.md'
 * safeDecodeURIComponent('100%');         // '100%' (would throw URIError)
 * ```
 */
export function safeDecodeURIComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch (err) {
		// Malformed percent encoding (a bare '%', a truncated '%E0%A4') throws
		// URIError. Callers handle user-supplied strings that may not be encoded at
		// all, so fall back to the original value instead of failing.
		//
		// ONLY URIError is swallowed. A bare catch here would also hide unexpected
		// failures (a RangeError from a pathological input, a TypeError from a
		// future refactor) and keep them out of Sentry, which is exactly the
		// silent-failure pattern CLAUDE.md warns about. This also matches the
		// implementation already on rc, so the two branches converge instead of
		// conflicting on this function.
		if (err instanceof URIError) return value;
		throw err;
	}
}

export interface StripAnsiOptions {
	/**
	 * Also remove CSI sequences written out as text: `\033[1;30m`, `\x1b[0m`,
	 * `\u001b[31m`, `\e[0m`. A shell prompt with a mis-quoted color prints these
	 * literally, and a captured terminal screen then carries them as visible
	 * junk. Off by default: in ordinary agent output the same text is usually a
	 * code sample explaining ANSI colors, and must survive.
	 */
	escapedLiterals?: boolean;
}

export function stripAnsiCodes(text: string, options: StripAnsiOptions = {}): string {
	// Matches ANSI CSI sequences, including DEC private modes like ESC[?1h.
	let result = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

	if (options.escapedLiterals) {
		result = result.replace(/\\+(?:033|x1[bB]|u001[bB]|e)\[[0-?]*[ -/]*[@-~]/g, '');
	}

	// Remove standalone keypad/application mode toggles used by interactive CLIs.
	result = result.replace(/\x1b[=>]/g, '');

	// Remove OSC sequences WITH ESC prefix: ESC ] ... (BEL or ST)
	// Common patterns: window title, hyperlinks, shell integration
	result = result.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '');

	// IMPORTANT: Process BEL-terminated sequences FIRST before bare sequences
	// This prevents partial matches that leave path fragments behind
	// Remove bare OSC sequences terminated by BEL (\x07)
	result = result.replace(/\]1337;[^\x07]*\x07/g, '');
	result = result.replace(/\]133;[^\x07]*\x07/g, '');
	result = result.replace(/\]7;[^\x07]*\x07/g, '');

	// Remove iTerm2/VSCode shell integration sequences WITHOUT ESC prefix
	// SSH interactive shells emit these when .zshrc/.bashrc loads shell integration
	// Format: ]1337;Key=Value or ]133;... or ]7;...
	// These appear concatenated: ]1337;RemoteHost=user@host]1337;CurrentDir=/home
	// Pattern: Match ]1337;Key=Value where next char is ] or end of visible content
	result = result.replace(/\]1337;[^\]\x07\x1b]*(?=\])/g, '');
	result = result.replace(/\]133;[^\]\x07\x1b]*(?=\])/g, '');
	result = result.replace(/\]7;[^\]\x07\x1b]*(?=\])/g, '');

	// Handle the LAST sequence in a chain (not followed by another ] and no BEL)
	// Content typically starts with: / (paths), { (JSON), [ (arrays), or alphanumeric
	// The sequence value for ShellIntegrationVersion is: digits, semicolons, "shell=", and shell name
	// Example: ]1337;ShellIntegrationVersion=13;shell=zsh/opt/homebrew/bin/codex -> /opt/homebrew/bin/codex
	// Example: ]1337;ShellIntegrationVersion=13;shell=zsh{"type":"system"} -> {"type":"system"}
	// Match the sequence prefix + key=value where value contains only expected chars
	result = result.replace(/\]1337;ShellIntegrationVersion=[\d;a-zA-Z=]*/g, '');
	// For other keys, the value ends when we hit content start chars (/, {, [, or after certain patterns)
	result = result.replace(/\]1337;(?:RemoteHost|User|HostName)=[^\/\]\x07\{]*/g, '');
	result = result.replace(/\]1337;CurrentDir=[^\]\x07\{]*(?=[\{\/]|$)/g, '');
	result = result.replace(/\]133;[A-Z](?=[\/\{])/g, '');
	result = result.replace(/\]7;[^\/\]\x07\{]*(?=[\/\{])/g, '');

	// Handle sequences at TRUE end of string (no content follows at all)
	// Only match if the sequence is the entire remaining string
	result = result.replace(/^\]1337;[^\]\x07]*$/g, '');
	result = result.replace(/^\]133;[^\]\x07]*$/g, '');
	result = result.replace(/^\]7;[^\]\x07]*$/g, '');

	// Remove BEL character itself
	result = result.replace(/\x07/g, '');

	return result;
}

/**
 * Process carriage returns to simulate terminal line overwrites.
 * When a line contains \r, the text after the last \r replaces the entire line.
 * This mimics how terminals handle carriage returns for progress indicators.
 *
 * Lives here rather than beside the renderer's ANSI helpers because the main
 * process needs it too: a git run asked for `--progress` arrives with the same
 * overwrite counters, and importing the renderer module would drag DOMPurify
 * and `ansi-to-html` into a process with no DOM.
 *
 * @param text - Raw text potentially containing carriage returns
 * @returns Processed text with carriage return overwrites applied
 */
export function processCarriageReturns(text: string): string {
	const lines = text.split('\n');
	const processedLines = lines.map((line) => {
		if (line.includes('\r')) {
			const segments = line.split('\r');
			for (let i = segments.length - 1; i >= 0; i--) {
				if (segments[i].trim()) {
					return segments[i];
				}
			}
			return '';
		}
		return line;
	});
	return processedLines.join('\n');
}

/**
 * C0 controls except tab and line feed, DEL, the C1 controls, and the Unicode
 * bidirectional overrides and isolates. The marks LRM, RLM and ALM stay: they
 * are ordinary punctuation of right-to-left writing, not a way to reorder it.
 */
const UNSAFE_DISPLAY_CHARACTERS =
	/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Make untrusted text safe to print to a terminal or show verbatim.
 *
 * Text that came from a model, a tool or a file can carry an escape (ESC
 * starts a screen clear, a title change or a hyperlink), a carriage return
 * (it redraws the line, so a reader sees something other than what is stored)
 * or a bidirectional override (it reorders what a reader sees). Removing the
 * control characters leaves the printable remainder of a sequence as inert
 * text; it does not interpret the sequence. Tab and line feed are kept, and a
 * carriage return is read as a line break, so `\r\n` stays one break.
 */
export function stripControlCharacters(text: string): string {
	return text.replace(/\r\n?/g, '\n').replace(UNSAFE_DISPLAY_CHARACTERS, '');
}

/** 1 minus normalised Levenshtein distance. */
export function normalizedEditSimilarity(a: string, b: string): number {
	if (a === b) return 1;
	const longest = Math.max(a.length, b.length);
	if (longest === 0) return 1;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
		}
		previous = current;
	}
	return 1 - previous[b.length] / longest;
}

/**
 * Characters a reader cannot see in rendered text but a parser still acts on:
 * C0 and C1 controls, format characters (bidi embeddings, overrides and
 * isolates, zero-width spaces and joiners, the byte order mark, tag
 * characters), lone surrogates, the Unicode line and paragraph separators, and
 * every other default-ignorable code point (variation selectors, and the
 * Hangul fillers, which are legal JavaScript identifiers that render as blank
 * space). `\r\n` is matched as one unit so a Windows line ending stays one
 * plain line break.
 */
const HIDDEN_CHARACTER_PATTERN =
	/\r\n|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Line terminators to JavaScript other than LF: a lone CR, U+2028, U+2029. */
const LINE_ENDING_HIDDEN_CHARACTERS = new Set([
	'\r',
	String.fromCodePoint(0x2028),
	String.fromCodePoint(0x2029),
]);

/** The brackets of a mark (U+27E8, U+27E9), which no code uses for syntax. */
const MARK_OPEN = String.fromCodePoint(0x27e8);
const MARK_CLOSE = String.fromCodePoint(0x27e9);

/** The display form of a text, from `revealHiddenCharacters()`. */
export interface RevealedText {
	/** The text with every hidden character replaced by a mark naming it. */
	text: string;
	/** How many characters were replaced. */
	hiddenCount: number;
}

/**
 * Make every character of untrusted text visible before a person approves it
 * (the script a coworking `eval` will run). Each hidden character becomes a
 * mark that names its code point, `U+202E` between the brackets U+27E8 and
 * U+27E9, so bidi controls cannot reorder what the reader sees (Trojan Source,
 * CVE-2021-42574) and an invisible identifier cannot pass for blank space. A
 * lone CR, U+2028 and U+2029 end a line to JavaScript but not in an HTML text
 * block, so their mark is followed by a line break: a `//` comment cannot seem
 * to swallow the statement after it. Tab, line feed and CRLF (shown as a line
 * feed) are ordinary layout and stay as they are.
 *
 * Display only: the caller still runs or stores the original text.
 */
export function revealHiddenCharacters(text: string): RevealedText {
	let hiddenCount = 0;
	const revealed = text.replace(HIDDEN_CHARACTER_PATTERN, (char) => {
		if (char === '\n' || char === '\t') return char;
		if (char === '\r\n') return '\n';
		hiddenCount += 1;
		const codePoint = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
		const mark = `${MARK_OPEN}U+${codePoint}${MARK_CLOSE}`;
		return LINE_ENDING_HIDDEN_CHARACTERS.has(char) ? `${mark}\n` : mark;
	});
	return { text: revealed, hiddenCount };
}

/**
 * A Markdown code fence that `body` cannot close early: one backtick longer
 * than the longest backtick run inside it, and never shorter than three.
 */
export function markdownFenceFor(body: string): string {
	const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
	return '`'.repeat(Math.max(3, longestRun + 1));
}

const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/;
const TRAILING_LINE_BREAKS = /(?:\r?\n[ \t]*)+$/;

/**
 * Drop the blank lines before and after a block of text, and nothing else.
 *
 * Text copied from a rendered page (a chat message, a triple-click selection)
 * often carries trailing line breaks. A full `trim()` is wrong for a paste:
 * dictation tools such as Scribe append a trailing SPACE on purpose, and the
 * first line's indentation matters in code. So only whole blank lines at the
 * start and the line breaks at the end go.
 *
 * @example
 * ```typescript
 * stripBlankLineEdges('\n\nhello\n\n\n'); // 'hello'
 * stripBlankLineEdges('dictated text '); // 'dictated text ' (unchanged)
 * stripBlankLineEdges('\n  indented\n'); // '  indented'
 * ```
 */
export function stripBlankLineEdges(text: string): string {
	return text.replace(LEADING_BLANK_LINES, '').replace(TRAILING_LINE_BREAKS, '');
}

/**
 * Hard cap on lines returned when terminal or command output is read back,
 * regardless of what the caller asked for. A `tail -f` can hold a lot of
 * scrollback, and the point of a read is to feed an agent's context - shipping
 * megabytes across IPC to blow that context is worse than useless.
 */
export const MAX_TERMINAL_READ_LINES = 5000;

/** Tail-truncate to the last `tail` lines, reporting the pre-truncation total. */
export function tailLines(content: string, tail?: number): { content: string; totalLines: number } {
	const lines = content.split('\n');
	const totalLines = lines.length;
	const limit = Math.min(tail ?? MAX_TERMINAL_READ_LINES, MAX_TERMINAL_READ_LINES);
	if (totalLines <= limit) return { content, totalLines };
	return { content: lines.slice(totalLines - limit).join('\n'), totalLines };
}

/** Keep the start and the end of a long text, and say what was cut. Either may be 0. */
export function clipMiddle(text: string, head: number, tail: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= head + tail) return trimmed;
	const cut = trimmed.length - head - tail;
	return `${trimmed.slice(0, head)}\n...[${cut} characters not shown]...\n${trimmed.slice(trimmed.length - tail)}`;
}
