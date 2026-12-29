/**
 * Provider swap: changing an agent's provider must never lose the user's tabs,
 * transcripts, or configuration.
 *
 * The behavior these lock down: every tab survives with its provider session
 * parked under the old provider, the agent-level overrides are parked instead
 * of cleared, switching back restores both exactly, and a turn already in
 * flight keeps running under the provider it was sent with - so its late
 * events belong to that provider, not to whatever the agent is configured with
 * by the time they land. What cannot be parked is reported, never dropped
 * silently.
 */

import { describe, it, expect } from 'vitest';
import {
	PROVIDER_OVERRIDE_KEYS,
	projectTabProvider,
	matchesNativeSessionBinding,
	providerOverridesFor,
	resolveTabProvider,
	resolveTabNativeProvider,
	resolveTurnProvider,
	resolveErrorProvider,
	switchAgentProvider,
	switchTabProvider,
	switchTabProviderFor,
	updateProviderSlot,
	type NativeSessionBinding,
	type ProviderAgentOverrides,
	type ProviderSwitchAgent,
	type ProviderSwitchQueuedItem,
	type ProviderSwitchTab,
} from '../../../../shared/maestro-lib/agents/providerSwap';
import type { ToolType, UsageStats } from '../../../../shared/types';

/** A tab as the desktop holds it: the switch fields plus fields it must never touch. */
interface TestTab extends ProviderSwitchTab {
	id: string;
	name: string | null;
	starred: boolean;
	logs: Array<{ id: string; text: string }>;
	state: 'idle' | 'busy';
}

interface TestQueuedItem extends ProviderSwitchQueuedItem {
	text: string;
}

/** An agent as the desktop holds it: the switch fields plus fields it must never touch. */
interface TestAgent extends ProviderSwitchAgent {
	id: string;
	name: string;
	cwd: string;
	state: 'idle' | 'busy';
	aiPid: number;
	aiTabs: TestTab[];
	executionQueue: TestQueuedItem[];
	activeTabId: string;
	unifiedTabOrder: Array<{ type: string; id: string }>;
	closedTabHistory: Array<{ id: string; tab?: TestTab }>;
	nudgeMessage?: string;
	newSessionMessage?: string;
	retryOnAvailabilityErrors?: boolean;
	codexAutoResetOnExhaustion?: boolean;
	sessionSshRemoteConfig?: { enabled: boolean; remoteId: string | null };
	additionalDirectories?: Array<{ path: string }>;
}

function usage(inputTokens: number): UsageStats {
	return {
		inputTokens,
		outputTokens: inputTokens * 2,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: inputTokens / 1000,
		contextWindow: 200000,
	};
}

function makeTab(overrides: Partial<TestTab> = {}): TestTab {
	return {
		id: 'tab-1',
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		state: 'idle',
		...overrides,
	};
}

function makeAgent(toolType: ToolType, overrides: Partial<TestAgent> = {}): TestAgent {
	return {
		id: 'agent-1',
		name: 'Agent',
		cwd: '/work/project',
		toolType,
		state: 'idle',
		aiPid: 0,
		aiTabs: [makeTab()],
		executionQueue: [],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		closedTabHistory: [],
		...overrides,
	};
}

/** Every override set, with nested values, so a byte-for-byte check has something to catch. */
const CLAUDE_OVERRIDES: Required<ProviderAgentOverrides> = {
	customPath: '/opt/claude/bin/claude',
	customArgs: '--verbose --add-dir "/a b"',
	customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-work', ANTHROPIC_LOG: 'debug' },
	customEnvVarsDisabled: { ANTHROPIC_API_KEY: 'sk-parked' },
	customModel: 'opus',
	customEffort: 'high',
	customProviderPath: '/opt/claude/provider',
	customContextWindow: 1000000,
	contextWindowSource: 'user-edited',
	enableMaestroP: true,
	maestroPMode: 'interactive',
	maestroPPath: '/opt/maestro-p.js',
};

/** The override fields of an agent, in canonical key order, for a byte-level comparison. */
function overridesJson(agent: ProviderSwitchAgent): string {
	return JSON.stringify(PROVIDER_OVERRIDE_KEYS.map((key) => [key, agent[key] ?? null]));
}

/** The provider-specific fields of a tab, for a byte-level comparison. */
function tabSessionJson(tab: ProviderSwitchTab): string {
	return JSON.stringify([
		tab.agentSessionId,
		tab.usageStats ?? null,
		tab.customModel ?? null,
		tab.customEffort ?? null,
		tab.runOn ?? null,
	]);
}

describe('switchTabProvider', () => {
	it('parks the outgoing provider session and clears the live slot', () => {
		const tab = makeTab({
			agentSessionId: 'claude-abc',
			usageStats: usage(5),
			customModel: 'sonnet',
			customEffort: 'high',
		});

		const result = switchTabProvider(tab, 'claude-code', 'codex');

		expect(result.agentSessionId).toBeNull();
		expect(result.usageStats).toBeUndefined();
		expect(result.customModel).toBeUndefined();
		expect(result.customEffort).toBeUndefined();
		expect(result.providerSessions?.['claude-code']).toEqual({
			agentSessionId: 'claude-abc',
			usageStats: usage(5),
			customModel: 'sonnet',
			customEffort: 'high',
		});
	});

	it('never leaves the tab transcript behind', () => {
		const logs = [{ id: 'l1', text: 'keep me' }];
		const tab = makeTab({ logs, name: 'My Tab', starred: true });

		const result = switchTabProvider(tab, 'claude-code', 'codex');

		expect(result.logs).toBe(logs);
		expect(result.name).toBe('My Tab');
		expect(result.starred).toBe(true);
		expect(result.id).toBe('tab-1');
	});

	it('restores a previously parked session on the way back', () => {
		const tab = makeTab({
			agentSessionId: 'codex-xyz',
			providerSessions: { 'claude-code': { agentSessionId: 'claude-abc', customModel: 'opus' } },
		});

		const result = switchTabProvider(tab, 'codex', 'claude-code');

		expect(result.agentSessionId).toBe('claude-abc');
		expect(result.customModel).toBe('opus');
		expect(result.providerSessions?.['codex']?.agentSessionId).toBe('codex-xyz');
		// The live provider owns the live fields, so it holds no parked entry.
		expect(result.providerSessions?.['claude-code']).toBeUndefined();
	});

	it('survives a round trip through a third provider', () => {
		let tab = makeTab({ agentSessionId: 'claude-abc' });

		tab = switchTabProvider(tab, 'claude-code', 'codex');
		tab = switchTabProvider(tab, 'codex', 'opencode');
		tab = switchTabProvider(tab, 'opencode', 'claude-code');

		expect(tab.agentSessionId).toBe('claude-abc');
	});

	it('does not resume a session the incoming provider never had', () => {
		const tab = makeTab({ agentSessionId: 'claude-abc' });

		const result = switchTabProvider(tab, 'claude-code', 'codex');

		expect(result.agentSessionId).toBeNull();
		expect(result.awaitingSessionId).toBe(false);
	});

	it('returns the tab untouched when the provider did not change', () => {
		const tab = makeTab({ agentSessionId: 'claude-abc' });

		expect(switchTabProvider(tab, 'claude-code', 'claude-code')).toBe(tab);
	});
});

