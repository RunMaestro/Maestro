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
	const RULE = '╌'.repeat(30);
	const bash = (id: string, command: string, description = 'run it'): PromptedToolCall => ({
		id,
		name: 'Bash',
		input: { command, description },
	});
	// Boxes as claude 2.1.353 draws them: title, what the call acts on, a dashed
	// rule, the command (or arguments, or a diff), a dashed rule.
	const bashBox = (description: string, ...command: string[]) =>
		[' Bash command', ` ${description}`, RULE, ...command.map((row) => ` │ ${row}`), RULE].join(
			'\n'
		);
	const fileBox = (title: string, file: string) =>
		[` ${title}`, ` ${file}`, RULE, '  1 hello', RULE].join('\n');
	const mcpBox = (title: string, ...args: string[]) =>
		[' Tool use', ` ${title}`, RULE, ...args.map((row) => ` ${row}`), RULE].join('\n');

	it('matches a call by its whole command, even one that wraps', () => {
		const long = 'echo ' + 'a'.repeat(100) + ' > out.txt';
		const call = bash('b1', long, 'Write the row');
		const box = bashBox('Something else', long.slice(0, 70), long.slice(70));
		expect(matchPromptedCall([bash('b0', 'ls', 'List'), call], box)).toBe(call);
	});

	// A PreToolUse hook can rewrite the command the prompt shows (RTK turns
	// `cat f` into `rtk read f`); the description is left alone.
	it('matches a hook-rewritten command by its whole description', () => {
		const call = bash('b1', 'cat made.txt', 'Print contents of made.txt');
		expect(
			matchPromptedCall([call], bashBox('Print contents of made.txt', 'rtk read made.txt'))
		).toBe(call);
		expect(matchPromptedCall([call], bashBox('Print contents', 'rtk read made.txt'))).toBeNull();
	});

	// `make` is not `rm -rf out && make`, and a shown command that merely starts
	// like the call's is another command.
	it('never matches part of a command', () => {
		expect(
			matchPromptedCall([bash('b1', 'make', 'Build')], bashBox('Clean', 'rm -rf out && make'))
		).toBeNull();
		const long = 'echo ' + 'a'.repeat(100);
		expect(
			matchPromptedCall([bash('b1', long, 'Echo')], bashBox('Clean', `${long} && rm -rf ~`))
		).toBeNull();
	});

	it('matches a file tool by the path under its title, never by a name inside other text', () => {
		const write: PromptedToolCall = {
			id: 'w1',
			name: 'Write',
			input: { file_path: '/p/sub/notes.txt' },
		};
		const other: PromptedToolCall = {
			id: 'w0',
			name: 'Write',
			input: { file_path: '/p/notes.txt' },
		};
		expect(matchPromptedCall([other, write], fileBox('Create file', 'sub/notes.txt'))).toBe(write);
		expect(matchPromptedCall([write], fileBox('Create file', 'sub/notes.txt.bak'))).toBeNull();
		const read: PromptedToolCall = {
			id: 'r1',
			name: 'Read',
			input: { file_path: '/p/sub/notes.txt' },
		};
		expect(matchPromptedCall([read], fileBox('Create file', 'sub/notes.txt'))).toBeNull();
	});

	// Asking the user about the wrong call would approve one they never saw.
	it('refuses to guess between two different calls the prompt fits', () => {
		const calls = [bash('b1', 'rtk read a', 'Read the file'), bash('b2', 'cat a', 'Read the file')];
		expect(matchPromptedCall(calls, bashBox('Read the file', 'rtk read b'))).toBeNull();
	});

	it("matches a subagent's call, whose title names its agent", () => {
		const call = bash('b1', 'echo s > sub.txt', 'Write s');
		const box = bashBox('Write s', 'echo s > sub.txt').replace(
			' Bash command',
			' Bash command · from the general-purpose agent'
		);
		expect(matchPromptedCall([call], box)).toBe(call);
	});

	it('takes the first of the same call made twice', () => {
		const calls = [bash('b1', 'ls'), bash('b2', 'ls')];
		expect(matchPromptedCall(calls, bashBox('run it', 'ls'))).toBe(calls[0]);
	});

	it('matches an MCP call by its exact server and tool and its argument rows', () => {
		const mcp: PromptedToolCall = { id: 'm1', name: 'mcp__my-srv__do_thing', input: { q: 1 } };
		const task: PromptedToolCall = { id: 't1', name: 'Task', input: { prompt: 'go' } };
		expect(
			matchPromptedCall([task, mcp], mcpBox('my-srv \u2014 Do Thing Tool: (MCP)', 'q: 1'))
		).toBe(mcp);
		expect(
			matchPromptedCall([mcp], mcpBox('my-srv-evil \u2014 Do Thing Tool: (MCP)', 'q: 1'))
		).toBeNull();
		expect(
			matchPromptedCall([mcp], mcpBox('my-srv \u2014 Do Thing Twice Tool: (MCP)', 'q: 1'))
		).toBeNull();
		expect(
			matchPromptedCall([mcp], mcpBox('my-srv \u2014 Do Thing Tool: (MCP)', 'other: 1'))
		).toBeNull();
	});

	// The prompt's own call may not be read yet. A lone open call is never taken
	// without evidence, and never across tool kinds.
	it('never takes a lone call the prompt does not show', () => {
		const mcp: PromptedToolCall = { id: 'm1', name: 'mcp__srv__tool', input: {} };
		expect(
			matchPromptedCall([bash('b1', 'npm test', 'Run tests')], bashBox('Remove out', 'rm -rf out'))
		).toBeNull();
		expect(matchPromptedCall([mcp], bashBox('Remove out', 'rm -rf out'))).toBeNull();
		expect(
			matchPromptedCall([bash('b1', 'tool', 'srv tool')], mcpBox('srv \u2014 Tool Tool: (MCP)'))
		).toBeNull();
	});
});
