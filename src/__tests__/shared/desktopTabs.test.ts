import { describe, expect, it } from 'vitest';
import { inspectTabProvider, tabModelSourceSpec } from '../../shared/desktopTabs';
import { createMockSession } from '../helpers/mockSession';
import { createMockAITab } from '../helpers/mockTab';

describe('tab provider inspection', () => {
	it('separates selection, explicit pin, agent default and captured turn without exposing secrets', () => {
		const tab = createMockAITab({
			tabProvider: 'codex',
			turnProvider: 'claude-code',
			pendingTranslation: 'claude-code',
			customModel: 'auto',
			runOn: { type: 'provider' },
			providerSessions: { 'claude-code': { agentSessionId: 'private-native-id' } },
		});
		const agent = createMockSession({
			toolType: 'claude-code',
			customEffort: 'high',
			customEnvVars: { API_KEY: 'private-secret' },
			providerOverrides: { codex: { customEffort: 'medium' } },
		});
		expect(inspectTabProvider(tab, agent)).toEqual({
			provider: 'codex',
			agentProvider: 'claude-code',
			tabProvider: 'codex',
			turnProvider: 'claude-code',
			pendingTranslation: 'claude-code',
			effectiveModel: 'auto',
			effectiveEffort: 'medium',
			runOn: { type: 'provider' },
		});
	});
	it('reports inheritance and unknown legacy turn ownership explicitly', () => {
		expect(
			inspectTabProvider(createMockAITab(), createMockSession({ toolType: 'codex' }))
		).toMatchObject({
			provider: 'codex',
			agentProvider: 'codex',
			tabProvider: null,
			turnProvider: null,
		});
	});
	it("reports the agent's model source for its own provider, never for a foreign tab", () => {
		const runOn = { type: 'source', endpointId: 'ollama', model: 'qwen3:latest' } as const;
		const agent = createMockSession({
			toolType: 'claude-code',
			customModel: 'opus',
			customEffort: 'high',
			runOn,
		});
		expect(inspectTabProvider(createMockAITab(), agent)).toMatchObject({
			effectiveModel: 'opus',
			effectiveEffort: 'high',
			runOn,
		});
		expect(inspectTabProvider(createMockAITab({ tabProvider: 'codex' }), agent)).toMatchObject({
			provider: 'codex',
			effectiveModel: null,
			effectiveEffort: null,
			runOn: { type: 'provider' },
		});
	});
	it('never reads an agent field it does not report', () => {
		const agent = createMockSession({ toolType: 'claude-code' });
		const unread = () => {
			throw new Error('the inspector must not copy fields it does not report');
		};
		Object.defineProperty(agent, 'aiLogs', { enumerable: true, get: unread });
		expect(() => inspectTabProvider(createMockAITab(), agent)).not.toThrow();
	});
});

describe('tabModelSourceSpec', () => {
	it("names a tab's own target as one word", () => {
		expect(tabModelSourceSpec({ type: 'provider' })).toBe('provider');
		expect(
			tabModelSourceSpec({ type: 'source', endpointId: 'ollama', model: 'qwen3:latest' })
		).toBe('ollama:qwen3:latest');
	});

	it('is null for a tab that follows its agent, and for a target that cannot be read', () => {
		expect(tabModelSourceSpec(undefined)).toBeNull();
		expect(tabModelSourceSpec(null)).toBeNull();
		expect(tabModelSourceSpec({ type: 'source' })).toBeNull();
	});
});
