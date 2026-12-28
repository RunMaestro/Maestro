// Slim TUI driver for maestro-p.
//
// Spawns the Claude CLI under a PTY and exposes a minimal event stream the
// run-mode flow can consume. By design this module is NOT the source of
// truth for assistant output - that comes from the structured JSONL
// transcript Claude writes alongside its TUI. The driver's only jobs
// post-startup are:
//
//   1. Signal startup readiness once the input prompt indicator (› or ❯)
//      appears AND the input editor box is drawn on the live screen (the
//      indicator alone is also what every dialog's selector looks like).
//   2. Detect quota-limit messages on the screen. This is the one signal
//      the JSONL doesn't carry - Claude emits the limit text only to its
//      terminal panel.
//   3. Surface every ANSI-stripped completed line via 'line' for the
//      --status mode /usage panel capture. Run mode ignores 'line' events
//      entirely.
//   4. Report 'api-billing' when the startup header says claude came up on
//      API Usage Billing instead of a subscription plan (see billing-mode.ts).
//
// Explicitly NOT implemented: spinner regexes, completion-via-spinner-stop,
// 'ready' re-firing after each response. Completion in run mode is the
// JSONL tailer's responsibility (stop_reason === 'end_turn').

import { EventEmitter } from 'node:events';
import * as pty from 'node-pty';
import type { IDisposable, IPty } from 'node-pty';

import { stripAnsiCodes } from '../shared/stringUtils';
import { createAwakeClock, type AwakeClock, type AwakeTimer } from '../shared/awakeClock';
import { killPty } from '../shared/ptyKill';
import { showsApiUsageBilling } from './billing-mode';
import { showsLoginDialog, showsLoginExpiredHeader } from './login-expired';
import { BUILT_IN_HARNESS_RULES } from '../shared/harness-rules/builtInRules';
import { looseHeadingRegex, type HarnessDialogRule } from '../shared/harness-rules/rules';
import {
	readDialogSelection,
	readDialogSelectorRow,
	readDialogShape,
	readDialogTargetDirection,
} from './dialog-shape';
import { TerminalScreen } from './screen-replay';
import {
	mayShowPermissionPrompt,
	PERMISSION_PROMPT_SHAPE,
	PERMISSION_REFUSAL_REASON,
	permissionAmendmentText,
	permissionApproveSelected,
	permissionPromptBody,
	permissionPromptHeading,
	permissionRefusalTyped,
	readPermissionPrompt,
} from './permission-prompt';
import {
	describeBlockingDialog,
	editorIsAcceptingInput,
	editorShowsTypedText,
	readKeyboardOwner,
	type KeyboardOwner,
} from './steering-screen';
import { readsAsTuiCommand, TUI_EXIT_WORDS, type SteeringRefusal } from '../shared/chatSteering';

export interface TuiDriverOptions {
	binPath: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	cols?: number;
	rows?: number;
	// --status only: accumulate the full raw PTY stream so the /usage panel can
	// be parsed from the complete screen rather than the `\n`-delimited 'line'
	// events. Claude paints heavier /usage panels (Team/Enterprise accounts, or
	// any account with a long "what's contributing" breakdown) entirely via
	// cursor-addressing with NO line feeds, so the 'line' stream stays empty and
	// the content sits unflushed in lineBuffer until exit. Off by default: run
	// mode reads the live grid (TerminalScreen), which keeps no bytes.
	captureScreen?: boolean;
	// Ceiling on the startup handshake before 'ready-timeout' fires. Defaults to
	// READY_TIMEOUT_MS. Run mode raises it (`--ready-timeout`) because a loaded
	// host can take well past 8s to boot claude with its MCP servers and plugins.
	readyTimeoutMs?: number;
	// Measures the ready ceiling in awake time, so a Mac that sleeps mid-startup
	// does not fail the turn on wake (see src/shared/awakeClock.ts). Run mode
	// shares its own; the driver makes one when none is given.
	clock?: AwakeClock;
	// The startup dialogs the driver answers (see src/shared/harness-rules/):
	// the built-ins, merged with a downloaded pack's rules. Defaults to the
	// built-ins alone.
	dialogRules?: readonly HarnessDialogRule[];
	// Answer a tool permission prompt that appears mid-turn (see
	// permission-prompt.ts). Set for a turn that does not bypass permissions; it
	// needs `captureScreen`, since the prompt is read off the replayed grid.
	refusePermissionPrompts?: boolean;
	// Decides each such prompt. Without it every prompt is refused, as `claude -p`
	// refuses what it cannot ask about.
	answerPermissionPrompt?: (prompt: PermissionPromptView) => Promise<PermissionPromptAnswer>;
}

/** A mid-turn permission prompt, as the driver read it off the screen. */
export interface PermissionPromptView {
	/** The prompt's heading row ("Do you want to proceed?"). */
	heading: string;
	/** The rows of its box above the heading (see permissionPromptBody). */
	body: string;
}

/** How to answer a permission prompt. `callId` names the tool call it was for. */
export type PermissionPromptAnswer =
	| { approve: true; callId?: string }
	| { approve: false; reason: string; callId?: string };

export const DEFAULT_COLS = 200;
export const DEFAULT_ROWS = 50;
export const QUIT_GRACE_MS = 2000;
// How long quit() waits for claude to exit once the grace has run out and it
// has been sent SIGTERM. claude writes its last transcript rows (the `/quit`
// rows and the cost-state row) as it exits. If quit() resolves before that,
// maestro-p exits first, so the next `--resume` turn of the same session can
// start tailing while the old claude is still writing those rows (2026-11-26:
// the next turn read the old `/exit` row as its prompt echo). Bounded, because
// a claude that ignores SIGTERM must not hold the turn's result back.
export const QUIT_TERM_GRACE_MS = 1000;
// Gap between writing the prompt body and the terminating Enter. Claude's
// TUI uses a multi-line input editor: when text and the trailing `\r` arrive
// in a single PTY write (or back-to-back within the same input tick), the
// input box treats the `\r` as a *literal* newline keeping the prompt parked
// in the editor instead of submitting it. Splitting the writes with a small
// delay forces the TUI to flush the text buffer before the Enter keystroke
// is interpreted on its own. 80ms is comfortably above one input-poll tick
// without being user-perceptible. See _interactive-mode-input-race.md and
// the JSONL evidence in session 3f7b37dd… where the unsubmitted prompt got
// flushed to disk as "<prompt>\r/quit".
export const SEND_ENTER_DELAY_MS = 80;

// A single Enter SEND_ENTER_DELAY_MS after the text is not reliable on a cold
// TUI. maestro-p emits 'ready' as soon as the `[›❯]` input indicator paints,
// but on claude 2.1.x that indicator shows (as a dimmed placeholder) before
// the editor can actually accept a *submit*: hooks/MCP servers are still
// initialising ("running sp hooks 0/2"). An Enter that lands in that window is
// dropped, leaving the prompt typed-but-parked. Since claude never starts a
// turn, no session JSONL is ever written and the fresh-session watcher times
// out - the observed "tab naming / synopsis returns null in TUI mode" bug.
// Re-tap Enter a few times, spaced out, so a later tap lands once the editor
// has settled. Pressing Enter on an already-submitted (empty) input is a
// no-op, so the extra taps are harmless once the turn
// has started. Verified against claude 2.1.162: a single Enter ~7s after a
// cold spawn submits, while an 80ms-only Enter does not.
export const SUBMIT_ENTER_RETRIES = 4;
export const SUBMIT_ENTER_RETRY_INTERVAL_MS = 750;

// A prompt that ends in a `:` word (see EMOJI_PICKER_TAIL) gets one Escape
// before its Enter, to close the emoji picker the word opened: Escape closes it
// and leaves the text, and with no picker open it does nothing. The Escape waits
// PICKER_ESCAPE_SETTLE_MS for the picker to open, and the Enter taps wait
// PICKER_ESCAPE_GAP_MS more, as a terminal reads an ESC directly followed by CR
// as Alt+Enter. Never before a slash command: there the Escape submitted nothing
// (claude 2.1.353).
export const PICKER_ESCAPE_SETTLE_MS = 300;
export const PICKER_ESCAPE_GAP_MS = 300;

// A slash command's Enter retries go only on proof the previous Enter was
// dropped: the screen has been quiet this long, and the editor still shows the
// command. An Enter on the panel some commands open CHOOSES its highlighted
// option (see PANEL_SCREEN), and under load the panel can paint later
// than the next tap, so the footer check never sees it first: a bare `/model`,
// sent with 18 turns running, saved the session's model as the user's global
// default. A submit that went through always clears the editor, and a TUI that
// took the Enter repaints within this window. Without a captured screen there is
// no proof, so a slash command gets no retries.
export const SLASH_RETRY_QUIET_MS = 1000;

// How many unread input bytes a macOS PTY holds. Every prompt loss seen in the
// field has been an exact multiple of it. Named so the chunk budget below can
// be checked against it rather than against a number in a comment.
export const MACOS_PTY_INPUT_QUEUE_BYTES = 1022;

// The prompt body is typed in small, paced chunks, never one write. A macOS PTY
// queues at most 1,022 unread input bytes, and claude discards whatever is
// sitting in that queue at certain moments (a terminal input flush), so every
// loss is a multiple of 1,022 bytes. One big write keeps the queue full for as
// long as claude takes to read the prompt: Cue runs lost 1,022 bytes from the
// middle of their prompts, and in live trials against claude 2.1.261 a single
// 4 KB write lost 2-4 KB every time, even 1.5s after startup. Chunks well under
// the queue size, spaced so claude has read each one before the next lands,
// keep the queue near-empty. Run mode's prompt-echo check (prompt-echo.ts)
// still fails the turn loudly if a prompt ever arrives damaged.
//
// The SIZE has to leave room for more than one chunk in flight. 512 bytes does
// not: two undrained chunks are 1,024 bytes against a 1,022-byte queue, so a
// single chunk claude has not read yet is enough to overflow the next one.
// claude re-renders its whole input editor on every keystroke batch, and that
// render grows with the text already typed, so a multi-KB prompt reliably
// pushes one render past the 20ms interval - which is why 3.4 KB prompts still
// lost exactly one queue (issue #1598) with the 512-byte pacing in place.
// 256 bytes keeps three chunks in flight (768 B) inside the queue.
export const PROMPT_CHUNK_MAX_BYTES = 256;
// Floor between writes. This is a FLOOR, not the pacing: see
// PROMPT_CHUNK_DRAIN_TIMEOUT_MS for why a fixed interval cannot be the whole
// answer.
export const PROMPT_CHUNK_INTERVAL_MS = 20;

// Pacing is DRAIN-AWARE, not clock-driven. A fixed interval is a guess about
// how fast claude reads, and it is wrong exactly when it matters: the slower
// claude gets (a big editor, a contended machine), the more chunks pile up
// unread and the closer the queue gets to overflowing. claude repaints the
// editor when it consumes typed input, so PTY output arriving after a write is
// the one piece of evidence we have that the bytes were read, and send() waits
// for that paint before the next chunk instead of assuming 20ms was enough.
// The wait is capped so a screen that stops painting (claude busy elsewhere,
// output suppressed) cannot stall the turn - past the cap we fall through and
// keep typing, which is no worse than the fixed interval was.
// 256 bytes per paint types a 4 KB prompt in ~320ms and 100 KB in ~8s.
export const PROMPT_CHUNK_DRAIN_TIMEOUT_MS = 250;

// Falling through after the short wait is only safe for a few chunks. claude
// treats any single read of more than 800 characters as a paste
// (`key.length > 800` in its input handler, read from claude 2.1.296) and since
// 2.1.294 logs that span inside `<pasted_content>` tags, which tell the model
// the text may not be the user's own. When claude stalled for about a second
// (a contended machine, a big session resume) the short wait timed out four
// times, the queue filled, and claude read all 1,022 bytes at once: every
// wrapped span seen in the field (21 of 21) was exactly one full queue. Typing
// into a full queue is also how input gets lost: with claude frozen mid-prompt
// (SIGSTOP), the short wait alone lost 1,022 or 2,044 bytes in 3 of 3 live
// runs, and the hold below lost none in 7 of 7.
//
// So once this many chunks are written with no paint since, send() holds the
// next one until claude paints, for up to PROMPT_STALL_DRAIN_TIMEOUT_MS. A paint
// that was already in flight can pass for one chunk's drain signal, so the
// queue can hold one chunk more than this count: three chunks, 768 bytes, which
// is under both the paste limit and the queue size.
export const PROMPT_MAX_UNDRAINED_CHUNKS = 2;
export const CLAUDE_PASTE_THRESHOLD_CHARS = 800;
// Long enough to outlast a stalled claude, short enough to sit well inside the
// first-byte budget. A screen that never paints costs this once per prompt:
// after one long wait runs out, send() goes back to the short wait.
export const PROMPT_STALL_DRAIN_TIMEOUT_MS = 30_000;

