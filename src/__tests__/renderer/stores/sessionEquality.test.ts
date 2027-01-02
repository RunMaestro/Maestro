/**
 * Tests for src/renderer/stores/sessionEquality.ts
 *
 * `sidebarSessionEquality` is the equality function used by SessionList,
 * useSessionCategories, and the App-level navigation pipeline to skip
 * re-renders driven purely by streaming log/usage updates. The contract:
 *
 *   - Returns `true` when nothing the sidebar visibly displays changed.
 *   - Returns `false` when any sidebar-relevant field shifted (name, state,
 *     bookmark, group/parent membership, worktree expansion, AI tab
 *     unread/state, etc.).
 *
 * If this contract drifts, the sidebar will either re-render too often
 * (perf regression) or stop reflecting state changes (correctness bug).
 */

import { describe, it, expect } from 'vitest';
import {
	sidebarSessionEquality,
	activeSessionChromeEquality,
	delegationRosterEquality,
	rightPanelSessionEquality,
	mainPanelChromeEquality,
} from '../../../renderer/stores/sessionEquality';
import type { AITab, PeerAgent, Session } from '../../../renderer/types';
import { agentModeFields, createMockSession } from '../../helpers/mockSession';

function tab(overrides: Partial<AITab> = {}): AITab {
	return {
		id: 'tab-1',
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: 0,
		state: 'idle',
		...overrides,
	};
}

