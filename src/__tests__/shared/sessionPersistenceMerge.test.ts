import { describe, expect, it } from 'vitest';
import {
	buildSparseSessionDeltaPair,
	hasRemotePersistedDiff,
	mergeSessionPersistenceChanges,
	samePersistedValue,
	SPARSE_ROW_MARKER,
} from '../../shared/sessionPersistenceMerge';

describe('observed session changes', () => {
	it('does not mint host release evidence from renderer additions or saves without a baseline', () => {
		const incoming = {
			executionQueue: [
				{
					id: 'item',
					tabId: 'tab',
					pendingAdmissionId: 'dispatch',
					admissionRelease: { generation: 'forged' },
				},
			],
		};
		for (const stored of [
			undefined,
			{ executionQueue: [] },
			{ executionQueue: [{ id: 'item', tabId: 'tab', pendingAdmissionId: 'dispatch' }] },
		]) {
			const merged = mergeSessionPersistenceChanges(incoming, stored, undefined);
			expect(merged.executionQueue[0].admissionRelease).toBeUndefined();
		}
	});

	it('preserves only unchanged Host-observed human queue origins on remote saves', () => {
		const item = { id: 'human', type: 'message', text: 'Read mail', querySource: 'user' };
		const stored = { executionQueue: [item] };
		expect(
			mergeSessionPersistenceChanges(stored, stored, stored, true, false, true).executionQueue[0]
		).toEqual(item);
		for (const changed of [
			{ ...item, text: 'Different operation' },
			{ ...item, tabId: 'other-tab' },
			{ ...item, id: 'new-item' },
		]) {
			const incoming = { executionQueue: [changed] };
			const merged = mergeSessionPersistenceChanges(incoming, stored, stored, true, false, true);
			expect(merged.executionQueue[0].querySource).toBe('auto');
		}
		const incoming = { executionQueue: [item] };
		expect(
			mergeSessionPersistenceChanges(incoming, undefined, undefined, true, false, true)
				.executionQueue[0].querySource
		).toBe('auto');
		expect(
			mergeSessionPersistenceChanges(incoming, undefined, undefined).executionQueue[0].querySource
		).toBe('user');
		expect(
			mergeSessionPersistenceChanges(incoming, undefined, undefined, true).executionQueue[0]
				.querySource
		).toBe('user');
	});

	it('does not accept a remote user claim for existing automatic or legacy queue items', () => {
		for (const querySource of ['auto', undefined]) {
			const stored = { executionQueue: [{ id: 'item', text: 'Read mail', querySource }] };
			const incoming = { executionQueue: [{ ...stored.executionQueue[0], querySource: 'user' }] };
			expect(
				mergeSessionPersistenceChanges(incoming, stored, stored, true, false, true)
					.executionQueue[0].querySource
			).toBe('auto');
		}
	});

	it('accepts tab and queue drag order and new-tab insertion without stealing host group focus', () => {
		const baseline = {
			id: 'shared',
			activeGroupId: 'host-group',
			aiTabs: [
				{ id: 'a', inputValue: 'host draft' },
				{ id: 'b', inputValue: '' },
			],
			unifiedTabOrder: [
				{ id: 'a', type: 'ai' },
				{ id: 'b', type: 'ai' },
			],
			executionQueue: [{ id: 'first' }, { id: 'second' }],
		};
		const incoming = {
			...baseline,
			activeGroupId: 'remote-group',
			aiTabs: [{ id: 'new', inputValue: 'remote draft' }, ...[...baseline.aiTabs].reverse()],
			unifiedTabOrder: [{ id: 'new', type: 'ai' }, ...[...baseline.unifiedTabOrder].reverse()],
			executionQueue: [...baseline.executionQueue].reverse(),
		};
		const remote = mergeSessionPersistenceChanges(incoming, baseline, baseline, true);
		expect(remote.aiTabs.map((tab) => tab.id)).toEqual(['new', 'b', 'a']);
		expect(remote.unifiedTabOrder.map((tab) => tab.id)).toEqual(['new', 'b', 'a']);
		expect(remote.executionQueue.map((item) => item.id)).toEqual(['second', 'first']);
		expect(remote.activeGroupId).toBe('host-group');
		expect(remote.aiTabs[0].inputValue).toBe('');
		expect(remote.aiTabs[2].inputValue).toBe('host draft');
		const desktop = mergeSessionPersistenceChanges(incoming, baseline, baseline);
		expect(desktop.aiTabs.map((tab) => tab.id)).toEqual(['new', 'b', 'a']);
		expect(desktop.activeGroupId).toBe('remote-group');
	});

	it('retains peer-only tabs and does not revive removed tabs during a stale drag', () => {
		const baseline = { aiTabs: [{ id: 'a' }, { id: 'b' }, { id: 'removed' }] };
		const stored = { aiTabs: [{ id: 'a' }, { id: 'peer' }, { id: 'b' }] };
		const incoming = { aiTabs: [{ id: 'new' }, ...[...baseline.aiTabs].reverse()] };
		const merged = mergeSessionPersistenceChanges(incoming, stored, baseline);
		expect(merged.aiTabs.map((tab) => tab.id)).toEqual(['new', 'peer', 'b', 'a']);
	});

	it('keeps the host order when another client already reordered the same queue', () => {
		const baseline = { executionQueue: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
		const stored = { executionQueue: [{ id: 'b' }, { id: 'a' }, { id: 'c' }] };
		const incoming = { executionQueue: [...baseline.executionQueue].reverse() };
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline).executionQueue).toEqual(
			stored.executionQueue
		);
	});

	it('does not rebase a stale drag across a newly installed admission hold', () => {
		const before = { id: 'a', tabId: 'tab-1', type: 'message' };
		const held = { id: 'held', tabId: 'tab-1', type: 'message' };
		const after = { id: 'b', tabId: 'tab-1', type: 'message' };
		const baseline = { executionQueue: [before, held, after] };
		const stored = { executionQueue: [before, { ...held, pendingAdmissionId: 'dispatch' }, after] };
		const incoming = { executionQueue: [after, before, held] };
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline).executionQueue).toEqual(
			stored.executionQueue
		);
	});

	it('retains an existing admission hold across observed and baseline-less renderer saves', () => {
		const item = { id: 'held', type: 'message', tabId: 'tab', pendingAdmissionId: 'dispatch' };
		const stored = { executionQueue: [item] };
		for (const replacement of [undefined, 'different-dispatch']) {
			const incoming = { executionQueue: [{ ...item, pendingAdmissionId: replacement }] };
			for (const baseline of [stored, undefined]) {
				expect(
					mergeSessionPersistenceChanges(incoming, stored, baseline).executionQueue[0]
						.pendingAdmissionId
				).toBe('dispatch');
			}
		}
		const renamedType: {
			executionQueue: { id: string; type: string; tabId: string; pendingAdmissionId?: string }[];
		} = {
			executionQueue: [{ ...item, type: 'other', pendingAdmissionId: undefined }],
		};
		expect(
			mergeSessionPersistenceChanges(renamedType, stored, undefined).executionQueue[0]
				.pendingAdmissionId
		).toBe('dispatch');
	});

	it('still permits cancellation of a held item without transferring its hold to another row', () => {
		const held = { id: 'held', type: 'message', pendingAdmissionId: 'dispatch' };
		const other = { id: 'other', type: 'message' };
		const stored = { executionQueue: [held, other] };
		const incoming = { executionQueue: [other] };
		expect(mergeSessionPersistenceChanges(incoming, stored, stored).executionQueue).toEqual([
			other,
		]);
	});

	it('keeps the exact held operation across changed payload, tab and type while allowing pause', () => {
		const held = {
			id: 'held',
			type: 'message',
			tabId: 'tab',
			text: 'original',
			images: ['original-image'],
			pendingAdmissionId: 'dispatch',
		};
		const stored = { executionQueue: [held] };
		const incoming = {
			executionQueue: [
				{
					...held,
					type: 'command',
					tabId: 'other',
					text: 'changed',
					images: ['changed-image'],
					pendingAdmissionId: 'other-dispatch',
					paused: true,
				},
			],
		};
		for (const baseline of [stored, undefined]) {
			expect(mergeSessionPersistenceChanges(incoming, stored, baseline).executionQueue).toEqual([
				{ ...held, paused: true },
			]);
		}
	});

	it('does not allow a changed tab or removed hold to bypass the queue order barrier', () => {
		const before = { id: 'before', type: 'message', tabId: 'tab' };
		const held = { id: 'held', type: 'message', tabId: 'tab', pendingAdmissionId: 'dispatch' };
		const after = { id: 'after', type: 'message', tabId: 'tab' };
		const stored = { executionQueue: [before, held, after] };
		const incoming = {
			executionQueue: [after, before, { ...held, tabId: 'other', pendingAdmissionId: '' }],
		};
		expect(mergeSessionPersistenceChanges(incoming, stored, stored).executionQueue).toEqual(
			stored.executionQueue
		);
	});

	it('does not move same-tab work across a peer-only admission hold during a stale drag', () => {
		const before = { id: 'a', tabId: 'tab-1', type: 'message' };
		const after = { id: 'b', tabId: 'tab-1', type: 'message' };
		const held = { id: 'held', tabId: 'tab-1', type: 'message', pendingAdmissionId: 'dispatch' };
		const baseline = { executionQueue: [before, after] };
		const stored = { executionQueue: [before, held, after] };
		const incoming = { executionQueue: [after, before] };
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline).executionQueue).toEqual(
			stored.executionQueue
		);
	});

	it('keeps independent tab reordering when rebasing around an admission hold', () => {
		const held = { id: 'held', tabId: 'tab-1', type: 'message', pendingAdmissionId: 'dispatch' };
		const other = { id: 'other', tabId: 'tab-2', type: 'message' };
		const baseline = { executionQueue: [held, other] };
		const incoming = { executionQueue: [other, held] };
		expect(mergeSessionPersistenceChanges(incoming, baseline, baseline).executionQueue).toEqual(
			incoming.executionQueue
		);
	});

	it('preserves an owning ConPTY terminal with PID zero across stale remote saves and live peer reconciliation', () => {
		const baseline = {
			terminalTabs: [{ id: 'owned', pid: 0, ptyInitialized: true, name: 'Terminal' }],
		};
		const incoming = {
			terminalTabs: [
				{ ...baseline.terminalTabs[0], ptyInitialized: false, name: 'Renamed' },
				{ id: 'new', pid: 0, ptyInitialized: true, name: 'New' },
			],
		};
		const saved = mergeSessionPersistenceChanges(incoming, baseline, baseline, true);
		expect(saved.terminalTabs.find((tab) => tab.id === 'owned')).toMatchObject({
			pid: 0,
			ptyInitialized: true,
			name: 'Renamed',
		});
		expect(saved.terminalTabs.find((tab) => tab.id === 'new')).not.toHaveProperty('ptyInitialized');
		const firstTerminal = mergeSessionPersistenceChanges<{
			terminalTabs?: typeof incoming.terminalTabs;
		}>(incoming, {}, {}, true);
		expect(firstTerminal.terminalTabs?.[0]).not.toHaveProperty('ptyInitialized');
		const live = mergeSessionPersistenceChanges(incoming, baseline, baseline, true, true);
		expect(live.terminalTabs.find((tab) => tab.id === 'owned')).toMatchObject({
			pid: 0,
			ptyInitialized: true,
			name: 'Renamed',
		});
		expect(live.terminalTabs.find((tab) => tab.id === 'new')?.ptyInitialized).toBe(true);
	});

	it('retains live incognito tabs and client focus across persisted normal-tab updates and closure', () => {
		const normal = { id: 'normal', title: 'Before', url: 'https://example.test/' };
		const privateTab = {
			id: 'private',
			title: 'Private',
			url: 'https://private.test/',
			ephemeral: true,
		};
		const baseline = { browserTabs: [normal], activeBrowserTabId: 'normal' };
		const local = { browserTabs: [normal, privateTab], activeBrowserTabId: 'private' };
		const updated = mergeSessionPersistenceChanges(
			{ ...baseline, browserTabs: [{ ...normal, title: 'After' }] },
			local,
			baseline,
			true,
			true
		);
		expect(updated.browserTabs).toEqual([{ ...normal, title: 'After' }, privateTab]);
		expect(updated.activeBrowserTabId).toBe('private');
		const closedNormal = mergeSessionPersistenceChanges(
			{ ...baseline, browserTabs: [] },
			local,
			baseline,
			true,
			true
		);
		expect(closedNormal.browserTabs).toEqual([privateTab]);
		expect(closedNormal.activeBrowserTabId).toBe('private');
	});
});

