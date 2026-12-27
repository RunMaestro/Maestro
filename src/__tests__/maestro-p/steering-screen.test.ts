/**
 * @file steering-screen.test.ts
 * @description Tests for src/maestro-p/steering-screen.ts - the predicates that
 * decide whether claude's TUI can safely be typed into while a turn is running.
 *
 * The screen fixtures below are TRIMMED CAPTURES of claude 2.1.261 rendered
 * through replayTerminalScreen, not invented text. That matters for the editor
 * predicate in particular: it keys on the box's STRUCTURE (rule / prompt / rule),
 * and a hand-written approximation would pass while the real screen failed.
 */

import { describe, expect, it } from 'vitest';

import {
	describeBlockingDialog,
	editorIsAcceptingInput,
	editorShowsTypedText,
	findEditorRegion,
	readKeyboardOwner,
	screenShowsTypedText,
} from '../../maestro-p/steering-screen';

const RULE = '─'.repeat(120);

/** The idle editor, as captured. */
const IDLE_SCREEN = [
	' ▐▛███▛█   Claude Code v2.1.261',
	'▝▜██████▀  Fable 5.1 · Claude Max',
	'  ▝▝ ▝▝    ~/Scratch/mp-lab',
	'                                                                      ● high · /effort',
	RULE,
	'❯',
	RULE,
	'  [pedram:~/Scratch/mp-lab]',
	'  ⏸ manual mode on · ← for agents',
].join('\n');

/** Mid-turn, tools streaming. The editor box is still drawn. */
const STREAMING_SCREEN = [
	'❯ Read data1.txt through data4.txt with the Read tool.',
	'⏺ Reading them one at a time now.',
	'⏺ Read(data1.txt)',
	'  ⎿  Read 120 lines',
	'⏺ File 1 done (120 lines).',
	RULE,
	'❯',
	RULE,
	'  ✢ Cooking… (9s · ↓ 420 tokens)',
].join('\n');

/**
 * A permission prompt, as captured. Note what is MISSING: the editor box. Every
 * blocking dialog observed replaces it rather than drawing beside it, which is
 * the whole reason the gate is an allowlist.
 */
const PERMISSION_SCREEN = [
	'❯ Use the Write tool to create probe-perm.txt containing the word HELLO.',
	'⏺ Writing the file now.',
	'⏺ Write(probe-perm.txt)',
	RULE,
	' Create file',
	' probe-perm.txt',
	'╌'.repeat(120),
	'  1 HELLO',
	'╌'.repeat(120),
	' Do you want to create probe-perm.txt?',
	' ❯ 1. Yes',
	'   2. Yes, and switch to accept edits (auto-approve file edits) for this session (shift+tab)',
	'   3. No',
	' Esc to cancel · Tab to amend',
].join('\n');

/** The workspace-trust prompt. Defaults to "No, exit". */
const TRUST_SCREEN = [
	RULE,
	' Accessing workspace:',
	' /private/tmp/mp-lab',
	' Quick safety check: Is this a project you created or one you trust?',
	' ❯ No, exit',
	'   Yes, I trust this folder',
	' Enter to confirm · Esc to cancel',
].join('\n');

describe('editorIsAcceptingInput', () => {
	it('accepts the idle editor', () => {
		expect(editorIsAcceptingInput(IDLE_SCREEN)).toBe(true);
	});

	it('accepts a turn that is streaming tool calls', () => {
		// The case the whole feature exists for: the box stays drawn while claude
		// works, which is what makes mid-turn typing land in the composer.
		expect(editorIsAcceptingInput(STREAMING_SCREEN)).toBe(true);
	});

	it('refuses a permission prompt', () => {
		expect(editorIsAcceptingInput(PERMISSION_SCREEN)).toBe(false);
	});

	it('refuses the workspace-trust prompt', () => {
		expect(editorIsAcceptingInput(TRUST_SCREEN)).toBe(false);
	});

	it('refuses an unrecognized dialog that merely hides the editor', () => {
		// The point of the allowlist: a dialog nobody has seen before, quoting none
		// of the known wording, still refuses because it does not draw the box.
		const unknown = [RULE, ' Something entirely new', ' ❯ 1. Proceed', '   2. Abort'].join('\n');
		expect(editorIsAcceptingInput(unknown)).toBe(false);
		expect(describeBlockingDialog(unknown)).toBeNull();
	});

	it('does not mistake a dialog selector for the editor prompt', () => {
		// `❯ 1. Yes` opens with the same glyph as the editor. Without the enclosing
		// rules it must not count, or an Enter lands on an approval prompt.
		expect(editorIsAcceptingInput(' ❯ 1. Yes\n   2. No')).toBe(false);
	});

	it('accepts the legacy › prompt glyph', () => {
		// Claude has shipped both. A glyph change must not silently disable steering.
		expect(editorIsAcceptingInput([RULE, '› ', RULE].join('\n'))).toBe(true);
	});

	it('refuses an empty screen', () => {
		// What a trimmed raw capture replays to. Refusing is the safe answer.
		expect(editorIsAcceptingInput('')).toBe(false);
	});

	it('accepts an editor box a multi-line steer has grown', () => {
		// inject() re-checks the box right before its Enter, with the steer typed. A
		// newline or a soft wrap makes the box taller than one row.
		const grown = [RULE, '❯ first do this', '  then do that', RULE].join('\n');
		expect(editorIsAcceptingInput(grown)).toBe(true);
	});

	it('refuses two rules whose first inner row is not the prompt', () => {
		const framed = [RULE, ' Create file', ' ❯ 1. Yes', '   2. No', RULE].join('\n');
		expect(editorIsAcceptingInput(framed)).toBe(false);
	});
});