describe('sidebarSessionEquality', () => {
	it('returns true for the same array reference', () => {
		const arr: Session[] = [createMockSession({ id: 'a' })];
		expect(sidebarSessionEquality(arr, arr)).toBe(true);
	});

	it('returns false when length differs', () => {
		const a = [createMockSession({ id: 'a' })];
		const b = [createMockSession({ id: 'a' }), createMockSession({ id: 'b' })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns true when only streaming-only fields change (logs, usage, cycle counters)', () => {
		const base = createMockSession({
			id: 'a',
			aiTabs: [tab({ id: 't1', logs: [] })],
		});
		const next: Session = {
			...base,
			// Streaming-heavy fields the equality fn intentionally ignores:
			aiLogs: [{ id: 'log-1', timestamp: 0, source: 'stdout', text: 'hi' }],
			shellLogs: [{ id: 'log-2', timestamp: 0, source: 'stdout', text: 'hi' }],
			usageStats: {
				inputTokens: 1,
				outputTokens: 1,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0,
				contextWindow: 200_000,
			},
			contextUsage: 42,
			aiTabs: [
				tab({
					id: 't1',
					logs: [{ id: 'log-3', timestamp: 0, source: 'stdout', text: 'streamed' }],
				}),
			],
		};
		expect(sidebarSessionEquality([base], [next])).toBe(true);
	});

	it('returns false when name changes', () => {
		const a = [createMockSession({ id: 'a', name: 'old' })];
		const b = [createMockSession({ id: 'a', name: 'new' })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when state changes', () => {
		const a = [createMockSession({ id: 'a', state: 'idle' })];
		const b = [createMockSession({ id: 'a', state: 'busy' })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when bookmarked toggles', () => {
		const a = [createMockSession({ id: 'a', bookmarked: false })];
		const b = [createMockSession({ id: 'a', bookmarked: true })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when groupId changes', () => {
		const a = [createMockSession({ id: 'a', groupId: 'g1' })];
		const b = [createMockSession({ id: 'a', groupId: 'g2' })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when worktreesExpanded toggles', () => {
		const a = [createMockSession({ id: 'a', worktreesExpanded: true })];
		const b = [createMockSession({ id: 'a', worktreesExpanded: false })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when an AI tab hasUnread flips', () => {
		const a = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1', hasUnread: false })] })];
		const b = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1', hasUnread: true })] })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns false when an AI tab busy state flips', () => {
		const a = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1', state: 'idle' })] })];
		const b = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1', state: 'busy' })] })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});

	it('returns true when AI tab logs change but tab metadata is identical', () => {
		const a = [
			createMockSession({
				id: 'a',
				aiTabs: [tab({ id: 't1', logs: [] })],
			}),
		];
		const b = [
			createMockSession({
				id: 'a',
				aiTabs: [
					tab({
						id: 't1',
						logs: [{ id: 'log-1', timestamp: 0, source: 'stdout', text: 'streamed' }],
					}),
				],
			}),
		];
		expect(sidebarSessionEquality(a, b)).toBe(true);
	});

	it('returns false when AI tab count changes', () => {
		const a = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1' })] })];
		const b = [createMockSession({ id: 'a', aiTabs: [tab({ id: 't1' }), tab({ id: 't2' })] })];
		expect(sidebarSessionEquality(a, b)).toBe(false);
	});
});

describe('activeSessionChromeEquality', () => {
	it('invalidates command readouts when only their provider/account scope changes', () => {
		const session = createMockSession({ agentCommandsScope: 'scope-a', agentCommands: [] });
		expect(
			activeSessionChromeEquality(session, { ...session, agentCommandsScope: 'scope-b' })
		).toBe(false);
	});

	it('returns true when isGeneratingName flips (MainPanel owns naming spinner)', () => {
		const a = createMockSession({ aiTabs: [tab({ id: 't1', isGeneratingName: false })] });
		const b: Session = {
			...a,
			aiTabs: [{ ...a.aiTabs[0], isGeneratingName: true }],
		};
		expect(activeSessionChromeEquality(a, b)).toBe(true);
	});

	it('returns true when session/tab busy state flips (sidebar + MainPanel own busy paint)', () => {
		const a = createMockSession({
			state: 'idle',
			aiTabs: [tab({ id: 't1', state: 'idle' })],
		});
		const b: Session = {
			...a,
			state: 'busy',
			aiTabs: [{ ...a.aiTabs[0], state: 'busy' }],
		};
		expect(activeSessionChromeEquality(a, b)).toBe(true);
	});

	it('returns false when browser customTitle changes', () => {
		const a = createMockSession({
			browserTabs: [{ id: 'b1', title: 'Docs', url: 'https://x', customTitle: undefined } as any],
		});
		const b = createMockSession({
			browserTabs: [{ id: 'b1', title: 'Docs', url: 'https://x', customTitle: 'Pinned' } as any],
		});
		expect(activeSessionChromeEquality(a, b)).toBe(false);
	});

	it('returns true when only logs change', () => {
		const a = createMockSession({
			aiTabs: [tab({ id: 't1', logs: [] })],
		});
		const b: Session = {
			...a,
			aiTabs: [
				{
					...a.aiTabs[0],
					logs: [{ id: 'log-1', timestamp: 0, source: 'stdout', text: 'streamed' }],
				},
			],
		};
		expect(activeSessionChromeEquality(a, b)).toBe(true);
	});
});

describe('delegationRosterEquality', () => {
	const base = (overrides: Partial<Session> = {}): Session =>
		createMockSession({ id: 'a', name: 'Alpha', ...overrides });

	it('is true for the same array', () => {
		const sessions = [base()];
		expect(delegationRosterEquality(sessions, sessions)).toBe(true);
	});

	it('ignores a field the graph does not read', () => {
		expect(delegationRosterEquality([base({ state: 'idle' })], [base({ state: 'busy' })])).toBe(
			true
		);
	});

	it('is false when an agent is added or removed', () => {
		expect(delegationRosterEquality([base()], [base(), base({ id: 'b' })])).toBe(false);
	});

	it.each<[string, Partial<Session>]>([
		['name', { name: 'Renamed' }],
		['group', { groupId: 'g1' }],
		['parent', { parentSessionId: 'p1' }],
		['peer specialty', { peerDescription: 'Lab design' }],
		['group grant', { groupPeerAccess: { read: true, write: false } }],
		['worktree grant', { worktreePeerAccess: { read: true, write: true } }],
		['peer rows', { peerAgents: [{ sessionId: 'b', read: true, write: false }] }],
	])('is false when the %s changes', (_label, change) => {
		expect(delegationRosterEquality([base()], [base(change)])).toBe(false);
	});

	it('compares peer rows by value, so equal rows in a new array are no change', () => {
		const rows = () => [{ sessionId: 'b', read: true, write: false, description: 'Docs' }];
		expect(
			delegationRosterEquality([base({ peerAgents: rows() })], [base({ peerAgents: rows() })])
		).toBe(true);
	});

	it.each<[string, Partial<PeerAgent>]>([
		['target', { sessionId: 'c' }],
		['consult bit', { read: false }],
		['delegate bit', { write: true }],
		['description', { description: 'Other' }],
	])('is false when the %s of a peer row changes', (_label, change) => {
		const row = { sessionId: 'b', read: true, write: false, description: 'Docs' };
		expect(
			delegationRosterEquality(
				[base({ peerAgents: [row] })],
				[base({ peerAgents: [{ ...row, ...change }] })]
			)
		).toBe(false);
	});

	it('compares a grant by its bits, so an equal grant in a new object is no change', () => {
		expect(
			delegationRosterEquality(
				[base({ groupPeerAccess: { read: true, write: false } })],
				[base({ groupPeerAccess: { read: true, write: false } })]
			)
		).toBe(true);
	});
});

describe('Ensemble session equality', () => {
	it.each([
		{ tabProvider: 'codex' },
		{ pendingTranslation: 'codex' },
		{ providerSessions: { codex: { agentSessionId: 'parked' } } },
	] as Partial<AITab>[])('invalidates native ownership consumers on %j', (patch) => {
		const base = createMockSession({ aiTabs: [tab()] });
		const next = { ...base, aiTabs: [tab(patch)] };
		expect(sidebarSessionEquality([base], [next])).toBe(false);
		expect(activeSessionChromeEquality(base, next)).toBe(false);
	});
	it.each([{ runOn: { type: 'provider' } }, { turnProvider: 'codex' }] as Partial<AITab>[])(
		'invalidates composer chrome for %j',
		(patch) => {
			const base = createMockSession({ aiTabs: [tab()] });
			expect(activeSessionChromeEquality(base, { ...base, aiTabs: [tab(patch)] })).toBe(false);
		}
	);
});

it('ignores parked token updates without hiding parked selections', () => {
	const base = createMockSession({
		aiTabs: [tab({ providerSessions: { codex: { agentSessionId: 'parked' } } })],
	});
	const next = {
		...base,
		aiTabs: [
			tab({
				providerSessions: {
					codex: {
						agentSessionId: 'parked',
						usageStats: {
							inputTokens: 20,
							outputTokens: 10,
							cacheReadInputTokens: 0,
							cacheCreationInputTokens: 0,
							totalCostUsd: 0,
							contextWindow: 1000,
						},
					},
				},
			}),
		],
	};
	expect(sidebarSessionEquality([base], [next])).toBe(true);
	expect(activeSessionChromeEquality(base, next)).toBe(true);
	expect(
		activeSessionChromeEquality(base, {
			...next,
			aiTabs: [
				tab({ providerSessions: { codex: { agentSessionId: 'parked', customModel: 'auto' } } }),
			],
		})
	).toBe(false);
});

// Parity round 3, N5: a Move to Host or Move Back (desktop or `maestro-cli lift` / `unlift`)
// changes only the mode fields, and the Left Bar pill and the header pill must follow at once.
describe('mode pill fields', () => {
	const ssh = () => createMockSession({ id: 'a', ...agentModeFields('ssh') } as Partial<Session>);
	const lifted = (base: Session): Session => ({
		...base,
		...agentModeFields('hosted'),
	});

	it('the Left Bar re-renders when an agent is lifted or moved back', () => {
		const before = ssh();
		const after = lifted(before);
		expect(sidebarSessionEquality([before], [after])).toBe(false);
		expect(sidebarSessionEquality([after], [{ ...after, liftedTo: undefined }])).toBe(false);
		// The same pointer in a new object is no change.
		expect(sidebarSessionEquality([after], [{ ...after, liftedTo: { ...after.liftedTo! } }])).toBe(
			true
		);
	});

	it('the Left Bar re-renders when the SSH remote or its connection mark changes', () => {
		const before = ssh();
		expect(sidebarSessionEquality([before], [{ ...before, sshConnectionFailed: true }])).toBe(
			false
		);
		expect(
			sidebarSessionEquality(
				[before],
				[{ ...before, sessionSshRemoteConfig: { enabled: false, remoteId: 'r1' } }]
			)
		).toBe(false);
	});

	it('refreshes the Left Bar snapshot when only the hosted SSH binding is confirmed', () => {
		const before = lifted(ssh());
		const bound = { ...before, liftedTo: { ...before.liftedTo!, hostRemoteId: 'r1' } };
		expect(sidebarSessionEquality([before], [bound])).toBe(false);
	});

	it('the header re-renders when the shown agent is lifted or its connection mark changes', () => {
		const before = ssh();
		expect(activeSessionChromeEquality(before, lifted(before))).toBe(false);
		expect(activeSessionChromeEquality(before, { ...before, sshConnectionFailed: true })).toBe(
			false
		);
	});

	it('sidebar and header re-render when sessionKind, cwd, projectRoot, or pendingProviderHandoff change', () => {
		const base = createMockSession({
			id: 't1',
			sessionKind: 'conversation',
			cwd: '/repo-a',
			projectRoot: '/repo-a',
		});
		expect(sidebarSessionEquality([base], [{ ...base, sessionKind: undefined }])).toBe(false);
		expect(
			sidebarSessionEquality([base], [{ ...base, cwd: '/repo-b', projectRoot: '/repo-b' }])
		).toBe(false);
		expect(activeSessionChromeEquality(base, { ...base, sessionKind: undefined })).toBe(false);
		const withHandoff: Session = {
			...base,
			aiTabs: [
				{
					...base.aiTabs[0],
					pendingProviderHandoff: {
						fromProvider: 'claude-code',
						toProvider: 'codex',
						context: 'handoff',
					},
				},
			],
		};
		expect(activeSessionChromeEquality(base, withHandoff)).toBe(false);
	});
});

describe('rightPanelSessionEquality', () => {
	it('returns true for identical references and both null', () => {
		const s = createMockSession({ id: 'rp-1' });
		expect(rightPanelSessionEquality(s, s)).toBe(true);
		expect(rightPanelSessionEquality(null, null)).toBe(true);
		expect(rightPanelSessionEquality(s, null)).toBe(false);
		expect(rightPanelSessionEquality(null, s)).toBe(false);
	});

	it('ignores streaming, usage, queue, and fileExplorerScrollPos updates', () => {
		const base = createMockSession({
			id: 'rp-1',
			aiTabs: [tab({ id: 't1', logs: [] })],
			fileExplorerScrollPos: 0,
		});
		const streamed: Session = {
			...base,
			aiTabs: [
				tab({
					id: 't1',
					logs: [{ id: 'l1', timestamp: 1, source: 'stdout', text: 'streaming token' }],
				}),
			],
			aiLogs: [{ id: 'l2', timestamp: 2, source: 'stdout', text: 'ai' }],
			shellLogs: [{ id: 'l3', timestamp: 3, source: 'stdout', text: 'sh' }],
			usageStats: {
				inputTokens: 100,
				outputTokens: 50,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.01,
				contextWindow: 200_000,
			},
			contextUsage: 65,
			currentCycleBytes: 4096,
			currentCycleTokens: 1024,
			executionQueue: [
				{ id: 'q1', type: 'message', text: 'queued', timestamp: 1, tabId: 't1' } as any,
			],
			fileExplorerScrollPos: 420,
		};
		expect(rightPanelSessionEquality(base, streamed)).toBe(true);
	});

	it('returns false when RightPanel, FileExplorerPanel, HistoryPanel, or AutoRun fields change', () => {
		const base = createMockSession({
			id: 'rp-1',
			name: 'Agent',
			state: 'idle',
			autoRunFolderPath: '/docs',
			autoRunSelectedFile: 'Plan',
			autoRunContent: '# Plan',
			autoRunContentVersion: 1,
			autoRunMode: 'edit',
			fileTree: [],
			fileExplorerExpanded: [],
			changedFiles: [],
		});

		expect(rightPanelSessionEquality(base, { ...base, state: 'busy' })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, autoRunContent: '# Updated' })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, autoRunContentVersion: 2 })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, autoRunMode: 'preview' })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, fileTree: [] })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, fileExplorerExpanded: ['src'] })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, changedFiles: ['a.ts'] })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, fileTreeLoading: true })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, activeFileTabId: 'ft-1' })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, cwd: '/other' })).toBe(false);
		expect(rightPanelSessionEquality(base, { ...base, sshRemoteId: 'remote-1' })).toBe(false);
		expect(
			rightPanelSessionEquality(base, {
				...base,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r1', syncHistory: true },
			})
		).toBe(false);
		const withSsh = {
			...base,
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'r1',
				syncHistory: false,
				shareHistoryToProjectDir: false,
				workingDirOverride: '/remote/a',
			},
		};
		expect(
			rightPanelSessionEquality(withSsh, {
				...withSsh,
				sessionSshRemoteConfig: { ...withSsh.sessionSshRemoteConfig, syncHistory: true },
			})
		).toBe(false);
		expect(
			rightPanelSessionEquality(withSsh, {
				...withSsh,
				sessionSshRemoteConfig: {
					...withSsh.sessionSshRemoteConfig,
					shareHistoryToProjectDir: true,
				},
			})
		).toBe(false);
		expect(
			rightPanelSessionEquality(withSsh, {
				...withSsh,
				sessionSshRemoteConfig: {
					...withSsh.sessionSshRemoteConfig,
					workingDirOverride: '/remote/b',
				},
			})
		).toBe(false);
	});
});