describe('tab provider selection', () => {
	it('preserves legacy Claude identities and overrides when the agent has no stored provider', () => {
		const agent = makeAgent(undefined as unknown as ToolType, { customModel: 'sonnet' });
		const tab = makeTab({ agentSessionId: 'legacy-claude' });
		expect(resolveTabProvider(tab, agent)).toBe('claude-code');
		const projected = projectTabProvider(agent, tab);
		expect(projected.agent.toolType).toBe('claude-code');
		expect(projected.agent.customModel).toBe('sonnet');
		expect(projected.tab?.agentSessionId).toBe('legacy-claude');
		expect(resolveTabProvider(makeTab({ tabProvider: 'codex' }), agent)).toBe('codex');
	});

	it('inherits an absent provider and keeps explicit pins independent of the agent', () => {
		const agent = makeAgent('claude-code');
		expect(resolveTabProvider(undefined, agent)).toBe('claude-code');
		expect(resolveTabProvider(makeTab(), agent)).toBe('claude-code');
		expect(resolveTabProvider(makeTab({ tabProvider: 'codex' }), agent)).toBe('codex');
		expect(resolveTurnProvider(makeTab({ tabProvider: 'codex' }), agent)).toBe('codex');
	});

	it('parks the live native slot and restores Auto, Run on and usage after A to B to A', () => {
		const agent = makeAgent('claude-code');
		const tab = makeTab({
			agentSessionId: 'claude-native',
			customModel: 'auto',
			customEffort: 'high',
			usageStats: usage(8),
			runOn: { type: 'source', endpointId: 'ollama', model: 'local-model', contextTokens: 64000 },
			turnProvider: 'claude-code',
			logs: [{ id: 'message', text: 'Keep the conversation' }],
		});
		const switched = switchTabProviderFor(tab, agent, 'codex');
		expect(switched).toMatchObject({
			tabProvider: 'codex',
			agentSessionId: null,
			pendingTranslation: 'claude-code',
		});
		expect(switched.runOn).toBeUndefined();
		expect(switched.providerSessions?.['claude-code']).toMatchObject({
			agentSessionId: 'claude-native',
			customModel: 'auto',
			customEffort: 'high',
			usageStats: usage(8),
			runOn: { type: 'source', endpointId: 'ollama', model: 'local-model', contextTokens: 64000 },
		});
		expect(switched.providerSessions?.codex).toBeUndefined();
		const withCodexTurn = {
			...switched,
			agentSessionId: 'codex-native',
			customModel: 'codex-model',
			customEffort: 'low',
			usageStats: usage(2),
			runOn: { type: 'provider' as const },
			pendingTranslation: undefined,
			turnProvider: 'codex' as const,
		};
		const restored = switchTabProviderFor(withCodexTurn, agent, 'claude-code');
		expect(tabSessionJson(restored)).toBe(tabSessionJson(tab));
		expect(restored.providerSessions?.['claude-code']).toBeUndefined();
		expect(restored.providerSessions?.codex?.agentSessionId).toBe('codex-native');
		expect(restored.pendingTranslation).toBe('codex');
		expect(restored.turnProvider).toBe('codex');
		expect(restored.logs).toBe(tab.logs);
		expect(tab.providerSessions).toBeUndefined();
		expect(agent.toolType).toBe('claude-code');
	});

	it('retains the authoritative source over a stale destination and cancels an unsent hop', () => {
		const agent = makeAgent('claude-code');
		const tab = makeTab({
			agentSessionId: 'latest-claude',
			providerSessions: { codex: { agentSessionId: 'stale-codex' } },
		});
		const switched = switchTabProviderFor(tab, agent, 'codex');
		expect(switched.agentSessionId).toBe('stale-codex');
		expect(switched.pendingTranslation).toBe('claude-code');
		const restored = switchTabProviderFor(switched, agent, undefined);
		expect(restored.agentSessionId).toBe('latest-claude');
		expect(restored.pendingTranslation).toBeUndefined();
		expect(restored.tabProvider).toBeUndefined();
	});

	it('keeps a pending native source through further selections', () => {
		const tab = makeTab({
			tabProvider: 'codex',
			agentSessionId: 'stale-codex',
			pendingTranslation: 'claude-code',
			providerSessions: { 'claude-code': { agentSessionId: 'latest-claude' } },
		});
		const switched = switchTabProviderFor(tab, makeAgent('claude-code'), 'opencode');
		expect(switched.pendingTranslation).toBe('claude-code');
		expect(switched.agentSessionId).toBeNull();
	});

	it('changes only inheritance metadata when the effective provider is unchanged', () => {
		const agent = makeAgent('claude-code');
		const tab = makeTab({ agentSessionId: 'native', awaitingSessionId: true });
		const pinned = switchTabProviderFor(tab, agent, 'claude-code');
		expect(pinned).toEqual({ ...tab, tabProvider: 'claude-code' });
		expect(switchTabProviderFor(pinned, agent, 'claude-code')).toBe(pinned);
		expect(switchTabProviderFor(pinned, agent, undefined)).toEqual({
			...tab,
			tabProvider: undefined,
		});
	});

	it('retains a busy source before its first ID arrives and routes late events to its parked slot', () => {
		const agent = makeAgent('claude-code');
		const tab = makeTab({ state: 'busy', awaitingSessionId: true, turnProvider: 'claude-code' });
		const switched = switchTabProviderFor(tab, agent, 'codex');
		expect(switched.state).toBe('busy');
		expect(switched.pendingTranslation).toBe('claude-code');
		expect(resolveTurnProvider(switched, agent)).toBe('claude-code');
		const updated = updateProviderSlot(switched, agent, 'claude-code', { agentSessionId: 'late' });
		expect(updated.agentSessionId).toBeNull();
		expect(updated.providerSessions?.['claude-code']?.agentSessionId).toBe('late');
		const live = updateProviderSlot(updated, agent, 'codex', { agentSessionId: 'codex-new' });
		expect(live.agentSessionId).toBe('codex-new');
		expect(live.providerSessions?.codex).toBeUndefined();
	});

	it('leaves empty tabs without a pending native source', () => {
		expect(
			switchTabProviderFor(makeTab(), makeAgent('claude-code'), 'codex').pendingTranslation
		).toBeUndefined();
	});

	it.each(['terminal', 'unknown-provider'])('rejects a non-chat target %s', (provider) => {
		expect(() =>
			switchTabProviderFor(makeTab(), makeAgent('claude-code'), provider as ToolType)
		).toThrow('Provider cannot run an AI tab');
	});

	it('keeps explicit tabs pinned when the agent default changes', () => {
		const pinned = makeTab({ tabProvider: 'claude-code', agentSessionId: 'pinned-native' });
		const inherited = makeTab({ id: 'inheriting', agentSessionId: 'default-native' });
		const agent = makeAgent('claude-code', { aiTabs: [pinned, inherited] });
		const switched = switchAgentProvider(agent, 'codex').agent;
		expect(switched.aiTabs[0]).toBe(pinned);
		expect(resolveTabProvider(switched.aiTabs[0], switched)).toBe('claude-code');
		expect(switched.aiTabs[1].providerSessions?.['claude-code']?.agentSessionId).toBe(
			'default-native'
		);
	});

	it('keeps retained tabs pinned while parking inherited tabs in the same containers', () => {
		const pinned = makeTab({ tabProvider: 'claude-code', agentSessionId: 'pinned-native' });
		const inherited = makeTab({ id: 'inheriting', agentSessionId: 'default-native' });
		const agent = {
			...makeAgent('claude-code'),
			closedTabHistory: [
				{ id: 'pinned', tab: pinned },
				{ id: 'inherited', tab: inherited },
			],
			orphanedThinkingTabs: [pinned, inherited],
			snoozedTabs: [
				{
					type: 'group',
					members: [
						{ type: 'ai', tab: pinned },
						{ type: 'ai', tab: inherited },
					],
				},
			],
			providerTranslationTabInventory: [pinned, inherited],
		};
		const switched = switchAgentProvider(agent, 'codex').agent;
		const retained = [
			switched.closedTabHistory.map((entry) => entry.tab),
			switched.orphanedThinkingTabs,
			switched.snoozedTabs[0].members.map((entry) => entry.tab),
			switched.providerTranslationTabInventory,
		];
		for (const [explicit, following] of retained) {
			expect(explicit).toBe(pinned);
			expect(following).toMatchObject({
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'default-native' } },
			});
		}
	});
});

