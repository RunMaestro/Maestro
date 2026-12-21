/**
 * @file permission-prompt.test.ts
 * @description Tests for src/maestro-p/permission-prompt.ts - reading a mid-turn
 * permission prompt off a replayed grid, to refuse it as `claude -p` would.
 */

import { describe, expect, it } from 'vitest';

import {
	PERMISSION_REFUSAL_REASON,
	permissionRefusalTyped,
	readPermissionPrompt,
} from '../../maestro-p/permission-prompt';

const prompt = (third: string, footer: string) =>
	['Do you want to create plan.md?', '  1. Yes', '  2. Yes, always', third, footer].join('\n');

describe('readPermissionPrompt', () => {
	it('tells an offered amendment from an open one', () => {
		expect(readPermissionPrompt(prompt('  3. No', 'tab to amend · esc to cancel'))).toBe('offered');
		expect(readPermissionPrompt(prompt('❯ 3. No, and tell Claude', 'esc to cancel'))).toBe(
			'amending'
		);
	});

	it('reads a prompt with no amendment and its selector elsewhere as none', () => {
		const screen = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', 'esc to cancel'].join('\n');
		expect(readPermissionPrompt(screen)).toBe('none');
	});
});

describe('permissionRefusalTyped', () => {
	// After a first refusal the conversation can show its reason; a second prompt
	// must not read as typed until its own field holds the reason.
	it('reads only the prompt, not a reason shown earlier in the conversation', () => {
		const earlier = `⏺ Rejected: ${PERMISSION_REFUSAL_REASON}`;
		const empty = `${earlier}\n${prompt('❯ 3. No, and tell Claude', 'esc to cancel')}`;
		expect(permissionRefusalTyped(empty)).toBe(false);
		const typed = `${earlier}\n${prompt(`❯ 3. No, ${PERMISSION_REFUSAL_REASON}`, 'esc to cancel')}`;
		expect(permissionRefusalTyped(typed)).toBe(true);
	});
});
