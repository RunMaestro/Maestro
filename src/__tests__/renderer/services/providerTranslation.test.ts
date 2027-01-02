import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockAITab, createMockSession } from '../../helpers';
import { useTabStore } from '../../../renderer/stores/tabStore';
import { commitTranslationSession } from '../../../shared/maestro-lib/translation/session';
import { canonicalJson } from '../../../shared/canonicalJson';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import {
	continueWithoutTranslation,
	notifyProviderSwitchNotices,
	prepareProviderTranslationForSend,
	requestProviderTranslation,
	resumeDeferredProviderTranslations,
	switchProviderWithoutConversion,
	settleInterruptedProviderTranslations,
	tabTranslationDestination,
} from '../../../renderer/services/providerTranslation';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { BridgeTransportError } from '../../../shared/bridgeError';
import type { AITab, LogEntry, QueuedItem } from '../../../renderer/types';
import type {
	TranslationPlan,
	TranslationReport,
	TranslationRequest,
	TranslationLimitation,
} from '../../../shared/maestro-lib/translation/types';

const plan: TranslationPlan = {
	schemaVersion: 1,
	id: '11111111-1111-4111-8111-111111111111',
	agentId: 'agent',
	source: {
		provider: 'claude-code',
		version: '2.1.296',
		accountRoot: '/synthetic/claude',
		projectRoot: '/synthetic/project',
	},
	destination: {
		provider: 'codex',
		version: '0.162.1',
		accountRoot: '/synthetic/codex',
		projectRoot: '/synthetic/project',
	},
	scope: { projectKnowledge: true, selectedUserResources: [] },
	status: 'deferred',
	// A synthetic certified plan exercises the no-warning path; it certifies no real direction.
	verification: 'verified',
	limitations: [],
	tabs: [{ tabId: 'tab', sourceSessionId: 'source-final', records: 2, newRecords: 2 }],
	counts: { records: 2, artifacts: 1, bytes: 100 },
	fingerprint: 'synthetic-fingerprint',
};
const request: TranslationRequest = {
	agentId: 'agent',
	destination: 'codex',
	action: 'apply',
	projectResourcesIntoRepo: true,
};
const translateProvider = vi.fn<(input: TranslationRequest) => Promise<TranslationReport>>();
let originalMaestro: typeof window.maestro;

