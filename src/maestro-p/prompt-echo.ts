// Prompt-echo check for maestro-p run mode.
//
// maestro-p types the prompt into claude's TUI through a PTY, and the terminal
// can lose it on the way: a macOS PTY holds at most 1,022 unread input bytes,
// and flushing terminal input (tcflush, or re-entering raw mode with
// TCSAFLUSH) while that queue is full discards all of it. The turn then runs on
// a prompt with a hole in it and nothing downstream notices - Cue runs silently
// lost exactly 1,022 bytes from the middle of their prompts this way.
//
// Claude records the prompt it actually received as the first plain `user` row
// of the session transcript, so comparing that row against what we typed is the
// only proof the prompt arrived whole. The comparison ignores whitespace and
// control characters: claude's input editor may trim, re-wrap, or convert line
// endings, none of which lose content. Checked against 500 real Cue runs
// (2026-09-02 to 09-10): every healthy run passes and every truncated one fails.
//
// Claude's input editor also composes Unicode (NFC): a decomposed "è" (e +
// U+0300, common in text pulled from macOS sources such as iMessage) is logged
// as the single code point U+00E8. Both sides are composed before comparing,
// or a whole prompt fails as "truncated" when claude received every character.
//
// Since claude 2.1.294 the editor can also read part of the paced typing as a
// paste and log that span between `<pasted_content id="..">` and
// `</pasted_content id="..">` markers. The markers add text and lose none, so
// they are stripped from both sides before comparing.
//
// The editor also drops invisible Unicode format characters (category Cf: the
// zero-width space U+200B, joiners, bidi marks, the soft hyphen). Marketing
// email pulled into a Pedsidian command-bus prompt carried one U+200B, and the
// same prompt failed as "truncated" on every retry (2026-11-22). Format
// characters carry no content, so they are ignored like whitespace.
//
// A prompt that itself holds a paste marker is recorded with the tag escaped
// (`<\pasted_content id="1">`, claude 2.1.353), so the record differs from what
// was typed by a backslash. The escape is undone before the markers go.

const IGNORED_CHARS = /[\s\p{Cc}\p{Cf}]+/gu;
const IGNORED_CHAR = /[\s\p{Cc}\p{Cf}]/u;
const PASTE_MARKERS = /<\/?pasted_content id="[^"]*">/g;
const ESCAPED_PASTE_MARKER = /<\\(\/?pasted_content id=")/g;
const MISSING_SNIPPET_CHARS = 80;

function stripPasteMarkers(text: string): string {
	return text.replace(ESCAPED_PASTE_MARKER, '<$1').replace(PASTE_MARKERS, '');
}

export function normalizePromptForEcho(text: string): string {
	return stripPasteMarkers(text.normalize('NFC')).replace(IGNORED_CHARS, '');
}

// Claude rewrites slash commands (`/compact`) and bash-mode input (`!ls`)
// before logging them, so their transcript row is not the typed text and
// cannot be compared.
export function isPromptEchoVerifiable(prompt: string): boolean {
	const trimmed = prompt.trimStart();
	if (trimmed.startsWith('/') || trimmed.startsWith('!')) return false;
	return normalizePromptForEcho(trimmed).length > 0;
}

// Claude writes some `user` rows itself: a background task's notification
// (`<task-notification>`, including the one it writes when the TUI quits and
// stops the task) or a scheduled wakeup. Newer claude versions tag them with a
// non-human `origin.kind` and `promptSource: 'system'`. They can land in the
// transcript after this run started typing, so they are never this run's echo.
// Typed and queued (steered) prompts carry `origin.kind: 'human'`; older
// versions carry no tag at all.
function isClaudeAuthoredRow(entry: Record<string, unknown>): boolean {
	if (entry.promptSource === 'system') return true;
	const origin = entry.origin;
	if (!origin || typeof origin !== 'object') return false;
	const kind = (origin as { kind?: unknown }).kind;
	return typeof kind === 'string' && kind !== 'human';
}

// The typed-prompt text of a transcript entry, or null when the entry is not a
// typed prompt (assistant rows, tool results, meta rows, compact summaries,
// rows claude wrote itself).
export function promptEchoText(entry: Record<string, unknown>): string | null {
	if (
		entry.type !== 'user' ||
		entry.isMeta === true ||
		entry.isCompactSummary === true ||
		isClaudeAuthoredRow(entry)
	) {
		return null;
	}
	const message = entry.message;
	if (!message || typeof message !== 'object') return null;
	const content = (message as { content?: unknown }).content;
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return null;
	let text = '';
	let sawText = false;
	for (const block of content) {
		if (!block || typeof block !== 'object') continue;
		const { type, text: blockText } = block as { type?: unknown; text?: unknown };
		if (type === 'tool_result') return null;
		if (type === 'text' && typeof blockText === 'string') {
			text += blockText;
			sawText = true;
		}
	}
	return sawText ? text : null;
}

export interface PromptEchoMismatch {
	sentBytes: number;
	receivedBytes: number;
	/** The sent prompt from the first character claude did not receive. */
	missingFrom: string;
}

// Null when every non-whitespace character we typed reached claude in order.
export function checkPromptEcho(sent: string, received: string): PromptEchoMismatch | null {
	const want = normalizePromptForEcho(sent);
	const got = normalizePromptForEcho(received);
	if (got.includes(want)) return null;
	let common = 0;
	while (common < want.length && common < got.length && want[common] === got[common]) {
		common += 1;
	}
	// `common` counts characters of the normalized text, so map it back through
	// the same composed, marker-free text.
	const composed = stripPasteMarkers(sent.normalize('NFC'));
	const start = originalOffset(composed, common);
	return {
		sentBytes: Buffer.byteLength(sent, 'utf8'),
		receivedBytes: Buffer.byteLength(received, 'utf8'),
		missingFrom: composed
			.slice(start, start + MISSING_SNIPPET_CHARS)
			.replace(/\s+/g, ' ')
			.trim(),
	};
}

// A damaged prompt only LOSES characters, so what claude recorded is still drawn
// from what was typed, in order. A row holding characters that were never typed
// is someone else's prompt: two runs resuming one session at once both tail the
// same transcript, and the first one to read a prompt row checks it (measured
// 2026-12-20: the loser failed as prompt_truncated while nothing was lost).
export function echoHasUntypedText(sent: string, received: string): boolean {
	const want = normalizePromptForEcho(sent);
	const got = normalizePromptForEcho(received);
	let w = 0;
	for (const char of got) {
		w = want.indexOf(char, w);
		if (w < 0) return true;
		w += char.length;
	}
	return false;
}

// Map an offset in the normalized text back to the original text.
function originalOffset(text: string, normalizedOffset: number): number {
	let kept = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (IGNORED_CHAR.test(text[i])) continue;
		if (kept === normalizedOffset) return i;
		kept += 1;
	}
	return text.length;
}
