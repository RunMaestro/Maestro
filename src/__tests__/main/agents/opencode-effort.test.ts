import * as fs from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/maestro-lib/launch/exec-file', () => ({ execFileNoThrow: vi.fn() }));
vi.mock('../../../shared/maestro-lib/launch/path-prober', () => ({
	getExpandedEnv: () => ({ PATH: '/usr/bin' }),
}));

import { clearOpenCodeEffortCache, withEffortSupport } from '../../../main/agents/opencode-effort';
import { buildSpawnSpec } from '../../../main/cue/cue-spawn-builder';
import { parseInvocation } from '../../../main/process-manager/spawners/OpencodeServerSpawner';
import { execFileNoThrow } from '../../../shared/maestro-lib/launch/exec-file';
import { openCodeEffortForm } from '../../../shared/opencodeModelVariant';

const exec = vi.mocked(execFileNoThrow);

const API_MODELS = JSON.stringify({
	data: [{ providerID: 'synthetic', id: 'ergo', variants: [{ id: 'low' }, { id: 'high' }] }],
});
// The shape `opencode models --verbose` prints on 1.1.1 and 1.19.6.
const VERBOSE_MODELS = [
	'synthetic/ergo',
	JSON.stringify({ id: 'ergo', variants: { low: { reasoningEffort: 'low' }, high: {} } }, null, 2),
	'ollama/gemma4:latest',
	JSON.stringify({ id: 'gemma4:latest', variants: {} }, null, 2),
	'',
].join('\n');

/** An install that answers only the commands its version has. */
function install(version: string, models = { api: API_MODELS, verbose: VERBOSE_MODELS }) {
	exec.mockImplementation(async (_command, args = []) => {
		const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
		if (args[0] === '--version') return ok(version);
		if (args[0] === 'api' && version.includes('v2.')) return ok(models.api);
		if (args[0] === 'models' && !version.includes('v2.')) return ok(models.verbose);
		return { stdout: '', stderr: 'unknown command', exitCode: 1 };
	});
}

const turn = { sessionCustomModel: 'synthetic/ergo', sessionCustomEffort: 'high' };
const local = { command: '/bin/opencode', remote: false };

beforeEach(() => {
	exec.mockReset();
	clearOpenCodeEffortCache();
});

describe('openCodeEffortForm', () => {
	it.each([
		['opencode v2.5.1\n', 'model'],
		['1.19.6\n', 'flag'],
		['1.1.1', 'flag'],
		['1.1.0', null],
		['1.0.224', null],
		['', null],
	])('reads %j as %s', (version, form) => {
		expect(openCodeEffortForm(version)).toBe(form);
	});
});

describe('withEffortSupport', () => {
	it('reads the levels of a 2.x install from its API', async () => {
		install('opencode v2.5.1\n');
		const { effortSupport } = await withEffortSupport('opencode', local, turn);
		expect(effortSupport?.form).toBe('model');
		expect(effortSupport?.levelsFor('synthetic/ergo')).toEqual(['low', 'high']);
	});

	it('reads the levels of a 1.x install from its verbose model list', async () => {
		install('1.19.6\n', { api: '', verbose: VERBOSE_MODELS.replace(/\n/g, '\r\n') });
		const { effortSupport } = await withEffortSupport('opencode', local, turn);
		expect(effortSupport?.form).toBe('flag');
		expect(effortSupport?.levelsFor('synthetic/ergo#low')).toEqual(['low', 'high']);
		expect(effortSupport?.levelsFor('ollama/gemma4:latest')).toEqual([]);
		expect(effortSupport?.levelsFor('synthetic/unlisted')).toBeUndefined();
	});

	it.each(['1.1.0\n', 'garbage'])('gives no answer for version %j', async (version) => {
		install(version);
		expect(await withEffortSupport('opencode', local, turn)).toBe(turn);
	});

	it('runs nothing for a remote turn, another provider, or a turn with no effort or model', async () => {
		install('opencode v2.5.1\n');
		expect(await withEffortSupport('opencode', { ...local, remote: true }, turn)).toBe(turn);
		expect(await withEffortSupport('codex', local, turn)).toBe(turn);
		await withEffortSupport('opencode', local, { sessionCustomModel: 'synthetic/ergo' });
		await withEffortSupport('opencode', local, { sessionCustomEffort: 'high' });
		expect(exec).not.toHaveBeenCalled();
	});

	it('shares one read per binary, and asks again when the model was not listed', async () => {
		install('opencode v2.5.1\n', { api: '{"data":[]}', verbose: '' });
		await withEffortSupport('opencode', local, turn);
		install('opencode v2.5.1\n');
		exec.mockClear();
		await withEffortSupport('opencode', local, turn);
		await withEffortSupport('opencode', local, turn);
		expect(exec).toHaveBeenCalledTimes(2);
		await withEffortSupport('opencode', { ...local, command: '/other/opencode' }, turn);
		expect(exec).toHaveBeenCalledTimes(4);
	});
});