beforeEach(() => {
	vi.useFakeTimers();
	translateProvider.mockReset();
	const session = createMockSession({
		id: 'agent',
		aiTabs: [
			createMockAITab({
				id: 'tab',
				agentSessionId: 'source-final',
				inputValue: 'draft stays',
			}),
		],
		activeTabId: 'tab',
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
	originalMaestro = window.maestro;
	window.maestro = {
		...originalMaestro,
		agents: { ...originalMaestro.agents, translateProvider },
		process: {
			...originalMaestro.process,
			getActiveProcesses: vi.fn().mockResolvedValue([]),
		},
		sessions: {
			...originalMaestro.sessions,
			setMany: vi.fn().mockResolvedValue(undefined),
			getAll: vi.fn().mockResolvedValue([
				{
					...session,
					toolType: 'codex',
					customEnvVars: { CODEX_HOME: plan.destination.accountRoot },
					providerMigration: {
						operationId: plan.id,
						destination: 'codex',
						state: 'committed',
						verification: plan.verification,
					},
				},
			]),
		},
	};
});

afterEach(async () => {
	// Let each deferred client finish before resetting its shared pending map and mocks.
	await vi.runAllTimersAsync();
	vi.useRealTimers();
	window.maestro = originalMaestro;
	useSessionStore.setState({ sessions: [] });
});

describe('deferred provider translation client', () => {
	it.each([false, true])(
		'reopens and wakes parked tabs, translating on first send (older destination: %s)',
		async (olderDestination) => {
			const original = useSessionStore.getState().sessions[0];
			const closed = createMockAITab({
				id: 'closed',
				agentSessionId: 'closed-source',
				inputValue: 'closed draft',
				providerSessions: olderDestination
					? { codex: { agentSessionId: 'older-codex' } }
					: undefined,
			});
			const sleeping = createMockAITab({ id: 'sleeping', agentSessionId: 'sleep-source' });
			const source = {
				...original,
				unifiedClosedTabHistory: [
					{ type: 'ai' as const, tab: closed, unifiedIndex: 1, closedAt: 1 },
				],
				snoozedTabs: [
					{
						id: 'snooze',
						type: 'ai' as const,
						tab: sleeping,
						unifiedIndex: 2,
						snoozedAt: 1,
						wakeAt: 999999,
					},
				],
			};
			const switched = commitTranslationSession(source, 'codex', plan.id, [
				{
					tabId: 'tab',
					sourceSessionId: 'source-final',
					destinationSessionId: 'open-codex',
					artifacts: [],
					lineage: {},
				},
			]);
			useSessionStore.setState({ sessions: [switched] });
			const reopenedTabId = useTabStore.getState().reopenClosedTab()!.tabId;
			const wokenTabId = useTabStore.getState().unsnoozeTab('agent', 'snooze')!.tabId;
			expect(translateProvider).not.toHaveBeenCalled();
			const reopened = useSessionStore.getState().sessions[0];
			expect(reopened.aiTabs.find((tab) => tab.id === reopenedTabId)?.agentSessionId).toBe(
				olderDestination ? 'older-codex' : null
			);
			expect(reopened.aiTabs.find((tab) => tab.id === reopenedTabId)?.pendingTranslation).toBe(
				'claude-code'
			);
			expect(
				reopened.aiTabs.find((tab) => tab.id === wokenTabId)?.providerSessions?.['claude-code']
					?.agentSessionId
			).toBe('sleep-source');
			const scoped = {
				...plan,
				status: 'ready' as const,
				tabId: reopenedTabId,
				tabs: [
					{ tabId: reopenedTabId, sourceSessionId: 'closed-source', records: 2, newRecords: 2 },
				],
			};
			translateProvider.mockImplementation(async (request) =>
				request.action === 'plan'
					? { success: true, plan: scoped }
					: {
							success: true,
							plan: scoped,
							result: {
								success: true,
								state: 'committed',
								plan: scoped,
								mappings: [
									{
										tabId: reopenedTabId,
										sourceSessionId: 'closed-source',
										destinationSessionId: 'closed-codex',
										artifacts: [],
										lineage: {},
									},
								],
							},
						}
			);
			expect(await prepareProviderTranslationForSend('agent', reopenedTabId, 'codex')).toBe(
				'closed-codex'
			);
			expect(translateProvider.mock.calls.map(([request]) => request.action)).toEqual([
				'plan',
				'apply',
			]);
			expect(
				useSessionStore.getState().sessions[0].aiTabs.find((tab) => tab.id === reopenedTabId)
					?.inputValue
			).toBe('closed draft');
		}
	);
	it('prepares a pending destination and returns the translated resume ID', async () => {
		const original = useSessionStore.getState().sessions[0];
		const session = {
			...original,
			toolType: 'codex' as const,
			aiTabs: original.aiTabs.map((tab) => ({
				...tab,
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
				state: 'busy' as const,
			})),
		};
		useSessionStore.setState({ sessions: [session] });
		const scoped = { ...plan, tabId: 'tab', status: 'ready' as const };
		translateProvider.mockImplementation(async (request) => {
			expect(useSessionStore.getState().sessions[0].aiTabs[0].translatingFrom).toBe('claude-code');
			expect(
				vi.mocked(window.maestro.sessions.setMany).mock.calls.at(-1)?.[0][0].aiTabs?.[0]
					.translatingFrom
			).toBeUndefined();
			return request.action === 'plan'
				? { success: true, plan: scoped }
				: {
						success: true,
						plan: scoped,
						result: {
							success: true,
							state: 'committed',
							plan: scoped,
							mappings: [
								{
									tabId: 'tab',
									sourceSessionId: 'source-final',
									destinationSessionId: 'resumed',
									artifacts: [],
									lineage: {},
								},
							],
						},
					};
		});
		expect(await prepareProviderTranslationForSend('agent', 'tab', 'codex')).toBe('resumed');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].inputValue).toBe('draft stays');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].translatingFrom).toBeUndefined();
	});
	it('applies one tab mapping without switching the agent or touching another tab', async () => {
		const original = useSessionStore.getState().sessions[0];
		const other = createMockAITab({ id: 'other', agentSessionId: 'untouched' });
		const session = {
			...original,
			aiTabs: [...original.aiTabs, other],
			customModel: 'agent-model',
		};
		useSessionStore.setState({ sessions: [session] });
		const scopedPlan = { ...plan, tabId: 'tab', status: 'ready' as const };
		const result = {
			success: true,
			state: 'committed' as const,
			plan: scopedPlan,
			mappings: [
				{
					tabId: 'tab',
					sourceSessionId: 'source-final',
					destinationSessionId: 'translated-tab',
					artifacts: [],
					lineage: {},
				},
			],
		};
		vi.mocked(window.maestro.sessions.getAll).mockResolvedValue([
			{
				...session,
				providerMigration: {
					operationId: plan.id,
					tabId: 'tab',
					destination: 'codex',
					state: 'committed',
					verification: 'unverified',
				},
			},
		] as any);
		translateProvider.mockResolvedValue({ success: true, plan: scopedPlan, result });
		await requestProviderTranslation({ ...request, tabId: 'tab' });
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.toolType).toBe(session.toolType);
		expect(updated.customModel).toBe('agent-model');
		expect(updated.aiTabs[1]).toBe(other);
		expect(updated.aiTabs[0].providerSessions?.codex?.agentSessionId).toBe('translated-tab');
		expect(updated.aiTabs[0].agentSessionId).toBe('source-final');
		expect(updated.aiTabs[0].logs).toEqual([
			expect.objectContaining({
				source: 'system',
				contextTranslation: expect.objectContaining({
					operationId: scopedPlan.id,
					source: { provider: 'claude-code', version: scopedPlan.source.version },
					destination: { provider: 'codex', version: scopedPlan.destination.version },
				}),
			}),
		]);
		await requestProviderTranslation({ ...request, tabId: 'tab' });
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(updated.aiTabs[0].logs);
		expect(translateProvider).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'tab' }));
	});
	it.each([false, true])(
		'ignores changed and new notes after deferral with warnings=%s',
		async (withWarning) => {
			const warning: TranslationLimitation = {
				code: 'uncertified-payload',
				severity: 'warning',
				message: 'Uncertified payload',
			};
			const warnings = withWarning ? [warning] : [];
			const deferredPlan: TranslationPlan = {
				...plan,
				limitations: [
					...warnings,
					{ code: 'native-cwd-drift', severity: 'info', message: 'Original note' },
				],
			};
			const readyPlan: TranslationPlan = {
				...deferredPlan,
				status: 'ready',
				limitations: [
					...warnings,
					{ code: 'native-cwd-drift', severity: 'info', message: 'Changed note' },
					{ code: 'historical-instructions', severity: 'info', message: 'New note' },
				],
			};
			translateProvider
				.mockResolvedValueOnce({
					success: false,
					plan: deferredPlan,
					result: { success: false, state: 'deferred', plan: deferredPlan, mappings: [] },
				})
				.mockResolvedValueOnce({ success: true, plan: readyPlan })
				.mockResolvedValueOnce({
					success: true,
					plan: readyPlan,
					result: {
						success: true,
						state: 'committed',
						plan: readyPlan,
						mappings: [
							{
								tabId: 'tab',
								sourceSessionId: 'source-final',
								destinationSessionId: 'destination-native',
								artifacts: [],
								lineage: {},
							},
						],
					},
				});
			await requestProviderTranslation({ ...request, acceptLimitations: withWarning });
			expect(
				useSessionStore.getState().sessions[0].providerMigration?.acceptedLimitationCodes
			).toEqual(warnings.map(canonicalJson));
			const completion = requestProviderTranslation(request, { waitForDeferred: true });
			await vi.runAllTimersAsync();
			expect((await completion).result?.state).toBe('committed');
			expect(translateProvider).toHaveBeenCalledTimes(3);
		}
	);
	it.each([undefined, false, true])(
		'finishes a clean deferral with acceptance=%s and keeps the final source identity',
		async (acceptLimitations) => {
			const readyPlan = { ...plan, status: 'ready' as const };
			translateProvider
				.mockResolvedValueOnce({
					success: false,
					plan,
					result: { success: false, state: 'deferred', plan, mappings: [] },
				})
				.mockResolvedValueOnce({ success: true, plan: readyPlan })
				.mockResolvedValueOnce({
					success: true,
					plan: readyPlan,
					result: {
						success: true,
						state: 'committed',
						plan: readyPlan,
						mappings: [
							{
								tabId: 'tab',
								sourceSessionId: 'source-final',
								destinationSessionId: 'destination-native',
								artifacts: [],
								lineage: {},
							},
						],
					},
				});
			await requestProviderTranslation({ ...request, acceptLimitations });
			expect(useSessionStore.getState().sessions[0].providerMigration).toMatchObject({
				state: 'deferred',
				verification: 'verified',
				acceptLimitations: acceptLimitations === true,
				projectResourcesIntoRepo: true,
			});
			const completion = requestProviderTranslation(request, { waitForDeferred: true });
			await vi.runAllTimersAsync();
			expect((await completion).result?.state).toBe('committed');
			expect(translateProvider).toHaveBeenLastCalledWith({
				...request,
				acceptLimitations,
				planId: readyPlan.id,
			});
			const migrated = useSessionStore.getState().sessions[0];
			expect(migrated.toolType).toBe('codex');
			expect(migrated.aiTabs[0]).toMatchObject({
				agentSessionId: 'destination-native',
				inputValue: 'draft stays',
				providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
			});
		}
	);

	it('resumes saved tab scope and resource consent without granting warning acceptance', async () => {
		const session = useSessionStore.getState().sessions[0];
		session.providerMigration = {
			operationId: plan.id,
			tabId: 'tab',
			destination: 'codex',
			state: 'deferred',
			verification: 'verified',
			acceptLimitations: false,
			acceptedLimitationCodes: [],
			projectResourcesIntoRepo: true,
		};
		translateProvider
			.mockResolvedValueOnce({ success: true, plan: { ...plan, status: 'ready' } })
			.mockResolvedValueOnce({ success: false, error: 'Synthetic staging refusal' });
		resumeDeferredProviderTranslations([session]);
		const completion = requestProviderTranslation(request, { waitForDeferred: true });
		await vi.runAllTimersAsync();
		expect((await completion).error).toBe('Synthetic staging refusal');
		expect(translateProvider).toHaveBeenLastCalledWith({
			...request,
			tabId: 'tab',
			acceptLimitations: false,
			selectedUserResources: undefined,
			projectResourcesIntoRepo: true,
			planId: plan.id,
		});
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
	});

	it('refuses new warnings discovered after a clean deferred source finishes', async () => {
		translateProvider
			.mockResolvedValueOnce({
				success: false,
				plan,
				result: { success: false, state: 'deferred', plan, mappings: [] },
			})
			.mockResolvedValueOnce({
				success: true,
				plan: {
					...plan,
					status: 'ready',
					verification: 'unverified',
					limitations: [{ code: 'opaque-runtime-state', severity: 'warning', message: 'Opaque' }],
				},
			});
		await requestProviderTranslation(request);
		const completion = requestProviderTranslation(request, { waitForDeferred: true });
		await vi.runAllTimersAsync();
		expect((await completion).error).toContain('new migration limitations');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([]);
		expect(translateProvider).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0]).toMatchObject({
			toolType: 'claude-code',
			providerMigration: { state: 'failed' },
		});
	});

	it.each([
		{ tabId: 'other-tab' },
		{ message: 'A different opaque native record cannot be resumed.' },
		{ severity: 'block' as const },
	])('requires review when an accepted warning changes: %j', async (change) => {
		const warning: TranslationLimitation = {
			code: 'opaque-runtime-state',
			artifactId: 'same-artifact',
			tabId: 'tab',
			severity: 'warning',
			message: 'An opaque native record cannot be resumed.',
		};
		const acceptedPlan = { ...plan, limitations: [warning] };
		translateProvider
			.mockResolvedValueOnce({
				success: false,
				plan: acceptedPlan,
				result: { success: false, state: 'deferred', plan: acceptedPlan, mappings: [] },
			})
			.mockResolvedValueOnce({
				success: true,
				plan: { ...acceptedPlan, status: 'ready', limitations: [{ ...warning, ...change }] },
			});
		await requestProviderTranslation({ ...request, acceptLimitations: true });
		expect(
			useSessionStore.getState().sessions[0].providerMigration?.acceptedLimitationCodes
		).toEqual([canonicalJson(warning)]);
		const completion = requestProviderTranslation(request, { waitForDeferred: true });
		await vi.runAllTimersAsync();
		expect((await completion).error).toContain('new migration limitations');
		expect(translateProvider).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
	});

	it.each(['exact', 'legacy'] as const)(
		'restores %s saved warning acceptance without broadening it',
		async (encoding) => {
			const warning: TranslationLimitation = {
				code: 'opaque-runtime-state',
				artifactId: 'artifact:with:colons',
				tabId: 'tab',
				severity: 'warning',
				message: 'An opaque native record cannot be resumed.',
			};
			const session = useSessionStore.getState().sessions[0];
			session.providerMigration = {
				operationId: plan.id,
				destination: 'codex',
				state: 'deferred',
				verification: 'unverified',
				acceptLimitations: true,
				acceptedLimitationCodes: [
					encoding === 'exact' ? canonicalJson(warning) : `${warning.code}:${warning.artifactId}`,
				],
			};
			translateProvider
				.mockResolvedValueOnce({
					success: true,
					plan: {
						...plan,
						status: 'ready',
						limitations: [
							{
								message: warning.message,
								severity: warning.severity,
								tabId: warning.tabId,
								artifactId: warning.artifactId,
								code: warning.code,
							},
						],
					},
				})
				.mockResolvedValueOnce({ success: false, error: 'Synthetic staging refusal' });
			resumeDeferredProviderTranslations([session]);
			const completion = requestProviderTranslation(request, { waitForDeferred: true });
			await vi.runAllTimersAsync();
			expect((await completion).error).toContain(
				encoding === 'exact' ? 'Synthetic staging refusal' : 'new migration limitations'
			);
			expect(translateProvider).toHaveBeenCalledTimes(encoding === 'exact' ? 2 : 1);
			expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
		}
	);
});

