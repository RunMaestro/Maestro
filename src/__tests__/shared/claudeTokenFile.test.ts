// The lines run in a real bash, because what matters is what the host's shell
// does with the file: which token `claude` gets, and that none is ever printed.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClaudeTokenCheck, buildClaudeTokenLine } from '../../shared/claudeTokenFile';
import {
	buildAccountListScript,
	buildSignInCheckScript,
	readAccountList,
	readSignInCheck,
	type SignInTarget,
} from '../../shared/hostSignIn';

describe('buildClaudeTokenLine', () => {
	it('is for Claude Code and maestro-p only', () => {
		for (const command of ['claude', '/opt/bin/claude', 'maestro-p', 'claude-nightly']) {
			expect(buildClaudeTokenLine(command), command).not.toBeNull();
		}
		for (const command of ['codex', 'git', 'claudette', '/home/claude/bin/codex']) {
			expect(buildClaudeTokenLine(command), command).toBeNull();
		}
	});

	it('yields to a credential or another server the agent was given, not to a blank one', () => {
		for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) {
			expect(buildClaudeTokenLine('claude', { [key]: 'x' }), key).toBeNull();
			expect(buildClaudeTokenLine('claude', { [key]: '' }), key).not.toBeNull();
		}
	});
});

describe.skipIf(process.platform === 'win32')('on a host', () => {
	let home: string;
	let file: string;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-tokens-'));
		file = path.join(home, '.maestro', 'claude-tokens');
		fs.mkdirSync(path.dirname(file));
	});
	afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

	const write = (text: string, mode = 0o600) => {
		fs.writeFileSync(file, text);
		fs.chmodSync(file, mode);
	};
	const bash = (script: string, env: Record<string, string> = {}, input = '') =>
		spawnSync('/bin/bash', ['--norc', '--noprofile', '-s'], {
			env: { PATH: '/usr/bin:/bin', HOME: home, ...env },
			input: `${script}\n${input}`,
			encoding: 'utf8',
		});
	/** The token a `claude` started with `env` would get. */
	const tokenFor = (env: Record<string, string> = {}, hostEnv: Record<string, string> = {}) =>
		bash(
			`${buildClaudeTokenLine('claude', env)}\necho "got:\${CLAUDE_CODE_OAUTH_TOKEN-}"`,
			hostEnv
		).stdout.trim();

	it('gives each account its own token, and the default account when none is named', () => {
		write('# mine\r\n\n.claude=tok-default\r\n .claude-work = tok-work \n.claude-last tok-last');
		expect(tokenFor()).toBe('got:tok-default');
		expect(tokenFor({ CLAUDE_CONFIG_DIR: '/home/me/.claude-work' })).toBe('got:tok-work');
		expect(tokenFor({ CLAUDE_CONFIG_DIR: '~/.claude-last/' })).toBe('got:tok-last');
		expect(tokenFor({ CLAUDE_CONFIG_DIR: '/home/me/.claude-wor' })).toBe('got:');
	});

	it("follows the host's own account and credential when the agent names none", () => {
		write('.claude=tok-default\n.claude-work=tok-work\n');
		expect(tokenFor({}, { CLAUDE_CONFIG_DIR: `${home}/.claude-work` })).toBe('got:tok-work');
		expect(tokenFor({}, { ANTHROPIC_API_KEY: 'key' })).toBe('got:');
		expect(tokenFor({}, { CLAUDE_CODE_OAUTH_TOKEN: 'own' })).toBe('got:own');
	});

	it('does nothing without a file, or with one others can read', () => {
		expect(tokenFor()).toBe('got:');
		write('.claude=tok-default\n', 0o640);
		expect(tokenFor()).toBe('got:');
	});

	it('leaves the prompt waiting on stdin alone, and prints nothing', () => {
		write('.claude=tok-default\n');
		const run = bash(`${buildClaudeTokenLine('claude')}\nexec cat`, {}, 'the prompt');
		expect(run.stdout).toBe('the prompt');
		expect(run.stderr).toBe('');
	});

	it('reports an account with a token, one others can read, and never the token', () => {
		const bin = path.join(home, 'bin');
		fs.mkdirSync(bin);
		fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho \'{"loggedIn":false}\'\nexit 1\n', {
			mode: 0o755,
		});
		fs.mkdirSync(path.join(home, '.claude'));
		const targets = ['.claude', '.claude-work'].map(
			(account): SignInTarget => ({ toolType: 'claude-code', account, remoteId: 'r1' })
		);
		const check = () => {
			const run = bash(buildSignInCheckScript(targets), { PATH: `${bin}:/usr/bin:/bin` });
			expect(run.stdout + run.stderr).not.toContain('tok-');
			return readSignInCheck(targets, run.stdout).map((status) => status.state);
		};
		write('.claude-work=tok-work\n');
		expect(check()).toEqual(['signed-out', 'token']);
		write('.claude-work=tok-work\n', 0o644);
		expect(check()).toEqual(['signed-out', 'token-exposed']);
	});

	it('leaves no token behind in the check shell', () => {
		write('.claude=tok-default\n');
		const run = bash(`${buildClaudeTokenCheck('.claude')}; echo "$_mt_s:$_mt_t"`);
		expect(run.stdout.trim()).toBe('token:');
	});

	it('lists account folders and token accounts, and never a token', () => {
		for (const dir of ['.claude', '.codex-work', '.claudette']) fs.mkdirSync(path.join(home, dir));
		fs.writeFileSync(path.join(home, '.claude-file'), '');
		write('# mine\r\n.claude-token=tok-a\r\ntok-alone\ntok-b=.claude-swapped\n.claude-last tok-c');
		const run = bash(buildAccountListScript());
		expect(run.stdout + run.stderr).not.toContain('tok-');
		expect(readAccountList(run.stdout)).toEqual(
			new Set(['.claude', '.codex-work', '.claude-token', '.claude-last'])
		);
	});

	it('does not list a line that ran its token into the account name', () => {
		const long = 'x'.repeat(80);
		write(
			`.claude-work:sk-ant-oat01-a\n.claude-work-sk-ant-oat01-b\n.claude-work,tok-c\n.claude-${long}\n.claude-ok=tok-d\n`
		);
		const run = bash(buildAccountListScript());
		expect(run.stdout + run.stderr).not.toMatch(/sk-ant|tok-|xxxx/);
		expect(readAccountList(run.stdout)).toEqual(new Set(['.claude-ok']));
	});

	it('lists nothing on a host with no accounts and no token file', () => {
		const run = bash(buildAccountListScript());
		expect(run.stderr).toBe('');
		expect(readAccountList(run.stdout)).toEqual(new Set());
	});
});