describe('spawn paths', () => {
	const cueArgs = async (extra: Record<string, unknown> = {}) => {
		const result = await buildSpawnSpec(
			{
				runId: 'run-1',
				session: { id: 's1', name: 'Agent', toolType: 'opencode', cwd: '/p', projectRoot: '/p' },
				toolType: 'opencode',
				projectRoot: '/p',
				timeoutMs: 1000,
				onLog: () => {},
				customModel: turn.sessionCustomModel,
				customEffort: turn.sessionCustomEffort,
				...extra,
			} as unknown as Parameters<typeof buildSpawnSpec>[0],
			'hi'
		);
		if (!result.ok) throw new Error(result.message);
		return result.spec.args;
	};

	it('sends a Cue run its level in the form the installed version reads', async () => {
		install('opencode v2.5.1\n');
		expect(await cueArgs()).toContain('synthetic/ergo#high');

		clearOpenCodeEffortCache();
		install('1.19.6\n');
		const args = await cueArgs();
		expect(args[args.indexOf('--model') + 1]).toBe('synthetic/ergo');
		expect(args[args.indexOf('--variant') + 1]).toBe('high');
	});

	it('leaves the level off a Cue run whose model does not list it', async () => {
		install('opencode v2.5.1\n');
		const args = await cueArgs({ customEffort: 'max' });
		expect(args[args.indexOf('--model') + 1]).toBe('synthetic/ergo');
		expect(args).not.toContain('--variant');
	});

	it('hands the server transport the level from either form', () => {
		const model = { providerID: 'synthetic', modelID: 'ergo' };
		for (const args of [
			['run', '--model', 'synthetic/ergo#high'],
			['run', '--model', 'synthetic/ergo', '--variant', 'high'],
		]) {
			expect(parseInvocation({ args })).toMatchObject({ model, variant: 'high' });
		}
		expect(parseInvocation({ args: ['run', '--model', 'synthetic/ergo'] }).variant).toBeUndefined();
	});

	// A caller that skips withEffortSupport() silently drops every OpenCode level.
	it('has no applyAgentConfigOverrides() caller that skips withEffortSupport()', () => {
		const root = path.resolve(__dirname, '../../../');
		const callers = ['main', 'cli', 'shared/maestro-lib']
			.flatMap((dir) =>
				(fs.readdirSync(path.join(root, dir), { recursive: true }) as string[])
					.filter((file) => file.endsWith('.ts'))
					.map((file) => path.join(root, dir, file))
			)
			.filter((file) =>
				/^(?!\s*(\*|\/\/|export function)).*\bapplyAgentConfigOverrides\(/m.test(
					fs.readFileSync(file, 'utf8')
				)
			);
		expect(callers.length).toBeGreaterThan(5);
		const skipping = callers
			.filter((file) => !fs.readFileSync(file, 'utf8').includes('withEffortSupport('))
			.map((file) => path.relative(root, file).split(path.sep).join('/'))
			.sort();
		expect(skipping).toEqual([
			// Claude, Codex and Pi/OMP runs only: OpenCode never takes these paths.
			'cli/services/native-sdk-agent.ts',
			// Names no agent, model or effort: it converts a transcript and runs no turn.
			'main/provider-translation-ssh.ts',
			// Reuses the overrides router.ts resolved for the turn.
			'shared/maestro-lib/groupchat/spawn.ts',
			// Pure: its callers read the support first, with readTurnEffortSupport().
			'shared/maestro-lib/turns/args.ts',
		]);
	});
});
