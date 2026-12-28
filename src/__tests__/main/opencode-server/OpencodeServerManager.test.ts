/**
 * The shared `opencode serve` must be keyed and started on the agent's
 * configuration, never on who runs one turn (#2335). Caller identity in the key
 * spawned one server per tab (and per turn once a per-turn proof path joined
 * it), each living until app quit.
 */
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', () => ({ spawn: spawnMock }));
vi.mock('../../../main/opencode-server/sdk-loader', () => ({
	loadOpencodeSdk: async () => ({ createOpencodeClient: () => ({}) }),
}));
vi.mock('../../../main/agents/opencode-config', () => ({
	withOpenCodeUserDenyRules: async (env: Record<string, string>) => env,
}));
vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import { opencodeServerManager } from '../../../main/opencode-server/OpencodeServerManager';
import {
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
	buildCallerIdentityEnv,
} from '../../../shared/agentDelegation';
import { QUERY_USER_ENV_VAR } from '../../../shared/webLogin';
import {
	OPENCODE_AUTO_APPROVE_CONFIG_CONTENT,
	OPENCODE_READ_ONLY_CONFIG_CONTENT,
	isOpencodeReadOnlyConfig,
} from '../../../shared/opencodePermissions';

/** A fake `opencode serve` child that prints its readiness banner. */
function fakeServer(port: number) {
	const child = Object.assign(new EventEmitter(), {
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
	});
	setImmediate(() => {
		child.stdout.write(`opencode server listening on http://127.0.0.1:${port}\n`);
	});
	return child;
}

function ensure(customEnvVars: Record<string, string>) {
	return opencodeServerManager.ensureServer({
		binaryPath: '/usr/local/bin/opencode',
		customEnvVars,
		cwd: '/tmp',
	});
}

describe('OpencodeServerManager server key (#2335)', () => {
	let port = 4000;

	beforeEach(() => {
		spawnMock.mockReset();
		spawnMock.mockImplementation(() => fakeServer(port++));
	});

	afterEach(() => {
		opencodeServerManager.shutdown();
	});

	it('shares one server across tabs, turns and web users of the same configuration', async () => {
		const first = await ensure({
			API_KEY: 'a',
			...buildCallerIdentityEnv('agent-1', 'tab-1'),
			[QUERY_USER_ENV_VAR]: 'alice',
		});
		const second = await ensure({
			API_KEY: 'a',
			...buildCallerIdentityEnv('agent-2', 'tab-9'),
		});

		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(second.url).toBe(first.url);
	});

	it('starts the shared server without any turn identity in its env', async () => {
		await ensure({
			API_KEY: 'a',
			...buildCallerIdentityEnv('agent-1', 'tab-1'),
			[QUERY_USER_ENV_VAR]: 'alice',
		});

		const env = spawnMock.mock.calls[0][2].env as Record<string, string>;
		expect(env.API_KEY).toBe('a');
		expect(env[CALLER_AGENT_ID_ENV_VAR]).toBeUndefined();
		expect(env[CALLER_TAB_ID_ENV_VAR]).toBeUndefined();
		expect(env[QUERY_USER_ENV_VAR]).toBeUndefined();
	});

	it('gives read-only turns a server of their own that keeps the read-only config', async () => {
		await ensure({ OPENCODE_CONFIG_CONTENT: OPENCODE_AUTO_APPROVE_CONFIG_CONTENT });
		await ensure({ OPENCODE_CONFIG_CONTENT: OPENCODE_READ_ONLY_CONFIG_CONTENT });

		const configs = spawnMock.mock.calls.map(
			([, , options]) => (options.env as Record<string, string>).OPENCODE_CONFIG_CONTENT
		);
		expect(configs.map(isOpencodeReadOnlyConfig)).toEqual([false, true]);
	});

	it('still gives a different configuration its own server', async () => {
		await ensure({ API_KEY: 'a', ...buildCallerIdentityEnv('agent-1', 'tab-1') });
		await ensure({ API_KEY: 'b', ...buildCallerIdentityEnv('agent-1', 'tab-1') });

		expect(spawnMock).toHaveBeenCalledTimes(2);
	});
});
