// `maestro-cli director-notes synopsis` reaches the desktop through this callback.
// It must run what the desktop's own Director's Notes runs: same detector (which
// holds the custom binary paths), same path, arguments and environment.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { groomContext, configs } = vi.hoisted(() => ({
	groomContext: vi.fn(),
	configs: { 'claude-code': { customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/agent' } } },
}));
vi.mock('../../../../main/utils/context-groomer', () => ({ groomContext }));
vi.mock('../../../../main/history-manager', () => ({ getHistoryManager: () => ({}) }));
vi.mock('../../../../main/stores', () => ({
	getAgentConfigsStore: () => ({ get: () => configs }),
}));
vi.mock('../../../../main/prompt-manager', () => ({ getPrompt: () => 'base prompt' }));
vi.mock('../../../../main/utils/director-notes-prompt', () => ({
	buildDirectorNotesSynopsisPrompt: async () => ({ prompt: 'go', agentCount: 1, entryCount: 1 }),
}));
vi.mock('../../../../main/utils/director-notes-shared-history', () => ({
	prepareSharedHistoryForSynopsis: async () => undefined,
}));
// A detector built here would know no custom path. Fail the run if one is.
vi.mock('../../../../main/agents', () => ({
	AgentDetector: class {
		getAgent = async () => null;
		detectAgents = async () => [];
	},
}));

import { registerDirectorNotesCallbacks } from '../../../../main/web-server/callbacks/directorNotesCallbacks';

type Synopsis = (days: number, provider: string, remote: boolean) => Promise<unknown>;

const CUSTOM = {
	customPath: '/opt/claude',
	customArgs: '--foo',
	customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/notes' },
};
const claude = { id: 'claude-code', available: true, path: '/opt/configured/claude' };
const detector = { getAgent: async () => claude, detectAgents: async () => [claude] };

function setup(agentDetector: unknown = detector) {
	const settings: Record<string, unknown> = {
		encoreFeatures: { directorNotes: true },
		directorNotesSettings: { provider: 'claude-code', autoSelectProvider: false, ...CUSTOM },
	};
	let callback: Synopsis | undefined;
	registerDirectorNotesCallbacks(
		{
			registerCallbacks: (partial: { generateDirectorNotesSynopsis: Synopsis }) => {
				callback = partial.generateDirectorNotesSynopsis;
			},
		} as never,
		{
			getProcessManager: () => ({}),
			getAgentDetector: () => agentDetector,
			sessionsStore: { get: () => [] },
			settingsStore: { get: (key: string) => settings[key] },
		} as never
	);
	return callback!;
}

describe('generateDirectorNotesSynopsis callback', () => {
	beforeEach(() => {
		groomContext.mockReset();
		groomContext.mockResolvedValue({ response: 'notes', durationMs: 1, completionReason: 'exit' });
	});

	it('runs the configured binary, args and env on the app detector', async () => {
		expect(await setup()(7, 'claude-code', false)).toMatchObject({ success: true });
		expect(groomContext).toHaveBeenCalledTimes(1);
		const [options, , usedDetector] = groomContext.mock.calls[0];
		expect(options).toMatchObject({
			agentType: 'claude-code',
			sessionCustomPath: CUSTOM.customPath,
			sessionCustomArgs: CUSTOM.customArgs,
			sessionCustomEnvVars: CUSTOM.customEnvVars,
			agentConfigValues: configs['claude-code'],
		});
		expect(usedDetector).toBe(detector);
	});

	it('sends no overrides under auto-selection, as the desktop does', async () => {
		await setup()(7, 'auto', false);
		const [options] = groomContext.mock.calls[0];
		expect(options).toMatchObject({ agentType: 'claude-code' });
		expect(options).not.toHaveProperty('sessionCustomPath');
		expect(options).not.toHaveProperty('sessionCustomEnvVars');
	});

	it('refuses while the app has no detector yet', async () => {
		expect(await setup(null)(7, 'claude-code', false)).toMatchObject({
			success: false,
			error: 'Agent detector not available',
		});
		expect(groomContext).not.toHaveBeenCalled();
	});
});