// Pedsidian: a one-tab deferral waited for every tab of a 30-tab agent, so it never finished and
// held that tab's messages for good, and a second tab's translation was refused outright.
describe('a one-tab deferral on a busy agent', () => {
	const deferredReport: TranslationReport = {
		success: false,
		plan: { ...plan, tabId: 'tab' },
		result: { success: false, state: 'deferred', plan: { ...plan, tabId: 'tab' }, mappings: [] },
	};
	const withSibling = (tabState: 'idle' | 'busy') => {
		const original = useSessionStore.getState().sessions[0];
		useSessionStore.setState({
			sessions: [
				{
					...original,
					state: 'busy',
					aiTabs: [
						{ ...original.aiTabs[0], state: tabState },
						createMockAITab({ id: 'other', agentSessionId: 'other-source', state: 'busy' }),
					],
				},
			],
		});
		vi.mocked(window.maestro.process.getActiveProcesses).mockResolvedValue([
			{ sessionId: 'agent-ai-other', isTerminal: false } as any,
		]);
	};

	it('finishes once its own tab is idle, while a sibling tab keeps running', async () => {
		withSibling('idle');
		translateProvider
			.mockResolvedValueOnce(deferredReport)
			.mockResolvedValueOnce({ success: true, plan: { ...plan, tabId: 'tab', status: 'ready' } })
			.mockResolvedValueOnce({ success: false, error: 'Synthetic staging refusal' });
		await requestProviderTranslation({ ...request, tabId: 'tab' });
		const completion = requestProviderTranslation(
			{ ...request, tabId: 'tab' },
			{ waitForDeferred: true }
		);
		await vi.runAllTimersAsync();
		expect((await completion).error).toBe('Synthetic staging refusal');
		expect(translateProvider.mock.calls.map(([call]) => call.action)).toEqual([
			'apply',
			'plan',
			'apply',
		]);
	});

	it('names the waiting tab when another tab asks to apply, instead of a bare refusal', async () => {
		withSibling('busy');
		translateProvider.mockResolvedValueOnce(deferredReport);
		await requestProviderTranslation({ ...request, tabId: 'tab' });
		const refused = await requestProviderTranslation({ ...request, tabId: 'other' });
		expect(refused).toEqual({
			success: false,
			error:
				'Tab tab is translating its context once its own turn finishes. Translate this tab after it settles.',
		});
		// Let the first one settle: its tab goes idle and its preflight is refused.
		translateProvider.mockResolvedValue({ success: false, error: 'Synthetic preflight refusal' });
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((session) => ({
				...session,
				aiTabs: session.aiTabs.map((tab) => ({ ...tab, state: 'idle' as const })),
			})),
		});
	});

	it("does not defer a send because another tab's process is running", async () => {
		withSibling('idle');
		const original = useSessionStore.getState().sessions[0];
		useSessionStore.setState({
			sessions: [
				{
					...original,
					toolType: 'codex',
					aiTabs: original.aiTabs.map((tab) =>
						tab.id === 'tab'
							? {
									...tab,
									agentSessionId: null,
									providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
								}
							: tab
					),
				},
			],
		});
		const scoped = { ...plan, tabId: 'tab', status: 'ready' as const };
		translateProvider.mockImplementation(async (call) =>
			call.action === 'plan'
				? { success: true, plan: scoped }
				: {
						success: true,
						plan: scoped,
						result: {
							success: true,
							state: 'committed',
							plan: scoped,
							mappings: [
								{
									tabId: 'tab',
									sourceSessionId: 'source-final',
									destinationSessionId: 'resumed',
									artifacts: [],
									lineage: {},
								},
							],
						},
					}
		);
		expect(await prepareProviderTranslationForSend('agent', 'tab', 'codex')).toBe('resumed');
	});
});

