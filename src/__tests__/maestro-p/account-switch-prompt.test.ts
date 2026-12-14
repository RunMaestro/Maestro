/**
 * @file account-switch-prompt.test.ts
 * @description Tests for src/maestro-p/account-switch-prompt.ts: telling
 * claude's "This session belongs to another account" dialog apart from its
 * wording quoted in a resumed conversation.
 */

import { describe, expect, it } from 'vitest';

import { readAccountSwitchDialog } from '../../maestro-p/account-switch-prompt';

const DIALOG_ROWS = [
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
];

describe('readAccountSwitchDialog()', () => {
	it('reads the dialog as claude leaves it waiting for an answer', () => {
		expect(readAccountSwitchDialog(DIALOG_ROWS.join('\n'))).toBe('shown');
	});

	it('reads the dialog under a resumed conversation', () => {
		expect(readAccountSwitchDialog(['⏺ Earlier reply.', '', ...DIALOG_ROWS].join('\n'))).toBe(
			'shown'
		);
	});

	it('reads any email, with the selector on any row', () => {
		const rows = [
			' This session belongs to another account',
			' Logged in as  someone.else+tag@corp.example.org',
			'   Exit Claude Code',
			'   Change login',
			' ❯ Copy to someone.else+tag@corp.example.org and continue',
		];
		expect(readAccountSwitchDialog(rows.join('\n'))).toBe('shown');
	});

	it('is painting until the copy option is drawn', () => {
		expect(readAccountSwitchDialog(DIALOG_ROWS.slice(0, 7).join('\n'))).toBe('painting');
	});

	it('is none without the heading', () => {
		expect(readAccountSwitchDialog('────────\n❯ \n────────')).toBe('none');
	});

	it('is none for a heading quoted mid-row', () => {
		const rows = [
			'⏺ claude showed "This session belongs to another account" and quit.',
			'   Copy to me@example.com and continue',
		];
		expect(readAccountSwitchDialog(rows.join('\n'))).toBe('none');
	});

	it('is none for a quoted dialog followed by the input editor', () => {
		expect(
			readAccountSwitchDialog([...DIALOG_ROWS, '', '────────', '❯ ', '────────'].join('\n'))
		).toBe('none');
	});

	it('is none for a quoted heading with the input editor and no options', () => {
		expect(
			readAccountSwitchDialog(
				[' This session belongs to another account', '', '────────', '❯ ', '────────'].join('\n')
			)
		).toBe('none');
	});
});