describe('resolveTurnProvider', () => {
	it('attributes an in-flight turn to the provider it was sent with', () => {
		const tab = makeTab({ turnProvider: 'claude-code' });
		// The user switched the agent to Codex while Claude was still working.
		expect(resolveTurnProvider(tab, makeAgent('codex'))).toBe('claude-code');
	});

	it('falls back to the current provider for a tab that never sent', () => {
		expect(resolveTurnProvider(makeTab(), makeAgent('codex'))).toBe('codex');
		expect(resolveTurnProvider(undefined, makeAgent('codex'))).toBe('codex');
	});
});

describe('updateProviderSlot', () => {
	it('writes to the live fields when the turn provider is still current', () => {
		const tab = makeTab();
		const result = updateProviderSlot(tab, makeAgent('codex'), 'codex', {
			agentSessionId: 'codex-new',
		});

		expect(result.agentSessionId).toBe('codex-new');
		expect(result.providerSessions).toBeUndefined();
	});

	it('parks a late session ID from a provider the agent switched away from', () => {
		// Mid-turn switch: Claude's turn finishes and reports its session ID after
		// the agent is already on Codex. Writing it live would hand Codex a resume
		// token it has never heard of.
		const tab = makeTab({ agentSessionId: null, turnProvider: 'claude-code' });

		const result = updateProviderSlot(tab, makeAgent('codex'), 'claude-code', {
			agentSessionId: 'claude-late',
		});

		expect(result.agentSessionId).toBeNull();
		expect(result.providerSessions?.['claude-code']?.agentSessionId).toBe('claude-late');
	});

	it('merges into an existing parked entry without dropping its other fields', () => {
		const tab = makeTab({
			providerSessions: { 'claude-code': { agentSessionId: 'claude-abc', customModel: 'opus' } },
		});

		const result = updateProviderSlot(tab, makeAgent('codex'), 'claude-code', {
			usageStats: usage(3),
		});

		expect(result.providerSessions?.['claude-code']).toEqual({
			agentSessionId: 'claude-abc',
			customModel: 'opus',
			usageStats: usage(3),
		});
	});
});

