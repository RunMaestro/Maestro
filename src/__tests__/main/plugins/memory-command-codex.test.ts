// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, stat, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFileNoThrow } from '../../../main/utils/execFile';
import { createPluginHeadlessAgentRunner } from '../../../main/plugins/plugin-headless-agent-runner';
import type { SessionInfo } from '../../../shared/types';

const { launchMkdtemp, admissionStat } = vi.hoisted(() => ({
	launchMkdtemp: vi.fn(),
	admissionStat: vi.fn(),
}));
vi.mock('node:fs/promises', async (load) => {
	const actual = await load<typeof import('node:fs/promises')>();
	return {
		...actual,
		mkdtemp: (prefix: string) =>
			prefix.endsWith('maestro-command-draft-') ? launchMkdtemp() : actual.mkdtemp(prefix),
		lstat: (name: string) => (name === '/etc/codex' ? admissionStat() : actual.lstat(name)),
	};
});
vi.mock('../../../main/utils/execFile', async (load) => {
	const actual = await load<typeof import('../../../main/utils/execFile')>();
	return { ...actual, execFileNoThrow: vi.fn(actual.execFileNoThrow) };
});

describe.runIf(process.platform === 'linux')('local Codex draft transport', () => {
	const prompt = 'Compare two fixture reports.';
	const draft =
		'{"draft":{"command":"compare","description":"Compare","prompt":"Compare two reports."}}';
	let root: string;
	let binary: string;
	let agent: SessionInfo;
	let auth: ReturnType<typeof vi.fn>;
	let getAgent: ReturnType<typeof vi.fn>;
	let spawn: ReturnType<typeof vi.fn>;
	let detect: ReturnType<typeof vi.fn>;
	let systemPrompt: ReturnType<typeof vi.fn>;
	let issueRunToken: ReturnType<typeof vi.fn>;
	const exec = vi.mocked(execFileNoThrow);

	async function binaryResponse(version = '0.172.0', response = '') {
		await writeFile(
			binary,
			`#!/bin/sh
if [ "$1" = --version ]; then
  printf '%s\\n' 'codex-cli ${version}'
  exit
fi
read -r selection || test -n "$selection" || exit 3
test "$selection" = '${prompt}' || exit 4
test "$CODEX_API_KEY" = fixture-key || exit 5
test "$HOME" = "$CODEX_HOME" && test "$TMPDIR" != "$PWD" && test "$CODEX_HOME" != "$PWD" || exit 6
${response || `printf '%s\\n' '${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: draft } })}'`}
`,
			{ mode: 0o700 }
		);
	}

	function run(signal?: AbortSignal) {
		const runner = createPluginHeadlessAgentRunner({
			getAgent,
			detectAgent: detect,
			getGlobalEnvVars: () => ({ GLOBAL_FIXTURE: 'not forwarded' }),
			getAgentConfig: () => ({
				customEnvVars: { CODEX_API_KEY: 'provider-account' },
				customArgs: '--inherited-example',
			}),
			hasPluginTools: () => true,
			spawn,
			prepareSystemPrompt: systemPrompt,
			issueRunToken,
			revokeRunToken: vi.fn(),
			cliScriptPath: () => '/fixture/cli',
			audit: vi.fn(),
		});
		return runner(
			agent.id,
			prompt,
			undefined,
			signal,
			'auto',
			undefined,
			undefined,
			false,
			undefined,
			{ mode: 'draft', authorizeDraftStart: auth }
		);
	}

	beforeEach(async () => {
		root = await mkdtemp(path.join(process.cwd(), '.draft-transport-test-'));
		binary = path.join(root, 'codex');
		admissionStat.mockImplementation(async () => {
			throw Object.assign(new Error(), { code: 'ENOENT' });
		});
		launchMkdtemp.mockImplementation(() => mkdtemp(path.join(root, 'isolation-')));
		exec.mockClear();
		agent = {
			id: 'generator',
			toolType: 'codex',
			cwd: '/fixture/project',
			customModel: 'fixture-model',
			customEffort: 'high',
			customArgs: '--ignored-example',
			customEnvVars: {
				CODEX_API_KEY: 'fixture-key',
				CODEX_HOME: '/fixture/config',
				EXAMPLE: 'hidden',
			},
		} as SessionInfo;
		getAgent = vi.fn(() => agent);
		detect = vi.fn(() => ({ available: true, path: binary }));
		auth = vi.fn(async () => {});
		spawn = vi.fn();
		systemPrompt = vi.fn();
		issueRunToken = vi.fn();
		await binaryResponse();
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('passes only fixed argv, explicit model and effort, and delivers selected text over stdin to the isolated CLI', async () => {
		const result = await run();
		expect(auth).toHaveBeenCalledOnce();
		expect(exec).toHaveBeenCalledTimes(2);
		expect(await exec.mock.results[1].value).toMatchObject({
			exitCode: 0,
			stdout: expect.stringContaining('agent_message'),
		});
		expect(result).toEqual({ success: true, response: draft, sessionId: null });
		const [, versionArgs, , versionOptions] = exec.mock.calls[0];
		expect(versionArgs).toEqual(['--version']);
		expect(versionOptions).not.toMatchObject({ env: { CODEX_API_KEY: expect.anything() } });
		const [, args, workspace, options] = exec.mock.calls[1];
		expect(args).toEqual(
			expect.arrayContaining([
				'--ephemeral',
				'--ignore-user-config',
				'--ignore-rules',
				'--sandbox',
				'read-only',
				'mcp_servers={}',
				'hooks',
				'shell_tool',
				'unified_exec',
				'plugins',
				'apps',
				'multi_agent',
				'fixture-model',
				'model_reasoning_effort="high"',
			])
		);
		expect(args?.slice(-2)).toEqual(['--', '-']);
		expect(args?.join(' ')).not.toMatch(/Compare|ignored-example|inherited-example/);
		expect(options).toMatchObject({
			input: prompt,
			env: {
				HOME: path.join(path.dirname(workspace!), 'home'),
				CODEX_HOME: path.join(path.dirname(workspace!), 'home'),
				TMPDIR: path.join(path.dirname(workspace!), 'temp'),
				CODEX_API_KEY: 'fixture-key',
			},
		});
		expect(Object.keys((options as { env: object }).env).sort()).toEqual(
			['CODEX_API_KEY', 'CODEX_HOME', 'HOME', 'PATH', 'TMPDIR', 'XDG_CONFIG_HOME'].sort()
		);
		expect(spawn).not.toHaveBeenCalled();
		expect(systemPrompt).not.toHaveBeenCalled();
		expect(issueRunToken).not.toHaveBeenCalled();
		await expect(stat(path.dirname(workspace!))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it.each([
		'version',
		'host-policy',
		'remote',
		'hosting',
		'missing-auth',
		'revocation',
		'changed-key',
	])('refuses the provider start for %s', async (reason) => {
		if (reason === 'version') await binaryResponse('0.170.0');
		if (reason === 'host-policy') admissionStat.mockResolvedValueOnce({});
		if (reason === 'remote') agent.sessionSshRemoteConfig = { enabled: true, remoteId: 'fixture' };
		if (reason === 'hosting') agent.liftedTo = { peer: 'fixture', agentId: 'there', at: 1 };
		if (reason === 'missing-auth') agent.customEnvVars = {};
		if (reason === 'revocation') auth.mockRejectedValueOnce(new Error('refused'));
		if (reason === 'changed-key')
			auth.mockImplementationOnce(async () => {
				agent.customEnvVars = { CODEX_API_KEY: 'different-key' };
			});
		await expect(run()).resolves.toMatchObject({ success: false, sessionId: null });
		expect(spawn).not.toHaveBeenCalled();
		expect(exec.mock.calls.every(([, args]) => args?.[0] === '--version')).toBe(true);
	});

	it('discards the result if the isolated CLI emits an unexpected tool event', async () => {
		const event = JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call' } });
		await binaryResponse('0.172.0', `printf '%s\\n' '${event}'`);
		await expect(run()).resolves.toMatchObject({ success: false, response: null });
		expect(exec).toHaveBeenCalledTimes(2);
	});

	it('cancels a running isolated child through the shared stdin transport', async () => {
		await binaryResponse('0.172.0', 'sleep 10');
		const controller = new AbortController();
		const pending = run(controller.signal);
		await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
		controller.abort();
		await expect(pending).resolves.toMatchObject({ success: false, sessionId: null });
	});
});
