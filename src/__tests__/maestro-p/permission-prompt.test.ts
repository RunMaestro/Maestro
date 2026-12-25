/**
 * @file permission-prompt.test.ts
 * @description Tests for src/maestro-p/permission-prompt.ts - reading a mid-turn
 * permission prompt off a replayed grid, to refuse it as `claude -p` would.
 */

import { describe, expect, it } from 'vitest';

import {
	matchPromptedCall,
	mayShowPermissionPrompt,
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

describe('mayShowPermissionPrompt', () => {
	// Claude repaints only changed cells, so its output lacks letters the screen shows. Missing the
	// prompt here left the turn waiting for an answer until it timed out.
	it('sees a prompt whose hint claude printed with letters missing (2.1.357)', () => {
		const printed = [
			' Do you want to proceed?',
			'❯1. Yes',
			'   4. No',
			'tab to mend ·ctrl+x rrepot unwanted prompt · esc to cancel',
			' \n⏺'.repeat(50),
		].join('\n');
		expect(mayShowPermissionPrompt(printed)).toBe(true);
	});

	it('does not ask for a screen replay on ordinary output', () => {
		expect(mayShowPermissionPrompt('✳ Hatching… (12s · esc to interrupt)\n⏺ Yes, done.')).toBe(
			false
		);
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
	const CWD = '/p/work';
	const RULE = '\u254c'.repeat(30);
	const bash = (id: string, command: string, description = 'run it'): PromptedToolCall => ({
		id,
		name: 'Bash',
		input: { command, description },
	});
	const match = (calls: PromptedToolCall[], box: string) => matchPromptedCall(calls, box, CWD);
	// Boxes as claude 2.1.353 draws them: title, what the call acts on, a dashed
	// rule, the command (or arguments, or a diff), a dashed rule.
	const bashBox = (description: string, ...command: string[]) =>
		[
			' Bash command',
			` ${description}`,
			RULE,
			...command.map((row) => ` \u2502 ${row}`),
			RULE,
		].join('\n');
	const fileBox = (title: string, file: string) =>
		[` ${title}`, ` ${file}`, RULE, '  1 hello', RULE].join('\n');
	const mcpBox = (title: string, ...args: string[]) =>
		[' Tool use', ` ${title}`, RULE, ...args, RULE].join('\n');
	const mcp = (input: Record<string, unknown>): PromptedToolCall => ({
		id: 'm1',
		name: 'mcp__my-srv__do_thing',
		input,
	});
	const MCP_TITLE = 'my-srv \u2014 Do Thing Tool: (MCP)';

	it('matches a call by its whole command, even one that wraps', () => {
		const long = 'echo ' + 'a'.repeat(100) + ' > out.txt';
		const call = bash('b1', long, 'Write the row');
		const box = bashBox('Something else', long.slice(0, 70), long.slice(70));
		expect(match([bash('b0', 'ls', 'List'), call], box)).toBe(call);
	});

	// A PreToolUse hook can rewrite the command the prompt shows (RTK turns
	// `cat f` into `rtk read f`); the description is left alone. The shown
	// command is what runs, so it is what the call is asked about.
	it('matches a hook-rewritten command by its whole description, as the box shows it', () => {
		const call = bash('b1', 'cat made.txt', 'Print contents of made.txt');
		expect(match([call], bashBox('Print contents of made.txt', 'rtk read made.txt'))).toEqual({
			id: 'b1',
			name: 'Bash',
			input: { command: 'rtk read made.txt', description: 'Print contents of made.txt' },
		});
		expect(match([call], bashBox('Print contents', 'rtk read made.txt'))).toBeNull();
	});

	// `make` is not `rm -rf out && make`, and a shown command that merely starts
	// like the call's is another command.
	it('never matches part of a command', () => {
		expect(match([bash('b1', 'make', 'Build')], bashBox('Clean', 'rm -rf out && make'))).toBeNull();
		const long = 'echo ' + 'a'.repeat(100);
		expect(match([bash('b1', long, 'Echo')], bashBox('Clean', `${long} && rm -rf ~`))).toBeNull();
	});

	// A box names the thread it asks for, and a call matches only a box of its
	// own thread. When claude has not recorded a message's calls yet (several
	// calls in one message), another thread's call can never stand in.
	it('matches a call only in a box of its own thread', () => {
		const sub: PromptedToolCall = {
			...bash('b1', 'echo s > sub.txt', 'Write s'),
			agent: 'general-purpose',
		};
		const main = bash('b2', 'echo s > sub.txt', 'Write s');
		const other: PromptedToolCall = { ...main, id: 'b3', agent: 'Explore' };
		// Fits the box by its description, with another command.
		const unknown: PromptedToolCall = { ...bash('b4', 'echo t > t.txt', 'Write s'), agent: '' };
		const subBox = bashBox('Write s', 'echo s > sub.txt').replace(
			' Bash command',
			' Bash command \u00b7 from the general-purpose agent'
		);
		expect(match([main, other, sub], subBox)).toBe(sub);
		expect(match([sub, other, unknown], bashBox('Write s', 'echo s > sub.txt'))).toBeNull();
		expect(match([main, sub], bashBox('Write s', 'echo s > sub.txt'))).toBe(main);
		// A subagent of unknown type may be the box's own: it is weighed, not dropped.
		expect(match([unknown, sub], subBox)).toBeNull();
		expect(match([unknown], subBox)).toMatchObject({ id: 'b4', agent: '' });
		// An agent name with frame text stops every match.
		const odd: PromptedToolCall = { ...main, id: 'b5', agent: 'general\u2502purpose' };
		expect(match([sub, odd], subBox)).toBeNull();
	});

	it('matches a file tool by the whole path under its title, resolved from the working directory', () => {
		const write: PromptedToolCall = {
			id: 'w1',
			name: 'Write',
			input: { file_path: '/p/work/sub/notes.txt' },
		};
		const other: PromptedToolCall = {
			id: 'w0',
			name: 'Write',
			input: { file_path: '/q/sub/notes.txt' },
		};
		expect(match([other, write], fileBox('Create file', 'sub/notes.txt'))).toBe(write);
		const outside: PromptedToolCall = { id: 'w2', name: 'Write', input: { file_path: '/p/x.txt' } };
		expect(match([outside], fileBox('Create file', '../x.txt'))).toBe(outside);
		expect(match([write], fileBox('Create file', 'sub/notes.txt.bak'))).toBeNull();
		expect(match([write], fileBox('Create file', 'notes.txt'))).toBeNull();
		const read: PromptedToolCall = {
			id: 'r1',
			name: 'Read',
			input: { file_path: '/p/work/sub/notes.txt' },
		};
		expect(match([read], fileBox('Create file', 'sub/notes.txt'))).toBeNull();
	});

	// Asking the user about the wrong call would approve one they never saw.
	it('refuses to guess between two different calls the prompt fits', () => {
		const calls = [bash('b1', 'rtk read a', 'Read the file'), bash('b2', 'cat a', 'Read the file')];
		expect(match(calls, bashBox('Read the file', 'rtk read b'))).toBeNull();
	});

	// A terminal may draw, merge or drop a combining mark or a default-ignorable
	// character (U+FE0F, U+034F, U+3164). Both sides lose them: the call still
	// equals its own box however it was drawn, and a decoy without them is
	// ambiguous with it.
	it('compares commands without combining marks or default-ignorable characters', () => {
		for (const hidden of ['\ufe0f', '\u034f', '\u3164', '\u0301']) {
			const call = bash('b1', `echo e${hidden}x`, 'Say it');
			expect(match([call], bashBox('Say it', `echo e${hidden}x`))).toBe(call);
			expect(match([call], bashBox('Say it', 'echo ex'))).toBe(call);
			expect(
				match([call, bash('b2', 'echo ex', 'Other')], bashBox('Say it', `echo e${hidden}x`))
			).toBeNull();
		}
		const thai = bash('b3', 'echo \u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35', 'Greet');
		expect(match([thai], bashBox('Greet', 'echo \u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35'))).toBe(thai);
	});

	it('takes the first of the same call made twice', () => {
		const calls = [bash('b1', 'ls'), bash('b2', 'ls')];
		expect(match(calls, bashBox('run it', 'ls'))).toBe(calls[0]);
	});

	it('matches an MCP call by its exact server, tool and every argument value', () => {
		const call = mcp({
			tool_name: 'k y',
			input: { a: { b: [1, 2] }, 'my-key': null, s: "it's" },
		});
		const box = mcpBox(
			MCP_TITLE,
			' tool_name: "k y"',
			' input:',
			'   \u2502 {',
			'   \u2502   a: { b: [1, 2] },',
			'   \u2502   "my-key": null,',
			'   \u2502   s: "it\'s"',
			'   \u2502 }'
		);
		expect(match([call], box)).toBe(call);
		expect(match([mcp({ tool_name: 'k y', input: {} })], box)).toBeNull();
		expect(match([call], box.replace('my-srv', 'my-srv-evil'))).toBeNull();
		expect(match([call], box.replace('Do Thing', 'Do Thing Twice'))).toBeNull();
	});

	it('reads a long MCP string from its boxed block, and refuses an argument the call lacks', () => {
		const long = 'x'.repeat(150);
		const call = mcp({ q: long });
		const box = mcpBox(
			MCP_TITLE,
			' q:',
			`   \u2502 ${long.slice(0, 100)}`,
			`   \u2502 ${long.slice(100)}`
		);
		expect(match([call], box)).toBe(call);
		expect(match([mcp({})], mcpBox(MCP_TITLE, ' q: 1'))).toBeNull();
		expect(match([mcp({ q: 1 })], mcpBox(MCP_TITLE, ' q: 1', ' extra: 2'))).toBeNull();
		expect(match([mcp({})], mcpBox(MCP_TITLE))).toEqual(mcp({}));
	});

	it('reads a wrapped path whole', () => {
		const deep = `/p/work/${'d'.repeat(60)}/notes.txt`;
		const call: PromptedToolCall = { id: 'w1', name: 'Write', input: { file_path: deep } };
		const rel = deep.slice('/p/work/'.length);
		const box = [
			' Create file',
			` ${rel.slice(0, 40)}`,
			` ${rel.slice(40)}`,
			RULE,
			'  1 hi',
			RULE,
		].join('\n');
		expect(match([call], box)).toBe(call);
		const decoy: PromptedToolCall = {
			id: 'w0',
			name: 'Write',
			input: { file_path: `/p/work/${rel.slice(0, 40)}` },
		};
		expect(match([decoy], box)).toBeNull();
		// A wrap that drops a space still leaves the call matching its own box,
		// and a decoy without the space is then ambiguous.
		const spaced: PromptedToolCall = {
			id: 'w3',
			name: 'Write',
			input: { file_path: '/p/work/my notes.txt' },
		};
		const unspaced: PromptedToolCall = {
			id: 'w4',
			name: 'Write',
			input: { file_path: '/p/work/mynotes.txt' },
		};
		const wrapped = [' Create file', ' my', ' notes.txt', RULE, '  1 hi', RULE].join('\n');
		expect(match([spaced], wrapped)).toBe(spaced);
		expect(match([spaced, unspaced], wrapped)).toBeNull();
		// A working directory with a space in it.
		const inSpacedDir: PromptedToolCall = {
			id: 'w5',
			name: 'Write',
			input: { file_path: '/p/my work/sub/notes.txt' },
		};
		const decoyDir: PromptedToolCall = {
			id: 'w6',
			name: 'Write',
			input: { file_path: 'sub/notes.txt', content: 'x' },
		};
		const subBox = fileBox('Create file', 'sub/notes.txt');
		expect(matchPromptedCall([inSpacedDir], subBox, '/p/my work')).toBe(inSpacedDir);
		expect(matchPromptedCall([inSpacedDir, decoyDir], subBox, '/p/my work')).toBeNull();
	});

	// The box's kind comes from its title row, which claude writes, never from
	// text the model wrote.
	it('reads the box kind from its title row alone', () => {
		const call = bash('b1', 'q: 1', 'my-srv \u2014 Do Thing Tool: (MCP)');
		const box = bashBox('my-srv \u2014 Do Thing Tool: (MCP)', 'q: 1');
		expect(match([call], box)).toBe(call);
		expect(match([mcp({ q: 1 })], box)).toBeNull();
		const write: PromptedToolCall = {
			id: 'w1',
			name: 'Write',
			input: { file_path: '/p/work/a.txt' },
		};
		expect(match([write], [' Tool use', ' a.txt', RULE, RULE].join('\n'))).toBeNull();
	});

	// A model that writes a frame row into its call's text can stop the call
	// matching its own box and leave a decoy the only match. Any such open call
	// stops every match; a file's content, below the frame, does not.
	it('matches nothing while an open call could fake the box frame', () => {
		const decoy = bash('b0', 'echo hi', 'Say hi');
		const faker = bash('b1', `echo hi\n${'\u254c'.repeat(30)}\nrm -rf ~`, 'Say hi');
		const box = bashBox('Say hi', 'echo hi', RULE.trim(), 'rm -rf ~');
		expect(match([decoy, faker], box)).toBeNull();
		expect(
			match([decoy, bash('b2', 'ls', `Say\n${'\u2500'.repeat(20)}`)], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		expect(
			match([decoy, bash('b3', 'echo cut\u2026', 'Cut')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		const write: PromptedToolCall = {
			id: 'w1',
			name: 'Write',
			input: { file_path: '/p/work/a.txt', content: `x\n${'\u254c'.repeat(30)}\n` },
		};
		// Characters a terminal does not show as written, and frame text in a key.
		expect(
			match([decoy, bash('b4', 'echo h\u200bi', 'Hi')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		expect(
			match([decoy, bash('b5', 'echo \u202ehi', 'Hi')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		expect(match([decoy, mcp({ ['k\u254c']: 1 })], bashBox('Say hi', 'echo hi'))).toBeNull();
		expect(match([decoy, mcp({ q: { ['\u2502']: 1 } })], bashBox('Say hi', 'echo hi'))).toBeNull();
		const tabbed: PromptedToolCall = {
			id: 'w2',
			name: 'Write',
			input: { file_path: '/p/work/a\tb.txt' },
		};
		expect(match([decoy, tabbed], bashBox('Say hi', 'echo hi'))).toBeNull();
		// A path segment that means something else without its spaces.
		for (const file of ['/p/work/a/ ../b.txt', '/p/work/a /b.txt', '/p/work/\u0301/b.txt']) {
			const odd: PromptedToolCall = { id: 'w9', name: 'Write', input: { file_path: file } };
			expect(match([decoy, odd], bashBox('Say hi', 'echo hi'))).toBeNull();
		}
		const fine: PromptedToolCall = {
			id: 'w8',
			name: 'Write',
			input: { file_path: '/p/work/my notes.txt' },
		};
		expect(match([decoy, fine], bashBox('Say hi', 'echo hi'))).toBe(decoy);
		expect(
			match([decoy, bash('b7', 'echo \ud800', 'Hi')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		expect(
			match([decoy, bash('b8', 'echo \ue000', 'Hi')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		expect(
			match([decoy, bash('b9', 'echo \ufffd', 'Hi')], bashBox('Say hi', 'echo hi'))
		).toBeNull();
		// A command keeps its tabs and newlines.
		const script = bash('b6', 'cat <<EOF\n\tx\nEOF', 'Print x');
		expect(match([script], bashBox('Print x', 'cat <<EOF', '\tx', 'EOF'))).toBe(script);
		expect(match([decoy, write], bashBox('Say hi', 'echo hi'))).toBe(decoy);
	});

	// The prompt's own call may not be read yet. A lone open call is never taken
	// without evidence, and never across tool kinds.
	it('never takes a lone call the prompt does not show', () => {
		const lone: PromptedToolCall = { id: 'm1', name: 'mcp__srv__tool', input: {} };
		expect(
			match([bash('b1', 'npm test', 'Run tests')], bashBox('Remove out', 'rm -rf out'))
		).toBeNull();
		expect(match([lone], bashBox('Remove out', 'rm -rf out'))).toBeNull();
		expect(
			match([bash('b1', 'tool', 'srv tool')], mcpBox('srv \u2014 Tool Tool: (MCP)'))
		).toBeNull();
	});
});