describe('Ensemble slot persistence', () => {
	const source = {
		id: 'tab',
		agentSessionId: 'claude-id',
		customModel: 'opus',
		customEffort: 'high',
		runOn: { type: 'provider' },
		providerSessions: {},
	};
	const switched = {
		...source,
		tabProvider: 'codex',
		agentSessionId: 'codex-id',
		customModel: 'auto',
		customEffort: 'low',
		runOn: { type: 'provider' },
		pendingTranslation: 'claude-code',
		translationDeclinedFor: 'codex',
		providerSessions: {
			'claude-code': {
				agentSessionId: 'claude-id',
				customModel: 'opus',
				runOn: { type: 'provider' },
			},
		},
	};
	it('persists a complete switch while retaining an independent host rename', () => {
		const baseline = { aiTabs: [source] };
		const stored = { aiTabs: [{ ...source, name: 'Host rename' }] };
		const incoming = { aiTabs: [switched] };
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline, true).aiTabs[0]).toEqual({
			...switched,
			name: 'Host rename',
		});
	});
	it('rejects a split slot when a host changed the outgoing native ID', () => {
		const baseline = { aiTabs: [source] };
		const stored = { aiTabs: [{ ...source, agentSessionId: 'new-host-id' }] };
		const incoming = { aiTabs: [{ ...switched, name: 'Client rename' }] };
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline, true).aiTabs[0]).toEqual({
			...stored.aiTabs[0],
			name: 'Client rename',
		});
	});
	it('keeps the host switch when a stale client edits the old Run on', () => {
		const baseline = { aiTabs: [source] };
		const stored = { aiTabs: [switched] };
		const incoming = {
			aiTabs: [
				{
					...source,
					runOn: { type: 'source', endpointId: 'old-source', model: 'old-model' },
					customModel: 'old-model',
				},
			],
		};
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline, true).aiTabs[0]).toEqual(
			switched
		);
	});
	it('cannot combine two competing switches when both changed disjoint selections', () => {
		const baseline = { aiTabs: [source] };
		const host = {
			...switched,
			tabProvider: 'opencode',
			agentSessionId: 'opencode-id',
			customModel: 'opencode-model',
			customEffort: 'medium',
		};
		expect(
			mergeSessionPersistenceChanges({ aiTabs: [switched] }, { aiTabs: [host] }, baseline).aiTabs[0]
		).toEqual(host);
	});
	it('merges nested snoozed provider state as one slot', () => {
		const baseline = { snoozedTabs: [{ id: 'snooze', type: 'ai', tab: source }] };
		const stored = { snoozedTabs: [{ id: 'snooze', type: 'ai', tab: switched }] };
		const incoming = {
			snoozedTabs: [{ id: 'snooze', type: 'ai', tab: { ...source, customModel: 'stale' } }],
		};
		expect(mergeSessionPersistenceChanges(incoming, stored, baseline).snoozedTabs[0].tab).toEqual(
			switched
		);
	});
	it('applies clearing an explicit pin without dropping the native selection', () => {
		const pinned = { ...source, tabProvider: 'claude-code' };
		const result = mergeSessionPersistenceChanges(
			{ aiTabs: [source] },
			{ aiTabs: [pinned] },
			{ aiTabs: [pinned] }
		);
		expect(result.aiTabs[0]).toEqual(source);
		expect(result.aiTabs[0]).not.toHaveProperty('tabProvider');
	});
	it('applies a slot change from a sparse row that carries only that field', () => {
		const parked = { grok: { agentSessionId: 'grok-id' } };
		const baseline = {
			aiTabs: [{ id: 'tab', [SPARSE_ROW_MARKER]: true, providerSessions: {} }],
		};
		const incoming = {
			aiTabs: [{ id: 'tab', [SPARSE_ROW_MARKER]: true, providerSessions: parked }],
		};
		const result = mergeSessionPersistenceChanges(incoming, { aiTabs: [source] }, baseline, true);
		expect(result.aiTabs[0]).toEqual({ ...source, providerSessions: parked });
	});
});

