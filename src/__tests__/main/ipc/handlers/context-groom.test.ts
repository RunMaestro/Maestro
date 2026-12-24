/**
 * Tests for `context:groomContext`, the app's one generic "prompt in, text out"
 * IPC, and the options that turn it into an answer-only call (Quick Chat's tab
 * routing): no tools, nothing written, a short deadline.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

const groomContext = vi.fn();
vi.mock('../../../../main/utils/context-groomer', () => ({
	groomContext: (...args: unknown[]) => groomContext(...args),
	cancelAllGroomingSessions: vi.fn(),
}));

vi.mock('../../../../main/stores', () => ({ getSettingsStore: vi.fn() }));
vi.mock('../../../../main/agents', () => ({ getSessionStorage: vi.fn() }));

import { registerContextHandlers } from '../../../../main/ipc/handlers/context';
import { getSessionStorage } from '../../../../main/agents';
import { installHostedLaunchGuard } from '../../../../main/utils/hosted-launch-guard';
import { agentModeFields } from '../../../helpers/mockSession';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const ipc = createIpcMainHarness(ipcMain);

function register(
	settings: Record<string, unknown> = {},
	channel = 'context:groomContext'
): Handler {
	registerContextHandlers({
		getMainWindow: () => null,
		getProcessManager: () => ({}) as never,
		getAgentDetector: () => ({}) as never,
		agentConfigsStore: { get: () => ({}) } as never,
		settingsStore: { get: (key: string, fallback: unknown) => settings[key] ?? fallback } as never,
	});
	return ipc.get(channel) as Handler;
}

beforeEach(() => {
	vi.mocked(ipcMain.handle).mockClear();
	ipc.clear();
	vi.mocked(getSessionStorage).mockReset();
	groomContext
		.mockReset()
		.mockResolvedValue({ response: '2', durationMs: 1, completionReason: '' });
});

describe('context:getStoredSession', () => {
	it('refuses unscoped Grok export before any storage or grooming call', async () => {
		const handler = register({}, 'context:getStoredSession');
		await expect(handler({}, 'grok', '/fixture/project', 'native-shared')).rejects.toThrow(
			'Grok context export requires a selected owner. Use agentSessions.read with ownerAgentId and includeNativeRecords.'
		);
		expect(getSessionStorage).not.toHaveBeenCalled();
		expect(groomContext).not.toHaveBeenCalled();
	});

	it.each(['claude-code', 'codex'])('retains legacy %s storage retrieval', async (provider) => {
		const result = {
			messages: [{ type: 'user', content: 'Existing context', timestamp: '', uuid: 'message-1' }],
			total: 1,
			hasMore: false,
		};
		const readSessionMessages = vi.fn().mockResolvedValue(result);
		// Only this storage method is reachable through the existing context handler.
		vi.mocked(getSessionStorage).mockReturnValue({ readSessionMessages } as never);
		const handler = register({}, 'context:getStoredSession');
		await expect(handler({}, provider, '/fixture/project', 'native-shared')).resolves.toBe(result);
		expect(getSessionStorage).toHaveBeenCalledExactlyOnceWith(provider);
		expect(readSessionMessages).toHaveBeenCalledExactlyOnceWith(
			'/fixture/project',
			'native-shared'
		);
		expect(groomContext).not.toHaveBeenCalled();
	});
});

describe('context:groomContext', () => {
	it('runs an answer-only turn: cheap, no tools, read-only, with the caller deadline', async () => {
		const handler = register();
		const response = await handler({}, '/project', 'claude-code', 'pick one', {
			cheapTurn: true,
			readOnly: true,
			disableTools: true,
			timeoutMs: 20_000,
		});

		expect(response).toBe('2');
		expect(groomContext.mock.calls[0][0]).toMatchObject({
			projectRoot: '/project',
			agentType: 'claude-code',
			prompt: 'pick one',
			readOnlyMode: true,
			disableTools: true,
			timeoutMs: 20_000,
			sessionCustomModel: 'haiku',
		});
	});

	it('leaves grooming as it was when the options are not given', async () => {
		const handler = register();
		await handler({}, '/project', 'claude-code', 'compact this');

		const options = groomContext.mock.calls[0][0];
		// Undefined falls through to groomContext's own defaults: tools on, the
		// agent's model, the long grooming timeout.
		expect(options.readOnlyMode).toBeUndefined();
		expect(options.disableTools).toBeUndefined();
		expect(options.timeoutMs).toBeUndefined();
		expect(options.sessionCustomModel).toBeUndefined();
	});

	it('names the agent a turn belongs to, and the helper that stays here', async () => {
		await register()({}, '/project', 'codex', 'summarize', { ownerAgentId: 'agent-1' });
		await register()({}, '/project', 'codex', 'route', {
			ownerAgentId: 'agent-1',
			quickChatRoute: true,
		});
		expect(groomContext.mock.calls.map(([options]) => options)).toMatchObject([
			{ ownerAgentId: 'agent-1', launchFeature: 'groom-context' },
			{ ownerAgentId: 'agent-1', launchFeature: 'quick-chat-route' },
		]);
	});

	it.each([
		['hosted', 'codex'],
		['ssh', 'claude-code'],
	] as const)('grooms a %s agent with %s when a utility agent is set', async (mode, provider) => {
		installHostedLaunchGuard({
			sessions: () => [{ id: 'agent-1', ...agentModeFields(mode) }],
			hostedEnabled: () => true,
			runTurn: vi.fn(),
		});
		try {
			await register({ utilityAgentId: 'claude-code', utilityModelId: 'opus' })(
				{},
				'/project',
				'codex',
				'summarize',
				{ ownerAgentId: 'agent-1' }
			);
		} finally {
			installHostedLaunchGuard(null);
		}
		// The host runs the agent's own provider, which knows no model of the utility agent.
		expect(groomContext.mock.calls[0][0]).toMatchObject({
			agentType: provider,
			sessionCustomModel: mode === 'hosted' ? undefined : 'opus',
		});
	});

	describe('the model the agent chats on', () => {
		const modelOf = () => groomContext.mock.calls[0][0].sessionCustomModel;

		it('summarizes on it when the provider has no cheap model', async () => {
			await register()({}, '/project', 'codex', 'summarize', {
				cheapTurn: true,
				customModel: 'gpt-6-luna',
			});
			expect(modelOf()).toBe('gpt-6-luna');
		});

		it("keeps a provider's cheap model for a summary", async () => {
			await register()({}, '/project', 'claude-code', 'summarize', {
				cheapTurn: true,
				customModel: 'opus',
			});
			expect(modelOf()).toBe('haiku');
		});

		it('grooms on it', async () => {
			await register()({}, '/project', 'codex', 'groom', { customModel: 'gpt-6-luna' });
			expect(modelOf()).toBe('gpt-6-luna');
		});

		it.each([undefined, '', '   '])('falls back to the default for %j', async (customModel) => {
			await register()({}, '/project', 'codex', 'groom', { customModel });
			expect(modelOf()).toBeUndefined();
		});

		it('is not given to a utility agent of another provider', async () => {
			await register({ utilityAgentId: 'claude-code' })({}, '/project', 'codex', 'groom', {
				customModel: 'gpt-6-luna',
			});
			expect(groomContext.mock.calls[0][0]).toMatchObject({ agentType: 'claude-code' });
			expect(modelOf()).toBeUndefined();
		});

		it('leaves a chosen utility model in charge', async () => {
			await register({ utilityAgentId: 'codex', utilityModelId: 'gpt-5.5-mini' })(
				{},
				'/project',
				'codex',
				'groom',
				{ customModel: 'gpt-6-luna' }
			);
			// Sent once, as the session model: `modelId` would add a second model flag.
			expect(groomContext.mock.calls[0][0].modelId).toBeUndefined();
			expect(modelOf()).toBe('gpt-5.5-mini');
		});
	});

	describe('the cheap tier of a summary', () => {
		const optionsOf = () => groomContext.mock.calls[0][0];

		it('comes from the utility agent that runs it, not the calling agent', async () => {
			await register({ utilityAgentId: 'opencode' })({}, '/project', 'claude-code', 'summarize', {
				cheapTurn: true,
			});
			expect(optionsOf()).toMatchObject({ agentType: 'opencode' });
			// Claude's `haiku` and `low` mean nothing to OpenCode, which has no cheap tier.
			expect(optionsOf().sessionCustomModel).toBeUndefined();
			expect(optionsOf().sessionCustomEffort).toBeUndefined();
		});

		it('gives a Claude Code utility agent its own cheap model when the agent runs Codex', async () => {
			await register({ utilityAgentId: 'claude-code' })({}, '/project', 'codex', 'summarize', {
				cheapTurn: true,
				customModel: 'gpt-6-luna',
			});
			expect(optionsOf()).toMatchObject({
				agentType: 'claude-code',
				sessionCustomModel: 'haiku',
				sessionCustomEffort: 'low',
			});
		});

		it.each([
			['another provider', 'codex'],
			['the same provider', 'claude-code'],
		])(
			'never replaces a utility model the user chose, for an agent on %s',
			async (_label, agentType) => {
				await register({ utilityAgentId: 'claude-code', utilityModelId: 'sonnet' })(
					{},
					'/project',
					agentType,
					'summarize',
					{ cheapTurn: true, customModel: 'gpt-6-luna' }
				);
				expect(optionsOf()).toMatchObject({
					agentType: 'claude-code',
					sessionCustomModel: 'sonnet',
				});
				expect(optionsOf().modelId).toBeUndefined();
			}
		);
	});
});