// claude also discards input for a moment right after its input prompt first
// paints, while the rest of its UI is still mounting: paced typing that started
// the instant `ready` fired lost the first 1,022 bytes in 2 of 2 trials, while
// starting 500ms later lost nothing. Instead of a fixed sleep that a slow,
// contended startup could outlast, send() waits until the screen has been quiet
// (no PTY output) for PROMPT_SETTLE_QUIET_MS, capped at PROMPT_SETTLE_MAX_MS so
// a screen that never stops animating cannot stall the turn.
export const PROMPT_SETTLE_QUIET_MS = 300;
export const PROMPT_SETTLE_MAX_MS = 3000;

// claude can draw a dialog AFTER its input editor is up. Since 2.1.351 the LSP
// plugin recommendation pops over a resumed conversation's editor a moment after
// `ready`, takes the keyboard, and ignores what is typed into it until it closes
// itself 30s later. Three turns on 2026-12-17 lost the first 512-769 bytes of
// their prompt that way and failed as prompt_truncated. So the held-dialog rules
// stay in force until the turn starts (see noteTurnStarted), send() pauses while
// one of them is being answered, and when a dialog took the keyboard mid-type it
// empties the composer and types the prompt again from the start.
//
// How long send() waits for such a dialog to be answered and go before it types
// on regardless. A rule answers in well under a second; this only bounds one
// that never finishes painting. The Enter still waits for the editor (pressEnter).
export const PROMPT_DIALOG_CLEAR_MAX_MS = 10_000;
// How long a dialog no rule answers may hold the keyboard before the run fails and
// names it. Nothing will answer it, so this only covers one that closes itself or
// one whose rule has yet to read a whole paint.
export const UNKNOWN_DIALOG_WAIT_MS = 3_000;
// How many times send() starts the prompt over after a dialog took the keyboard.
export const PROMPT_MAX_RETYPES = 2;

// claude's input editor cannot hold a literal tab, so a tab in the prompt can
// never reach the transcript as a tab. What it becomes depends on how claude
// classifies the write: input it treats as a paste gets each `\t` replaced by
// four spaces, while input it treats as typing reads `\t` as the Tab KEY - it
// is dropped (`a\tb` arrives as `ab`) or, after an `@` mention, fires path
// autocomplete and inserts text nobody wrote. Verified against claude 2.1.294
// with raw and bracketed-paste writes (issue #1755). We expand tabs ourselves
// to the same four spaces claude's paste path produces, so the outcome is one
// predictable thing and no Tab keystroke is ever sent. Byte-identical delivery
// of a tab is not possible through the TUI; run mode warns when this applies.
export const PROMPT_TAB_SPACES = 4;

// The keys claude's editor reads as a MODE when they are the first thing typed
// into an empty composer: `!` opens shell mode, so the rest of the prompt runs
// as a shell command in the agent's folder, and `?` opens the shortcuts panel
// and is never typed at all. `claude -p` sends both to the model as text. A
// leading space keeps the composer non-empty when the key lands, so claude takes
// it as text. The message it records keeps the space (measured on claude
// 2.1.353), which the echo and steer checks ignore as whitespace.
const COMPOSER_MODE_KEYS = /^[!?]/;

// Submitted alone, an exit word (see TUI_EXIT_WORDS) quits claude's TUI instead
// of reaching the model, and a lone `/` runs the first command of the
// autocomplete list. `claude -p` sends either as text. No keystroke keeps them
// text: spaces are trimmed, and a zero-width space did not help (claude 2.1.353).
// See composerCommandWord().

// claude's editor opens its emoji picker on a `:` word at the cursor (a `:` at
// the start or after whitespace, then at least one more character), and Enter
// then CHOOSES the highlighted emoji: "about :qa" was sent as "about " plus the
// Qatar flag (claude 2.1.353). Only the last word is at risk, as the cursor sits
// at the end on submit. See PICKER_ESCAPE_SETTLE_MS.
const EMOJI_PICKER_TAIL = /(?:^|\s):[^\s:]+$/;
// A row of that picker on the replayed screen: an emoji, then its `:name:`.
const EMOJI_PICKER_ROW = /^\s*\S+\s+:[a-z0-9_+-]+:\s*$/im;

// claude's refusal of a slash command it does not have. On a fresh session it is
// only painted, never written to the transcript (claude 2.1.353), so the run
// would wait out its whole first-byte budget for a turn that is not coming.
const UNKNOWN_COMMAND_SCREEN = /Unknown command: \/[^\s.?]+(?:\. Did you mean \/[^\s?]+\?)?/;
// What a panel or picker a slash command opens in place of a turn paints: its
// footer (`/help`: "esc to close", `/model`: "enter to save · esc to cancel",
// `/config` and `/hooks`: "esc to go back"), or, for a list with no footer
// (`/release-notes`, `/resume`), its search line "type to search" (claude
// 2.1.353). Nothing reaches the transcript while one is up, and an Enter, such
// as send()'s submit retries, CHOOSES its highlighted option: a bare `/model`
// saved the session's model as the user's global default. "esc to interrupt" is
// a running turn's footer, not a panel's. Matched loosely: the stripped stream
// of a repaint drops the cells that did not change, so `/help`'s footer arrived
// as "esc to cloe" and `/hooks`'s as "escgo back".
const PANEL_SCREEN = /\besc\s*(?:to\s*)?(?:can|clo|go\s*ba|exi)|\btype to sea/i;
// Bound on afterPromptScreen; the refusal is one short line.
const AFTER_PROMPT_SCREEN_CAP = 4096;

// claude's editor reads an Enter right after a `\` as its line-break shortcut: it
// drops the `\`, adds a newline and submits nothing, and the next Enter submits
// the prompt without its last backslash, which the echo check fails as
// prompt_truncated (claude 2.1.353). Ctrl+A first moves the cursor to the start
// of the line, where Enter submits the whole text. Both keys can share a write.
const LINE_START_KEY = '\u0001';
const ENDS_WITH_BACKSLASH = /\\\s*$/;

/** The keys that submit `typed` from claude's editor (see LINE_START_KEY). */
export function submitKeystrokes(typed: string): string {
	return ENDS_WITH_BACKSLASH.test(typed) ? `${LINE_START_KEY}\r` : '\r';
}

export function escapeComposerModeKey(text: string): string {
	return COMPOSER_MODE_KEYS.test(text) ? ` ${text}` : text;
}

/**
 * The prompt itself when it is one of the words claude's TUI runs as its own
 * command when submitted alone (an exit word or a lone `/`), else null.
 */
export function composerCommandWord(text: string): string | null {
	const word = text.trim();
	return word === '/' || TUI_EXIT_WORDS.has(word) ? word : null;
}

/** True when the replayed screen shows claude's emoji picker. */
export function screenShowsEmojiPicker(screen: string): boolean {
	return EMOJI_PICKER_ROW.test(screen);
}

/** True when submitting `text` would choose an emoji (see EMOJI_PICKER_TAIL). */
export function opensEmojiPicker(text: string): boolean {
	return !text.trimStart().startsWith('/') && EMOJI_PICKER_TAIL.test(text.trimEnd());
}

export function expandPromptTabs(text: string): string {
	return text.replace(/\t/g, ' '.repeat(PROMPT_TAB_SPACES));
}

/** What became of one inject() call. */
export interface InjectOutcome {
	submitted: boolean;
	/** The text as typed (see normalizeInjectedText); what claude's transcript records. */
	typed?: string;
	refusal?: SteeringRefusal;
	detail?: string;
}

// What inject() actually types for a steer. A `\r` is the Enter key in a PTY, so
// a CR or CRLF left in the text submits the first half of the message mid-type
// and leaves the rest in the editor; LF is claude's in-editor newline. Tabs are
// expanded for the same reason send() expands them (see PROMPT_TAB_SPACES).
//
// Every other control byte is a KEYSTROKE to the TUI, not text, so it is removed
// rather than typed: an ESC (alone or opening a sequence) interrupts the running
// turn, DEL is Backspace, Ctrl+C/Ctrl+D quit, Ctrl+U clears the composer. Escape
// sequences go first, through the shared stripper, so a pasted `ESC[31m` vanishes
// whole instead of leaving `[31m` behind once its ESC is dropped; then the
// remaining C0 controls (all but LF), DEL, and the C1 range go. The result is
// what gets typed AND what the verdict is matched against, so a steer carrying
// controls still recognizes its own transcript row. A leading `!` or `?` is
// escaped last (see escapeComposerModeKey), once the controls before it are gone.
const INJECT_CONTROL_CHARS_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

export function normalizeInjectedText(text: string): string {
	const withoutCr = text.replace(/\r\n?/g, '\n');
	return escapeComposerModeKey(
		expandPromptTabs(stripAnsiCodes(withoutCr)).replace(INJECT_CONTROL_CHARS_RE, '')
	);
}

// Ctrl+U: claude's editor clears the current line on it. quit() uses it to empty
// a composer an aborted injection left text in, before typing `/quit`.
const CLEAR_LINE_KEY = '\u0015';

// After a steering injection is typed, how long to let the composer repaint
// before reading it back (see inject()). A turn in flight repaints constantly for
// its own reasons, so a paint wait can resolve on the spinner instead of on our
// keystrokes; this fixed settle is what makes the echo check about our text.
export const INJECT_ECHO_SETTLE_MS = 150;

// Runaway guard on the raw screen capture (`--status` only). Overflow trims from
// the front: parseUsage reads the newest panel, which is at the end.
const SCREEN_CAPTURE_CAP = 8 * 1024 * 1024;
const SCREEN_CAPTURE_TRIM_TO = 4 * 1024 * 1024;