describe('native session ownership', () => {
	const bound: Extract<NativeSessionBinding, { state: 'bound' }> = {
		version: 1,
		state: 'bound',
		provider: 'grok',
		nativeSessionId: 'shared-native-id',
		accountRef: 'fixture-account-a',
		host: { kind: 'ssh', identity: 'fixture-endpoint-a' },
		cwd: '/work/project',
	};

	describe('matchesNativeSessionBinding', () => {
		it.each(['local', 'ssh'] as const)(
			'matches complete %s ownership regardless of key order',
			(kind) => {
				const retained = { ...bound, host: { kind, identity: 'fixture-machine-a' } };
				const observed = {
					cwd: retained.cwd,
					host: { identity: retained.host.identity, kind },
					accountRef: retained.accountRef,
					nativeSessionId: retained.nativeSessionId,
					provider: retained.provider,
					state: retained.state,
					version: retained.version,
				};
				expect(matchesNativeSessionBinding(retained, observed)).toBe(true);
				expect(matchesNativeSessionBinding(observed, retained)).toBe(true);
			}
		);

		it.each([
			{ ...bound, accountRef: 'fixture-account-b' },
			{ ...bound, host: { ...bound.host, identity: 'fixture-endpoint-b' } },
			{ ...bound, host: { ...bound.host, kind: 'local' as const } },
			{ ...bound, cwd: '/work/other-project' },
			{ ...bound, cwd: `${bound.cwd}/` },
			{ ...bound, provider: 'codex' as const },
			{ ...bound, nativeSessionId: 'different-native-id' },
			{ ...bound, extraReceipt: 'different-evidence' },
		])('rejects a different complete binding: %j', (observed) => {
			expect(matchesNativeSessionBinding(observed, observed)).toBe(true);
			expect(matchesNativeSessionBinding(bound, observed)).toBe(false);
			expect(matchesNativeSessionBinding(observed, bound)).toBe(false);
		});

		it.each([
			undefined,
			null,
			{},
			{ version: 1, state: 'unknown', reason: 'legacy' },
			{ version: 1, state: 'unknown', reason: 'unobserved' },
			{ ...bound, version: 2 },
			{ ...bound, state: 'pending' },
			{ ...bound, host: undefined },
			{ ...bound, host: null },
			{ ...bound, host: { ...bound.host, kind: 'alias' } },
		])('rejects malformed or unknown persisted ownership even against itself: %j', (raw) => {
			const malformed = raw as NativeSessionBinding | undefined;
			expect(matchesNativeSessionBinding(malformed, malformed)).toBe(false);
			expect(matchesNativeSessionBinding(malformed, bound)).toBe(false);
			expect(matchesNativeSessionBinding(bound, malformed)).toBe(false);
		});

		it.each(['provider', 'nativeSessionId', 'accountRef', 'cwd', 'identity'] as const)(
			'rejects absent, blank, non-string and NUL-containing %s without repairing it',
			(field) => {
				for (const value of [undefined, null, '', ' \t', 7, 'observed\0scope']) {
					const malformed = (
						field === 'identity'
							? { ...bound, host: { ...bound.host, identity: value } }
							: { ...bound, [field]: value }
					) as NativeSessionBinding;
					expect(matchesNativeSessionBinding(malformed, malformed)).toBe(false);
					expect(matchesNativeSessionBinding(bound, malformed)).toBe(false);
					expect(matchesNativeSessionBinding(malformed, bound)).toBe(false);
				}
			}
		);
	});

	it.each([
		undefined,
		{ version: 1, state: 'unknown', reason: 'legacy' } as const,
		{ version: 1, state: 'unknown', reason: 'unobserved' } as const,
		bound,
	])('round-trips recorded ownership without inferring legacy scope: %j', (binding) => {
		const original = makeTab({
			agentSessionId: bound.nativeSessionId,
			nativeSessionBinding: binding,
		});
		const parked = switchTabProvider(original, 'grok', 'codex');
		expect(parked.nativeSessionBinding).toBeUndefined();
		expect(parked.providerSessions?.grok?.nativeSessionBinding).toEqual(binding);
		const restored = switchTabProvider(JSON.parse(JSON.stringify(parked)), 'codex', 'grok');
		expect(restored.agentSessionId).toBe(bound.nativeSessionId);
		expect(restored.nativeSessionBinding).toEqual(binding);
		expect(restored.providerSessions?.grok).toBeUndefined();
		expect(original.nativeSessionBinding).toBe(binding);
	});

	describe.each(['grok', 'codex'] as const)(
		'updates when the current provider is %s',
		(current) => {
			it.each([undefined, { version: 1, state: 'unknown', reason: 'legacy' } as const, bound])(
				'preserves ownership for usage-only and undefined-ID updates: %j',
				(binding) => {
					const original = makeTab({
						agentSessionId: bound.nativeSessionId,
						nativeSessionBinding: binding,
					});
					const tab = switchTabProvider(original, 'grok', current);
					for (const update of [
						{ usageStats: usage(7) },
						{ usageStats: usage(7), agentSessionId: undefined },
						{ usageStats: usage(7), agentSessionId: bound.nativeSessionId },
					]) {
						const result = updateProviderSlot(tab, makeAgent(current), 'grok', update);
						const slot = current === 'grok' ? result : result.providerSessions!.grok!;
						expect(slot.nativeSessionBinding).toBe(binding);
						expect(slot.agentSessionId).toBe(bound.nativeSessionId);
						expect(slot.usageStats).toEqual(usage(7));
						if (current === 'codex') {
							expect(result.agentSessionId).toBeNull();
							expect(result.nativeSessionBinding).toBeUndefined();
						}
					}
					expect(original.usageStats).toBeUndefined();
				}
			);

			it.each(['replacement-id', null])(
				'invalidates prior ownership on an unscoped ID change: %s',
				(id) => {
					const original = makeTab({
						agentSessionId: bound.nativeSessionId,
						nativeSessionBinding: bound,
					});
					const tab = switchTabProvider(original, 'grok', current);
					const result = updateProviderSlot(tab, makeAgent(current), 'grok', {
						agentSessionId: id,
					});
					const slot = current === 'grok' ? result : result.providerSessions!.grok!;
					expect(slot.agentSessionId).toBe(id);
					expect(slot.nativeSessionBinding).toEqual(
						id ? { version: 1, state: 'unknown', reason: 'unobserved' } : undefined
					);
					expect(original.nativeSessionBinding).toBe(bound);
					expect(original.agentSessionId).toBe(bound.nativeSessionId);
				}
			);

			it('clears explicitly undefined scope without clearing the native ID', () => {
				const tab = switchTabProvider(
					makeTab({ agentSessionId: bound.nativeSessionId, nativeSessionBinding: bound }),
					'grok',
					current
				);
				const result = updateProviderSlot(tab, makeAgent(current), 'grok', {
					nativeSessionBinding: undefined,
				});
				const slot = current === 'grok' ? result : result.providerSessions!.grok!;
				expect(slot.agentSessionId).toBe(bound.nativeSessionId);
				expect(slot.nativeSessionBinding).toBeUndefined();
			});

			it.each([
				{ ...bound, provider: 'codex' as const },
				{ ...bound, nativeSessionId: 'other-native-id' },
			])('rejects a mismatched supplied binding before changing a slot: %j', (binding) => {
				const tab = switchTabProvider(
					makeTab({ agentSessionId: bound.nativeSessionId, nativeSessionBinding: bound }),
					'grok',
					current
				);
				const before = structuredClone(tab);
				expect(() =>
					updateProviderSlot(tab, makeAgent(current), 'grok', {
						nativeSessionBinding: binding,
						usageStats: usage(9),
					})
				).toThrow('Native session binding does not match the provider slot.');
				expect(tab).toStrictEqual(before);
				expect(() =>
					updateProviderSlot(tab, makeAgent(current), 'grok', {
						agentSessionId: null,
						nativeSessionBinding: bound,
					})
				).toThrow('Native session binding does not match the provider slot.');
				expect(tab).toStrictEqual(before);
			});

			it('replaces observed scope atomically and leaves earlier snapshots intact', () => {
				const original = makeTab({
					agentSessionId: bound.nativeSessionId,
					nativeSessionBinding: bound,
				});
				const tab = switchTabProvider(original, 'grok', current);
				const replacement: NativeSessionBinding = {
					...bound,
					nativeSessionId: 'next-id',
					accountRef: 'fixture-account-b',
					host: { kind: 'local', identity: 'fixture-machine-b' },
					cwd: '/other/project',
				};
				const result = updateProviderSlot(tab, makeAgent(current), 'grok', {
					agentSessionId: 'next-id',
					nativeSessionBinding: replacement,
				});
				const restored = switchTabProvider(result, current, 'grok');
				expect(restored.nativeSessionBinding).toEqual(replacement);
				expect(restored.agentSessionId).toBe('next-id');
				expect(original.nativeSessionBinding).toStrictEqual(bound);
				expect(original.agentSessionId).toBe(bound.nativeSessionId);
			});
		}
	);

	it('accepts a late observed Grok allocation without changing a colliding live provider ID', () => {
		const incoming: NativeSessionBinding = {
			...bound,
			provider: 'codex',
			accountRef: 'fixture-codex',
		};
		const tab = makeTab({ agentSessionId: bound.nativeSessionId, nativeSessionBinding: incoming });
		const result = updateProviderSlot(tab, makeAgent('codex'), 'grok', {
			agentSessionId: bound.nativeSessionId,
			nativeSessionBinding: bound,
		});
		expect(result.nativeSessionBinding).toBe(incoming);
		expect(result.agentSessionId).toBe(bound.nativeSessionId);
		expect(result.providerSessions?.grok?.nativeSessionBinding).toBe(bound);
		expect(tab.providerSessions).toBeUndefined();
	});
});

