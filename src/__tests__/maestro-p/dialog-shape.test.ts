import { describe, expect, it } from 'vitest';

import { readDialogSelection, readDialogShape } from '../../maestro-p/dialog-shape';
import { builtInHarnessRule } from '../../shared/harness-rules/builtInRules';

const LSP = builtInHarnessRule('lsp-recommendation').shape;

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