describe('mainPanelChromeEquality', () => {
	it('returns true for identical references and both null', () => {
		const s = createMockSession({ id: 'mp-1' });
		expect(mainPanelChromeEquality(s, s)).toBe(true);
		expect(mainPanelChromeEquality(null, null)).toBe(true);
		expect(mainPanelChromeEquality(s, null)).toBe(false);
		expect(mainPanelChromeEquality(null, s)).toBe(false);
	});

	it('returns true when streaming log chunks, cycle counters, scrollTop, or fileTree churn', () => {
		const base = createMockSession({
			id: 'mp-1',
			activeTabId: 't1',
			aiTabs: [tab({ id: 't1', logs: [{ id: 'u1', timestamp: 1, source: 'user', text: 'hi' }] })],
			fileTree: [],
			fileExplorerScrollPos: 0,
			activeTimeMs: 1000,
			currentCycleBytes: 0,
			currentCycleTokens: 0,
		});
		const streamed: Session = {
			...base,
			aiLogs: [{ id: 'l1', timestamp: 2, source: 'stdout', text: 'chunk' }],
			shellLogs: [{ id: 's1', timestamp: 2, source: 'stdout', text: 'shell' }],
			currentCycleBytes: 2048,
			currentCycleTokens: 512,
			activeTimeMs: 31000,
			fileTree: [{ name: 'a.ts', type: 'file', path: 'a.ts' }],
			fileExplorerScrollPos: 250,
			changedFiles: [{ path: 'a.ts', type: 'modified' }],
			aiTabs: [
				{
					...base.aiTabs[0],
					scrollTop: 540,
					isAtBottom: false,
					logs: [
						...base.aiTabs[0].logs,
						{ id: 't1-thinking', timestamp: 2, source: 'thinking', text: 'reasoning...' },
						{ id: 't1-stdout', timestamp: 3, source: 'stdout', text: 'Hello world' },
						{
							id: 'tool-1',
							timestamp: 4,
							source: 'tool',
							text: 'Read',
							metadata: { toolState: { status: 'completed', input: { file_path: 'a.ts' } } },
						},
					],
				},
			],
		};
		expect(mainPanelChromeEquality(base, streamed)).toBe(true);
	});

	// The composer's pills are drawn from these. One missing here leaves the pill on
	// its old value after a pick that was saved.
	it('returns false when a provider, model or model source selection changes', () => {
		const source = { type: 'source', endpointId: 'ollama', model: 'deepseek' } as const;
		const base = createMockSession({ id: 'mp-1', activeTabId: 't1', aiTabs: [tab({ id: 't1' })] });

		for (const change of [
			{ runOn: source },
			{ tabProvider: 'codex' },
			{ turnProvider: 'codex' },
			{ pendingTranslation: 'codex' },
			{ providerSessions: { codex: { agentSessionId: 'c1', runOn: source } } },
		] as Partial<AITab>[]) {
			const next = { ...base, aiTabs: [{ ...base.aiTabs[0], ...change }] };
			expect(mainPanelChromeEquality(base, next), JSON.stringify(change)).toBe(false);
		}
		for (const change of [
			{ runOn: source },
			{ tierTargets: {} },
			{ cyberAccessProgram: 'daybreak' },
			{ providerOverrides: { codex: { customModel: 'gpt' } } },
		] as Partial<Session>[]) {
			expect(mainPanelChromeEquality(base, { ...base, ...change }), JSON.stringify(change)).toBe(
				false
			);
		}
	});

	it('returns false when MainPanel chrome fields change', () => {
		const base = createMockSession({
			id: 'mp-1',
			name: 'Agent',
			state: 'idle',
			inputMode: 'ai',
			cwd: '/repo',
			isGitRepo: true,
			bookmarked: false,
			activeTabId: 't1',
			aiTabs: [
				tab({
					id: 't1',
					name: 'Tab 1',
					state: 'idle',
					hasUnread: false,
					starred: false,
					inputValue: '',
					logs: [{ id: 'u1', timestamp: 1, source: 'user', text: 'hi' }],
				}),
			],
		});

		expect(mainPanelChromeEquality(base, { ...base, state: 'busy' })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, inputMode: 'terminal' })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, activeTabId: 't2' })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, name: 'Renamed' })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, cwd: '/repo2' })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, isGitRepo: false })).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, bookmarked: true })).toBe(false);
		expect(
			mainPanelChromeEquality(base, {
				...base,
				executionQueue: [
					{ id: 'q1', type: 'message', text: 'queued', timestamp: 1, tabId: 't1' } as any,
				],
			})
		).toBe(false);
		expect(mainPanelChromeEquality(base, { ...base, ...agentModeFields('hosted') })).toBe(false);

		// Usage/context ticks are subscribed narrowly by MainPanelHeader and
		// LiveContextWarningSash, so MainPanel chrome ignores them.
		expect(mainPanelChromeEquality(base, { ...base, contextUsage: 55 })).toBe(true);
		expect(
			mainPanelChromeEquality(base, {
				...base,
				usageStats: {
					inputTokens: 1000,
					outputTokens: 200,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0.05,
					contextWindow: 200_000,
				},
			})
		).toBe(true);

		// Tab chrome mutations
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], name: 'Renamed Tab' }],
			})
		).toBe(false);
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], state: 'busy' }],
			})
		).toBe(false);
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], hasUnread: true }],
			})
		).toBe(false);
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], isGeneratingName: true }],
			})
		).toBe(false);
		// Draft empty <-> non-empty flips the TabBar draft pencil indicator...
		const withDraft: Session = {
			...base,
			aiTabs: [{ ...base.aiTabs[0], inputValue: 'draft' }],
		};
		expect(mainPanelChromeEquality(base, withDraft)).toBe(false);
		// ...but editing an already non-empty draft (300ms draft flushes) does NOT
		// re-render MainPanel chrome!
		expect(
			mainPanelChromeEquality(withDraft, {
				...withDraft,
				aiTabs: [{ ...withDraft.aiTabs[0], inputValue: 'draft with more text' }],
			})
		).toBe(true);
		// Whitespace-only draft is still empty.
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], inputValue: '   \t\n ' }],
			})
		).toBe(true);
		// Per-tab usageStats ticks are subscribed narrowly by leaf widgets.
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [
					{
						...base.aiTabs[0],
						usageStats: {
							inputTokens: 1000,
							outputTokens: 200,
							cacheReadInputTokens: 0,
							cacheCreationInputTokens: 0,
							totalCostUsd: 0.05,
							contextWindow: 200_000,
						},
					},
				],
			})
		).toBe(true);

		// Clearing logs and checklist tool updates stay invisible to MainPanel chrome
		// (AgentTaskListBar subscribes narrowly to useSessionStore directly).
		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [{ ...base.aiTabs[0], logs: [] }],
			})
		).toBe(true);

		expect(
			mainPanelChromeEquality(base, {
				...base,
				aiTabs: [
					{
						...base.aiTabs[0],
						logs: [
							...base.aiTabs[0].logs,
							{
								id: 'todo-1',
								timestamp: 5,
								source: 'tool',
								text: 'TodoWrite',
								metadata: {
									toolState: {
										status: 'completed',
										input: { todos: [{ content: 'Step 1', status: 'in_progress' }] },
									},
								},
							},
						],
					},
				],
			})
		).toBe(true);
	});
});