describe('consumed execution queue entries', () => {
	it.each([{ waitingForConnection: undefined }, { paused: true }, { text: 'edited' }])(
		'does not retain a consumed ID after a local metadata edit %j',
		(edit) => {
			const item = {
				id: 'consumed',
				type: 'message',
				text: 'Ja bitte',
				waitingForConnection: true,
			};
			const baseline = { executionQueue: [item] };
			const unsent = { id: 'unsent', type: 'message', text: 'new work' };
			const client = { executionQueue: [{ ...item, ...edit }, unsent] };
			expect(
				mergeSessionPersistenceChanges({ executionQueue: [] }, client, baseline, true, true)
					.executionQueue
			).toEqual([unsent]);
		}
	);

	it('persists a host dequeue even if a browser updated the stored queued item', () => {
		const item = { id: 'consumed', text: 'Ja bitte' };
		const baseline = { executionQueue: [item] };
		const stored = { executionQueue: [{ ...item, paused: true }] };
		expect(
			mergeSessionPersistenceChanges({ executionQueue: [] }, stored, baseline).executionQueue
		).toEqual([]);
	});

	it('still retains edited rows in other collections', () => {
		const baseline = { aiLogs: [{ id: 'edited', text: 'before' }] };
		const stored = { aiLogs: [{ id: 'edited', text: 'after' }] };
		expect(mergeSessionPersistenceChanges({ aiLogs: [] }, stored, baseline).aiLogs).toEqual(
			stored.aiLogs
		);
	});
});