describe('findEditorRegion', () => {
	it('returns the rows inside the box, prompt row first', () => {
		expect(findEditorRegion(STREAMING_SCREEN)).toEqual(['❯']);
	});

	it('picks the LOWEST box, which is the live editor', () => {
		const screen = [RULE, '❯ an old draft', RULE, '⏺ Working.', RULE, '❯ live', RULE].join('\n');
		expect(findEditorRegion(screen)).toEqual(['❯ live']);
	});

	it('refuses when the lowest framed region is not the editor, whatever is above it', () => {
		// A dialog framed below stale editor rows: searching upward would find the
		// old box and send an Enter to the dialog.
		const screen = [
			RULE,
			'❯ stale draft',
			RULE,
			' Do you want to proceed?',
			' ❯ 1. Yes',
			RULE,
		].join('\n');
		expect(findEditorRegion(screen)).toBeNull();
		expect(editorIsAcceptingInput(screen)).toBe(false);
	});

	it('does not stretch one box across rows the composer never draws', () => {
		// Everything typed is indented, so a row at the left edge is not the composer.
		expect(findEditorRegion([RULE, '❯ x', '⏺ A reply.', RULE].join('\n'))).toBeNull();
	});

	it('reads a composer of any height', () => {
		const lines = Array.from({ length: 200 }, (_, i) => `  line ${i}`);
		expect(findEditorRegion([RULE, '❯ first', ...lines, RULE].join('\n'))).toHaveLength(201);
	});
});

describe('readKeyboardOwner', () => {
	const long = Array.from({ length: 40 }, (_, i) => `  line ${i}`);
	const scrolled = `─── ↑ 70 more ${'─'.repeat(106)}`;
	const quoted = PERMISSION_SCREEN.split('\n').map((row) => `  ${row}`);

	it('is the editor when idle and mid-turn', () => {
		expect(readKeyboardOwner(IDLE_SCREEN)).toBe('editor');
		expect(readKeyboardOwner(STREAMING_SCREEN)).toBe('editor');
	});

	it('is a dialog for a permission, a trust and an unseen numbered dialog', () => {
		expect(readKeyboardOwner(PERMISSION_SCREEN)).toBe('dialog');
		expect(readKeyboardOwner(TRUST_SCREEN)).toBe('dialog');
		expect(readKeyboardOwner(' New thing?\n ❯ 1. Proceed\n   2. Later')).toBe('dialog');
	});

	it('is a dialog when the screen names Enter as its key, options or not', () => {
		expect(readKeyboardOwner('  Welcome back\n\n  Press Enter to continue')).toBe('dialog');
	});

	it('is unknown for a boot, a panel and an empty screen', () => {
		expect(readKeyboardOwner('Loading MCP servers...')).toBe('unknown');
		expect(readKeyboardOwner('  Current session\n  23% used\n  Esc to close')).toBe('unknown');
		expect(readKeyboardOwner('')).toBe('unknown');
	});

	it('is the editor when a long prompt scrolled the top of the box', () => {
		// claude 2.1.358, fullscreen renderer: no prompt glyph is in view.
		expect(readKeyboardOwner([scrolled, ...long, RULE, '  status'].join('\n'))).toBe('editor');
	});

	it('is the editor when the top border is off the screen, but only past dialog height', () => {
		expect(readKeyboardOwner([...long, ...long, RULE].join('\n'))).toBe('editor');
		expect(readKeyboardOwner(['  a short frame', '  of a dialog', RULE].join('\n'))).toBe(
			'unknown'
		);
	});

	it('is the editor when a dialog is quoted above it or inside it', () => {
		const above = [...PERMISSION_SCREEN.split('\n'), RULE, '❯', RULE, '  status'];
		expect(readKeyboardOwner(above.join('\n'))).toBe('editor');
		const inside = [RULE, '❯ explain this', ...quoted, RULE, '  status'];
		expect(readKeyboardOwner(inside.join('\n'))).toBe('editor');
	});

	it('is the editor with the command menu drawn under the box', () => {
		const menu = [RULE, '❯ /mod', RULE, '❯ /model    Set the AI model', '  /memory   Edit memory'];
		expect(readKeyboardOwner(menu.join('\n'))).toBe('editor');
	});

	it('is a dialog when one is drawn under a box still on screen', () => {
		const under = [RULE, '❯', RULE, ' Allow this?', ' ❯ 1. Yes', '   2. No'];
		expect(readKeyboardOwner(under.join('\n'))).toBe('dialog');
	});
});

