import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const decisions = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../../../main/pianola/pianola-store-main', () => ({
	readDecisions: () => decisions.list,
}));
vi.mock('../../../main/prompt-manager', () => ({ getPrompt: () => 'LIMITS {{SHARING}}' }));

import {
	decideDrivenPermission,
	prepareDrivenTurn,
	stoppedCommand,
	watchDrivenTurns,
} from '../../../main/pianola/pianola-driven-turn';
import type { SpawnProcessConfig } from '../../../main/ipc/handlers/process/spawn-types';

const decided = (over = {}, source = 'manager') => ({
	id: 'd',
	drive: { version: 1, outcome: 'send', reason: '', ...over },
	lifecycle: { source: { kind: source } },
});
const spawn = (over: Partial<SpawnProcessConfig> = {}): SpawnProcessConfig =>
	({
		sessionId: 'a-ai-t',
		toolType: 'claude-code',
		cwd: process.cwd(),
		command: 'claude',
		args: [],
		prompt: 'Go on.',
		permissionMode: 'full',
		pianolaDispatchId: 'd',
		...over,
	}) as SpawnProcessConfig;

beforeEach(() => {
	decisions.list = [decided()];
});

describe('a turn that Pianola starts', () => {
	it('is told the limits and asks, for this turn only', () => {
		const driven = prepareDrivenTurn(spawn());
		expect(driven.permissionMode).toBe('standard');
		expect(driven.appendSystemPrompt).toContain('LIMITS');
		expect(driven.prompt).toBe('Go on.');
		// The next turn of the person has everything back.
		const own = spawn({ pianolaDispatchId: undefined });
		expect(prepareDrivenTurn(own)).toBe(own);
	});

	it('never gives an agent more than it had', () => {
		for (const permissionMode of ['readonly', 'standard'] as const)
			expect(prepareDrivenTurn(spawn({ permissionMode })).permissionMode).toBe(permissionMode);
		const omp = prepareDrivenTurn(spawn({ toolType: 'omp' }));
		expect(omp.permissionMode).toBe('full');
		expect(omp.prompt).toMatch(/LIMITS[\s\S]*Go on\.$/);
	});

	it('leaves the answer of a person alone', () => {
		decisions.list = [decided({}, 'human')];
		const answered = spawn();
		expect(prepareDrivenTurn(answered)).toBe(answered);
	});
});

describe('its permission requests', () => {
	const ask = (command: string) =>
		decideDrivenPermission({ sessionId: 'a-ai-t' }, 'Bash', { command });

	it('are answered for ordinary work, and left to the person for anything risky', async () => {
		prepareDrivenTurn(spawn());
		expect(await ask('npx vitest run')).toMatchObject({ behavior: 'allow' });
		for (const risky of ['npm publish', 'git push origin main', 'sudo rm x', './tools/gone.sh'])
			expect(await ask(risky), risky).toBeNull();
	});

	it('are refused at once where the provider cannot wait for a person', async () => {
		prepareDrivenTurn(spawn({ toolType: 'omp' }));
		expect(await ask('npx vitest run')).toMatchObject({ behavior: 'allow' });
		expect(await ask('git push --force origin main')).toMatchObject({ behavior: 'deny' });
		const run = (code: string) =>
			decideDrivenPermission({ sessionId: 'a-ai-t' }, 'eval', { language: 'py', code });
		expect(await run("import os; os.system('npm publish')")).toMatchObject({ behavior: 'deny' });
		expect(await run('print(1)')).toMatchObject({ behavior: 'allow' });
	});

	it('look at the hooks and aliases of the repository, and at where a push goes', async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'driven-'));
		const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
		const call = async (tool: string, input: Record<string, unknown>) =>
			(await decideDrivenPermission({ sessionId: 'a-ai-t' }, tool, input))?.behavior;
		try {
			git('init', '-q', '-b', 'main');
			git('config', 'alias.sync', 'push origin HEAD:main');
			fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
			prepareDrivenTurn(spawn({ toolType: 'omp', cwd }));
			expect(await call('bash', { command: 'git commit -qm done' })).toBe('allow');
			expect(await call('bash', { command: 'git sync' })).toBe('deny');
			expect(await call('bash', { command: 'npm test', cwd: '..' })).toBe('deny');
			fs.writeFileSync(
				path.join(cwd, '.git', 'hooks', 'post-commit'),
				'git push -q origin HEAD:main'
			);
			expect(await call('bash', { command: 'git commit -qm done' })).toBe('deny');
			expect(await call('eval', { code: "await draft.commit('done')" })).toBe('deny');

			decisions.list = [decided({ branch: 'feat/x', base: 'main' })];
			git('remote', 'add', 'origin', path.join(cwd, 'remote.git'));
			prepareDrivenTurn(spawn({ toolType: 'omp', cwd }));
			expect(await call('bash', { command: 'git push origin feat/x' })).toBe('allow');
			git('config', 'remote.origin.push', 'HEAD:main');
			expect(await call('bash', { command: 'git push' })).toBe('deny');
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	}, 30_000);

	it('are all left to the person when the agent asked anyway', async () => {
		prepareDrivenTurn(spawn({ permissionMode: 'standard' }));
		expect(await ask('npx vitest run')).toBeNull();
	});
});

describe('stopping a turn', () => {
	const processes = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
	const tell = vi.fn();
	watchDrivenTurns(processes as never, tell);
	const runs = (command: string, status = 'running'): boolean =>
		processes.emit('tool-execution', 'a-ai-t', { state: { status, input: { command } } });

	beforeEach(() => vi.clearAllMocks());

	it('kills it at a hard stop and says at which', () => {
		prepareDrivenTurn(spawn({ toolType: 'codex' }));
		runs('npm test');
		expect(processes.kill).not.toHaveBeenCalled();
		runs('git push --force origin main');
		runs('git push --force origin main');
		expect(processes.kill).toHaveBeenCalledTimes(1);
		expect(tell).toHaveBeenCalledWith('a-ai-t', 'git push --force origin main', 'd');
		expect(stoppedCommand('a', 't')).toBe('git push --force origin main');
		prepareDrivenTurn(spawn({ pianolaDispatchId: undefined }));
		expect(stoppedCommand('a', 't')).toBeUndefined();
	});

	it('does not touch a turn of the person, or one that is over', () => {
		prepareDrivenTurn(spawn({ toolType: 'codex', pianolaDispatchId: undefined }));
		runs('npm publish');
		prepareDrivenTurn(spawn({ toolType: 'omp' }));
		processes.emit('exit', 'a-ai-t');
		runs('npm publish');
		expect(processes.kill).not.toHaveBeenCalled();
	});
});
