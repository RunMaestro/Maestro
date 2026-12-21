/**
 * @file permission-prompt.test.ts
 * @description Tests for src/maestro-p/permission-prompt.ts - reading a mid-turn
 * permission prompt off a replayed grid, to refuse it as `claude -p` would.
 */

import { describe, expect, it } from 'vitest';

import {
	matchPromptedCall,
	PERMISSION_REASON_MAX_CHARS,
	PERMISSION_REFUSAL_REASON,
	permissionAmendmentText,
	permissionApproveSelected,
	permissionPromptBody,
	permissionRefusalTyped,
	readPermissionPrompt,
	type PromptedToolCall,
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

describe('permissionApproveSelected', () => {
	const options = (selected: number) =>
		['1. Yes', '2. Yes, and always allow access to work/ from this project', '3. No'].map((o, i) =>
			i + 1 === selected ? `❯ ${o}` : `  ${o}`
		);
	const screen = (selected: number) =>
		['Do you want to proceed?', ...options(selected), 'tab to amend · esc to cancel'].join('\n');

	// Only plain "1. Yes" approves this call alone; the other "Yes" rows also
	// allow later calls, which one decision must never grant.
	it('is true only with the selector on plain "1. Yes"', () => {
		expect(permissionApproveSelected(screen(1))).toBe(true);
		expect(permissionApproveSelected(screen(2))).toBe(false);
		expect(permissionApproveSelected(screen(3))).toBe(false);
	});
});

describe('permissionAmendmentText', () => {
	// Each control character is a keystroke to the TUI: a newline would send
	// the amendment early, an Esc would cancel the prompt.
	it('types a reason as one line with no control characters', () => {
		expect(permissionAmendmentText('Denied.\nRun\u001b[2J it\r\tlater ')).toBe(
			'Denied. Run [2J it later'
		);
	});

	it('falls back for an empty reason and bounds a long one', () => {
		expect(permissionAmendmentText(' \n ')).toBe(PERMISSION_REFUSAL_REASON);
		const long = permissionAmendmentText('x'.repeat(PERMISSION_REASON_MAX_CHARS * 2));
		expect(long).toHaveLength(PERMISSION_REASON_MAX_CHARS);
		expect(long.endsWith('...')).toBe(true);
	});
});

describe('permissionPromptBody', () => {
	it('reads the box between the rule above it and the heading', () => {
		const screen = [
			'⏺ earlier conversation: rm -rf /',
			'─'.repeat(40),
			' Bash command',
			' List files',
			' │ ls -la',
			'Do you want to proceed?',
			'❯ 1. Yes',
			'  2. No',
		].join('\n');
		expect(permissionPromptBody(screen)).toBe(
			[' Bash command', ' List files', ' │ ls -la'].join('\n')
		);
	});
});

describe('matchPromptedCall', () => {
	const bash = (id: string, command: string, description = 'run it'): PromptedToolCall => ({
		id,
		name: 'Bash',
		input: { command, description },
	});
	const body = (...rows: string[]) => [' Bash command', ...rows].join('\n');

	it('matches a call by its command, even one that wraps', () => {
		const call = bash('b1', 'echo ' + 'a'.repeat(100));
		const wrapped = body(' │ echo ' + 'a'.repeat(60), ' │ ' + 'a'.repeat(40));
		expect(matchPromptedCall([bash('b0', 'ls'), call], wrapped)).toBe(call);
	});

	// A PreToolUse hook can rewrite the command the prompt shows (RTK turns
	// `cat f` into `rtk read f`); the description is left alone.
	it('matches a hook-rewritten command by its description', () => {
		const call = bash('b1', 'cat made.txt', 'Print contents of made.txt');
		expect(
			matchPromptedCall([call], body(' Print contents of made.txt', ' │ rtk read made.txt'))
		).toBe(call);
	});

	it('matches a file tool by its file name', () => {
		const write: PromptedToolCall = {
			id: 'w1',
			name: 'Write',
			input: { file_path: '/p/notes.txt' },
		};
		expect(matchPromptedCall([bash('b0', 'ls'), write], ' Create file\n notes.txt')).toBe(write);
	});

	// Asking the user about the wrong call would approve one they never saw.
	it('refuses to guess between two different calls the prompt fits', () => {
		const calls = [
			bash('b1', 'make build', 'Build it'),
			bash('b2', 'make build && rm -rf out', 'Build it'),
		];
		expect(matchPromptedCall(calls, body(' Build it', ' │ make build && rm -rf out'))).toBeNull();
	});

	it('takes the first of the same call made twice', () => {
		const calls = [bash('b1', 'ls'), bash('b2', 'ls')];
		expect(matchPromptedCall(calls, body(' run it', ' │ ls'))).toBe(calls[0]);
	});

	it('takes a lone call that shows nothing to check, such as an MCP tool', () => {
		const mcp: PromptedToolCall = { id: 'm1', name: 'mcp__srv__tool', input: { q: 1 } };
		const task: PromptedToolCall = { id: 't1', name: 'Task', input: { prompt: 'go' } };
		expect(matchPromptedCall([task, mcp], ' Tool use\n srv - tool (MCP)')).toBe(mcp);
	});

	// The prompt's own call may not have reached the transcript yet: a lone
	// open call that does not fit is some other call.
	it('never takes a lone call whose command the prompt does not show', () => {
		expect(
			matchPromptedCall([bash('b1', 'npm test', 'Run tests')], body(' Remove out', ' │ rm -rf out'))
		).toBeNull();
	});
});