// Grok carry-over through the renderer client, the path Edit Agent and the
// remote settings edit share. Deterministic tests, not native qualification.
describe('Grok provider translation client', () => {
	const grokPlan: TranslationPlan = {
		...plan,
		id: '22222222-2222-4222-8222-222222222222',
		status: 'ready',
		verification: 'unverified',
		destination: {
			provider: 'grok',
			version: '1.0.70',
			accountRoot: '/synthetic/grok',
			nativeSessionRoot: '/synthetic/grok/sessions',
			projectRoot: '/synthetic/project',
		},
		limitations: [
			{
				code: 'grok-native-replay-absent',
				severity: 'warning',
				message: 'Grok replay may be empty.',
			},
		],
	};
	const grokRequest: TranslationRequest = {
		agentId: 'agent',
		destination: 'grok',
		action: 'apply',
	};
	const stored = () => useSessionStore.getState().sessions[0];
	function hostStores(migration: object) {
		vi.mocked(window.maestro.sessions.getAll).mockResolvedValue([
			{
				...stored(),
				toolType: 'grok',
				customEnvVars: { GROK_HOME: grokPlan.destination.accountRoot },
				providerMigration: migration,
			},
		] as any);
	}

	it('plans Grok without switching the agent or recording a migration', async () => {
		translateProvider.mockResolvedValueOnce({ success: true, plan: grokPlan });
		const report = await requestProviderTranslation({ ...grokRequest, action: 'plan' });
		expect(report.plan?.verification).toBe('unverified');
		expect(stored()).toMatchObject({ toolType: 'claude-code' });
		expect(stored().providerMigration).toBeUndefined();
		expect(stored().aiTabs[0].agentSessionId).toBe('source-final');
	});

	it.each([
		{ name: 'an unaccepted plan', state: 'refused' as const, accept: false },
		{ name: 'a blocked plan', state: 'refused' as const, accept: true },
		{ name: 'a stale reviewed plan', state: undefined, accept: true },
	])('leaves the Claude agent intact after $name', async ({ state, accept }) => {
		translateProvider.mockResolvedValueOnce({
			success: false,
			plan: grokPlan,
			...(state && { result: { success: false, state, plan: grokPlan, mappings: [] } }),
			error: 'Synthetic refusal',
		});
		const report = await requestProviderTranslation({
			...grokRequest,
			acceptLimitations: accept,
			planId: 'reviewed',
		});
		expect(report).toMatchObject({ success: false, error: 'Synthetic refusal' });
		expect(window.maestro.sessions.getAll).not.toHaveBeenCalled();
		expect(stored()).toMatchObject({ toolType: 'claude-code' });
		expect(stored().providerMigration).toBeUndefined();
		expect(stored().aiTabs[0]).toMatchObject({
			agentSessionId: 'source-final',
			inputValue: 'draft stays',
		});
	});

	it('applies a committed Grok report with the host account and keeps it unverified', async () => {
		const migration = {
			operationId: grokPlan.id,
			destination: 'grok',
			state: 'committed',
			verification: 'unverified',
			// Only the host records accepted codes, so this proves its record is the one kept.
			acceptedLimitationCodes: ['host-recorded'],
		};
		hostStores(migration);
		translateProvider.mockResolvedValueOnce({
			success: true,
			plan: grokPlan,
			result: {
				success: true,
				state: 'committed',
				plan: grokPlan,
				mappings: [
					{
						tabId: 'tab',
						sourceSessionId: 'source-final',
						destinationSessionId: 'grok-native',
						artifacts: [],
						lineage: {},
					},
				],
			},
		});
		await requestProviderTranslation({ ...grokRequest, acceptLimitations: true });
		const migrated = stored();
		expect(migrated.toolType).toBe('grok');
		// The renderer never infers the account: it takes the host's binding as stored.
		expect(migrated.customEnvVars).toEqual({ GROK_HOME: '/synthetic/grok' });
		expect(migrated.providerMigration).toEqual(migration);
		// The Claude session is parked, so switching back restores it rather than a copy.
		expect(migrated.aiTabs[0]).toMatchObject({
			agentSessionId: 'grok-native',
			inputValue: 'draft stays',
			providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
		});
	});

	it.each(['accepted', 'new-block'] as const)(
		'restores a saved Grok deferral after reload (%s)',
		async (variant) => {
			const warning = grokPlan.limitations[0];
			const session = stored();
			session.providerMigration = {
				operationId: grokPlan.id,
				destination: 'grok',
				state: 'deferred',
				verification: 'unverified',
				acceptLimitations: true,
				acceptedLimitationCodes: [canonicalJson(warning)],
			};
			translateProvider.mockResolvedValueOnce({
				success: true,
				plan: {
					...grokPlan,
					...(variant === 'new-block' && {
						status: 'blocked' as const,
						limitations: [
							warning,
							{
								code: 'destination-account-missing',
								severity: 'block' as const,
								message: 'The selected Grok CLI account folder does not exist yet.',
							},
						],
					}),
				},
			});
			if (variant === 'accepted')
				translateProvider.mockResolvedValueOnce({
					success: false,
					error: 'Synthetic staging refusal',
				});
			resumeDeferredProviderTranslations([session]);
			const completion = requestProviderTranslation(grokRequest, { waitForDeferred: true });
			await vi.runAllTimersAsync();
			const report = await completion;
			expect(translateProvider).toHaveBeenNthCalledWith(1, {
				...grokRequest,
				acceptLimitations: true,
				selectedUserResources: undefined,
				action: 'plan',
				planId: undefined,
			});
			if (variant === 'accepted') {
				expect(report.error).toBe('Synthetic staging refusal');
				expect(translateProvider).toHaveBeenLastCalledWith({
					...grokRequest,
					acceptLimitations: true,
					selectedUserResources: undefined,
					planId: grokPlan.id,
				});
			} else {
				expect(report.error).toContain('new migration limitations');
				expect(translateProvider).toHaveBeenCalledTimes(1);
			}
			expect(stored()).toMatchObject({
				toolType: 'claude-code',
				providerMigration: { destination: 'grok', state: 'failed', verification: 'unverified' },
			});
		}
	);
});

