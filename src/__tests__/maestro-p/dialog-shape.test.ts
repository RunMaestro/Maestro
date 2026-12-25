import { describe, expect, it } from 'vitest';

import { readDialogSelection, readDialogShape } from '../../maestro-p/dialog-shape';
import { builtInHarnessRule } from '../../shared/harness-rules/builtInRules';

const LSP = builtInHarnessRule('lsp-recommendation').shape;
const RESUME = builtInHarnessRule('resume-full-session').shape;

// Claude 2.1.351 on its 200-column screen: the dialog keeps a 110-column main
// area and a pane of file changes sits to its right.
const MAIN_WIDTH = 110;
const DIALOG = [
	'─'.repeat(MAIN_WIDTH),
	'  LSP plugin recommendation',
	'',
	'  Plugin: typescript-lsp',
	'  Triggered by: .mjs files',
	'',
	'  Install this LSP plugin?',
	'  ❯ 1. Not now',
	'    2. Yes, install',
	'    3. Never for this plugin',
	'    4. Disable all LSP recommendations',
	'',
	'  enter to confirm · esc to cancel',
];

/** `rows` with `pane` text beside them, as one replayed screen. */
function beside(rows: string[], pane: (row: number) => string): string {
	return rows.map((row, i) => `${row.padEnd(MAIN_WIDTH)}${pane(i)}`.trimEnd()).join('\n');
}

describe('readDialogShape beside the file-changes pane', () => {
	it('reads a dialog whose pane is set off by a divider', () => {
		const screen = beside(DIALOG, () => '│');
		expect(readDialogShape(screen, LSP).kind).toBe('shown');
		expect(readDialogSelection(screen, LSP)).toBe('target');
	});

	it('reads a dialog with pane text on its option, blank and footer rows', () => {
		const diff = " 64 +  `osascript -e 'tell application";
		const screen = beside(DIALOG, (i) =>
			i === DIALOG.length - 2 ? ' +4 files edited before this session (show)' : diff
		);
		const read = readDialogShape(screen, LSP);
		expect(read.kind).toBe('shown');
		expect(readDialogSelection(screen, LSP)).toBe('target');
		if (read.kind === 'shown') expect(read.rows.join('\n')).not.toContain('osascript');
	});

	it('reads pane text below the last row of the dialog as outside it', () => {
		const screen = beside([...DIALOG, ''], (i) =>
			i === DIALOG.length ? ' +4 files edited before this session (show)' : ''
		);
		expect(readDialogShape(screen, LSP).kind).toBe('shown');
	});

	it('still refuses a quoted dialog that has the input editor below it', () => {
		const screen = beside([...DIALOG, '─'.repeat(MAIN_WIDTH), '❯ '], () => '│');
		expect(readDialogShape(screen, LSP).kind).toBe('none');
	});

	it('still refuses foreign text below the options when no rule sets a width', () => {
		const rows = [...DIALOG.slice(1), '  some later reply'];
		expect(readDialogShape(rows.join('\n'), LSP).kind).toBe('none');
		expect(readDialogShape([...DIALOG, '  some later reply'].join('\n'), LSP).kind).toBe('none');
	});
});

describe('the "Resume full session" dialog of claude 2.1.358', () => {
	const rows = (selected: number) => [
		'─'.repeat(MAIN_WIDTH),
		'  This session is 2h 40m old and 340.9k tokens.',
		'',
		'  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
		'',
		...[
			'1. Resume from summary (instant, recommended)',
			'2. Resume full session as-is',
			"3. Don't ask again",
		].map((option, i) => `  ${i === selected ? '❯' : ' '} ${option}`),
		'',
		'  enter to confirm · esc to cancel',
	];

	it('reads the selector as on the target only for "as-is"', () => {
		const selection = (selected: number) => readDialogSelection(rows(selected).join('\n'), RESUME);
		expect(readDialogShape(rows(0).join('\n'), RESUME).kind).toBe('shown');
		expect([0, 1, 2].map(selection)).toEqual(['other', 'target', 'other']);
	});

	it('refuses a quote of it above the input editor', () => {
		const screen = [...rows(0), '─'.repeat(MAIN_WIDTH), '❯ '].join('\n');
		expect(readDialogShape(screen, RESUME).kind).toBe('none');
	});
});
