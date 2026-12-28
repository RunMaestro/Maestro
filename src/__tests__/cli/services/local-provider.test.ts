import { beforeEach, describe, expect, it, vi } from 'vitest';

const { detectAgent, settings } = vi.hoisted(() => ({
	detectAgent: vi.fn(),
	settings: { encoreFeatures: {} as Record<string, boolean> },
}));
vi.mock('../../../cli/services/agent-spawner', () => ({ detectAgent }));
vi.mock('../../../cli/services/storage', () => ({
	readSettingValue: () => settings.encoreFeatures,
}));

import { localProviderProblem } from '../../../cli/services/local-provider';
import { ACP_NO_COMMAND_MESSAGE } from '../../../shared/maestro-lib/harness/acp/failure';

describe('localProviderProblem', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		settings.encoreFeatures = { acpAgents: true };
	});

	it('looks for the program of an ordinary provider', async () => {
		detectAgent.mockResolvedValueOnce({ available: true, path: '/bin/droid' });
		const agent = { toolType: 'factory-droid' as const };
		await expect(localProviderProblem(agent, 'Factory Droid')).resolves.toBeUndefined();

		detectAgent.mockResolvedValueOnce({ available: false });
		await expect(localProviderProblem(agent, 'Factory Droid')).resolves.toEqual({
			code: 'FACTORY_DROID_NOT_FOUND',
			message: 'Factory Droid CLI not found. Please install Factory Droid.',
		});
	});

	it('asks an acp agent for its own command and looks for no program', async () => {
		await expect(
			localProviderProblem({ toolType: 'acp', customPath: 'opencode' }, 'ACP Agent')
		).resolves.toBeUndefined();
		await expect(
			localProviderProblem({ toolType: 'acp', customPath: ' ' }, 'ACP Agent')
		).resolves.toEqual({ code: 'ACP_NO_COMMAND', message: ACP_NO_COMMAND_MESSAGE });
		expect(detectAgent).not.toHaveBeenCalled();
	});

	it('names the feature that is off before anything else', async () => {
		settings.encoreFeatures = {};
		await expect(localProviderProblem({ toolType: 'acp' }, 'ACP Agent')).resolves.toEqual({
			code: 'PROVIDER_DISABLED',
			message: expect.stringContaining('ACP Agents is turned off'),
		});
	});
});