describe('PROVIDER_OVERRIDE_KEYS', () => {
	it('names the overrides a switch parks, and nothing that is not provider-specific', () => {
		expect([...PROVIDER_OVERRIDE_KEYS].sort()).toEqual(
			[
				'contextWindowSource',
				'customArgs',
				'customContextWindow',
				'customEffort',
				'customEnvVars',
				'customEnvVarsDisabled',
				'customModel',
				'customPath',
				'customProviderPath',
				'enableMaestroP',
				'harnessControlMode',
				'maestroPMode',
				'maestroPPath',
				'projectKnowledge',
			].sort()
		);
	});
});

describe('switchAgentProvider', () => {
	it('parks a tab Cyber Access Program with its Codex session and restores it', () => {
		const codex = makeAgent('codex', {
			aiTabs: [makeTab({ agentSessionId: 'codex-1', cyberAccessProgram: 'standard' })],
		});
		const { agent: claude } = switchAgentProvider(codex, 'claude-code');
		expect(claude.aiTabs[0].cyberAccessProgram).toBeUndefined();
		const { agent: back } = switchAgentProvider(claude, 'codex');
		expect(back.aiTabs[0].cyberAccessProgram).toBe('standard');
	});

	function claudeAgent(): TestAgent {
		return makeAgent('claude-code', {
			...CLAUDE_OVERRIDES,
			nudgeMessage: 'Be terse.',
			newSessionMessage: 'Read AGENTS.md first.',
			retryOnAvailabilityErrors: false,
			codexAutoResetOnExhaustion: true,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			additionalDirectories: [{ path: '/shared/docs' }],
			aiTabs: [
				makeTab({
					id: 'tab-1',
					agentSessionId: 'claude-session-1',
					usageStats: usage(100),
					customModel: 'sonnet',
					customEffort: 'low',
					logs: [{ id: 'l1', text: 'first conversation' }],
				}),
				makeTab({
					id: 'tab-2',
					name: 'Refactor',
					starred: true,
					agentSessionId: 'claude-session-2',
					usageStats: usage(7),
					logs: [{ id: 'l2', text: 'second conversation' }],
				}),
				// A tab that never sent a turn.
				makeTab({ id: 'tab-3' }),
			],
			activeTabId: 'tab-2',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'file', id: 'file-1' },
				{ type: 'ai', id: 'tab-2' },
				{ type: 'ai', id: 'tab-3' },
			],
			closedTabHistory: [{ id: 'closed-1' }],
		});
	}

	it('parks closed, snoozed, and inventoried tabs too, so reopening one never resumes the old provider', () => {
		const agent = makeAgent('claude-code', {
			closedTabHistory: [
				{ id: 'closed-1', tab: makeTab({ id: 'closed', agentSessionId: 'claude-closed' }) },
			],
			snoozedTabs: [
				{ type: 'ai', tab: makeTab({ id: 'snoozed', agentSessionId: 'claude-snoozed' }) },
			],
			providerTranslationTabInventory: [{ id: 'gone', agentSessionId: 'claude-gone' }],
		});

		const { agent: switched } = switchAgentProvider(agent, 'codex');

		const closed = switched.closedTabHistory[0].tab!;
		const snoozed = switched.snoozedTabs![0].tab;
		const inventoried = switched.providerTranslationTabInventory![0];
		for (const [tab, id] of [
			[closed, 'claude-closed'],
			[snoozed, 'claude-snoozed'],
			[inventoried, 'claude-gone'],
		] as const) {
			expect(tab.agentSessionId).toBeNull();
			expect(tab.providerSessions?.['claude-code']?.agentSessionId).toBe(id);
		}
		// And back again restores them.
		const { agent: back } = switchAgentProvider(switched, 'claude-code');
		expect(back.closedTabHistory[0].tab!.agentSessionId).toBe('claude-closed');
		expect(back.snoozedTabs![0].tab.agentSessionId).toBe('claude-snoozed');
		expect(back.providerTranslationTabInventory![0].agentSessionId).toBe('claude-gone');
	});

	it('switch A to B to A restores every tab provider session and every override byte for byte', () => {
		const original = claudeAgent();
		const originalJson = JSON.stringify(original);

		const toCodex = switchAgentProvider(original, 'codex');
		expect(toCodex.unparked).toEqual([]);
		const onCodex = toCodex.agent;

		// On Codex: nothing of Claude's is live, all of it is parked.
		expect(onCodex.toolType).toBe('codex');
		for (const key of PROVIDER_OVERRIDE_KEYS) {
			expect(onCodex[key]).toBeUndefined();
		}
		expect(onCodex.providerOverrides?.['claude-code']).toStrictEqual(CLAUDE_OVERRIDES);
		expect(onCodex.providerOverrides?.codex).toBeUndefined();
		for (const tab of onCodex.aiTabs) {
			expect(tab.agentSessionId).toBeNull();
			expect(tab.usageStats).toBeUndefined();
			expect(tab.customModel).toBeUndefined();
			expect(tab.customEffort).toBeUndefined();
		}

		// Work on Codex for a while: configure it and run a turn in tab 1.
		const codexWork: TestAgent = {
			...onCodex,
			customModel: 'gpt-5-codex',
			customEnvVars: { CODEX_HOME: '/Users/me/.codex-work' },
			aiTabs: onCodex.aiTabs.map((tab) =>
				tab.id === 'tab-1'
					? { ...tab, agentSessionId: 'thread_codex1', usageStats: usage(9), customEffort: 'xhigh' }
					: tab
			),
		};

		const back = switchAgentProvider(codexWork, 'claude-code');
		expect(back.unparked).toEqual([]);
		const restored = back.agent;

		expect(restored.toolType).toBe('claude-code');
		expect(overridesJson(restored)).toBe(overridesJson(original));
		for (const key of PROVIDER_OVERRIDE_KEYS) {
			expect(restored[key]).toStrictEqual(original[key]);
		}
		expect(restored.aiTabs.map((tab) => tab.id)).toEqual(['tab-1', 'tab-2', 'tab-3']);
		restored.aiTabs.forEach((tab, index) => {
			const before = original.aiTabs[index];
			expect(tabSessionJson(tab)).toBe(tabSessionJson(before));
			expect(tab.logs).toBe(before.logs);
			expect(tab.name).toBe(before.name);
			expect(tab.starred).toBe(before.starred);
			// The live provider never keeps a parked entry.
			expect(tab.providerSessions?.['claude-code']).toBeUndefined();
		});

		// Codex's state went into the parking spots on the way out.
		expect(restored.providerOverrides).toStrictEqual({
			codex: {
				customModel: 'gpt-5-codex',
				customEnvVars: { CODEX_HOME: '/Users/me/.codex-work' },
			},
		});
		expect(restored.aiTabs[0].providerSessions?.codex).toEqual({
			agentSessionId: 'thread_codex1',
			usageStats: usage(9),
			customModel: undefined,
			customEffort: 'xhigh',
		});

		// Neither switch mutated what it was handed.
		expect(JSON.stringify(original)).toBe(originalJson);
	});

	it('restores the other provider too, so any number of round trips loses nothing', () => {
		const onCodex = switchAgentProvider(claudeAgent(), 'codex').agent;
		const codexConfigured: TestAgent = {
			...onCodex,
			customModel: 'gpt-5-codex',
			customArgs: '--search',
		};

		const onClaude = switchAgentProvider(codexConfigured, 'claude-code').agent;
		const onCodexAgain = switchAgentProvider(onClaude, 'codex').agent;

		expect(overridesJson(onCodexAgain)).toBe(overridesJson(codexConfigured));
		expect(onCodexAgain.providerOverrides?.['claude-code']).toStrictEqual(CLAUDE_OVERRIDES);
	});

	it('survives a round trip through a third provider', () => {
		let agent: TestAgent = claudeAgent();

		agent = switchAgentProvider(agent, 'codex').agent;
		agent = { ...agent, customModel: 'gpt-5-codex' };
		agent = switchAgentProvider(agent, 'opencode').agent;
		agent = { ...agent, customModel: 'anthropic/claude-sonnet-4' };
		agent = switchAgentProvider(agent, 'claude-code').agent;

		expect(overridesJson(agent)).toBe(overridesJson(claudeAgent()));
		expect(agent.aiTabs.map((tab) => tab.agentSessionId)).toEqual([
			'claude-session-1',
			'claude-session-2',
			null,
		]);
		expect(agent.providerOverrides).toStrictEqual({
			codex: { customModel: 'gpt-5-codex' },
			opencode: { customModel: 'anthropic/claude-sonnet-4' },
		});
	});

	it('never carries an override into a provider that did not have it', () => {
		// A Claude binary path handed to Codex would launch the wrong program.
		const onCodex = switchAgentProvider(claudeAgent(), 'codex').agent;

		expect(onCodex.customPath).toBeUndefined();
		expect(onCodex.customEnvVars).toBeUndefined();
		expect(onCodex.enableMaestroP).toBeUndefined();
		// Provenance travels with the window it describes (finding AD1).
		expect(onCodex.customContextWindow).toBeUndefined();
		expect(onCodex.contextWindowSource).toBeUndefined();
	});

	it('clears parked overrides even when the result is merged over the old agent', () => {
		// The renderer applies patches with `{ ...s, ...patch }`. A cleared
		// override has to be an explicit undefined, or that merge resurrects it.
		const original = claudeAgent();
		const merged = { ...original, ...switchAgentProvider(original, 'codex').agent };

		for (const key of PROVIDER_OVERRIDE_KEYS) {
			expect(merged[key]).toBeUndefined();
		}
	});

	it('keeps no parked map when there is nothing to park', () => {
		const result = switchAgentProvider(makeAgent('claude-code'), 'codex');

		expect(result.agent.providerOverrides).toBeUndefined();
		expect(result.unparked).toEqual([]);
	});

	it('lets the live values win over a stale entry for the outgoing provider', () => {
		// The map should never hold the live provider; if a foreign write left
		// one behind, the live fields are what that provider actually ran with.
		const agent = makeAgent('claude-code', {
			customModel: 'opus',
			providerOverrides: { 'claude-code': { customModel: 'stale', customArgs: '--old' } },
		});

		const parked = switchAgentProvider(agent, 'codex').agent.providerOverrides;

		expect(parked).toStrictEqual({ 'claude-code': { customModel: 'opus' } });
	});

	it('leaves every setting that is not provider-specific alone', () => {
		const original = claudeAgent();
		const switched = switchAgentProvider(original, 'codex').agent;

		expect(switched.id).toBe(original.id);
		expect(switched.name).toBe(original.name);
		expect(switched.cwd).toBe(original.cwd);
		expect(switched.nudgeMessage).toBe(original.nudgeMessage);
		expect(switched.newSessionMessage).toBe(original.newSessionMessage);
		expect(switched.retryOnAvailabilityErrors).toBe(false);
		expect(switched.codexAutoResetOnExhaustion).toBe(true);
		expect(switched.sessionSshRemoteConfig).toBe(original.sessionSshRemoteConfig);
		expect(switched.additionalDirectories).toBe(original.additionalDirectories);
		// Tab structure, order, focus, and closed-tab history all survive.
		expect(switched.activeTabId).toBe('tab-2');
		expect(switched.unifiedTabOrder).toBe(original.unifiedTabOrder);
		// A new array (closed tabs are parked too), with the same entries.
		expect(switched.closedTabHistory).toStrictEqual(original.closedTabHistory);
		expect(switched.aiTabs).toHaveLength(3);
	});

	it('leaves a turn in flight running under the provider that started it', () => {
		const busy = makeAgent('claude-code', {
			state: 'busy',
			aiPid: 4242,
			aiTabs: [
				makeTab({
					agentSessionId: 'claude-session-1',
					state: 'busy',
					turnProvider: 'claude-code',
				}),
			],
		});

		const onCodex = switchAgentProvider(busy, 'codex').agent;
		const [tab] = onCodex.aiTabs;

		// No process state is touched: the turn keeps running.
		expect(onCodex.state).toBe('busy');
		expect(onCodex.aiPid).toBe(4242);
		expect(tab.state).toBe('busy');
		// Its late events still resolve to Claude.
		expect(resolveTurnProvider(tab, onCodex)).toBe('claude-code');

		// Claude's turn reports a new session ID after the switch; it lands in
		// Claude's parked slot and comes back when the agent returns to Claude.
		const afterLateEvent: TestAgent = {
			...onCodex,
			aiTabs: [updateProviderSlot(tab, onCodex, 'claude-code', { agentSessionId: 'claude-late' })],
		};
		expect(afterLateEvent.aiTabs[0].agentSessionId).toBeNull();

		const backOnClaude = switchAgentProvider(afterLateEvent, 'claude-code').agent;
		expect(backOnClaude.aiTabs[0].agentSessionId).toBe('claude-late');
	});

	it('preserves provider-scoped queued settings when agent defaults change', () => {
		const settings = { provider: 'claude-code' as const, model: 'opus', effort: 'high' };
		const agent = makeAgent('claude-code', {
			executionQueue: [
				{ id: 'frozen', tabId: 'tab-1', text: 'keep my provider', turnSettings: settings },
			],
		});
		const { agent: onCodex, unparked } = switchAgentProvider(agent, 'codex');
		expect(onCodex.executionQueue[0].turnSettings).toBe(settings);
		expect(unparked).toEqual([]);
	});

	it('clears and reports legacy queued settings with no provider snapshot', () => {
		const agent = makeAgent('claude-code', {
			executionQueue: [
				{
					id: 'q1',
					tabId: 'tab-1',
					text: 'explicit',
					turnSettings: { model: 'opus', effort: 'high' },
				},
				{ id: 'q2', tabId: 'tab-1', text: 'default', turnSettings: {} },
				{ id: 'q3', tabId: 'tab-1', text: 'legacy' },
				{ id: 'q4', tabId: 'tab-2', text: 'effort only', turnSettings: { effort: 'max' } },
			],
		});

		const { agent: onCodex, unparked } = switchAgentProvider(agent, 'codex');

		// Every queued message survives, in order, and runs on Codex's settings:
		// a Claude model name is not one Codex can run.
		expect(onCodex.executionQueue.map((item) => [item.id, item.text])).toEqual([
			['q1', 'explicit'],
			['q2', 'default'],
			['q3', 'legacy'],
			['q4', 'effort only'],
		]);
		for (const item of onCodex.executionQueue) {
			expect(item.turnSettings).toBeUndefined();
		}

		// Only the messages that named a setting of their own lost something.
		expect(unparked).toEqual([
			{
				kind: 'queued-turn-settings',
				provider: 'claude-code',
				tabId: 'tab-1',
				queuedItemId: 'q1',
				model: 'opus',
				effort: 'high',
				message:
					'A queued message was set to run with model "opus" and effort "high" on Claude Code. ' +
					"It will run with the agent's Codex settings instead.",
			},
			{
				kind: 'queued-turn-settings',
				provider: 'claude-code',
				tabId: 'tab-2',
				queuedItemId: 'q4',
				model: undefined,
				effort: 'max',
				message:
					'A queued message was set to run with effort "max" on Claude Code. ' +
					"It will run with the agent's Codex settings instead.",
			},
		]);
	});

	// 2026-12-17: agents moved from Claude to Codex kept the proxy's `/anthropic` route, so every
	// Codex request got a 404.
	it('clears and reports routing that only fits the old provider', () => {
		const agent = {
			...makeAgent('claude-code'),
			gatewayUrl: 'http://127.0.0.1:61787/anthropic',
			tokenProxyMode: 'compress' as const,
			tokenProxyRetrieval: true,
			backgroundRequests: {
				target: { type: 'source' as const, endpointId: 'local', model: 'small' },
			},
			tierTargets: { high: { type: 'provider' as const, model: 'opus' } },
		};

		const { agent: onCodex, unparked } = switchAgentProvider(agent, 'codex');

		expect(onCodex.gatewayUrl).toBeUndefined();
		expect(onCodex.tokenProxyMode).toBeUndefined();
		expect(onCodex.tokenProxyRetrieval).toBeUndefined();
		expect(onCodex.backgroundRequests).toBeUndefined();
		expect(onCodex.tierTargets).toBeUndefined();
		expect(unparked.map((item) => [item.kind, item.provider])).toEqual([
			['token-proxy', 'claude-code'],
			['tier-targets', 'claude-code'],
		]);

		// Not parked either: the proxy may be off by the time the agent comes back.
		expect(switchAgentProvider(onCodex, 'claude-code').agent.gatewayUrl).toBeUndefined();
	});

	it("reports the user's own gateway without repeating its URL", () => {
		const agent = { ...makeAgent('claude-code'), gatewayUrl: 'http://gateway.invalid/key-1' };

		const { agent: onCodex, unparked } = switchAgentProvider(agent, 'codex');

		expect(onCodex.gatewayUrl).toBeUndefined();
		expect(unparked.map((item) => item.kind)).toEqual(['gateway']);
		expect(unparked[0].message).not.toContain('gateway.invalid');
	});

	it('keeps a model source only when the new provider can run on it', () => {
		const runOn = { type: 'source' as const, endpointId: 'local', model: 'qwen' };
		const agent = { ...makeAgent('claude-code'), runOn };

		const onCodex = switchAgentProvider(agent, 'codex');
		expect(onCodex.agent.runOn).toBe(runOn);
		expect(onCodex.unparked).toEqual([]);

		const onGrok = switchAgentProvider(agent, 'grok');
		expect(onGrok.agent.runOn).toBeUndefined();
		expect(onGrok.unparked.map((item) => item.kind)).toEqual(['model-source']);
	});

	it('returns the same agent and nothing to report when the provider did not change', () => {
		const agent = claudeAgent();

		const result = switchAgentProvider(agent, 'claude-code');

		expect(result.agent).toBe(agent);
		expect(result.unparked).toEqual([]);
	});
});