describe('a send on a tab whose provider changed', () => {
	const waiting = { timestamp: 0, id: 'item', tabId: 'tab', type: 'message', text: 'send me' };
	/** The live agent mid-dispatch: the tab marked busy, the message out of the queue. */
	function dispatching() {
		const original = useSessionStore.getState().sessions[0];
		const session = {
			...original,
			toolType: 'codex' as const,
			state: 'busy' as const,
			thinkingStartTime: 1796062504684,
			executionQueue: [],
			aiTabs: original.aiTabs.map((tab) => ({
				...tab,
				agentSessionId: null,
				providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
				state: 'busy' as const,
				thinkingStartTime: 1796062504684,
			})),
			orphanedThinkingTabs: [createMockAITab({ id: 'orphan', agentSessionId: 'orphan-source' })],
		};
		useSessionStore.setState({ sessions: [session] });
		translateProvider.mockResolvedValue({ success: true, plan: { ...plan, tabId: 'tab' } });
		return session;
	}

	it('plans through the tracked persistence, never a raw write of the busy dispatch', async () => {
		dispatching();
		const flush = vi.fn().mockResolvedValue(undefined);
		registerSessionPersistenceFlush(flush);
		try {
			await requestProviderTranslation({ ...request, tabId: 'tab', action: 'plan' });
		} finally {
			registerSessionPersistenceFlush(null);
		}
		// A raw write put the busy tab and the emptied queue on disk behind the persistence
		// baseline, so the release after the hold never reached disk.
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		expect(flush).toHaveBeenCalledTimes(1);
		const [flushed] = flush.mock.calls[0][0];
		expect(flushed.providerTranslationTabInventory.map((tab: { id: string }) => tab.id)).toEqual(
			expect.arrayContaining(['tab', 'orphan'])
		);
	});

	it('without the tracked persistence, writes only the persisted form', async () => {
		dispatching();
		await requestProviderTranslation({ ...request, tabId: 'tab', action: 'plan' });
		const [[written]] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0];
		expect(written.aiTabs[0].state).toBe('idle');
		expect(written.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(written.orphanedThinkingTabs).toBeUndefined();
		// Main still sees the parked tab's native identity through the inventory.
		expect(
			written.providerTranslationTabInventory?.find((tab: { id: string }) => tab.id === 'orphan')
		).toMatchObject({ agentSessionId: 'orphan-source' });
	});

	it("names the provider the tab's next message runs on, else the tab's own", () => {
		const session = dispatching();
		expect(tabTranslationDestination(session as any, 'tab')).toBe('codex');
		const executionQueue = [
			{ ...waiting, id: 'other', tabId: 'orphan', turnSettings: { provider: 'opencode' } },
			{ ...waiting, turnSettings: { provider: 'grok' } },
		];
		expect(tabTranslationDestination({ ...session, executionQueue } as any, 'tab')).toBe('grok');
		expect(() => tabTranslationDestination(session as any, 'missing')).toThrow(
			'Translation tab not found'
		);
	});

	it('carries a blocked conversation as text, with no toast and no hold', async () => {
		const session = dispatching();
		session.aiTabs[0].logs = [
			{ id: 'u', timestamp: 1, source: 'user', text: 'The codeword is PELICAN.' },
			{ id: 'sending', timestamp: 2, source: 'user', text: 'What was it?', queuedItemId: 'item' },
		];
		useNotificationStore.setState({ toasts: [] });
		translateProvider.mockResolvedValue({
			success: true,
			plan: {
				...plan,
				status: 'blocked',
				limitations: [{ code: 'truncated-history', severity: 'block', message: 'Cut.' }],
			},
		});
		expect(
			await prepareProviderTranslationForSend('agent', 'tab', 'codex', { queuedItemId: 'item' })
		).toBeUndefined();
		const [tab] = useSessionStore.getState().sessions[0].aiTabs;
		expect(tab.pendingProviderHandoff).toMatchObject({ toProvider: 'codex' });
		expect(tab.pendingProviderHandoff?.context).toContain('PELICAN');
		expect(tab.pendingProviderHandoff?.context).not.toContain('What was it?');
		expect(tab.logs.map((log) => log.source)).toEqual(['user', 'system', 'user']);
		expect(useNotificationStore.getState().toasts).toEqual([]);
	});

	it('loads a transcript the browser holds elsewhere before it carries it', async () => {
		const session = dispatching();
		session.aiTabs[0].logs = [];
		useSessionStore.setState({
			sessions: [{ ...session, deferredContent: { tabIds: ['tab'] } } as any],
		});
		window.maestro.sessions.getDeferredContent = vi.fn().mockResolvedValue({
			logs: [{ id: 'u', timestamp: 1, source: 'user', text: 'The codeword is PELICAN.' }],
		});
		translateProvider.mockResolvedValue({ success: false, error: 'no plan' });
		await prepareProviderTranslationForSend('agent', 'tab', 'codex');
		const [tab] = useSessionStore.getState().sessions[0].aiTabs;
		expect(tab.pendingProviderHandoff?.context).toContain('PELICAN');
	});

	it('leaves the tab alone when the bridge to the host is away', async () => {
		dispatching();
		const away = new BridgeTransportError('away', 'BRIDGE_RECONNECTING');
		translateProvider.mockRejectedValue(away);
		await expect(prepareProviderTranslationForSend('agent', 'tab', 'codex')).rejects.toBe(away);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff).toBeUndefined();
	});

	it('undoes a failed conversion before the text goes, on the state main holds', async () => {
		const session = dispatching();
		session.aiTabs[0].logs = [{ id: 'u', timestamp: 1, source: 'user', text: 'PELICAN' }];
		const migration = { operationId: plan.id, tabId: 'tab', destination: 'codex' };
		const actions: string[] = [];
		translateProvider.mockImplementation(async ({ action }) => {
			actions.push(action);
			const state = action === 'rollback' ? 'rolled-back' : 'failed';
			vi.mocked(window.maestro.sessions.getAll).mockResolvedValue([
				{ ...session, providerMigration: { ...migration, state } },
			] as any);
			if (action === 'plan') return { success: true, plan: { ...plan, status: 'ready' } };
			return { success: action === 'rollback', error: 'disk full' };
		});
		await prepareProviderTranslationForSend('agent', 'tab', 'codex');
		expect(actions).toEqual(['plan', 'apply', 'recover', 'rollback', 'knowledge']);
		const [after] = useSessionStore.getState().sessions;
		expect(after.providerMigration?.state).toBe('rolled-back');
		expect(after.aiTabs[0].pendingProviderHandoff?.context).toContain('PELICAN');
	});

	it('settles a conversion a stopped Maestro left halfway, and no other', async () => {
		const session = dispatching();
		const migration = { operationId: plan.id, destination: 'codex' as const };
		const withState = (id: string, state: string) =>
			({ ...session, id, providerMigration: { ...migration, state } }) as any;
		const sessions = [
			withState('halfway', 'staging'),
			withState('waiting', 'deferred'),
			withState('done', 'committed'),
		];
		useSessionStore.setState({ sessions });
		translateProvider.mockResolvedValue({ success: true });
		settleInterruptedProviderTranslations(sessions);
		await vi.runAllTimersAsync();
		expect(translateProvider.mock.calls.map(([sent]) => [sent.agentId, sent.action])).toEqual([
			['halfway', 'recover'],
			['halfway', 'rollback'],
		]);
	});
});

