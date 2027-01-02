import { describe, it, expect, vi } from 'vitest';
import {
	parseAcpAvailableCommands,
	shouldRecycleWarmAcpLeaseForSelection,
	WarmAcpSessionManager,
	type WarmAcpLease,
} from '../../main/process-manager/spawners/WarmAcpSessionManager';
import {
	parseAcpConfigOptions,
	parseAcpSessionBootstrap,
} from '../../shared/maestro-lib/harness/acp/session-config';
import { buildAntigravityAcpArgs } from '../../shared/maestro-lib/providers/native-control';
import { ANTIGRAVITY_READ_ONLY_SETTINGS } from '../../shared/maestro-lib/providers/definitions';
import { getHarnessWorkbenchCapabilities } from '../../shared/ompWorkbench';

describe('WarmAcpSessionManager protocol helpers & multi-harness capabilities', () => {
	it('builds Antigravity ACP args cleanly without invalid CLI model flags', () => {
		expect(buildAntigravityAcpArgs('full', ['C:\\extra1', 'C:\\extra2'])).toEqual([
			'acp',
			'--stdio',
			'--dangerously-skip-permissions',
			'--add-dir',
			'C:\\extra1',
			'--add-dir',
			'C:\\extra2',
		]);
		expect(buildAntigravityAcpArgs('readonly')).toEqual([
			'acp',
			'--stdio',
			'--settings',
			ANTIGRAVITY_READ_ONLY_SETTINGS,
		]);
		expect(buildAntigravityAcpArgs('readonly')).not.toContain('--sandbox');
		expect(buildAntigravityAcpArgs('standard')).toEqual(['acp', '--stdio']);
	});

	it('parses ACP available_commands_update and deduplicates commands', () => {
		const commands = parseAcpAvailableCommands([
			{ name: 'plan', description: 'Plan carefully' },
			{ name: '/plan', description: 'Duplicate ignored' },
			{ name: 'goal', description: 'Run until complete', input: { hint: '<goal>' } },
		]);
		expect(commands).toEqual([
			{ name: '/plan', description: 'Plan carefully', hint: undefined, source: 'acp' },
			{ name: '/goal', description: 'Run until complete', hint: '<goal>', source: 'acp' },
		]);
	});

	it('parses Antigravity session/new models, modes, and configOptions', () => {
		const state = parseAcpSessionBootstrap(
			{
				models: {
					currentModelId: 'gemini-4-neon-high',
					availableModels: [
						{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
						{ modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
					],
				},
				modes: {
					currentModeId: 'default',
					availableModes: [
						{ id: 'default', name: 'Default' },
						{ id: 'plan', name: 'Plan', description: 'Plan before editing' },
					],
				},
				configOptions: [
					{
						id: 'reasoning_effort',
						name: 'Effort',
						category: 'thought_level',
						currentValue: 'high',
						options: [
							{ value: 'low', name: 'Low' },
							{ value: 'high', name: 'High' },
						],
					},
				],
			},
			'antigravity',
			true
		);
		expect(state.provider).toBe('antigravity');
		expect(state.modelId).toBe('gemini-4-neon-high');
		expect(state.availableModels).toHaveLength(2);
		expect(state.currentModeId).toBe('default');
		expect(state.availableModes).toHaveLength(2);
		expect(state.thinkingLevel).toBe('high');
		expect(state.thinkingLevels).toEqual(['low', 'high']);
		expect(state.supportsFork).toBe(true);
		expect(parseAcpConfigOptions([])).toEqual([]);
	});

	it('keeps claude-code off SDK transport while enabling warm ACP for antigravity and warm RPC for omp/pi', () => {
		expect(getHarnessWorkbenchCapabilities('antigravity')).toMatchObject({
			warmSession: true,
			warmTransport: 'acp',
			liveCommands: true,
			liveModes: true,
			sessionFork: true,
		});
		expect(getHarnessWorkbenchCapabilities('omp')).toMatchObject({
			warmSession: true,
			warmTransport: 'omp-rpc',
			directTodoSync: true,
			sessionTree: true,
		});
		expect(getHarnessWorkbenchCapabilities('pi')).toMatchObject({
			warmSession: true,
			warmTransport: 'pi-rpc',
			sessionTree: true,
		});
		expect(getHarnessWorkbenchCapabilities('claude-code')).toMatchObject({
			warmSession: false,
			warmTransport: 'none',
			stackConfig: true,
		});
	});

	it('recycles a warm ACP lease when an override is cleared without a known CLI default', () => {
		expect(
			shouldRecycleWarmAcpLeaseForSelection(
				{
					lastModelId: 'claude-opus-5-5',
					defaultModelId: undefined,
					lastEffort: undefined,
					defaultEffort: undefined,
				},
				{ modelId: undefined, effort: undefined }
			)
		).toBe(true);
		expect(
			shouldRecycleWarmAcpLeaseForSelection(
				{
					lastModelId: 'claude-opus-5-5',
					defaultModelId: 'gemini-4-neon-high',
					lastEffort: undefined,
					defaultEffort: undefined,
				},
				{ modelId: undefined, effort: undefined }
			)
		).toBe(false);
		expect(
			shouldRecycleWarmAcpLeaseForSelection(
				{
					lastModelId: undefined,
					defaultModelId: undefined,
					lastEffort: 'high',
					defaultEffort: undefined,
				},
				{ modelId: undefined, effort: undefined }
			)
		).toBe(true);
	});

	it('restores default model and effort via RPC when overrides are cleared on a reused warm lease', async () => {
		const manager = new WarmAcpSessionManager();
		const requests: Array<{ method: string; params: unknown }> = [];
		const fakeLease = {
			provider: 'antigravity',
			providerSessionId: 'agy-sess-1',
			defaultModelId: 'gemini-4-neon-high',
			lastModelId: 'claude-opus-5-5',
			defaultEffort: 'medium',
			lastEffort: 'high',
			closed: false,
			lastSessionId: 's1',
			lastTabId: 't1',
			liveState: {
				configOptions: [
					{
						id: 'reasoning_effort',
						name: 'Effort',
						category: 'thought_level',
						currentValue: 'high',
						options: [
							{ value: 'medium', name: 'Medium' },
							{ value: 'high', name: 'High' },
						],
					},
				],
			},
			connection: {
				agent: {
					request: vi.fn(async (method: string, params: unknown) => {
						requests.push({ method, params });
						return {};
					}),
				},
			},
		} as unknown as WarmAcpLease;

		await manager.applyTurnSelection(fakeLease, {
			modelId: undefined,
			effort: undefined,
		} as never);

		expect(requests).toEqual([
			{
				method: 'session/set_model',
				params: { sessionId: 'agy-sess-1', modelId: 'gemini-4-neon-high' },
			},
			{
				method: 'session/set_config_option',
				params: { sessionId: 'agy-sess-1', configId: 'reasoning_effort', value: 'medium' },
			},
		]);
		expect(fakeLease.lastModelId).toBe('gemini-4-neon-high');
		expect(fakeLease.lastEffort).toBe('medium');
	});
});