describe('providerOverridesFor', () => {
	it('reads the live overrides for the provider the agent is on', () => {
		const agent = makeAgent('claude-code', { ...CLAUDE_OVERRIDES });

		expect(providerOverridesFor(agent, 'claude-code')).toStrictEqual(CLAUDE_OVERRIDES);
	});

	it('leaves out the overrides the agent has not set', () => {
		const agent = makeAgent('claude-code', { customModel: 'opus', customPath: undefined });

		expect(providerOverridesFor(agent, 'claude-code')).toStrictEqual({ customModel: 'opus' });
	});

	it('reads what another provider parked, which is exactly what a switch to it restores', () => {
		// An edit form seeds its fields from this. If it showed anything else, an
		// untouched save would write it over the values the switch restores.
		const onCodex = switchAgentProvider(
			makeAgent('claude-code', { ...CLAUDE_OVERRIDES }),
			'codex'
		).agent;

		const preview = providerOverridesFor(onCodex, 'claude-code');
		const restored = switchAgentProvider(onCodex, 'claude-code').agent;

		expect(preview).toStrictEqual(CLAUDE_OVERRIDES);
		expect(preview).toStrictEqual(providerOverridesFor(restored, 'claude-code'));
	});

	it('is empty for a provider the agent never ran on', () => {
		const agent = makeAgent('claude-code', { customModel: 'opus' });

		expect(providerOverridesFor(agent, 'codex')).toStrictEqual({});
	});

	it('hands back a copy, so editing it cannot change what is parked', () => {
		const onCodex = switchAgentProvider(
			makeAgent('claude-code', { customModel: 'opus' }),
			'codex'
		).agent;

		const preview = providerOverridesFor(onCodex, 'claude-code');
		preview.customModel = 'edited';

		expect(onCodex.providerOverrides?.['claude-code']?.customModel).toBe('opus');
	});

	it('parks harnessControlMode when switching from omp/antigravity to claude-code so native never leaks into Claude SDK', () => {
		const ompAgent = makeAgent('omp', { harnessControlMode: 'native' });
		const onClaude = switchAgentProvider(ompAgent, 'claude-code').agent;

		expect(onClaude.harnessControlMode).toBeUndefined();
		expect(onClaude.providerOverrides?.['omp']?.harnessControlMode).toBe('native');

		const backOnOmp = switchAgentProvider(onClaude, 'omp').agent;
		expect(backOnOmp.harnessControlMode).toBe('native');
		expect(backOnOmp.providerOverrides?.['omp']).toBeUndefined();
	});
});

