import { describe, it, expect } from 'vitest';
import {
	parseAvailableCommandsUpdate,
	parseOmpGetStateResponse,
} from '../../main/process-manager/spawners/OmpRpcSessionManager';

describe('OMP v2 RPC protocol parsers', () => {
	it('parses available_commands_update payloads and deduplicates names', () => {
		const parsed = parseAvailableCommandsUpdate([
			{
				name: 'model',
				aliases: ['models'],
				description: 'Show current model selection',
				input: { hint: '[model]' },
				source: 'builtin',
			},
			{ name: '/model', description: 'Duplicate should be ignored' },
			{ name: 'compact', description: 'Compact context', source: 'builtin' },
		]);
		expect(parsed).toEqual([
			{
				name: '/model',
				description: 'Show current model selection',
				hint: '[model]',
				aliases: ['models'],
				source: 'builtin',
			},
			{
				name: '/compact',
				description: 'Compact context',
				hint: undefined,
				aliases: undefined,
				source: 'builtin',
			},
		]);
	});

	it('parses real OMP get_state responses including todoPhases, thinking, and fast/slow mode', () => {
		const parsed = parseOmpGetStateResponse({
			model: { id: 'gpt-6.2-sol', provider: 'openai-codex', name: 'GPT-6.2 Sol' },
			thinkingLevel: 'high',
			thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
			fastModeActive: true,
			fastModeEnabled: true,
			slowModeSupported: true,
			slowModeEnabled: false,
			goal: 'Ship plugin',
			tokensPerSecond: 61.2,
			todoPhases: [
				{
					name: 'Tasks',
					tasks: [
						{ content: 'Verify RPC', status: 'completed' },
						{ content: 'Run tests', status: 'in_progress' },
					],
				},
			],
		});
		expect(parsed).toEqual({
			modelId: 'gpt-6.2-sol',
			modelProvider: 'openai-codex',
			modelName: 'GPT-6.2 Sol',
			thinkingLevel: 'high',
			thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
			fastModeActive: true,
			fastModeEnabled: true,
			slowModeSupported: true,
			slowModeEnabled: false,
			goal: 'Ship plugin',
			tokensPerSecond: 61.2,
			todoPhases: [
				{
					name: 'Tasks',
					tasks: [
						{ content: 'Verify RPC', status: 'completed' },
						{ content: 'Run tests', status: 'in_progress' },
					],
				},
			],
			sessionFile: undefined,
		});
	});
});
