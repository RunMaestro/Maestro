import * as fs from 'fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openAcpMcpServers, type AcpMcpRun } from '../../../main/agents/acp-mcp-servers';
import {
	PLUGIN_TOOL_RUN_LIMITS,
	pluginToolRunIdentity,
} from '../../../main/plugins/plugin-tool-run-identity';

const h = vi.hoisted(() => ({
	pluginsOn: true,
	tools: [{ id: 'p/tool' }] as unknown[],
	installedServerSpec: vi.fn(),
}));
vi.mock('../../../main/coworking/coworking-installer', () => ({
	installedServerSpec: h.installedServerSpec,
}));
vi.mock('../../../main/cue/cue-cli-executor', () => ({
	resolveMaestroCliScriptPath: () => '/app/maestro-cli.js',
}));
vi.mock('../../../main/plugins/plugin-manager-singleton', () => ({
	isPluginsFeatureEnabled: () => h.pluginsOn,
	getActivePluginManager: () => ({ getContributions: () => ({ tools: h.tools }) }),
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

const RUN: AcpMcpRun = {
	agentId: 'agent-1',
	agentExists: true,
	coworkingEnabled: true,
	unattended: true,
};
const proofFileOf = (grant: Awaited<ReturnType<typeof openAcpMcpServers>>) => {
	const server = grant.servers.find(({ name }) => name === 'maestro');
	const env = server && 'env' in server ? server.env : [];
	return env.find(({ name }) => name === 'MAESTRO_PLUGIN_RUN_TOKEN_FILE')!.value;
};

describe('openAcpMcpServers', () => {
	beforeEach(() => {
		h.pluginsOn = true;
		h.tools = [{ id: 'p/tool' }];
		h.installedServerSpec.mockReset().mockResolvedValue(undefined);
		pluginToolRunIdentity.setAgentActiveAssertion(() => {});
	});

	it('ends the access to plugin tools, and its file, when it is disposed', async () => {
		const grant = await openAcpMcpServers(RUN);
		const file = proofFileOf(grant);
		const token = fs.readFileSync(file, 'utf8');
		expect(pluginToolRunIdentity.resolve(token).callerAgentId).toBe('agent-1');

		grant.dispose();
		grant.dispose();
		expect(pluginToolRunIdentity.resolve(token).callerAgentId).toBeNull();
		expect(fs.existsSync(file)).toBe(false);
	});

	it('gives an agent on a remote no server, and only the names of what it would get here', async () => {
		h.installedServerSpec.mockResolvedValue({ command: '/node', args: ['s.js'], env: {} });
		expect(await openAcpMcpServers({ ...RUN, onRemote: true })).toMatchObject({
			servers: [],
			unreachable: ['maestro', 'maestro-coworking'],
		});
		h.tools = [];
		const grant = await openAcpMcpServers({ ...RUN, onRemote: true, coworkingEnabled: false });
		expect(grant.unreachable).toEqual([]);
	});

	it('gives a process that stays open a proof with no time limit', async () => {
		const now = vi.spyOn(performance, 'now');
		const binding = { agentId: 'agent-1', tabId: 'tab-1', spawnGeneration: 'g1' };
		const lasting = await openAcpMcpServers({ ...RUN, processBinding: binding });
		const single = await openAcpMcpServers(RUN);
		const [lastingToken, singleToken] = [lasting, single].map((grant) =>
			fs.readFileSync(proofFileOf(grant), 'utf8')
		);
		now.mockReturnValue(performance.now() + PLUGIN_TOOL_RUN_LIMITS.maxTtlMs * 2);

		expect(pluginToolRunIdentity.resolve(lastingToken).callerAgentId).toBe('agent-1');
		expect(pluginToolRunIdentity.resolve(singleToken).callerAgentId).toBeNull();
		now.mockRestore();
		lasting.dispose();
		single.dispose();
	});

	it('ties Coworking to the agent, because an agent may not pass its environment on', async () => {
		h.pluginsOn = false;
		h.installedServerSpec.mockResolvedValue({ command: '/node', args: ['s.js'], env: { A: '1' } });
		const { servers } = await openAcpMcpServers(RUN);
		expect(servers).toEqual([
			{
				name: 'maestro-coworking',
				command: '/node',
				args: ['s.js'],
				env: [
					{ name: 'A', value: '1' },
					{ name: 'MAESTRO_COWORKING_SESSION_ID', value: 'agent-1' },
				],
			},
		]);
	});

	it('gives nothing that is switched off, not installed, or for an unsaved agent', async () => {
		h.installedServerSpec.mockResolvedValue({ command: '/node', args: [], env: {} });
		const run = { ...RUN, agentExists: false, coworkingEnabled: false };
		expect((await openAcpMcpServers(run)).servers).toEqual([]);
		h.tools = [];
		h.installedServerSpec.mockResolvedValue(undefined);
		expect((await openAcpMcpServers(RUN)).servers).toEqual([]);
	});

	it('runs without Coworking when its setting cannot be read', async () => {
		h.pluginsOn = false;
		h.installedServerSpec.mockRejectedValue(new Error('bad json'));
		await expect(openAcpMcpServers(RUN)).resolves.toMatchObject({ servers: [] });
	});
});