describe('one-tab launch projection', () => {
	it('drops the default harness quota stamp from foreign provider projections', () => {
		const agent = {
			...makeAgent('codex'),
			claudeInteractive: { lastUsageSnapshotKey: '/stale/account' },
		};
		const tab = makeTab({ tabProvider: 'claude-code' });
		expect(projectTabProvider(agent, tab).agent.claudeInteractive).toBeUndefined();
		expect(agent.claudeInteractive.lastUsageSnapshotKey).toBe('/stale/account');
	});

	it('uses the selected provider slot and overrides without changing the saved agent', () => {
		const tab = makeTab({
			tabProvider: 'codex',
			agentSessionId: 'codex-native',
			customModel: 'gpt-tab',
			providerSessions: { 'claude-code': { agentSessionId: 'claude-native', customModel: 'opus' } },
		});
		const agent = {
			...makeAgent('claude-code', {
				aiTabs: [tab],
				customPath: '/bin/claude',
				customArgs: '--claude-only',
			}),
			gatewayUrl: 'http://default.invalid',
			tierTargets: { high: { model: 'opus' } },
			runOn: { type: 'provider' as const },
			providerOverrides: {
				codex: {
					customPath: '/bin/codex',
					customArgs: '--codex-only',
					customEnvVars: { CODEX_HOME: '/accounts/codex' },
				},
			},
		};
		const selected = projectTabProvider(agent, tab);
		expect(selected.agent).toMatchObject({
			toolType: 'codex',
			customPath: '/bin/codex',
			customArgs: '--codex-only',
			customEnvVars: { CODEX_HOME: '/accounts/codex' },
		});
		expect(selected.agent.gatewayUrl).toBeUndefined();
		expect(selected.agent.tierTargets).toBeUndefined();
		expect(selected.tab?.agentSessionId).toBe('codex-native');
		const queued = projectTabProvider(agent, tab, 'claude-code');
		expect(queued.tab).toMatchObject({ agentSessionId: 'claude-native', customModel: 'opus' });
		expect(queued.agent.customPath).toBe('/bin/claude');
		expect(agent.toolType).toBe('claude-code');
		expect(tab.agentSessionId).toBe('codex-native');
		expect(agent.aiTabs[0]).toBe(tab);
	});

	it('does not inherit the agent default model, environment or Run on into an unseen harness', () => {
		const agent = {
			...makeAgent('claude-code', {
				customModel: 'opus',
				customEnvVars: { CLAUDE_CONFIG_DIR: '/private/claude' },
			}),
			runOn: { type: 'source' as const, endpointId: 'local', model: 'local-model' },
		};
		const result = projectTabProvider(agent, makeTab({ tabProvider: 'codex' }));
		expect(result.agent.customModel).toBeUndefined();
		expect(result.agent.customEnvVars).toBeUndefined();
		expect(result.agent.runOn).toBeUndefined();
	});
});