describe('closed tabs (#2008)', () => {
	it.each([
		['aiTabs', 'ai'],
		['filePreviewTabs', 'file'],
		['browserTabs', 'browser'],
		['terminalTabs', 'terminal'],
	] as const)(
		'a close the client observed removes the %s record even when the stored copy changed',
		(field, type) => {
			const tab = { id: 'closed', name: 'before' };
			const kept = { id: 'kept' };
			const baseline = {
				[field]: [tab, kept],
				unifiedTabOrder: [
					{ type, id: 'closed' },
					{ type, id: 'kept' },
				],
			};
			// A newer turn (or a stored normalization) changed the record after the
			// client's baseline; the ref is unchanged, as refs always are.
			const stored = { ...baseline, [field]: [{ ...tab, name: 'after' }, kept] };
			const incoming = { [field]: [kept], unifiedTabOrder: [{ type, id: 'kept' }] };
			const merged = mergeSessionPersistenceChanges(incoming, stored, baseline);
			expect(merged[field]).toEqual([kept]);
			expect(merged.unifiedTabOrder).toEqual([{ type, id: 'kept' }]);
		}
	);

	it('keeps a tab a peer opened that this client never saw', () => {
		const baseline = { aiTabs: [{ id: 'a' }], unifiedTabOrder: [{ type: 'ai', id: 'a' }] };
		const stored = {
			aiTabs: [{ id: 'a' }, { id: 'peer' }],
			unifiedTabOrder: [
				{ type: 'ai', id: 'a' },
				{ type: 'ai', id: 'peer' },
			],
		};
		const incoming = { aiTabs: [], unifiedTabOrder: [] };
		const merged = mergeSessionPersistenceChanges(incoming, stored, baseline);
		expect(merged.aiTabs).toEqual([{ id: 'peer' }]);
		expect(merged.unifiedTabOrder).toEqual([{ type: 'ai', id: 'peer' }]);
	});

	it('does not leave a snoozed tab behind in aiTabs', () => {
		const tab = { id: 'parked', name: 'before' };
		const baseline = { aiTabs: [tab], snoozedTabs: [] };
		const stored = { aiTabs: [{ ...tab, name: 'after' }], snoozedTabs: [] };
		const incoming = { aiTabs: [], snoozedTabs: [{ id: 's1', type: 'ai', tab }] };
		const merged = mergeSessionPersistenceChanges<Record<string, unknown>>(
			incoming,
			stored,
			baseline
		);
		expect(merged.aiTabs).toEqual([]);
		expect(merged.snoozedTabs).toEqual([{ id: 's1', type: 'ai', tab }]);
	});
});