describe('continueWithoutTranslation', () => {
	/** The live repro: a finished Claude conversation on an agent switched to Antigravity. */
	function switched(tab: Partial<AITab> = {}) {
		const original = useSessionStore.getState().sessions[0];
		const logs = [
			{ id: 'u', timestamp: 1, source: 'user', text: 'The codeword is PELICAN.' },
			{ id: 'a', timestamp: 2, source: 'stdout', text: 'Noted.' },
		] as LogEntry[];
		useSessionStore.setState({
			sessions: [
				{
					...original,
					toolType: 'antigravity',
					aiTabs: [
						createMockAITab({
							id: 'tab',
							agentSessionId: null,
							logs,
							providerSessions: { 'claude-code': { agentSessionId: 'source-final' } },
							...tab,
						}),
					],
				},
			],
		});
	}
	beforeEach(() => {
		translateProvider.mockResolvedValue({ success: true });
	});
	const current = () => useSessionStore.getState().sessions[0];

	it('carries the transcript as plain text, says so once, and keeps the old session', async () => {
		switched();
		await continueWithoutTranslation('agent', 'tab', 'antigravity', 'transcript');
		const [tab] = current().aiTabs;
		expect(tab.pendingProviderHandoff).toMatchObject({
			fromProvider: 'claude-code',
			toProvider: 'antigravity',
		});
		expect(tab.pendingProviderHandoff?.context).toContain('The codeword is PELICAN.');
		expect(tab.providerSessions?.['claude-code']?.agentSessionId).toBe('source-final');
		expect(tab.logs.filter((log) => log.source === 'system').map((log) => log.text)).toEqual([
			'Conversation carried over from Claude Code as plain text',
		]);
	});

	it('starts fresh, then lets the tab send without asking again', async () => {
		switched();
		await continueWithoutTranslation('agent', 'tab', 'antigravity', 'fresh');
		expect(current().aiTabs[0].pendingProviderHandoff).toBeUndefined();
		expect(await prepareProviderTranslationForSend('agent', 'tab', 'antigravity')).toBeUndefined();
		expect(translateProvider).toHaveBeenCalledTimes(1);
		expect(translateProvider.mock.calls[0][0]).toMatchObject({ action: 'knowledge' });
	});

	it('tells the provider about the project files, and says so when they cannot be read', async () => {
		switched();
		const projectKnowledge = { resources: [{ kind: 'instruction', path: '/project/CLAUDE.md' }] };
		translateProvider.mockResolvedValueOnce({ success: true, projectKnowledge });
		expect(await continueWithoutTranslation('agent', 'tab', 'antigravity', 'fresh')).toEqual([]);
		expect(current().projectKnowledge).toEqual(projectKnowledge);
		switched();
		translateProvider.mockResolvedValueOnce({ success: false, error: 'disk gone' });
		const [notice] = await continueWithoutTranslation('agent', 'tab', 'antigravity', 'fresh');
		expect(notice).toContain('disk gone');
		expect(current().aiTabs[0].translationDeclinedFor).toBe('antigravity');
	});

	it('refuses when a turn starts while the project files are read', async () => {
		switched();
		translateProvider.mockImplementationOnce(async () => {
			switched({ state: 'busy' });
			return { success: true };
		});
		await expect(
			continueWithoutTranslation('agent', 'tab', 'antigravity', 'fresh')
		).rejects.toThrow('mid-turn');
	});

	it('forgets the choice on a provider switch, and switching back resumes the old session', async () => {
		switched();
		await continueWithoutTranslation('agent', 'tab', 'antigravity', 'transcript');
		switchProviderWithoutConversion('agent', 'claude-code');
		const [tab] = current().aiTabs;
		expect(tab.agentSessionId).toBe('source-final');
		expect(tab.translationDeclinedFor).toBeUndefined();
		expect(tab.pendingProviderHandoff).toBeUndefined();
	});

	it('names the provider the text came from when several are parked', async () => {
		switched({
			turnProvider: 'claude-code',
			providerSessions: {
				opencode: { agentSessionId: 'oc' },
				'claude-code': { agentSessionId: 'source-final' },
			},
		});
		await continueWithoutTranslation('agent', 'tab', 'antigravity', 'transcript');
		expect(current().aiTabs[0].pendingProviderHandoff?.fromProvider).toBe('claude-code');
	});

	it('refuses, changing nothing, mid-turn or on a transcript that cannot be read', async () => {
		switched({ state: 'busy' });
		await expect(
			continueWithoutTranslation('agent', 'tab', 'antigravity', 'fresh')
		).rejects.toThrow('mid-turn');
		switched();
		useSessionStore.setState({
			sessions: [{ ...current(), deferredContent: { tabIds: ['tab'] } }],
		});
		window.maestro.sessions.getDeferredContent = vi.fn().mockRejectedValue(new Error('gone'));
		await expect(
			continueWithoutTranslation('agent', 'tab', 'antigravity', 'transcript')
		).rejects.toThrow('could not be loaded');
		expect(current().aiTabs[0].translationDeclinedFor).toBeUndefined();
	});
});

describe('provider switch notices', () => {
	beforeEach(() => {
		useNotificationStore.setState({ toasts: [] });
	});

	it('shows one yellow toast per cleared setting', () => {
		notifyProviderSwitchNotices(['Queued model cleared.', 'Proxy route cleared.']);
		const toasts = useNotificationStore.getState().toasts;
		expect(toasts.map((t) => t.message)).toEqual(['Queued model cleared.', 'Proxy route cleared.']);
		expect(toasts.every((t) => t.color === 'yellow')).toBe(true);
		expect(toasts.every((t) => t.title === 'Setting not kept on the new provider')).toBe(true);
	});

	it('shows nothing when a switch cleared nothing', () => {
		notifyProviderSwitchNotices([]);
		expect(useNotificationStore.getState().toasts).toEqual([]);
	});
});