/**
 * claude 2.1.341 writes the conversation title, and "(Branch N)" on a resumed
 * fork, into the editor box's TOP border. Shape from a capture of a session
 * carried to another account (200 columns); the title is replaced.
 */
function labeledBorder(label: string, width = 200): string {
	const head = `${'─'.repeat(width - label.length - 4)} ${label} `;
	return `${head}${'─'.repeat(width - [...head].length)}`;
}

const LABELED_TOP = labeledBorder('An earlier prompt. (Branch 5)');

describe('the labeled top border', () => {
	const box = (top: string) =>
		[
			'∷ Copied to <email>. The original stays with the account that started it.',
			top,
			'❯',
			'─'.repeat(200),
			'  [pedram:~/Scratch/mp-lab]',
			'  ⏵⏵ bypass permissions on (shift+tab to cycle)',
		].join('\n');

	it('counts as the editor box top for ready and steering alike', () => {
		const screen = box(LABELED_TOP);
		expect(findEditorRegion(screen)).toEqual(['❯']);
		expect(editorIsAcceptingInput(screen)).toBe(true);
		const typed = box(LABELED_TOP).replace('\n❯\n', '\n❯ stop and summarize\n');
		expect(editorShowsTypedText(typed, 'stop and summarize')).toBe(true);
	});

	it('accepts a label made only of the branch marker', () => {
		expect(editorIsAcceptingInput(box(labeledBorder('(Branch 2)', 80)))).toBe(true);
	});

	it('accepts a label longer than its dashes when the border is as wide as the box', () => {
		// The title is the first ~100 characters of the opening prompt, so a fork of
		// a conversation with a long first message leaves 86 dashes for 112 characters.
		const title = `${'a long opening prompt '.repeat(5).slice(0, 99)}. (Branch 12)`;
		expect(title).toHaveLength(112);
		const screen = box(`${'─'.repeat(85)} ${title} ─`);
		expect(findEditorRegion(screen)).toEqual(['❯']);
		expect(editorIsAcceptingInput(screen)).toBe(true);
	});

	it('refuses a row with two labels', () => {
		const two = `${'─'.repeat(60)} first ${'─'.repeat(60)} second ${'─'.repeat(60)}`;
		expect(editorIsAcceptingInput(box(two))).toBe(false);
	});

	it('refuses a label that outweighs its dashes', () => {
		const heavy = `──── ${'x'.repeat(60)} ────`;
		expect(editorIsAcceptingInput(box(heavy))).toBe(false);
	});

	it('refuses a short labeled row', () => {
		expect(editorIsAcceptingInput(box('──── tag ────'))).toBe(false);
	});

	it('refuses a label that holds a selector or a box side', () => {
		expect(editorIsAcceptingInput(box(labeledBorder('❯ 1. Yes')))).toBe(false);
		expect(editorIsAcceptingInput(box(labeledBorder('a │ b')))).toBe(false);
	});

	it('refuses a plain text row in place of the top border', () => {
		expect(editorIsAcceptingInput(box('An earlier prompt. (Branch 5)'))).toBe(false);
	});

	it('is not accepted as the bottom border', () => {
		// Only the top carries a label; a labeled row below the prompt is not the box.
		const screen = [RULE, '❯', LABELED_TOP].join('\n');
		expect(findEditorRegion(screen)).toBeNull();
	});
});