describe('queue recovery generations', () => {
	it('does not resurrect an already consumed recovery from an older peer baseline', () => {
		const item = { id: 'recovered', dispatchRecoveryGeneration: 1 };
		expect(
			mergeSessionPersistenceChanges(
				{ executionQueue: [item] },
				{ executionQueue: [] },
				{ executionQueue: [{ id: item.id }] },
				true,
				true
			).executionQueue
		).toEqual([]);
	});

	it('does not restore an older recovered attempt after its removal', () => {
		const item = { id: 'recovered', dispatchRecoveryGeneration: 1 };
		expect(
			mergeSessionPersistenceChanges(
				{ executionQueue: [{ ...item, dispatchRecoveryGeneration: 0 }] },
				{ executionQueue: [] },
				{ executionQueue: [item] },
				true,
				true
			).executionQueue
		).toEqual([]);
	});
});

describe('sparse delta pairs and remote diff detection', () => {
	it('builds minimal sparse delta pairs that merge identically to full records (including deletions)', () => {
		const prev = {
			id: 's1',
			name: 'Before',
			groupId: 'g1',
			aiTabs: [{ id: 't1', name: 'Tab 1', logs: [] }],
			workLog: [{ id: 'w1', summary: 'heavy' }],
			deferredContent: { tabIds: ['t1'], commands: true },
		};
		const next = {
			id: 's1',
			name: 'After',
			aiTabs: [{ id: 't1', name: 'Tab 1', logs: [] }],
			workLog: [{ id: 'w1', summary: 'heavy' }],
			deferredContent: { tabIds: ['t1'], commands: true },
		};
		const sparse = buildSparseSessionDeltaPair(next, prev);
		expect(sparse).toEqual({
			update: { id: 's1', name: 'After' },
			baseline: { id: 's1', name: 'Before', groupId: 'g1' },
		});
		const stored = { ...prev, activeTabId: 'client-local-tab' };
		const mergedSparse = mergeSessionPersistenceChanges(
			sparse!.update,
			stored,
			sparse!.baseline,
			true,
			true
		);
		const mergedFull = mergeSessionPersistenceChanges(next, stored, prev, true, true);
		expect(mergedSparse).toEqual(mergedFull);
		expect(mergedSparse.name).toBe('After');
		expect('groupId' in mergedSparse).toBe(false);
		expect(mergedSparse.aiTabs).toBe(stored.aiTabs);
		expect(buildSparseSessionDeltaPair(prev, { ...prev })).toBeNull();
	});

	it('ignores client-local fields, live fields, and tab scroll/draft changes in hasRemotePersistedDiff', () => {
		const base = {
			id: 's1',
			name: 'Agent',
			activeTabId: 't1',
			inputMode: 'ai',
			terminalDraftInput: '',
			agentErrorPaused: false,
			aiTabs: [
				{
					id: 't1',
					name: 'Tab 1',
					scrollTop: 1200,
					isAtBottom: true,
					hasUnread: false,
					inputValue: '',
				},
			],
			terminalTabs: [{ id: 'term1', ptyInitialized: false }],
			deferredContent: { tabIds: ['t1'], commands: true },
		};
		expect(
			hasRemotePersistedDiff(
				{
					...base,
					activeTabId: 't2',
					inputMode: 'terminal',
					terminalDraftInput: 'ls',
					agentErrorPaused: undefined,
					aiTabs: [
						{
							id: 't1',
							name: 'Tab 1',
							scrollTop: 20845,
							isAtBottom: false,
							hasUnread: true,
							inputValue: 'typing draft',
						},
					],
					terminalTabs: [{ id: 'term1', ptyInitialized: undefined }],
					deferredContent: undefined,
				},
				base
			)
		).toBe(false);
		expect(hasRemotePersistedDiff({ ...base, name: 'Renamed' }, base)).toBe(true);
		expect(
			hasRemotePersistedDiff(
				{
					...base,
					aiTabs: [{ ...base.aiTabs[0], name: 'Renamed Tab' }],
				},
				base
			)
		).toBe(true);
	});

	it('preserves stored executionQueue reference untouched when sparse deltas omit executionQueue', () => {
		const heldQueue = [
			{
				id: 'q1',
				tabId: 't1',
				pendingAdmissionId: 'hold-1',
				admissionRelease: { generation: 'gen-1' },
			},
		];
		const stored = { id: 's1', name: 'Before', executionQueue: heldQueue };
		const delta = buildSparseSessionDeltaPair(
			{ id: 's1', name: 'After', executionQueue: heldQueue },
			stored
		)!;
		expect(delta.update).toEqual({ id: 's1', name: 'After' });
		expect(delta.baseline).toEqual({ id: 's1', name: 'Before' });

		const merged = mergeSessionPersistenceChanges(delta.update, stored, delta.baseline);
		expect(merged.name).toBe('After');
		expect(merged.executionQueue).toBe(heldQueue);
		expect(samePersistedValue(merged, { ...stored, name: 'After' })).toBe(true);
		expect(samePersistedValue(merged, stored)).toBe(false);
	});

	it('emits deep row-level sparse deltas for tab collections and omits unchanged rows and tab.logs', () => {
		const bigLogs = [{ id: 'l1', text: 'x'.repeat(5000) }];
		const prev = {
			id: 's1',
			name: 'Agent',
			aiTabs: [
				{ id: 't1', name: 'Tab 1', starred: false, logs: bigLogs },
				{ id: 't2', name: 'Tab 2', starred: false, logs: bigLogs },
			],
			snoozedTabs: [
				{ id: 'sn1', type: 'ai', tab: { id: 't3', name: 'Snoozed', logs: bigLogs } },
				{ id: 'sn2', type: 'file', path: '/a.ts' },
			],
		};
		const next = {
			...prev,
			aiTabs: [prev.aiTabs[0], { ...prev.aiTabs[1], name: 'Tab 2 Renamed', starred: true }],
			snoozedTabs: [
				{ id: 'sn1', type: 'ai', tab: { id: 't3', name: 'Snoozed Renamed', logs: bigLogs } },
				prev.snoozedTabs[1],
			],
		};
		const sparse = buildSparseSessionDeltaPair(next, prev)!;
		expect(sparse.update.aiTabs).toEqual([
			{ id: 't2', __sparseRow: true, name: 'Tab 2 Renamed', starred: true },
		]);
		expect(sparse.baseline.aiTabs).toEqual([
			{ id: 't2', __sparseRow: true, name: 'Tab 2', starred: false },
		]);
		expect(sparse.update.snoozedTabs).toEqual([
			{ id: 'sn1', type: 'ai', __sparseRow: true, tab: { id: 't3', name: 'Snoozed Renamed' } },
		]);
		expect('logs' in sparse.update.aiTabs[0]).toBe(false);
		expect('logs' in sparse.update.snoozedTabs[0].tab).toBe(false);

		// Concurrent peer edit to t1 and peer addition of t4 survive untouched; __sparseRow never leaks.
		const stored = {
			...prev,
			aiTabs: [
				{ ...prev.aiTabs[0], name: 'Peer Edited Tab 1' },
				prev.aiTabs[1],
				{ id: 't4', name: 'Peer New Tab', starred: false, logs: [] },
			],
		};
		const merged = mergeSessionPersistenceChanges(sparse.update, stored, sparse.baseline);
		expect(merged.aiTabs.map((t: any) => t.id)).toEqual(['t1', 't2', 't4']);
		expect(merged.aiTabs[0].name).toBe('Peer Edited Tab 1');
		expect(merged.aiTabs[1].name).toBe('Tab 2 Renamed');
		expect(merged.aiTabs[1].starred).toBe(true);
		expect(merged.aiTabs[1].logs).toBe(bigLogs);
		expect('__sparseRow' in merged.aiTabs[1]).toBe(false);
		expect(merged.snoozedTabs[0].tab.name).toBe('Snoozed Renamed');
		expect(merged.snoozedTabs[0].tab.logs).toBe(bigLogs);
		expect('__sparseRow' in merged.snoozedTabs[0]).toBe(false);
	});

	it('falls back to full row arrays when tab membership or order changes and never resurrects peer-closed tabs', () => {
		const prev = {
			id: 's1',
			aiTabs: [
				{ id: 't1', name: 'Tab 1', logs: [] },
				{ id: 't2', name: 'Tab 2', logs: [] },
			],
		};
		// Reorder -> full array fallback (no __sparseRow)
		const reordered = { id: 's1', aiTabs: [prev.aiTabs[1], prev.aiTabs[0]] };
		const reorderDelta = buildSparseSessionDeltaPair(reordered, prev)!;
		expect(reorderDelta.update.aiTabs).toHaveLength(2);
		expect('__sparseRow' in reorderDelta.update.aiTabs[0]).toBe(false);

		// Sparse row edit on a tab a peer already closed must not resurrect it.
		const renamed = { id: 's1', aiTabs: [prev.aiTabs[0], { ...prev.aiTabs[1], name: 'Edited' }] };
		const renameDelta = buildSparseSessionDeltaPair(renamed, prev)!;
		const storedWithoutT2 = { id: 's1', aiTabs: [prev.aiTabs[0]] };
		const merged = mergeSessionPersistenceChanges(
			renameDelta.update,
			storedWithoutT2,
			renameDelta.baseline
		);
		expect(merged.aiTabs.map((t: any) => t.id)).toEqual(['t1']);
	});
});