it('marks a captured queued provider as the latest source after it runs behind another selection', () => {
	const tab = makeTab({
		tabProvider: 'codex',
		agentSessionId: 'codex-live',
		pendingTranslation: 'opencode',
	});
	const updated = updateProviderSlot(tab, makeAgent('claude-code'), 'claude-code', {
		agentSessionId: 'fresh-claude',
	});
	expect(updated.pendingTranslation).toBe('claude-code');
	expect(updated.agentSessionId).toBe('codex-live');
});

describe('native transcript owner', () => {
	it('uses the selection until a pending source owns the latest transcript', () => {
		const agent = { toolType: 'claude-code' as const };
		expect(resolveTabNativeProvider(undefined, agent)).toBe('claude-code');
		expect(resolveTabNativeProvider({ tabProvider: 'codex' }, agent)).toBe('codex');
		expect(
			resolveTabNativeProvider({ tabProvider: 'codex', pendingTranslation: 'opencode' }, agent)
		).toBe('opencode');
	});
});

describe('captured failure ownership', () => {
	it('prefers the failure owner over selection and a later turn', () => {
		expect(
			resolveErrorProvider(
				{ tabProvider: 'codex', turnProvider: 'codex' },
				{ toolType: 'opencode' },
				{ agentId: 'claude-code' }
			)
		).toBe('claude-code');
		expect(
			resolveErrorProvider(
				{ tabProvider: 'codex' },
				{ toolType: 'opencode' },
				{ agentId: 'unknown' }
			)
		).toBe('codex');
	});
});