describe('editorShowsTypedText', () => {
	it('ignores a match that is only in the transcript above the editor', () => {
		// The short-steer trap: "stop" is already in scrollback, the box is empty.
		const screen = ['❯ stop', '⏺ Stopping.', RULE, '❯', RULE].join('\n');
		expect(screenShowsTypedText(screen, 'stop')).toBe(true);
		expect(editorShowsTypedText(screen, 'stop')).toBe(false);
	});

	it('matches text inside the editor box, across rows', () => {
		const screen = [RULE, '❯ stop reading files and', '  answer instead', RULE].join('\n');
		expect(editorShowsTypedText(screen, 'stop reading files and answer instead')).toBe(true);
	});

	it('is false when no editor box is drawn, whatever the screen quotes', () => {
		expect(editorShowsTypedText(PERMISSION_SCREEN, 'probe-perm.txt')).toBe(false);
	});
});

describe('describeBlockingDialog', () => {
	it('names a permission prompt', () => {
		expect(describeBlockingDialog(PERMISSION_SCREEN)).toBe('a permission prompt');
	});

	it('names the trust prompt', () => {
		expect(describeBlockingDialog(TRUST_SCREEN)).toBe('a workspace-trust prompt');
	});

	it('names the bypass-permissions gate', () => {
		expect(describeBlockingDialog('Bypass Permissions mode\n 1. No, exit')).toBe(
			'the bypass-permissions gate'
		);
	});

	it('names the add-directory prompt (Claude Code 2.1.326)', () => {
		expect(
			describeBlockingDialog(
				'Adding a new directory:\n\n/work/sec590\n\n ❯ 1. Yes, add it\n   2. No, exit'
			)
		).toBe('an add-directory prompt');
	});

	it('does not name an add-directory prompt the conversation only quotes', () => {
		// The quote sits above a real permission prompt: the label must be the
		// permission prompt, not the dialog the conversation talked about.
		const screen = [
			'⏺ The turn failed on "Adding a new directory: /work/sec590 … Yes, add it".',
			'',
			' Do you want to make this edit to notes.md?',
			' ❯ 1. Yes',
			'   2. No',
		].join('\n');
		expect(describeBlockingDialog(screen)).toBe('a permission prompt');
	});

	it('names the account-switch prompt', () => {
		expect(
			describeBlockingDialog(
				[
					' This session belongs to another account',
					'',
					' Started as    another account',
					' Logged in as  me@example.com',
					'',
					' ❯ Exit Claude Code',
					'   Change login',
					'   Copy to me@example.com and continue',
					'',
					' Enter to confirm · Esc to exit',
				].join('\n')
			)
		).toBe('an account-switch prompt');
	});

	it('returns null on an ordinary screen', () => {
		expect(describeBlockingDialog(STREAMING_SCREEN)).toBeNull();
	});
});

describe('screenShowsTypedText', () => {
	it('matches text the editor is showing', () => {
		const screen = [RULE, '❯ stop reading files and answer instead', RULE].join('\n');
		expect(screenShowsTypedText(screen, 'stop reading files and answer instead')).toBe(true);
	});

	it('matches across a soft wrap', () => {
		// The editor wraps at the pane width, so the text is never one contiguous
		// run on screen. Whitespace is squashed for exactly this.
		const screen = [RULE, '❯ stop reading files and', '  answer instead please', RULE].join('\n');
		expect(screenShowsTypedText(screen, 'stop reading files and answer instead please')).toBe(true);
	});

	it('matches by TAIL when the composer has scrolled the opening away', () => {
		// A long steer pushes its first words out of view, so the composer shows a
		// contiguous SUFFIX of it. A prefix-only check would report "never landed"
		// for text that landed perfectly, and that false negative leaves the user's
		// words sitting unsent.
		// Deliberately non-repeating, so the head cannot coincidentally reappear
		// inside the visible tail and make the guard below vacuous.
		const text = `${Array.from({ length: 20 }, (_, i) => `clause number ${i}`).join(', ')}, and the final words here`;
		const visibleSuffix = text.slice(-60);
		const screen = [RULE, `❯ ${visibleSuffix}`, RULE].join('\n');
		expect(screenShowsTypedText(screen, text)).toBe(true);
		// The head is genuinely gone from this screen, so the tail branch is what
		// carried it rather than an incidental match.
		expect(screen).not.toContain(text.slice(0, 24));
	});

	it('rejects a screen the text never reached', () => {
		expect(screenShowsTypedText(PERMISSION_SCREEN, 'Actually name it something else')).toBe(false);
	});

	it('treats empty text as present', () => {
		expect(screenShowsTypedText(IDLE_SCREEN, '')).toBe(true);
	});
});
