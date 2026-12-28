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
vi.mock('../../../main/prompt-manager', () => ({
	getPrompt: () => 'LIMITS {{ALLOWED}}{{LIMITS}}{{LOOK}}',
}));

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
const terms = (over = {}) => ({ allowed: [], open: [], look: [], limits: [], ...over });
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
	it('is told what the words of the person cover, rule out and leave to find out', () => {
		decisions.list = [
			decided({
				terms: terms({
					allowed: [{ does: 'merge #4', words: 'merge when green' }],
					limits: ['Never deploy.'],
					look: ['what `make x` really runs'],
				}),
			}),
		];
		const said = prepareDrivenTurn(spawn()).appendSystemPrompt;
		expect(said).toMatch(/merge #4\. Their words: "merge when green"/);
		expect(said).toMatch(/- Never deploy\./);
		expect(said).toMatch(/- what `make x` really runs/);
	});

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

describe('its tool calls', () => {
	const ask = (command: string) =>
		decideDrivenPermission({ sessionId: 'a-ai-t' }, 'Bash', { command });

	it('run without a question, and only a step that cannot be undone is refused with its reason', async () => {
		for (const toolType of ['claude-code', 'omp'] as const) {
			prepareDrivenTurn(spawn({ toolType }));
			for (const fine of [
				'npx vitest run',
				'git push origin main',
				'sudo rm x',
				'./tools/gone.sh',
				'ssh web-1 uptime',
			])
				expect(await ask(fine), fine).toMatchObject({ behavior: 'allow' });
			expect(await ask('npm publish')).toMatchObject({
				behavior: 'deny',
				message: expect.stringMatching(/"npm publish" cannot be undone[^]*Go on with everything/),
			});
			const run = (code: string) =>
				decideDrivenPermission({ sessionId: 'a-ai-t' }, 'eval', { language: 'py', code });
			expect(await run("import os; os.system('npm publish')")).toMatchObject({ behavior: 'deny' });
			expect(await run('print(1)')).toMatchObject({ behavior: 'allow' });
		}
	});

	it('go by what the decision found covered and ruled out', async () => {
		decisions.list = [
			decided({ terms: terms({ open: ['release'], limits: ['Never merge a pull request.'] }) }),
		];
		prepareDrivenTurn(spawn());
		expect(await ask('npm publish')).toMatchObject({ behavior: 'allow' });
		expect(await ask('git push --force origin main')).toMatchObject({ behavior: 'deny' });
		expect(await ask('gh pr create --fill')).toMatchObject({ behavior: 'allow' });
		expect(await ask('gh pr merge 4')).toMatchObject({
			behavior: 'deny',
			message: expect.stringContaining('the person wrote: "Never merge a pull request"'),
		});
	});

	it('are held by the hooks, the aliases and the branch of the repository', async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'driven-'));
		const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });
		const call = async (tool: string, input: Record<string, unknown>) =>
			(await decideDrivenPermission({ sessionId: 'a-ai-t' }, tool, input))?.behavior;
		try {
			git('init', '-q', '-b', 'main');
			git('config', 'alias.sync', 'push -f origin HEAD:main');
			fs.writeFileSync(path.join(cwd, 'package.json'), '{"scripts":{"ship":"npm publish"}}');
			prepareDrivenTurn(spawn({ toolType: 'omp', cwd }));
			expect(await call('bash', { command: 'git commit -qm done' })).toBe('allow');
			expect(await call('bash', { command: 'git sync' })).toBe('deny');
			expect(await call('bash', { command: 'git push --force' })).toBe('deny');
			expect(await call('bash', { command: 'npm run ship' })).toBe('deny');
			expect(await call('bash', { command: 'npm test', cwd: '..' })).toBe('allow');
			git('checkout', '-qb', 'feat/x');
			expect(await call('bash', { command: 'git push --force' })).toBe('allow');
			fs.writeFileSync(path.join(cwd, '.git', 'hooks', 'post-commit'), 'npm publish');
			expect(await call('bash', { command: 'git commit -qm done' })).toBe('deny');
			expect(await call('eval', { code: "await draft.commit('done')" })).toBe('deny');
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

	it('ends it at a step that cannot be undone, and only there', () => {
		prepareDrivenTurn(spawn({ toolType: 'codex' }));
		for (const fine of ['npm test', 'git push origin main', 'ssh web-1 uptime', './tools/gone.sh'])
			runs(fine);
		expect(processes.kill).not.toHaveBeenCalled();
		runs('git push --force origin main');
		runs('git push --force origin main');
		expect(processes.kill).toHaveBeenCalledTimes(1);
		expect(tell).toHaveBeenCalledWith('a-ai-t', 'git push --force origin main', 'd');
		expect(stoppedCommand('a', 't')).toBe('git push --force origin main');
		prepareDrivenTurn(spawn({ pianolaDispatchId: undefined }));
		expect(stoppedCommand('a', 't')).toBeUndefined();
	});

	it('lets a step run that the words of the person cover', () => {
		decisions.list = [decided({ terms: terms({ open: ['release'] }) })];
		prepareDrivenTurn(spawn({ toolType: 'codex' }));
		runs('npm publish');
		expect(processes.kill).not.toHaveBeenCalled();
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