// Split `text` into pieces of at most `maxBytes` UTF-8 bytes without cutting a
// multi-byte character or surrogate pair in half.
export function chunkPromptForPty(text: string, maxBytes = PROMPT_CHUNK_MAX_BYTES): string[] {
	const chunks: string[] = [];
	let current = '';
	let currentBytes = 0;
	for (const char of text) {
		const bytes = Buffer.byteLength(char, 'utf8');
		if (currentBytes + bytes > maxBytes && current.length > 0) {
			chunks.push(current);
			current = '';
			currentBytes = 0;
		}
		current += char;
		currentBytes += bytes;
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

// Rolling buffer cap for unanchored pattern matching. Large enough that a
// prompt indicator arriving across many chunks still matches; small enough
// that we don't grow without bound on long-running sessions.
const ROLLING_BUFFER_CAP = 16 * 1024;

// Unanchored: PTY data routinely arrives prefixed with \r (cursor return),
// so a ^-anchored "[›❯]\s" misses the indicator. The whitespace class also
// covers \r itself, which is what real captures look like.
const READY_REGEX = /[›❯]\s/;

// Plan-quota exhaustion banner Claude's TUI paints when the Max subscription's
// rolling 5-hour / weekly window is spent. A match makes maestro-p exit 2, which
// fires the desktop's interactive->API replay so the user's prompt is re-sent
// under `claude --print`.
//
// MUST stay tightly ANCHORED to Claude's literal banner wording. This regex is
// tested against EVERY line of rendered TUI output (see handleData), which
// includes the assistant's own prose and tool results - so any broad
// "limit + reached/hit/exceeded" match false-positives the moment the agent
// merely *discusses* limits (e.g. building Maestro's own token-mode feature copy:
// "we hit the limit of 4 cards", "when your usage limit is reached…"). A false
// positive aborts a perfectly good interactive turn and silently swaps it for an
// API replay, surfacing to the user as a no-response "dead in the water" turn.
// Robustness against Anthropic rewording is NOT worth buying with broad matching
// here; if the banner text changes, the maestro-p first-byte/idle timeouts still
// fail the turn loudly rather than dropping it. Match only the two real Max-plan
// window banners ("5-hour"/"weekly" limit reached/exceeded), Claude's exact
// "Claude [AI] usage limit reached" string, and the current banner wording
// ("You've hit your session limit - resets 11:40am (America/Chicago)").
//
// That last one is LINE-ANCHORED rather than free-floating for the same reason:
// the TUI paints the banner as its own line (box-drawing chars and padding
// allowed before it), whereas an agent discussing limits says it mid-sentence.
const LIMIT_REGEX =
	/\b(?:5-hour|weekly)\s+limit\s+(?:reached|exceeded)\b|\bClaude(?:\s+AI)?\s+usage\s+limit\s+reached\b|^[^\w]*you\s*(?:'|’)?\s*ve\s+hit\s+your\s+(?:session|weekly|5[\s-]?hour|opus|usage)\s+limit\b/i;

// Where a startup dialog's selector sits (the workspace-trust prompt, see
// workspace-trust-prompt.ts, and the held dialogs below). Maestro always
// answers a directory-trust question "Yes", so the driver steers the selector
// to "Yes" wherever it starts. claude 2.1.26x defaults the trust prompt to
// "No, exit" in risky locations (the home dir, the system temp dir) AND
// re-renders the dialog ~150ms after first painting it, which snaps a Down
// already sent back onto "No". A fixed Down-then-Enter either lands its Enter
// in that re-render (swallowed) or on "No" (claude quits), so the driver reads
// the selector off every repaint instead: Down while it shows "No", and Enter
// only once "Yes" has held for TRUST_CONFIRM_QUIET_MS. A gate no rule knows is never
// answered (see pressEnter).
export const TRUST_CONFIRM_QUIET_MS = 250;
// A Down that moves no selector within this window is assumed lost and retried.
// Keys wait in the PTY until claude reads them, so a retry that goes out while
// claude is merely slow lands as well, and the lists wrap: keep it long.
export const TRUST_REPAINT_WAIT_MS = 1000;
// A startup dialog is answered only once the screen has held still this long.
// `--resume` repaints the conversation in chunks before the input editor, and
// one that quotes the dialog shows the editor below the quote only in a later
// chunk. A selection whose dialog is gone from a screen held still this long is
// dropped (see recheckTrustSelection).
export const ADD_DIR_SETTLE_MS = 250;
// Past this many Downs the driver stops and never confirms: a dialog it cannot
// read fails the run through 'ready-timeout' instead of guessing at Enter.
export const TRUST_MAX_DOWNS = 4;

// `❯ ` alone never means the input prompt. Every dialog's selector draws it, and a
// resumed run (`--resume`, `--continue`) paints the conversation before anything
// else, where every past user message draws as `❯ <text>` (2026-12-10: `ready`
// fired on an old message, the runner typed the prompt, and its Enter confirmed
// the account-switch dialog's "Exit Claude Code"). On a fresh run a dialog no rule
// knew did the same with its own selector. So `ready` needs the input editor box on
// the live screen. That is read once output has paused this long, and at least this
// often (READY_CHECK_MAX_WAIT_MS) under output that never pauses.
export const READY_CHECK_QUIET_MS = 50;
export const READY_CHECK_MAX_WAIT_MS = 250;

/**
 * A startup dialog the driver answers, one per harness rule in force (see
 * src/shared/harness-rules/): the built-in workspace-trust and add-dir prompts
 * (directory-trust questions Maestro always answers "Yes"), the built-in
 * account-switch prompt (answered by carrying the conversation to the account
 * Maestro switched to), and any rule a downloaded pack adds or replaces them
 * with. A `select-dialog` rule moves the selector to its target and confirms;
 * a `dismiss-dialog` rule presses Esc. Every rule goes through the one held
 * dialog path below.
 */
interface HeldDialogRule {
	rule: HarnessDialogRule;
	/**
	 * The cheap wording check on the ANSI-stripped rolling buffer that decides
	 * whether to replay the screen and read the rule's shape at all.
	 */
	prompt: RegExp;
}

/** A rule's id: what `heldDialog` and a selection name. */
type HeldDialog = string;

/** The events the built-in rules have always emitted when answered, kept for their listeners. */
const BUILT_IN_ANSWER_EVENTS: Readonly<Record<string, TuiDriverEvent>> = {
	'workspace-trust': 'trust-accepted',
	'add-dir': 'add-dir-accepted',
	'account-switch': 'account-switch-accepted',
};

const ESCAPE = '\x1b';

// A highlighted dialog option that ends or refuses: "No, exit", "Exit",
// "Cancel", "Deny", "Decline", "Reject", "Quit". Read off a replayed grid row,
// where words keep their spaces.
const REFUSAL_OPTION_REGEX = /❯\s*(?:\d+\.\s*)?((?:No|Exit|Cancel|Deny|Decline|Reject|Quit)\b.*)$/i;

/**
 * The option a startup dialog has highlighted when that option quits or
 * refuses, read from the newest selector row of `screen` (a replayed grid).
 * Null when no selector is drawn or it sits on anything else.
 */
export function selectedRefusalOption(screen: string): string | null {
	const rows = screen.split('\n');
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		if (!rows[i].includes('❯')) continue;
		const match = REFUSAL_OPTION_REGEX.exec(rows[i]);
		return match ? match[1].trim() : null;
	}
	return null;
}

// A selector glyph in the ANSI-stripped output: the cheap cue that a chunk may
// have painted a dialog's options.
const SELECTOR_GLYPH_REGEX = /[›❯]/;

// Rows of screen a failure report carries. A dialog or an error banner fits;
// a whole transcript does not belong in an error message.
const FAILURE_SCREEN_MAX_ROWS = 24;

interface TrustSelection {
	dialog: HeldDialog;
	downs: number;
	/** A Down went out and the selector has not moved since. */
	awaitingRepaint: boolean;
	/** The selector row (readDialogSelectorRow) when the last key went out. */
	keyFromRow: number | null;
	repaintTimer: ReturnType<typeof setTimeout> | null;
	confirmTimer: ReturnType<typeof setTimeout> | null;
	confirmed: boolean;
}

// Claude shows a one-time "Bypass Permissions mode" acceptance screen the first
// time the INTERACTIVE TUI is launched with `--dangerously-skip-permissions`
// (the headless `-p` path never shows it). Unlike the trust prompt, its
// highlighted default is the SAFE option - `❯ 1. No, exit` - with `2. Yes, I
// accept` below it. Pressing Enter accepts "No, exit" and claude quits, surfacing
// as `tui_exited` on the very first turn for any remote/config that hasn't
// already accepted bypass mode. So the driver moves the selection DOWN to "Yes, I
// accept" first, THEN confirms. The `\s*` tolerance mirrors WORKSPACE_TRUST_PROMPT_REGEX
// (raw vs ANSI-stripped-without-padding output).
const BYPASS_PROMPT_REGEX = /Bypass\s*Permissions\s*mode|Yes,?\s*I\s*accept/i;

// The gate's own two options, each on its row. The wording alone also turns up in
// replies, and in other dialogs whose second option means something else.
const BYPASS_REFUSE_ROW_REGEX = /^[\s│]*❯\s*(?:1\.\s*)?No,?\s*exit\s*$/im;
const BYPASS_ACCEPT_ROW_REGEX = /^[\s│]*❯?\s*(?:2\.\s*)?Yes,?\s*I\s*accept\s*$/im;

// Down-arrow escape sequence: moves the menu selection from the default
// `1. No, exit` to `2. Yes, I accept` before we confirm with Enter.
const ARROW_DOWN = '\x1b[B';
// Up-arrow escape sequence: a held dialog whose target is drawn above the
// selector (see readDialogTargetDirection).
const ARROW_UP = '\x1b[A';

// Refusing a mid-turn permission prompt: how long each key may take to show on
// screen before the refusal gives up (the prompt then stays up and the idle
// timeout reports it), how far the selector may be moved to reach "No", and how
// long output must pause before the screen is read for a prompt.
export const PERMISSION_REFUSAL_STEP_MS = 3_000;
const PERMISSION_REFUSAL_MAX_MOVES = 6;
export const PERMISSION_CHECK_SETTLE_MS = 150;

// Ceiling on the startup handshake. A dialog no rule knows is left alone, so it ends
// here with its screen in the report, which is also what makes the desktop check for
// a newer harness rules pack. There used to be periodic blind Enter taps that
// accepted the default of any startup modal; every screen they could still unstick
// is one that asks the user something, so they are gone.
export const READY_TIMEOUT_MS = 8000;

export type TuiDriverEvent =
	| 'ready'
	| 'ready-timeout'
	| 'limit-hit'
	| 'api-billing'
	| 'line'
	| 'exit'
	| 'trust-accepted'
	| 'add-dir-accepted'
	| 'account-switch-accepted'
	| 'dialog-answered'
	| 'startup-dialog-blocked'
	| 'login-expired'
	| 'bypass-accepted';

export class TuiDriver extends EventEmitter {
	private readonly options: TuiDriverOptions;
	private ptyProcess: IPty | null = null;
	private onDataDisposable: IDisposable | null = null;
	private onExitDisposable: IDisposable | null = null;

	private rollingBuffer = '';
	private lineBuffer = '';
	/**
	 * The screen as a terminal shows it right now, painted from the first byte.
	 * claude's renderer is differential (it draws the editor box once and afterwards
	 * patches only the cells that change), so no tail of the stream can stand in for
	 * it. Keeping the grid instead of the bytes costs a few hundred KB however long
	 * the turn runs, so every run has it.
	 */
	private readonly screen = new TerminalScreen();
	/** Full raw PTY accumulator for --status parsing. Populated only when options.captureScreen is set. */
	private screenCapture = '';
	/** Date.now() of the last PTY output chunk; send() waits for it to go stale. */
	private lastDataAt = 0;
	/** Resolvers waiting on the next PTY paint. See waitForPaint(). */
	private paintWaiters: Array<() => void> = [];
	private readyEmitted = false;
	private limitEmitted = false;
	private apiBillingEmitted = false;
	/** Set once send() starts typing; the billing check reads the screen only before that. */
	private inputTyped = false;
	/**
	 * What claude painted since send() finished typing, until the turn starts:
	 * where an unknown slash command's refusal shows (see UNKNOWN_COMMAND_SCREEN).
	 * Null outside that window. Starts after the typing so the prompt's own text,
	 * echoed in the composer, is never read as the refusal.
	 */
	private afterPromptScreen: string | null = null;
	/**
	 * A dialog no rule answers has stopped the run (see blockOnDialog). Terminal:
	 * nothing is typed after this.
	 */
	private dialogBlocked = false;
	/** Set by noteTurnStarted(): claude has the prompt, so no held dialog is answered after this. */
	private turnStarted = false;
	/** Times a dialog took the keyboard after `ready`. send() retypes when it moves. */
	private dialogInterruptions = 0;
	/**
	 * A held dialog (workspace trust, add-dir, account-switch) is on screen and
	 * not answered yet. Its `❯` is not the input prompt.
	 */
	private heldDialog: HeldDialog | null = null;
	private heldDialogSettleTimer: ReturnType<typeof setTimeout> | null = null;
	private bypassHandled = false;
	/** Workspace-trust, add-dir, or account-switch selection in progress. */
	private trustSelection: TrustSelection | null = null;
	private exited = false;
	/** Tail of the inject() chain; see inject(). */
	private injectQueue: Promise<void> = Promise.resolve();
	/**
	 * Set by beginShutdown(): the run is ending, so no new injection may start and
	 * one in flight stops before its Enter. Without it, quit()'s `/quit\r` could
	 * land in the middle of a half-typed steer and submit the two as one message.
	 */
	private shuttingDown = false;
	/**
	 * Text an injection typed into the composer and did NOT submit (aborted by a
	 * shutdown, or refused at the pre-Enter check). quit() clears it before typing
	 * `/quit`, which would otherwise be appended to it. Null when the composer
	 * holds nothing of ours.
	 */
	private unsubmittedInjection: string | null = null;
	/** inject() calls not yet settled; quit() waits only when this is non-zero. */
	private injectionsInFlight = 0;
	/** send()'s pending submit taps; see cancelSubmitRetries(). */
	private submitTapTimers: Array<ReturnType<typeof setTimeout>> = [];
	/** What send()'s taps and resubmit() write; see submitKeystrokes(). */
	private submitKeys = '\r';
	/** A rule has answered a dialog in this run, so another may be painted over it. */
	private dialogAnswered = false;
	private readyTimeoutTimer: AwakeTimer | null = null;
	private readonly clock: AwakeClock;
	// Stopped on exit only when the driver made it; a shared one is its owner's.
	private readonly ownsClock: boolean;
	/** See READY_CHECK_QUIET_MS. */
	private readyCheckTimer: ReturnType<typeof setTimeout> | null = null;
	/** Date.now() past which a pending ready check is no longer pushed back. */
	private readyCheckDeadline = 0;
	// A mid-turn permission prompt being refused, and the pending check for one.
	private permissionRefusal: Promise<void> | null = null;
	private permissionCheckTimer: ReturnType<typeof setTimeout> | null = null;

	/** The dialogs this run answers, in rule order. See HeldDialogRule. */
	private readonly heldDialogRules: HeldDialogRule[];

	constructor(options: TuiDriverOptions) {
		super();
		this.options = options;
		this.ownsClock = !options.clock;
		this.clock = options.clock ?? createAwakeClock();
		this.heldDialogRules = (options.dialogRules ?? BUILT_IN_HARNESS_RULES).map((rule) => ({
			rule,
			prompt: looseHeadingRegex(rule.shape.heading),
		}));
	}

	private heldDialogRule(id: HeldDialog): HeldDialogRule | undefined {
		return this.heldDialogRules.find((held) => held.rule.id === id);
	}

	/** What the replayed `screen` shows of the dialog a rule answers. */
	private readHeldDialog(id: HeldDialog, screen: string): 'none' | 'painting' | 'shown' {
		const held = this.heldDialogRule(id);
		return held ? readDialogShape(screen, held.rule.shape).kind : 'none';
	}

	/**
	 * The select dialog a rule answers that `screen` shows whole, its selector
	 * parked on an option the rule does not answer with: a dialog still waiting
	 * for its answer. Read off the grid, not the rolling buffer, because claude
	 * (2.1.353) repaints only the cells that change: a dialog that replaces
	 * another one (the next add-dir dialog, once the last was answered) can come
	 * up without its heading ever being written again.
	 */
	private waitingDialogOnScreen(screen: string): HeldDialog | null {
		for (const held of this.heldDialogRules) {
			if (held.rule.kind !== 'select-dialog') continue;
			if (readDialogSelection(screen, held.rule.shape) === 'other') return held.rule.id;
		}
		return null;
	}

	async start(): Promise<void> {
		if (this.ptyProcess) {
			throw new Error('TuiDriver.start() called twice');
		}
		const { binPath, args, cwd, env, cols = DEFAULT_COLS, rows = DEFAULT_ROWS } = this.options;
		const ptyEnv: NodeJS.ProcessEnv = {
			...env,
			TERM: 'xterm-256color',
		};
		this.ptyProcess = pty.spawn(binPath, args, {
			name: 'xterm-256color',
			cols,
			rows,
			cwd,
			env: ptyEnv as Record<string, string>,
		});
		this.onDataDisposable = this.ptyProcess.onData((data) => this.handleData(data));
		this.onExitDisposable = this.ptyProcess.onExit(({ exitCode }) => this.handleExit(exitCode));

		// Hard ceiling. If the input editor never shows, fail loudly via
		// 'ready-timeout' so the runner finalizes with a distinguishable error
		// instead of hanging silently.
		this.readyTimeoutTimer = this.clock.setTimeout(() => {
			if (this.readyEmitted || this.exited) return;
			this.clearReadyTimers();
			this.emit('ready-timeout');
		}, this.options.readyTimeoutMs ?? READY_TIMEOUT_MS);
	}

	// Accept the one-time "Bypass Permissions mode" gate by moving the selection
	// to "2. Yes, I accept" and confirming, instead of an Enter that would accept
	// its "1. No, exit" default and quit claude. One-shot (bypassHandled), and only
	// for the gate itself on the live screen: it is a startup screen, and its wording
	// in a reply or in another dialog must never move or confirm anything. Clears the
	// rolling buffer afterward, like confirmHeldDialog().
	private handleBypassPrompt(): void {
		if (this.exited || this.bypassHandled || this.readyEmitted) return;
		if (!BYPASS_PROMPT_REGEX.test(this.rollingBuffer)) return;
		const screen = this.readScreen();
		if (!BYPASS_REFUSE_ROW_REGEX.test(screen) || !BYPASS_ACCEPT_ROW_REGEX.test(screen)) return;
		if (editorIsAcceptingInput(screen)) return;
		this.bypassHandled = true;
		try {
			this.ptyProcess?.write(ARROW_DOWN);
			// Split the confirming Enter from the Down keystroke for the same
			// reason send() splits text from its Enter (SEND_ENTER_DELAY_MS): a
			// combined write can land before the TUI registers the selection move.
			setTimeout(() => {
				if (this.exited || !BYPASS_ACCEPT_ROW_REGEX.test(this.readScreen())) return;
				try {
					this.ptyProcess?.write('\r');
				} catch {
					// PTY tearing down; ready-timeout / exit will surface it.
				}
			}, SEND_ENTER_DELAY_MS);
		} catch {
			// PTY may already be tearing down; ready timeout will surface it.
			return;
		}
		this.rollingBuffer = '';
		this.emit('bypass-accepted');
	}

	/**
	 * Press Enter in the input editor. EVERY Enter this driver sends goes through
	 * here, except the ones that answer a dialog on purpose: confirmHeldDialog() for
	 * a rule's own dialog, handleBypassPrompt(), and the permission prompts, whose
	 * keys each check the screen first. `keys` ends in the Enter (see
	 * submitKeystrokes). It is refused unless the live
	 * screen shows the editor owning the keyboard, because an Enter on a dialog
	 * confirms whatever that dialog has highlighted. Returns who owned the keyboard:
	 * anything but `editor` means nothing was written (`gone`: the PTY took no write).
	 */
	private pressEnter(keys = '\r'): KeyboardOwner | 'gone' {
		const owner = this.keyboardOwner();
		if (owner !== 'editor') return owner;
		try {
			this.ptyProcess?.write(keys);
		} catch {
			// PTY may be tearing down; the exit/quit path will surface it.
			return 'gone';
		}
		return owner;
	}

	/** Who a key press goes to right now. A dialog a rule is answering counts as a dialog. */
	private keyboardOwner(): KeyboardOwner {
		return this.ruleOwnsKeyboard() ? 'dialog' : readKeyboardOwner(this.readScreen());
	}

	/** A dialog that no rule is answering owns the keyboard. */
	private unknownDialogOwnsKeyboard(): boolean {
		return !this.ruleOwnsKeyboard() && this.keyboardOwner() === 'dialog';
	}

	/** claude's login dialog owns the keyboard: no wait clears it, and no turn can start. */
	private loginDialogOwnsKeyboard(): boolean {
		return this.unknownDialogOwnsKeyboard() && showsLoginDialog(this.readScreen());
	}

	// A dialog no rule answers: stop, leave it untouched, and name it. `option` is
	// its highlighted option when that one quits or refuses (selectedRefusalOption).
	// claude's login dialog is reported as the ended login it is.
	private blockOnDialog(option: string | null): void {
		if (this.dialogBlocked || this.exited || this.shuttingDown) return;
		this.dialogBlocked = true;
		this.clearReadyTimers();
		this.cancelSubmitRetries();
		if (this.loginDialogOwnsKeyboard()) this.emit('login-expired');
		else this.emit('startup-dialog-blocked', option);
	}

	private isSelectingTrust(): boolean {
		return this.trustSelection !== null && !this.trustSelection.confirmed;
	}

	private beginTrustSelection(dialog: HeldDialog): void {
		this.trustSelection = {
			dialog,
			downs: 0,
			awaitingRepaint: false,
			keyFromRow: null,
			repaintTimer: null,
			confirmTimer: null,
			confirmed: false,
		};
		this.advanceTrustSelection();
	}

	// A held dialog may be on screen: the workspace-trust or add-dir dialog
	// (answered "Yes" for whatever directory it names, since Maestro always
	// answers a directory-trust question "Yes") or the account-switch dialog
	// (answered "Copy to <email> and continue"). Until the screen shows the whole
	// dialog, wait: heldDialog holds off `ready` meanwhile.
	// The add-dir dialog comes once per directory, so this runs again for each:
	// confirming clears the rolling buffer, and the next dialog is found by its
	// heading if claude paints it afresh, else by its options on the grid.
	//
	// Only a dialog that is the last thing on a screen held still for
	// ADD_DIR_SETTLE_MS is answered (see dialog-shape.ts). Its wording elsewhere,
	// such as a resumed conversation about the dialog, releases the hold.
	//
	// The heading cue misses a dialog claude repaints over the one just answered
	// (see waitingDialogOnScreen), so once a dialog has been answered, a chunk
	// that paints a selector before `ready` is read off the grid as well. After
	// `ready` the editor's own `❯` is on nearly every chunk, so that would read
	// the grid per keystroke. `knownScreen` is a grid the caller already read.
	private answerHeldDialogs(knownScreen?: string): void {
		let screen = knownScreen;
		let candidates = this.heldDialogRules
			.filter((held) => held.rule.id === this.heldDialog || held.prompt.test(this.rollingBuffer))
			.map((held) => held.rule.id);
		if (
			candidates.length === 0 &&
			(screen !== undefined ||
				(!this.readyEmitted &&
					this.dialogAnswered &&
					SELECTOR_GLYPH_REGEX.test(this.rollingBuffer)))
		) {
			screen ??= this.readScreen();
			const waiting = this.waitingDialogOnScreen(screen);
			if (waiting !== null) candidates = [waiting];
		}
		if (candidates.length === 0) return;
		screen ??= this.readScreen();
		// After `ready` a dialog replaces the input editor box. While the box is
		// drawn, a heading on screen is text: the conversation's, or the prompt
		// being typed, which can quote a dialog's wording on a row of its own.
		const editorShown = this.readyEmitted && editorIsAcceptingInput(screen);
		const found = editorShown
			? undefined
			: candidates
					.map((kind) => ({ kind, read: this.readHeldDialog(kind, screen) }))
					.find(({ read }) => read !== 'none');
		if (!found) {
			this.releaseHeldDialog();
			return;
		}
		const { kind, read } = found;
		if (this.readyEmitted && this.heldDialog === null && !this.isSelectingTrust()) {
			// After `ready` only a whole dialog counts. A heading with no options
			// under it is also what a long prompt quoting the heading looks like once
			// the editor's top has scrolled away, and treating that as a dialog would
			// retype the prompt into itself.
			if (read === 'painting') return;
			// The dialog has taken the keyboard from the input editor, and whatever
			// send() typed since it appeared went nowhere.
			this.dialogInterruptions += 1;
			process.stderr.write(
				`maestro-p: the "${kind}" dialog took the keyboard from the input editor before the turn started; answering it.\n`
			);
		}
		this.heldDialog = kind;
		this.clearHeldDialogSettleTimer();
		if (read === 'painting') return;
		this.heldDialogSettleTimer = setTimeout(() => {
			this.heldDialogSettleTimer = null;
			if (this.exited || this.turnStarted || this.dialogBlocked || this.isSelectingTrust()) return;
			const settled = this.readHeldDialog(kind, this.readScreen());
			if (settled === 'none') {
				this.releaseHeldDialog();
				return;
			}
			if (settled === 'painting') return;
			this.beginTrustSelection(kind);
		}, ADD_DIR_SETTLE_MS);
	}

	// The held dialog's wording on screen is not a dialog after all. The hold may
	// have kept back a `ready` whose prompt is already drawn, and no further output
	// may come to re-check it.
	private releaseHeldDialog(): void {
		this.clearHeldDialogSettleTimer();
		if (!this.heldDialog) return;
		this.heldDialog = null;
		this.maybeEmitReady();
	}

	// A selection is begun only on a settled dialog, but the screen can still
	// prove it wrong afterward: a resumed conversation whose later chunks draw the
	// input editor under the quote. Each chunk re-arms one check on the settled
	// screen, and a selection is dropped only on positive proof: the dialog is
	// gone AND the input editor is drawn. Then it never holds `ready` for the rest
	// of the run. A repaint this cannot read is not proof, since dropping a
	// real dialog's selection would let `ready` type the prompt into it; that
	// dialog keeps its selection and fails through 'ready-timeout' instead.
	private recheckTrustSelection(): void {
		const selection = this.trustSelection;
		if (!selection || selection.confirmed || this.turnStarted) return;
		this.clearHeldDialogSettleTimer();
		this.heldDialogSettleTimer = setTimeout(() => {
			this.heldDialogSettleTimer = null;
			if (this.exited || this.turnStarted || this.trustSelection !== selection) return;
			if (selection.confirmed) return;
			const screen = this.readScreen();
			if (this.readHeldDialog(selection.dialog, screen) !== 'none') return;
			if (!editorIsAcceptingInput(screen)) return;
			this.clearTrustSelectionTimers();
			this.trustSelection = null;
			this.heldDialog = null;
			this.maybeEmitReady();
		}, ADD_DIR_SETTLE_MS);
	}

	private clearHeldDialogSettleTimer(): void {
		if (this.heldDialogSettleTimer) {
			clearTimeout(this.heldDialogSettleTimer);
			this.heldDialogSettleTimer = null;
		}
	}

	// Feed dialog output to the selection. A pending Down has been read once the
	// selector sits on another row. Not on any chunk that draws a `❯`: claude
	// repaints the dialog unchanged while a key still waits in its input, and a
	// Down sent on that stale paint moves the selector twice.
	private observeTrustSelection(): void {
		const selection = this.trustSelection;
		if (!selection || selection.confirmed) return;
		if (selection.awaitingRepaint && this.selectorMovedSinceKey(selection)) {
			selection.awaitingRepaint = false;
			if (selection.repaintTimer) clearTimeout(selection.repaintTimer);
			selection.repaintTimer = null;
		}
		this.advanceTrustSelection();
	}

	private selectorRow(selection: TrustSelection): number | null {
		const held = this.heldDialogRule(selection.dialog);
		if (!held) return null;
		return readDialogSelectorRow(this.readScreen(), held.rule.shape);
	}

	private selectorMovedSinceKey(selection: TrustSelection): boolean {
		const row = this.selectorRow(selection);
		return row !== null && row !== selection.keyFromRow;
	}

	// Where the selector of the dialog being answered sits, read off the live
	// screen: claude repaints its options in place, so the grid is the truth.
	private currentSelection(selection: TrustSelection): 'target' | 'other' | null {
		const held = this.heldDialogRule(selection.dialog);
		if (!held) return null;
		return readDialogSelection(this.readScreen(), held.rule.shape);
	}

	// Answer the dialog by its rule. `select-dialog`: move the selector to the
	// target and confirm it once it has held; never write Enter while the latest
	// paint shows another option. `dismiss-dialog`: press Esc.
	private advanceTrustSelection(): void {
		const selection = this.trustSelection;
		if (!selection || selection.confirmed || selection.awaitingRepaint || this.exited) return;
		if (this.heldDialogRule(selection.dialog)?.rule.kind === 'dismiss-dialog') {
			this.confirmHeldDialog(selection, ESCAPE);
			return;
		}
		const selected = this.currentSelection(selection);
		if (selected === 'other') {
			if (selection.confirmTimer) clearTimeout(selection.confirmTimer);
			selection.confirmTimer = null;
			if (selection.downs >= TRUST_MAX_DOWNS) return;
			const held = this.heldDialogRule(selection.dialog);
			const key =
				held && readDialogTargetDirection(this.readScreen(), held.rule.shape) === 'up'
					? ARROW_UP
					: ARROW_DOWN;
			const fromRow = this.selectorRow(selection);
			try {
				this.ptyProcess?.write(key);
			} catch {
				return; // PTY tearing down; exit / ready-timeout will surface it.
			}
			selection.downs += 1;
			selection.keyFromRow = fromRow;
			selection.awaitingRepaint = true;
			selection.repaintTimer = setTimeout(() => {
				selection.repaintTimer = null;
				selection.awaitingRepaint = false;
				this.advanceTrustSelection();
			}, TRUST_REPAINT_WAIT_MS);
		} else if (selected === 'target') {
			// Re-armed on every chunk, so the Enter waits out a quiet window and a
			// re-render that snaps back to another option cancels it above.
			if (selection.confirmTimer) clearTimeout(selection.confirmTimer);
			selection.confirmTimer = setTimeout(() => {
				selection.confirmTimer = null;
				if (this.exited || selection.confirmed) return;
				if (this.currentSelection(selection) !== 'target') return;
				this.confirmHeldDialog(selection, '\r');
			}, TRUST_CONFIRM_QUIET_MS);
		}
	}

	// Write the answering key and mark the dialog answered.
	private confirmHeldDialog(selection: TrustSelection, key: string): void {
		try {
			this.ptyProcess?.write(key);
		} catch {
			return;
		}
		selection.confirmed = true;
		this.dialogAnswered = true;
		// The dialog's own `❯` must not satisfy READY_REGEX afterward, and its
		// heading must not read as the next held dialog.
		this.rollingBuffer = '';
		this.heldDialog = null;
		const rule = this.heldDialogRule(selection.dialog)?.rule;
		const legacy = rule ? BUILT_IN_ANSWER_EVENTS[rule.replaces ?? rule.id] : undefined;
		if (legacy) this.emit(legacy);
		this.emit('dialog-answered', selection.dialog);
	}

	private clearTrustSelectionTimers(): void {
		const selection = this.trustSelection;
		if (!selection) return;
		if (selection.repaintTimer) clearTimeout(selection.repaintTimer);
		if (selection.confirmTimer) clearTimeout(selection.confirmTimer);
		selection.repaintTimer = null;
		selection.confirmTimer = null;
	}

	private clearReadyTimers(): void {
		if (this.readyTimeoutTimer) {
			this.readyTimeoutTimer.clear();
			this.readyTimeoutTimer = null;
		}
		this.clearHeldDialogSettleTimer();
		this.clearReadyCheckTimer();
	}

	private clearReadyCheckTimer(): void {
		if (this.readyCheckTimer) {
			clearTimeout(this.readyCheckTimer);
			this.readyCheckTimer = null;
		}
	}

	// Wake everything waiting on evidence that claude read what we typed.
	private notifyPaint(): void {
		if (this.paintWaiters.length === 0) return;
		const waiters = this.paintWaiters;
		this.paintWaiters = [];
		for (const resolve of waiters) resolve();
	}

	// Resolves on the next PTY output chunk, or after `timeoutMs`, or at once if
	// the PTY is already gone. claude repaints its input editor as it consumes
	// typed input, so a paint after a write is our only proof the bytes left the
	// PTY input queue - which is what send() paces on. The timeout is what keeps
	// a screen that goes silent from stalling the prompt forever. Resolves true
	// for a paint (or an exit), false when the timeout ran out first.
	private waitForPaint(timeoutMs: number): Promise<boolean> {
		if (this.exited) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const done = (painted: boolean): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				// A waiter that timed out would otherwise sit in the list until
				// the next paint drains it. notifyPaint() has already swapped the
				// array out by the time it calls us, so this only ever fires on
				// the timeout path.
				const at = this.paintWaiters.indexOf(onPaint);
				if (at >= 0) this.paintWaiters.splice(at, 1);
				resolve(painted);
			};
			const onPaint = (): void => done(true);
			const timer = setTimeout(() => done(false), timeoutMs);
			this.paintWaiters.push(onPaint);
		});
	}

	// Resolves once the screen has been quiet for PROMPT_SETTLE_QUIET_MS, once
	// PROMPT_SETTLE_MAX_MS has passed, or once the PTY exits.
	private async waitForQuietScreen(): Promise<void> {
		const deadline = Date.now() + PROMPT_SETTLE_MAX_MS;
		for (;;) {
			const now = Date.now();
			const quietFor = now - this.lastDataAt;
			if (this.exited || quietFor >= PROMPT_SETTLE_QUIET_MS || now >= deadline) return;
			await new Promise<void>((resolve) =>
				setTimeout(resolve, Math.min(PROMPT_SETTLE_QUIET_MS - quietFor, deadline - now))
			);
		}
	}

	// Resolves once the whole prompt body has been typed and the Enter taps are
	// scheduled. Callers must await it before pressing Enter themselves, or a
	// tap could submit a half-typed prompt.
	async send(text: string): Promise<void> {
		const ptyProcess = this.ptyProcess;
		if (!ptyProcess) {
			throw new Error('TuiDriver.send() called before start()');
		}
		if (this.exited) return;
		// See PROMPT_SETTLE_QUIET_MS: input typed while claude is still mounting
		// its UI right after `ready` gets discarded.
		await this.waitForQuietScreen();
		if (this.exited) return;
		this.inputTyped = true;
		// Writes are split, never one chunk. See PROMPT_CHUNK_MAX_BYTES for why
		// the body is typed in paced pieces. See SEND_ENTER_DELAY_MS for why the
		// Enter cannot ride in the same write as the text body. See
		// SUBMIT_ENTER_RETRIES for why a single Enter is not enough on a cold
		// TUI: the first tap may land before claude's editor can accept a
		// submit, so we re-tap a few times spaced out until the turn starts.
		// Extra taps on an already-submitted (empty) input are no-ops.
		// See PROMPT_TAB_SPACES: a raw `\t` would be read as the Tab key.
		const typed = expandPromptTabs(text);
		const chunks = chunkPromptForPty(typed);
		// See PROMPT_DIALOG_CLEAR_MAX_MS: a dialog that takes the keyboard mid-type
		// loses what was typed into it, so the prompt is typed again from the start
		// into an emptied composer once the dialog is answered.
		let interruptionsBeforeTyping = this.dialogInterruptions;
		for (let retypes = 0; ; retypes += 1) {
			if (!(await this.waitForDialogToClear()) || this.exited) return;
			interruptionsBeforeTyping = this.dialogInterruptions;
			const interrupted = await this.typeChunks(chunks);
			if (this.exited) return;
			if (!interrupted || retypes >= PROMPT_MAX_RETYPES) break;
			// Ctrl+U sent before the editor is back would land in the dialog and
			// leave the partial prompt in place, and one sent while claude is still
			// mounting the editor can be discarded (see PROMPT_SETTLE_QUIET_MS).
			if (!(await this.waitForDialogToClear())) return;
			await this.waitForQuietScreen();
			if (this.exited) return;
			if (!(await this.clearComposer(typed, chunks))) {
				process.stderr.write(
					'maestro-p: a dialog took the keyboard mid-prompt and the composer would not clear; not typing the prompt again.\n'
				);
				break;
			}
			process.stderr.write('maestro-p: typing the prompt again after the dialog.\n');
		}
		const slashCommand = typed.trimStart().startsWith('/');
		this.submitKeys = submitKeystrokes(typed);
		const sendEnter = (tap: number) => {
			if (this.exited) return;
			if (tap > 0 && slashCommand && !this.slashRetryIsSafe(typed)) return;
			// A dialog that took the keyboard after the last pass began may hold part of
			// the prompt, so the composer is not submitted here; resubmit() presses Enter
			// later, once the dialog is gone.
			if (this.dialogInterruptions !== interruptionsBeforeTyping) return;
			if (this.pressEnter(this.submitKeys) === 'editor') return;
			// Refused. A later tap may find the editor back, except from the login dialog
			// this prompt's own Enter opened; on the last one any dialog nobody answers
			// ends the run. A screen that is neither keeps the run going:
			// resubmit() tries again, and the first-byte timeout reports it.
			const lastTap = tap === SUBMIT_ENTER_RETRIES;
			const blocked = lastTap ? this.unknownDialogOwnsKeyboard() : this.loginDialogOwnsKeyboard();
			if (blocked) this.blockOnDialog(null);
		};
		if (!this.turnStarted) this.afterPromptScreen = '';
		let firstEnterAt = SEND_ENTER_DELAY_MS;
		if (opensEmojiPicker(typed)) {
			// See PICKER_ESCAPE_SETTLE_MS. On a dialog the Escape would cancel it.
			this.submitTapTimers.push(
				setTimeout(() => {
					if (this.exited || this.keyboardOwner() !== 'editor') return;
					this.writeKey(ESCAPE);
				}, PICKER_ESCAPE_SETTLE_MS)
			);
			firstEnterAt = PICKER_ESCAPE_SETTLE_MS + PICKER_ESCAPE_GAP_MS;
		}
		for (let tap = 0; tap <= SUBMIT_ENTER_RETRIES; tap += 1) {
			this.submitTapTimers.push(
				setTimeout(() => sendEnter(tap), firstEnterAt + tap * SUBMIT_ENTER_RETRY_INTERVAL_MS)
			);
		}
	}

	// See SLASH_RETRY_QUIET_MS.
	private slashRetryIsSafe(typed: string): boolean {
		if (!this.options.captureScreen) return false;
		if (Date.now() - this.lastDataAt < SLASH_RETRY_QUIET_MS) return false;
		const screen = this.readScreen();
		return editorShowsTypedText(screen, typed) && !PANEL_SCREEN.test(screen);
	}

	/**
	 * Write `chunks` with drain-aware pacing. Resolves true when a dialog, known
	 * to a rule or not, took the keyboard while they were written (see
	 * PROMPT_DIALOG_CLEAR_MAX_MS), in which case the rest are not written.
	 */
	private async typeChunks(chunks: readonly string[]): Promise<boolean> {
		const ptyProcess = this.ptyProcess;
		if (!ptyProcess || this.exited) return false;
		const interruptionsAtStart = this.dialogInterruptions;
		const interrupted = (): boolean => {
			if (this.dialogInterruptions !== interruptionsAtStart || this.ruleOwnsKeyboard()) return true;
			if (!this.unknownDialogOwnsKeyboard()) return false;
			this.dialogInterruptions += 1;
			return true;
		};
		// Chunks written since claude last painted, i.e. possibly still unread.
		let undrained = 0;
		let stallWaitSpent = false;
		for (let i = 0; i < chunks.length; i += 1) {
			ptyProcess.write(chunks[i]);
			if (i === chunks.length - 1) break;
			undrained += 1;
			// Drain-aware pacing: hold the next chunk until claude paints (proof
			// it read this one), then honour the floor. See
			// PROMPT_CHUNK_DRAIN_TIMEOUT_MS. Ordering matters - the paint wait is
			// armed AFTER the write, so a paint still in flight from before the
			// write cannot be mistaken for this chunk's drain signal for more than
			// one chunk, and the size budget covers that one.
			// With PROMPT_MAX_UNDRAINED_CHUNKS unread, one more would let claude
			// read a paste-sized batch, so the wait becomes the long one.
			const holdForStall = undrained >= PROMPT_MAX_UNDRAINED_CHUNKS && !stallWaitSpent;
			const painted = await this.waitForPaint(
				holdForStall ? PROMPT_STALL_DRAIN_TIMEOUT_MS : PROMPT_CHUNK_DRAIN_TIMEOUT_MS
			);
			if (this.exited) return false;
			// A dialog's own paint is what ends the wait, so this is checked before
			// another chunk goes into it.
			if (interrupted()) return true;
			if (painted) undrained = 0;
			else if (holdForStall) stallWaitSpent = true;
			await new Promise<void>((resolve) => setTimeout(resolve, PROMPT_CHUNK_INTERVAL_MS));
			if (this.exited) return false;
		}
		return interrupted();
	}

	/** A rule's dialog is on screen or being answered, so keystrokes go to it, not the editor. */
	private ruleOwnsKeyboard(): boolean {
		return this.heldDialog !== null || this.isSelectingTrust();
	}

	// Resolves true once no dialog owns the keyboard, after
	// PROMPT_DIALOG_CLEAR_MAX_MS, or on exit. A rule answers its own dialog
	// meanwhile; one no rule answers within UNKNOWN_DIALOG_WAIT_MS ends the run, and
	// this resolves false. Once a dialog has taken the keyboard, the input editor box
	// must also be drawn again: answering a dialog does not close it, claude does, and
	// a key sent before then still goes to the dialog.
	private async waitForDialogToClear(): Promise<boolean> {
		const deadline = Date.now() + PROMPT_DIALOG_CLEAR_MAX_MS;
		let dialogSeen = this.dialogInterruptions > 0;
		let unknownSince: number | null = null;
		while (!this.exited) {
			const now = Date.now();
			const owner = this.keyboardOwner();
			if (owner === 'dialog') dialogSeen = true;
			else if (owner === 'editor' || !dialogSeen) return true;
			if (owner === 'dialog' && !this.ruleOwnsKeyboard()) unknownSince ??= now;
			else unknownSince = null;
			if (unknownSince !== null && now - unknownSince >= UNKNOWN_DIALOG_WAIT_MS) {
				this.blockOnDialog(null);
				return false;
			}
			if (now >= deadline) return true;
			await this.waitForPaint(Math.min(PROMPT_CHUNK_DRAIN_TIMEOUT_MS, deadline - now));
		}
		return true;
	}

	/**
	 * Claude has the prompt: the run-mode flow calls this on the turn's first
	 * transcript entry. The submit taps stop (see cancelSubmitRetries), and from
	 * here on no held dialog is answered: the screen carries the reply, which can
	 * quote a dialog's wording.
	 */
	noteTurnStarted(): void {
		this.turnStarted = true;
		this.clearHeldDialogSettleTimer();
		this.cancelSubmitRetries();
	}

	/**
	 * Cancel send()'s submit taps that have not fired yet. noteTurnStarted() calls
	 * this the moment the turn is proven to have started (its first transcript
	 * entry), and inject() calls it before typing.
	 *
	 * The taps are harmless only while the composer is empty, and steering is
	 * exactly what makes it not empty: the steer gate opens on the first transcript
	 * entry, which on a warm TUI lands about a second in, while the taps run out to
	 * ~3s. A stray tap landing between two of a steer's paced chunks submits the
	 * first half on its own and leaves the rest in the editor.
	 */
	cancelSubmitRetries(): void {
		for (const timer of this.submitTapTimers) clearTimeout(timer);
		this.submitTapTimers = [];
	}

	/**
	 * Type `text` into a turn that is ALREADY RUNNING and submit it, so claude can
	 * fold it into the loop in flight (chat steering). Resolves with whether the
	 * text was submitted, and why not when it was not.
	 *
	 * This is deliberately NOT `send()`, and the three differences are each a
	 * hazard that `send()`'s behaviour would turn into a bug here:
	 *
	 * 1. NO `waitForQuietScreen()`. It waits for PROMPT_SETTLE_QUIET_MS of silence,
	 *    and mid-response the screen is never quiet - so it would burn the whole
	 *    PROMPT_SETTLE_MAX_MS budget and then type anyway. The settle exists to
	 *    dodge claude discarding input while its UI mounts, which is a STARTUP
	 *    problem; a turn that is streaming has long since mounted.
	 *
	 * 2. Exactly ONE Enter, never SUBMIT_ENTER_RETRIES. Extra taps are harmless on
	 *    a cold start because they land on an empty input, and dangerous here
	 *    because a dialog may be on screen: one Enter on a live permission prompt
	 *    selected "1. Yes" and wrote the file. The retry burst exists to beat a
	 *    settling editor at startup, which cannot be the situation mid-turn.
	 *
	 * 3. The screen is CHECKED, twice. Before typing, the input editor must be
	 *    drawn (`editorIsAcceptingInput`); after typing, on one fresh read, the
	 *    editor must STILL be drawn and the text must be visible inside it
	 *    (`editorShowsTypedText`) before any Enter is sent. Typing alone is inert -
	 *    measured: a live permission dialog fed "option 2 or 3 would be wrong, use
	 *    1" did not move its selector and wrote nothing - so typing first and
	 *    deciding afterwards is safe, and it catches a dialog that appeared in the
	 *    gap between the gate and the keystrokes.
	 *
	 * The paced chunking IS kept. It is not about startup: a macOS PTY holds 1,022
	 * unread input bytes and claude discards what is queued at a flush, so a
	 * multi-KB write loses whole queues whenever it happens. See
	 * PROMPT_CHUNK_MAX_BYTES.
	 *
	 * Injections are SERIALIZED. Two steers arriving together (two quick Steer
	 * clicks) were otherwise typed into the same editor before either Enter, and
	 * claude received one merged message - measured live, and longer texts are
	 * typed in paced chunks, so they could interleave mid-sentence. Each one waits
	 * for the previous to submit and the composer to repaint empty.
	 */
	inject(text: string): Promise<InjectOutcome> {
		this.injectionsInFlight += 1;
		const run = this.injectQueue.then(() => this.injectNow(text));
		this.injectQueue = run
			.then(
				async (outcome) => {
					if (!outcome.submitted || this.exited || this.shuttingDown) return;
					await this.waitForPaint(PROMPT_CHUNK_DRAIN_TIMEOUT_MS);
					await new Promise<void>((resolve) => setTimeout(resolve, INJECT_ECHO_SETTLE_MS));
				},
				() => undefined
			)
			.then(() => {
				this.injectionsInFlight -= 1;
			});
		return run;
	}

	/**
	 * The run is ending. From here no injection starts, and one in flight stops at
	 * its next checkpoint without pressing Enter. quit() calls this itself; the
	 * run-mode flow calls it earlier, the moment it decides to finalize, so a steer
	 * cannot be typed into a turn whose result is already being written.
	 */
	beginShutdown(): void {
		this.shuttingDown = true;
	}

	/** Resolves once every queued or in-flight injection has finished. */
	injectionsSettled(): Promise<void> {
		return this.injectQueue;
	}

	private async injectNow(text: string): Promise<InjectOutcome> {
		if (!this.ptyProcess) {
			throw new Error('TuiDriver.inject() called before start()');
		}
		if (this.exited) return { submitted: false, refusal: 'tui-exited' };
		if (this.shuttingDown) return this.shutdownRefusal();

		// An earlier steer that was refused after typing leaves its text in the
		// editor. Typing behind it would submit both as one message, so clear it
		// first, and refuse rather than guess if the screen says it is still there.
		if (this.unsubmittedInjection !== null && !(await this.clearUnsubmittedInjection())) {
			return {
				submitted: false,
				refusal: 'editor-unavailable',
				detail: 'text from an earlier steer is still in the editor and could not be cleared',
			};
		}

		const gate = this.readScreen();
		if (!editorIsAcceptingInput(gate)) return this.editorRefusal(gate);

		// Callers hold these back (see readsAsTuiCommand); this is the last check
		// before the keyboard, for a caller that did not. `exit` alone quits the TUI
		// and the turn with it. Judged on the text as sent: typing escapes a leading
		// `!`, which would hide it here.
		if (readsAsTuiCommand(text)) {
			return {
				submitted: false,
				refusal: 'editor-unavailable',
				detail: "the message would run as a command in claude's TUI, so it was not typed",
			};
		}
		const typed = normalizeInjectedText(text);
		if (typed.replace(/\s+/g, '').length === 0) {
			// Nothing printable survived normalization (a steer of only control
			// characters or whitespace). Pressing Enter on it would report a delivery
			// of nothing, and the empty text would then match any transcript row.
			return {
				submitted: false,
				refusal: 'echo-missing',
				detail: 'the message has no printable text once control characters are removed',
			};
		}

		// The turn is running (that is what made it steerable), so a submit tap
		// send() still has pending can only land in the middle of this steer.
		this.cancelSubmitRetries();

		const chunks = chunkPromptForPty(typed);
		for (let i = 0; i < chunks.length; i += 1) {
			try {
				this.ptyProcess.write(chunks[i]);
			} catch {
				return { submitted: false, refusal: 'tui-exited' };
			}
			this.unsubmittedInjection = typed;
			if (i === chunks.length - 1) break;
			await this.waitForPaint(PROMPT_CHUNK_DRAIN_TIMEOUT_MS);
			if (this.exited) return { submitted: false, refusal: 'tui-exited' };
			await new Promise<void>((resolve) => setTimeout(resolve, PROMPT_CHUNK_INTERVAL_MS));
			if (this.exited) return { submitted: false, refusal: 'tui-exited' };
			if (this.shuttingDown) return this.shutdownRefusal();
			// A dialog that opened mid-type gets no more of the text either.
			if (this.keyboardOwner() === 'dialog') return this.editorRefusal(this.readScreen());
		}

		// Let the composer repaint before reading it back. A turn in flight paints
		// constantly, so waitForPaint alone can return on the SPINNER rather than on
		// our keystrokes; the fixed settle after it is what makes the echo check
		// about the text we typed.
		await this.waitForPaint(PROMPT_CHUNK_DRAIN_TIMEOUT_MS);
		await new Promise<void>((resolve) => setTimeout(resolve, INJECT_ECHO_SETTLE_MS));
		if (this.exited) return { submitted: false, refusal: 'tui-exited' };
		if (this.shuttingDown) return this.shutdownRefusal();

		// The pre-Enter check, on ONE fresh read: the editor must STILL own the
		// keyboard, and our text must be visible INSIDE it. Both, because typing
		// takes time and the screen can change under it: a permission dialog that
		// opened mid-type replaces the editor box, and the Enter below would then
		// select its highlighted "1. Yes". The echo half is scoped to the editor
		// rows for the same reason - a short steer is usually somewhere in the
		// transcript already, which a whole-screen search would take as proof.
		//
		// Deliberately no cleanup keystroke on refusal. Ctrl+U / Escape would be a
		// guess at this point, and Escape mid-turn INTERRUPTS the turn - the one
		// outcome worse than a stray draft. The caller still owns the message.
		const beforeEnter = this.readScreen();
		if (!editorIsAcceptingInput(beforeEnter)) return this.editorRefusal(beforeEnter);
		if (!editorShowsTypedText(beforeEnter, typed)) {
			return {
				submitted: false,
				refusal: 'echo-missing',
				detail: 'the text never appeared in the editor, so it was not submitted',
			};
		}

		// A steer ending in a `:` word opens the emoji picker, and the Enter would
		// choose an emoji instead of submitting, losing the steer (see
		// EMOJI_PICKER_TAIL). Escape closes the picker without interrupting the turn
		// (claude 2.1.353), but with no picker open it interrupts, so it is sent only
		// when the picker is on screen. See PICKER_ESCAPE_GAP_MS for the wait.
		if (opensEmojiPicker(typed) && screenShowsEmojiPicker(beforeEnter)) {
			this.writeKey(ESCAPE);
			await new Promise<void>((resolve) => setTimeout(resolve, PICKER_ESCAPE_GAP_MS));
			if (this.exited) return { submitted: false, refusal: 'tui-exited' };
			if (this.shuttingDown) return this.shutdownRefusal();
			const afterEscape = this.readScreen();
			if (!editorIsAcceptingInput(afterEscape)) return this.editorRefusal(afterEscape);
		}

		const pressed = this.pressEnter(submitKeystrokes(typed));
		if (pressed === 'gone') return { submitted: false, refusal: 'tui-exited' };
		if (pressed !== 'editor') return this.editorRefusal(beforeEnter);
		this.unsubmittedInjection = null;
		return { submitted: true, typed };
	}

	private editorRefusal(screen: string): InjectOutcome {
		const dialog = describeBlockingDialog(screen);
		return dialog
			? { submitted: false, refusal: 'blocking-dialog', detail: dialog }
			: {
					submitted: false,
					refusal: 'editor-unavailable',
					detail: 'the input editor is not on screen',
				};
	}

	private shutdownRefusal(): InjectOutcome {
		return {
			submitted: false,
			refusal: 'not-running',
			detail: 'the turn is ending, so the message was not submitted',
		};
	}

	/** The screen as a terminal shows it right now. See `screen`. */
	private readScreen(): string {
		return this.screen.text();
	}

	// Re-press Enter only (never re-type the prompt body). send()'s burst of
	// taps all land within the first ~3s; if claude's editor was still settling
	// MCP/plugin init then (morning cue contention can push that to 10-40s),
	// the parked prompt is never submitted and no turn ever starts. The run-mode
	// flow drives this on an interval until the first transcript byte lands,
	// spreading submit attempts across the whole first-byte budget. Pressing
	// Enter on an already-submitted (empty) input is a no-op, so a resubmit that
	// races a successful turn is harmless. Re-typing the text is deliberately
	// NOT done here: it would risk a double prompt if the original DID submit.
	resubmit(): void {
		if (!this.ptyProcess || this.exited) return;
		if (this.pressEnter(this.submitKeys) === 'editor') return;
		if (this.unknownDialogOwnsKeyboard()) this.blockOnDialog(null);
	}

	// Last `maxBytes` of the ANSI-stripped rolling screen buffer. Used by the
	// run-mode flow to dump what was on screen at a first_byte_timeout or an
	// idle timeout (an MCP-connecting banner, a permission prompt, a modal, or
	// un-submitted prompt text) so the failure is diagnosable from stderr alone.
	getScreenTail(maxBytes = 2048): string {
		return this.rollingBuffer.slice(-maxBytes);
	}

	/**
	 * The last screen as a person reads it, for a failure report that leaves the
	 * process: its final rows, blank runs collapsed. Read off the grid, so a
	 * dialog reads as it was drawn. A claude that quit leaves the alternate screen;
	 * what it printed on the way out is the reading, or its last panel when it
	 * printed nothing.
	 */
	getFailureScreen(): string {
		const rows: string[] = [];
		for (const row of (this.readScreen() || this.screen.panelText()).split('\n')) {
			const trimmed = row.trimEnd();
			if (trimmed === '' && (rows.length === 0 || rows[rows.length - 1] === '')) continue;
			rows.push(trimmed);
		}
		while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
		return rows.slice(-FAILURE_SCREEN_MAX_ROWS).join('\n');
	}

	// The screen as it reads now, for the idle watchdog's token-counter sample (see
	// stream-progress.ts). The grid, because claude repaints its spinner
	// differentially and the stripped bytes of a later frame can hold only the
	// digits that changed.
	getLiveScreen(): string {
		return this.readScreen();
	}

	// Full raw PTY stream captured since start(). Empty unless options.captureScreen
	// was set. statusMode parses the /usage panel from this so cursor-addressed
	// (newline-free) panels are not lost to the `\n`-delimited 'line' stream.
	//
	// Deliberately an ACCUMULATOR with no reset, and statusMode's /usage retry
	// depends on that. A re-sent /usage appends a second panel rather than
	// replacing the first, and parseUsage anchors on the LAST opening section
	// header (see sliceToFinalPanel), so the newest panel is what gets read.
	// Clearing between attempts would look tidier and would break the case where
	// claude repaints differentially - only the changed cells arrive, carrying no
	// fresh section header, so a cleared buffer holds anchorless fragments that
	// parse to null. Keep the history; let the parser pick the end.
	getScreenCapture(): string {
		return this.screenCapture;
	}

	// `discardTypedInput`: the caller knows the typed prompt was never submitted.
	// `/quit` would append to it in the editor and the Enter would send
	// "<prompt>/quit" to the model, so the TUI is terminated instead.
	async quit(options: { discardTypedInput?: boolean } = {}): Promise<void> {
		if (!this.ptyProcess || this.exited) return;
		// Before `ready` no input editor was seen, so what is on screen is a boot or
		// a dialog, known or not, and the Enter in `/quit\r` would confirm the
		// dialog's default. Measured on claude 2.1.358: its "Resume from summary"
		// dialog took that Enter and compacted a 340k-token conversation. So nothing
		// more is typed, by this method or by the startup timers, and the TUI is
		// terminated at once.
		const neverReady = !this.readyEmitted;
		if (neverReady) {
			this.clearReadyTimers();
			this.clearTrustSelectionTimers();
			process.stderr.write(
				'maestro-p: not sending /quit - claude never reached its input prompt. Terminating the TUI instead.\n'
			);
		}
		// An injection still typing must stop BEFORE `/quit` is typed, or the two
		// share one composer and claude receives "<half a steer>/quit" as a message.
		// beginShutdown() makes it bail at its next checkpoint, so the wait is short;
		// it is capped anyway, because a quit that never happens is worse.
		this.beginShutdown();
		if (this.injectionsInFlight > 0) {
			await this.waitForInjectionsToSettle(QUIT_GRACE_MS);
			if (this.exited) return;
		}
		// `/quit\r` is only safe when the input editor owns the keyboard. With a
		// permission dialog on screen the text is inert but the Enter CONFIRMS the
		// highlighted option, which is "1. Yes" - so the way out of a turn grants the
		// action the user never approved.
		//
		// Measured: a run parked on "Do you want to create probe-steer-perm.txt?" hit
		// its idle timeout at 301s; the file's mtime and the tool_result row both land
		// at the timeout instant, five minutes after the Write was requested and with
		// nobody having answered. The timeout path is the WORST place for this,
		// because it is the likeliest to have a dialog up - maestro-p's own timeout
		// message already says "likely parked on a permission prompt".
		//
		// So `/quit` is typed only into an editor that is on screen, like every other
		// Enter (see pressEnter); otherwise the SIGTERM below ends the run. A screen
		// this cannot read costs a graceful `/quit`, while a dialog it fails to see
		// would approve a filesystem write, a command, or a push.
		let skipQuit =
			neverReady ||
			this.screenBlocksQuit() ||
			(options.discardTypedInput === true && this.inputTyped);
		if (!skipQuit && this.unsubmittedInjection !== null) {
			// An injection was cut off (by this shutdown, or refused before its Enter)
			// and its text is still in the composer, where `/quit` would be appended to
			// it and submitted as one message. Clear it first; if it will not clear,
			// terminate instead - the same trade as the dialog case. Clearing takes a
			// repaint, so the dialog check is made again on the screen after it.
			if (!(await this.clearUnsubmittedInjection())) {
				process.stderr.write(
					'maestro-p: not sending /quit - an unsent steer is still in the composer. Terminating the TUI instead.\n'
				);
				skipQuit = true;
			} else {
				skipQuit = this.exited || this.screenBlocksQuit();
			}
		}
		if (!skipQuit) {
			this.pressEnter('/quit\r');
		}
		await new Promise<void>((resolve) => {
			if (this.exited) {
				resolve();
				return;
			}
			let settled = false;
			let timer: NodeJS.Timeout | undefined;
			const onExit = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve();
			};
			const giveUp = () => {
				if (settled) return;
				settled = true;
				this.off('exit', onExit);
				resolve();
			};
			const terminate = () => {
				if (settled) return;
				try {
					// killPty, not ptyProcess.kill('SIGTERM'): node-pty's Windows
					// backend throws for ANY signal, and it throws from a deferred
					// flushed on a socket event, so this catch would not contain it.
					if (this.ptyProcess) killPty(this.ptyProcess, 'SIGTERM');
				} catch {
					// PTY may already be gone; nothing to escalate against.
					giveUp();
					return;
				}
				if (this.exited) {
					onExit();
					return;
				}
				// Wait for the exit SIGTERM causes, so claude's last rows are on disk
				// before the caller reports and exits (see QUIT_TERM_GRACE_MS).
				timer = setTimeout(giveUp, QUIT_TERM_GRACE_MS);
			};
			this.once('exit', onExit);
			// With no `/quit` sent there is no exit to wait for.
			if (skipQuit) terminate();
			else timer = setTimeout(terminate, QUIT_GRACE_MS);
		});
	}

	/** True (and says why on stderr) when the input editor does not own the keyboard. */
	private screenBlocksQuit(): boolean {
		const owner = this.keyboardOwner();
		if (owner === 'editor') return false;
		const dialog =
			describeBlockingDialog(this.readScreen()) ?? (owner === 'dialog' ? 'a dialog' : null);
		const reason = dialog
			? `${dialog} is on screen and its Enter would accept it`
			: 'the input editor is not on screen';
		process.stderr.write(
			`maestro-p: not sending /quit - ${reason}. Terminating the TUI instead.\n`
		);
		return true;
	}

	private async waitForInjectionsToSettle(maxMs: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | null = null;
		await Promise.race([
			this.injectQueue,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, maxMs);
			}),
		]);
		if (timer) clearTimeout(timer);
	}

	/**
	 * Empty a composer an aborted injection left text in. Resolves true when the
	 * composer is (now) free of our text, false when it still shows it - in which
	 * case quit() must not type `/quit`.
	 */
	private async clearUnsubmittedInjection(): Promise<boolean> {
		const leftover = this.unsubmittedInjection;
		if (leftover === null) return true;
		if (!(await this.clearComposer(leftover))) return false;
		this.unsubmittedInjection = null;
		return true;
	}

	/**
	 * Empty a composer holding `text`, or any part of it. Resolves false when the
	 * screen still shows it afterward, or when a dialog took the keyboard meanwhile.
	 *
	 * Ctrl+U clears the current line; it is sent generously (twice per logical
	 * line, so a press that only joins a line onto the one above is covered) since
	 * a surplus press on an empty composer does nothing. Whether it worked is then
	 * READ OFF THE SCREEN rather than assumed. `pieces` are checked one by one: a
	 * composer holding only the middle of a prompt shows neither of its ends.
	 */
	private async clearComposer(text: string, pieces: readonly string[] = [text]): Promise<boolean> {
		const presses = text.split('\n').length * 2;
		try {
			if (await this.typeChunks(chunkPromptForPty(CLEAR_LINE_KEY.repeat(presses)))) return false;
		} catch {
			return false;
		}
		await this.waitForPaint(PROMPT_CHUNK_DRAIN_TIMEOUT_MS);
		await new Promise<void>((resolve) => setTimeout(resolve, INJECT_ECHO_SETTLE_MS));
		if (this.exited) return false;
		const screen = this.readScreen();
		return !pieces.some((piece) => editorShowsTypedText(screen, piece));
	}

	// SIGTERM lets claude shut down its MCP servers; SIGKILL is the hard stop.
	kill(signal: 'SIGKILL' | 'SIGTERM' = 'SIGKILL'): void {
		if (!this.ptyProcess || this.exited) return;
		try {
			killPty(this.ptyProcess, signal);
		} catch {
			// Already gone - nothing to do.
		}
	}

	// Between the typed prompt and the start of the turn, reports what a slash
	// command did instead of starting one: 'unknown-command' with claude's refusal
	// (see UNKNOWN_COMMAND_SCREEN), or 'panel-opened' when a panel took over (see
	// PANEL_SCREEN). Once each run; the caller decides, as only it knows
	// whether the prompt was a slash command.
	private watchAfterPrompt(stripped: string): void {
		if (this.afterPromptScreen === null) return;
		if (this.turnStarted) {
			this.afterPromptScreen = null;
			return;
		}
		this.afterPromptScreen = (this.afterPromptScreen + stripped).slice(-AFTER_PROMPT_SCREEN_CAP);
		const refusal = UNKNOWN_COMMAND_SCREEN.exec(this.afterPromptScreen);
		if (refusal) {
			this.afterPromptScreen = null;
			this.emit('unknown-command', refusal[0]);
			return;
		}
		const panel = PANEL_SCREEN.exec(this.afterPromptScreen);
		if (panel) {
			this.afterPromptScreen = null;
			this.emit('panel-opened');
		}
	}

	/**
	 * Close a panel a slash command opened (see 'panel-opened') without choosing
	 * anything: the submit retries are cancelled first, since an Enter would
	 * choose, then one Esc, which every such panel reads as cancel. Only one: two
	 * in a row on the composer open claude's rewind menu.
	 */
	closePanel(): void {
		this.cancelSubmitRetries();
		this.writeKey(ESCAPE);
	}

	/**
	 * Once output pauses, look for a permission prompt to refuse. Only on a turn
	 * that keeps its own `--permission-mode`, only once the turn has started (the
	 * startup dialogs have their own rules), and only while the newest output
	 * holds some of a prompt's text, so a turn with no prompt does not replay the
	 * screen for each frame.
	 */
	private schedulePermissionCheck(): void {
		if (!this.options.refusePermissionPrompts || !this.turnStarted || this.shuttingDown) return;
		if (this.permissionRefusal || !mayShowPermissionPrompt(this.rollingBuffer)) return;
		if (this.permissionCheckTimer) clearTimeout(this.permissionCheckTimer);
		this.permissionCheckTimer = setTimeout(() => {
			this.permissionCheckTimer = null;
			void this.refusePermissionPrompt();
		}, PERMISSION_CHECK_SETTLE_MS);
	}

	/**
	 * Answer the permission prompt on screen: approve it, or refuse it with a
	 * reason the model reads, as `claude -p` does with its prompt tool's decision
	 * or with no tool. Each key waits until the screen shows it took, and nothing
	 * is sent unless the prompt still reads as expected, so a failure leaves the
	 * prompt up (never approved) for the idle timeout to report.
	 */
	private async refusePermissionPrompt(): Promise<void> {
		if (this.permissionRefusal || this.exited || this.shuttingDown) return;
		const run = async (): Promise<void> => {
			let screen = this.readScreen();
			if (readPermissionPrompt(screen) !== 'offered') return;
			const view: PermissionPromptView = {
				heading: permissionPromptHeading(screen) ?? 'a permission prompt',
				body: permissionPromptBody(screen) ?? '',
			};
			const answer: PermissionPromptAnswer = this.options.answerPermissionPrompt
				? await this.options.answerPermissionPrompt(view)
				: { approve: false, reason: PERMISSION_REFUSAL_REASON };
			if (this.exited || this.shuttingDown) return;
			// The answer is for the prompt it was asked about. One that has gone or
			// changed while the answer was decided is asked about afresh.
			screen = this.readScreen();
			if (!this.showsSamePermissionPrompt(screen, view)) return;
			const answered = answer.approve
				? await this.approvePermissionPromptKeys(screen)
				: await this.refusePermissionPromptKeys(screen, permissionAmendmentText(answer.reason));
			if (!answered) return;
			if (answer.approve) this.emit('permission-approved', view.heading, answer.callId);
			else this.emit('permission-refused', view.heading, answer.reason, answer.callId);
			// Hold the next check until this prompt has left the screen, so a frame
			// painted before the keys took is never answered a second time.
			await this.waitForScreen((s) => !this.showsSamePermissionPrompt(s, view));
		};
		const refusal = run();
		this.permissionRefusal = refusal;
		try {
			await refusal;
		} finally {
			this.permissionRefusal = null;
		}
		// Another prompt may have painted while this one was answered.
		this.schedulePermissionCheck();
	}

	private showsSamePermissionPrompt(screen: string, view: PermissionPromptView): boolean {
		if (readPermissionPrompt(screen) === 'none') return false;
		const flat = (text: string) => text.replace(/[\s│]+/g, '');
		return (
			permissionPromptHeading(screen) === view.heading &&
			flat(permissionPromptBody(screen) ?? '') === flat(view.body)
		);
	}

	/**
	 * Approve the prompt on `screen` for this one call: move the selector to
	 * plain "1. Yes" and press Enter. Enter is pressed only with the selector seen
	 * there, never on an option that also allows later calls.
	 */
	private async approvePermissionPromptKeys(screen: string): Promise<boolean> {
		const shape = PERMISSION_PROMPT_SHAPE;
		for (let moves = 0; !permissionApproveSelected(screen); moves += 1) {
			if (readDialogSelection(screen, shape) === null || moves >= PERMISSION_REFUSAL_MAX_MOVES) {
				return false;
			}
			const row = readDialogSelectorRow(screen, shape);
			this.writeKey(ARROW_UP);
			const moved = await this.waitForScreen((s) => readDialogSelectorRow(s, shape) !== row);
			if (moved === null) return false;
			screen = moved;
		}
		if (readPermissionPrompt(screen) !== 'offered') return false;
		this.writeKey('\r');
		return true;
	}

	/**
	 * Refuse the prompt on `screen` and tell claude why: move the selector to
	 * "No", open its amendment with Tab, type `reason`, press Enter. Tab is pressed
	 * only with the selector seen on "No" (Tab on a "Yes" amends an approval), and
	 * Enter only once the whole reason shows in the field.
	 */
	private async refusePermissionPromptKeys(screen: string, reason: string): Promise<boolean> {
		const shape = PERMISSION_PROMPT_SHAPE;
		for (let moves = 0; readDialogSelection(screen, shape) !== 'target'; moves += 1) {
			if (readDialogSelection(screen, shape) === null || moves >= PERMISSION_REFUSAL_MAX_MOVES) {
				return false;
			}
			const row = readDialogSelectorRow(screen, shape);
			this.writeKey(readDialogTargetDirection(screen, shape) === 'up' ? ARROW_UP : ARROW_DOWN);
			const moved = await this.waitForScreen((s) => readDialogSelectorRow(s, shape) !== row);
			if (moved === null) return false;
			screen = moved;
		}
		if (readPermissionPrompt(screen) !== 'offered') return false;
		this.writeKey('\t');
		if ((await this.waitForScreen((s) => readPermissionPrompt(s) === 'amending')) === null) {
			return false;
		}
		this.writeKey(reason);
		const typed = await this.waitForScreen((s) => permissionRefusalTyped(s, reason));
		if (typed === null || readPermissionPrompt(typed) !== 'amending') return false;
		this.writeKey('\r');
		return true;
	}

	/**
	 * Whether a permission prompt is on screen. The idle watchdog asks it: a turn
	 * may sit silent while a tool runs, never while a prompt waits.
	 */
	showsPermissionPrompt(): boolean {
		if (!this.options.captureScreen) return false;
		if (this.permissionRefusal !== null) return true;
		return readDialogShape(this.readScreen(), PERMISSION_PROMPT_SHAPE).kind !== 'none';
	}

	/** The replayed screen once `predicate` holds, or null if it did not within a step. */
	private async waitForScreen(predicate: (screen: string) => boolean): Promise<string | null> {
		const deadline = Date.now() + PERMISSION_REFUSAL_STEP_MS;
		for (;;) {
			if (this.exited || this.shuttingDown) return null;
			const screen = this.readScreen();
			if (predicate(screen)) return screen;
			const left = deadline - Date.now();
			if (left <= 0) return null;
			await this.waitForPaint(left);
		}
	}

	private writeKey(key: string): void {
		if (this.exited) return;
		try {
			this.ptyProcess?.write(key);
		} catch {
			// The PTY may have torn down; the exit path reports it.
		}
	}

	private handleData(data: string): void {
		if (this.exited) return;
		this.lastDataAt = Date.now();
		// Any output at all counts as a paint, including chunks that strip to
		// nothing (a bare cursor move is still claude redrawing after a read).
		this.notifyPaint();
		// --status capture: keep the full raw stream so statusMode can parse the
		// /usage panel from the complete screen. Cursor-addressed panels carry no
		// line feeds, so the 'line' events below never fire and only this buffer
		// holds the panel content. Run mode leaves captureScreen unset.
		if (this.options.captureScreen) {
			this.screenCapture += data;
			if (this.screenCapture.length > SCREEN_CAPTURE_CAP) {
				this.screenCapture = this.screenCapture.slice(-SCREEN_CAPTURE_TRIM_TO);
			}
		}
		this.screen.write(data);
		const stripped = stripAnsiCodes(data);
		if (stripped.length === 0) return;

		this.rollingBuffer += stripped;
		if (this.rollingBuffer.length > ROLLING_BUFFER_CAP) {
			this.rollingBuffer = this.rollingBuffer.slice(-ROLLING_BUFFER_CAP);
		}
		this.watchAfterPrompt(stripped);
		// Billing mode is read off the startup header only. Once input is typed the
		// screen carries the prompt and then the reply, and either can quote the
		// header text.
		if (!this.apiBillingEmitted && !this.inputTyped && showsApiUsageBilling(this.rollingBuffer)) {
			this.apiBillingEmitted = true;
			this.emit('api-billing');
		}
		this.handleBypassPrompt();
		if (this.isSelectingTrust()) {
			this.observeTrustSelection();
			this.recheckTrustSelection();
		} else if (!this.turnStarted && !this.dialogBlocked) {
			// Until the turn starts: a dialog can still take the keyboard after
			// `ready`, while the prompt is typed (see PROMPT_DIALOG_CLEAR_MAX_MS).
			// The conversation on screen can quote a dialog's wording, which
			// answerHeldDialogs tells apart from the dialog.
			this.answerHeldDialogs();
		}
		this.maybeEmitReady();
		this.schedulePermissionCheck();

		this.lineBuffer += stripped;
		let nlIndex = this.lineBuffer.indexOf('\n');
		while (nlIndex >= 0) {
			const line = this.lineBuffer.slice(0, nlIndex);
			this.lineBuffer = this.lineBuffer.slice(nlIndex + 1);
			this.emit('line', line);
			if (!this.limitEmitted && LIMIT_REGEX.test(line)) {
				this.limitEmitted = true;
				this.emit('limit-hit', line);
			}
			nlIndex = this.lineBuffer.indexOf('\n');
		}
	}

	// A `❯ ` on screen may be the input prompt. The editor box decides (see
	// READY_CHECK_QUIET_MS), and the box is an allowlist: every startup dialog
	// replaces it, so a dialog painted at boot or under a resumed conversation holds
	// `ready` by construction, known or not. Each chunk pushes the check back to a
	// pause in output, never past READY_CHECK_MAX_WAIT_MS.
	private maybeEmitReady(): void {
		if (this.readyIsHeld() || !READY_REGEX.test(this.rollingBuffer)) return;
		const now = Date.now();
		if (!this.readyCheckTimer) this.readyCheckDeadline = now + READY_CHECK_MAX_WAIT_MS;
		this.clearReadyCheckTimer();
		const delay = Math.max(0, Math.min(READY_CHECK_QUIET_MS, this.readyCheckDeadline - now));
		this.readyCheckTimer = setTimeout(() => {
			this.readyCheckTimer = null;
			if (this.readyIsHeld()) return;
			const owner = this.keyboardOwner();
			if (owner === 'editor') {
				if (showsLoginExpiredHeader(this.readScreen())) this.stopOnExpiredLogin();
				else this.emitReady();
				return;
			}
			if (this.loginDialogOwnsKeyboard()) {
				this.blockOnDialog(null);
				return;
			}
			// A dialog a rule answers is never unknown: it is answered, whatever the
			// rolling-buffer cue missed.
			const screen = this.readScreen();
			if (owner === 'dialog' && this.waitingDialogOnScreen(screen) !== null) {
				this.answerHeldDialogs(screen);
				if (this.ruleOwnsKeyboard()) return;
			}
			// A dialog this driver does not know, whose highlighted option quits or
			// refuses, is named at once. Any other one is left to 'ready-timeout': it
			// may be half painted, or close itself.
			const refusal = owner === 'dialog' ? selectedRefusalOption(screen) : null;
			if (refusal !== null) this.blockOnDialog(refusal);
		}, delay);
	}

	/** `ready` is out, cannot come, or waits on a dialog its rule is answering. */
	private readyIsHeld(): boolean {
		return this.exited || this.readyEmitted || this.dialogBlocked || this.ruleOwnsKeyboard();
	}

	// The editor is up but the header says the login has ended, so the prompt could
	// only open the login dialog. `ready` never comes.
	private stopOnExpiredLogin(): void {
		this.dialogBlocked = true;
		this.clearReadyTimers();
		this.emit('login-expired');
	}

	private emitReady(): void {
		this.readyEmitted = true;
		this.clearReadyTimers();
		this.emit('ready');
	}

	private handleExit(exitCode: number): void {
		if (this.exited) return;
		this.exited = true;
		// Release a send() parked on a paint that will never come, so it unwinds
		// on the exit rather than sitting out its drain timeout.
		this.notifyPaint();
		this.clearReadyTimers();
		if (this.ownsClock) this.clock.stop();
		this.clearTrustSelectionTimers();
		this.cancelSubmitRetries();
		if (this.permissionCheckTimer) clearTimeout(this.permissionCheckTimer);
		this.permissionCheckTimer = null;
		// Flush any trailing partial line so consumers (notably the /usage
		// panel parser in --status mode) don't lose the last row.
		if (this.lineBuffer.length > 0) {
			const tail = this.lineBuffer;
			this.lineBuffer = '';
			this.emit('line', tail);
		}
		this.onDataDisposable?.dispose();
		this.onExitDisposable?.dispose();
		this.onDataDisposable = null;
		this.onExitDisposable = null;
		this.emit('exit', exitCode);
	}
}
