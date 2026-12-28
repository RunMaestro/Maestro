import { describe, it, expect } from 'vitest';
import {
	keepHostFileTabBaseline,
	keepHostFileTabContent,
	keepHostTabLogs,
	mergeDeferredSessionContent,
	projectDesktopSession,
	projectWebSession,
	projectWebSessionForBroadcast,
	readDeferredContent,
	readDeferredFileTabContent,
	withStoredTabTranscript,
} from '../../../main/stores/deferred-session-content';
import {
	buildSparseSessionDeltaPair,
	mergeSessionPersistenceChanges,
} from '../../../shared/sessionPersistenceMerge';
import type { StoredSession } from '../../../main/stores/types';

function storedAgent(overrides: Partial<StoredSession> = {}): StoredSession {
	return {
		id: 'agent-1',
		name: 'Agent',
		toolType: 'claude-code',
		cwd: '/p',
		projectRoot: '/p',
		createdAt: 1000,
		activeTabId: 'tab-a',
		aiTabs: [
			{ id: 'tab-a', logs: [{ id: 'a1', timestamp: 1 }] },
			{ id: 'tab-b', logs: [{ id: 'b1', timestamp: 2 }] },
		],
		snoozedTabs: [{ type: 'ai', tab: { id: 'tab-s', logs: [{ id: 's1', timestamp: 3 }] } }],
		unifiedTabOrder: [
			{ type: 'ai', id: 'tab-a' },
			{ type: 'ai', id: 'tab-b' },
		],
		aiLogs: [{ id: 'legacy-1' }],
		shellLogs: [{ id: 'sh1' }],
		agentCommands: [{ command: '/ship' }],
		aiCommandHistory: ['one'],
		...overrides,
	};
}

describe('projectWebSession', () => {
	it('strips every transcript and marks what was left behind, including snoozed tabs', () => {
		const projected = projectWebSession(storedAgent());
		expect(projected.aiTabs.map((t: { logs: unknown[] }) => t.logs)).toEqual([[], []]);
		expect(projected.snoozedTabs[0].tab.logs).toEqual([]);
		expect(projected.aiLogs).toEqual([]);
		expect(projected.shellLogs).toEqual([]);
		expect(projected.agentCommands).toBeUndefined();
		expect(projected.aiCommandHistory).toBeUndefined();
		expect(projected.deferredContent).toEqual({
			tabIds: ['tab-a', 'tab-b', 'tab-s'],
			commands: true,
			lastActivityAt: 3,
		});
	});

	it('drops a stored file-tree scan: a browser scans its own and a phone must not download it', () => {
		const projected = projectWebSession(
			storedAgent({
				fileTree: [{ name: 'src', type: 'folder', children: [] }],
				fileTreeStats: { fileCount: 130152, folderCount: 10534, totalSize: 1 },
				fileTreeLoadedCap: 250000,
			})
		);
		expect(projected.fileTree).toEqual([]);
		expect(projected.fileTreeStats).toBeUndefined();
		expect(projected.fileTreeLoadedCap).toBeUndefined();
	});

	it('drops both closed-tab stacks: a browser keeps its own and never writes the host one', () => {
		const projected = projectWebSession(
			storedAgent({
				closedTabHistory: [{ tab: { id: 'old', logs: [] }, index: 0, closedAt: 1 }],
				unifiedClosedTabHistory: [
					{ type: 'ai', tab: { id: 'old', logs: [] }, unifiedIndex: 0, closedAt: 1 },
				],
			})
		);
		expect(projected).not.toHaveProperty('closedTabHistory');
		expect(projected).not.toHaveProperty('unifiedClosedTabHistory');
	});

	it('strips, reads, and merges back a closed tab that still holds queued messages', () => {
		const stored = storedAgent({
			orphanedThinkingTabs: [{ id: 'tab-o', logs: [{ id: 'o1', timestamp: 4 }] }],
		});
		const projected = projectWebSession(stored);
		expect(projected.orphanedThinkingTabs[0].logs).toEqual([]);
		expect(projected.deferredContent.tabIds).toContain('tab-o');
		expect(readDeferredContent(stored, 'agent-1', 'tab-o', false).logs).toHaveLength(1);
		const merged = mergeDeferredSessionContent(projected, stored);
		expect(merged.orphanedThinkingTabs[0].logs).toEqual([{ id: 'o1', timestamp: 4 }]);
	});

	it('derives createdAt for a legacy agent from the oldest log it is about to drop', () => {
		const projected = projectWebSession(storedAgent({ createdAt: undefined }));
		expect(projected.createdAt).toBe(1);
	});

	it('strips clean open and snoozed file preview tab contents while preserving dirty tabs', () => {
		const projected = projectWebSession(
			storedAgent({
				filePreviewTabs: [
					{
						id: 'f-clean',
						path: '/p/a.md',
						name: 'a',
						extension: '.md',
						content: 'A'.repeat(205_000),
						editMode: false,
					},
					{
						id: 'f-dirty',
						path: '/p/b.md',
						name: 'b',
						extension: '.md',
						content: 'original',
						editMode: true,
						editContent: 'unsaved draft',
					},
				],
				snoozedTabs: [
					{
						type: 'file',
						tab: {
							id: 'f-snoozed',
							path: '/p/c.md',
							content: 'C'.repeat(50_000),
							editMode: false,
						},
					},
				],
			})
		);
		expect(projected.filePreviewTabs[0]).toMatchObject({
			id: 'f-clean',
			path: '/p/a.md',
			content: '',
			contentEvicted: true,
		});
		expect(projected.filePreviewTabs[1]).toMatchObject({
			id: 'f-dirty',
			content: 'original',
			editMode: true,
			editContent: 'unsaved draft',
		});
		expect(projected.snoozedTabs[0].tab).toMatchObject({
			id: 'f-snoozed',
			content: '',
			contentEvicted: true,
		});
	});
});

describe('projectDesktopSession', () => {
	it('returns the original session reference when no file preview tabs need projection', () => {
		const session = storedAgent({
			filePreviewTabs: [{ id: 'f-empty', path: '/p/empty.md', content: '', editMode: false }],
		});
		expect(projectDesktopSession(session)).toBe(session);
	});

	it('strips clean file tab contents while keeping dirty, untitled, and protocol-pointer tabs intact', () => {
		const session = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-clean',
					path: '/p/doc.md',
					name: 'doc',
					extension: '.md',
					content: 'hello world'.repeat(10_000),
					editMode: false,
				},
				{
					id: 'f-edit-mode',
					path: '/p/editing.md',
					content: 'editing body',
					editMode: true,
				},
				{
					id: 'f-dirty-draft',
					path: '/p/draft.md',
					content: 'disk body',
					editMode: false,
					editContent: 'draft body',
				},
				{
					id: 'f-untitled',
					path: '',
					content: 'scratch notes',
					editMode: false,
				},
				{
					id: 'f-media',
					path: '/p/photo.png',
					content: 'maestro-media://stream/tok/2f702f70686f746f2e706e67',
					editMode: false,
				},
			],
			snoozedTabs: [
				{
					type: 'group',
					members: [
						{
							type: 'file',
							tab: {
								id: 'f-grouped',
								path: '/p/group.md',
								content: 'grouped body',
								editMode: false,
							},
						},
					],
				},
			],
		});

		const projected = projectDesktopSession(session);
		expect(projected.aiTabs[0].logs).toEqual(session.aiTabs[0].logs);
		expect(projected.filePreviewTabs[0]).toMatchObject({
			id: 'f-clean',
			content: '',
			contentEvicted: true,
		});
		expect(projected.filePreviewTabs[1].content).toBe('editing body');
		expect(projected.filePreviewTabs[1].contentEvicted).toBeUndefined();
		expect(projected.filePreviewTabs[2].content).toBe('disk body');
		expect(projected.filePreviewTabs[2].editContent).toBe('draft body');
		expect(projected.filePreviewTabs[3].content).toBe('scratch notes');
		expect(projected.filePreviewTabs[4].content).toBe(
			'maestro-media://stream/tok/2f702f70686f746f2e706e67'
		);
		expect(projected.snoozedTabs[0].members[0].tab).toMatchObject({
			id: 'f-grouped',
			content: '',
			contentEvicted: true,
		});
	});
});

describe('readDeferredFileTabContent', () => {
	it('reads open and snoozed file tab content and returns null when missing', () => {
		const session = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-open',
					path: '/p/open.md',
					content: 'open content',
					lastModified: 1234,
				},
			],
			snoozedTabs: [
				{
					type: 'file',
					tab: {
						id: 'f-snoozed',
						path: '/p/snoozed.md',
						content: 'snoozed content',
						editContent: 'snoozed draft',
						lastModified: 5678,
					},
				},
				{
					type: 'group',
					members: [
						{
							type: 'file',
							tab: {
								id: 'f-group',
								path: '/p/group.md',
								content: 'group content',
								lastModified: 9999,
							},
						},
					],
				},
			],
		});

		expect(readDeferredFileTabContent(session, 'f-open')).toEqual({
			content: 'open content',
			lastModified: 1234,
			path: '/p/open.md',
		});
		expect(readDeferredFileTabContent(session, 'f-snoozed')).toEqual({
			content: 'snoozed content',
			editContent: 'snoozed draft',
			lastModified: 5678,
			path: '/p/snoozed.md',
		});
		expect(readDeferredFileTabContent(session, 'f-group')).toEqual({
			content: 'group content',
			lastModified: 9999,
			path: '/p/group.md',
		});
		expect(readDeferredFileTabContent(session, 'missing')).toBeNull();
		expect(readDeferredFileTabContent(undefined, 'f-open')).toBeNull();
	});
});

describe('keepHostFileTabContent', () => {
	it('restores host file content for projected/evicted tabs without disturbing explicit clears or path moves', () => {
		const stored = storedAgent({
			filePreviewTabs: [
				{ id: 'f-projected', path: '/p/a.md', content: 'host-a', scrollTop: 0 },
				{ id: 'f-cleared', path: '/p/b.md', content: 'host-b', scrollTop: 0 },
				{ id: 'f-moved', path: '/p/old.md', content: 'host-old', scrollTop: 0 },
				{ id: 'f-sparse', path: '/p/sparse.md', content: 'host-sparse', scrollTop: 0 },
			],
		});
		const incoming: StoredSession = {
			id: stored.id,
			filePreviewTabs: [
				{ id: 'f-projected', path: '/p/a.md', content: '', contentEvicted: true, scrollTop: 42 },
				{ id: 'f-cleared', path: '/p/b.md', content: '', contentEvicted: false, scrollTop: 0 },
				{ id: 'f-moved', path: '/p/new.md', content: '', contentEvicted: true, scrollTop: 0 },
				{ id: 'f-sparse', scrollTop: 99, __sparseRow: true },
			],
		};

		const kept = keepHostFileTabContent(incoming, stored);
		expect(kept.filePreviewTabs[0]).toEqual({
			id: 'f-projected',
			path: '/p/a.md',
			content: 'host-a',
			scrollTop: 42,
		});
		expect(kept.filePreviewTabs[1]).toEqual({
			id: 'f-cleared',
			path: '/p/b.md',
			content: '',
			contentEvicted: false,
			scrollTop: 0,
		});
		expect(kept.filePreviewTabs[2]).toEqual({
			id: 'f-moved',
			path: '/p/new.md',
			content: '',
			contentEvicted: true,
			scrollTop: 0,
		});
		expect(kept.filePreviewTabs[3]).toEqual({
			id: 'f-sparse',
			scrollTop: 99,
			__sparseRow: true,
		});
	});
});

describe('keepHostFileTabBaseline', () => {
	it('prevents delayed client hydration A from overwriting newer peer body B while preserving both-projected and explicit-edit saves', () => {
		const hostInitial = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-1',
					path: '/p/doc.md',
					content: 'content-A',
					lastModified: 1000,
					scrollTop: 0,
				},
			],
		});
		const projected = projectDesktopSession(hostInitial);
		expect(projected.filePreviewTabs[0].projectedContentHash).toEqual(expect.any(String));

		// Peer saves newer content B to host store.
		const hostUpdatedByPeer = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-1',
					path: '/p/doc.md',
					content: 'content-B',
					lastModified: 2000,
					scrollTop: 0,
				},
			],
		});

		// 1. Delayed hydration A from projected baseline must NOT overwrite peer body B (full save).
		const hydratedFullIncoming: StoredSession = {
			...projected,
			filePreviewTabs: [
				{
					...projected.filePreviewTabs[0],
					content: 'content-A',
					contentEvicted: false,
				},
			],
		};
		const mergedFullRace = mergeSessionPersistenceChanges(
			keepHostFileTabContent(hydratedFullIncoming, hostUpdatedByPeer),
			hostUpdatedByPeer,
			keepHostFileTabBaseline(projected, hostUpdatedByPeer, hydratedFullIncoming)
		);
		expect(mergedFullRace.filePreviewTabs[0].content).toBe('content-B');
		expect(mergedFullRace.filePreviewTabs[0].projectedContentHash).toBeUndefined();

		// 2. Sparse delta hydration A also must NOT overwrite peer body B.
		const { projectedContentHash: _droppedHash, ...hydratedTabNoHash } =
			projected.filePreviewTabs[0];
		const hydratedNext: StoredSession = {
			...projected,
			filePreviewTabs: [{ ...hydratedTabNoHash, content: 'content-A', contentEvicted: false }],
		};
		const sparsePair = buildSparseSessionDeltaPair(hydratedNext, projected)!;
		const mergedSparseRace = mergeSessionPersistenceChanges(
			keepHostFileTabContent(sparsePair.update, hostUpdatedByPeer),
			hostUpdatedByPeer,
			keepHostFileTabBaseline(sparsePair.baseline, hostUpdatedByPeer, sparsePair.update)
		);
		expect(mergedSparseRace.filePreviewTabs[0].content).toBe('content-B');
		expect(mergedSparseRace.filePreviewTabs[0].projectedContentHash).toBeUndefined();

		// 3. Peer explicitly clearing the file to '' is also protected against delayed hydration A.
		const hostClearedByPeer = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-1',
					path: '/p/doc.md',
					content: '',
					contentEvicted: false,
					lastModified: 2500,
					scrollTop: 0,
				},
			],
		});
		const mergedClearRace = mergeSessionPersistenceChanges(
			keepHostFileTabContent(hydratedFullIncoming, hostClearedByPeer),
			hostClearedByPeer,
			keepHostFileTabBaseline(projected, hostClearedByPeer, hydratedFullIncoming)
		);
		expect(mergedClearRace.filePreviewTabs[0].content).toBe('');
		expect(mergedClearRace.filePreviewTabs[0].contentEvicted).toBe(false);

		// 4. Both-projected save still preserves host B and merges non-content edits (scrollTop).
		const stillProjectedIncoming: StoredSession = {
			...projected,
			filePreviewTabs: [{ ...projected.filePreviewTabs[0], scrollTop: 77 }],
		};
		const mergedBothProjected = mergeSessionPersistenceChanges(
			keepHostFileTabContent(stillProjectedIncoming, hostUpdatedByPeer),
			hostUpdatedByPeer,
			keepHostFileTabBaseline(projected, hostUpdatedByPeer, stillProjectedIncoming)
		);
		expect(mergedBothProjected.filePreviewTabs[0].content).toBe('content-B');
		expect(mergedBothProjected.filePreviewTabs[0].scrollTop).toBe(77);
		expect(mergedBothProjected.filePreviewTabs[0].projectedContentHash).toBeUndefined();

		// 5. Explicit edit against an unchanged host (matching projection hash) saves cleanly.
		const explicitEditIncoming: StoredSession = {
			...projected,
			filePreviewTabs: [
				{
					...projected.filePreviewTabs[0],
					content: 'explicit-edit-by-user',
					contentEvicted: false,
				},
			],
		};
		const mergedExplicitEdit = mergeSessionPersistenceChanges(
			keepHostFileTabContent(explicitEditIncoming, hostInitial),
			hostInitial,
			keepHostFileTabBaseline(projected, hostInitial, explicitEditIncoming)
		);
		expect(mergedExplicitEdit.filePreviewTabs[0].content).toBe('explicit-edit-by-user');
		expect(mergedExplicitEdit.filePreviewTabs[0].projectedContentHash).toBeUndefined();

		// 6. Broadcast projection omits projectedContentHash so browsers never adopt a hash
		// for newer host content they did not actually load.
		const broadcast = projectWebSessionForBroadcast(hostUpdatedByPeer);
		expect(broadcast.filePreviewTabs[0].content).toBe('');
		expect(broadcast.filePreviewTabs[0].contentEvicted).toBe(true);
		expect(broadcast.filePreviewTabs[0].projectedContentHash).toBeUndefined();
	});

	it('includes projectedContentHash for newly broadcast file tabs while omitting it on already-existing tabs', () => {
		const prevHost = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-existing',
					path: '/p/existing.md',
					content: 'existing-v1',
					lastModified: 1000,
				},
			],
			snoozedTabs: [
				{
					type: 'file',
					tab: {
						id: 'f-was-snoozed',
						path: '/p/snoozed.md',
						content: 'snoozed-v1',
						lastModified: 1000,
					},
				},
			],
		});
		const nextHost = storedAgent({
			filePreviewTabs: [
				{
					id: 'f-existing',
					path: '/p/existing.md',
					content: 'existing-v2',
					lastModified: 2000,
				},
				{
					id: 'f-was-snoozed',
					path: '/p/snoozed.md',
					content: 'snoozed-v2',
					lastModified: 2000,
				},
				{
					id: 'f-new',
					path: '/p/new.md',
					content: 'body-A',
					lastModified: 2000,
				},
			],
			snoozedTabs: [
				{
					type: 'file',
					tab: {
						id: 'f-new-snoozed',
						path: '/p/new-snoozed.md',
						content: 'snoozed-A',
						lastModified: 2000,
					},
				},
			],
		});

		const broadcast = projectWebSessionForBroadcast(nextHost, prevHost);
		expect(broadcast.filePreviewTabs[0]).toMatchObject({
			id: 'f-existing',
			content: '',
			contentEvicted: true,
		});
		expect(broadcast.filePreviewTabs[0].projectedContentHash).toBeUndefined();
		expect(broadcast.filePreviewTabs[1].projectedContentHash).toBeUndefined();
		expect(broadcast.filePreviewTabs[2]).toMatchObject({
			id: 'f-new',
			content: '',
			contentEvicted: true,
			projectedContentHash: expect.any(String),
		});
		expect(broadcast.snoozedTabs[0].tab).toMatchObject({
			id: 'f-new-snoozed',
			content: '',
			contentEvicted: true,
			projectedContentHash: expect.any(String),
		});

		// Browser opens newly broadcast f-new after disk changed from A to B and saves B against unchanged host A.
		const browserHydratedB: StoredSession = {
			...broadcast,
			filePreviewTabs: [
				broadcast.filePreviewTabs[0],
				broadcast.filePreviewTabs[1],
				{
					...broadcast.filePreviewTabs[2],
					content: 'body-B',
					contentEvicted: false,
				},
			],
		};
		const merged = mergeSessionPersistenceChanges(
			keepHostFileTabContent(browserHydratedB, nextHost),
			nextHost,
			keepHostFileTabBaseline(broadcast, nextHost, browserHydratedB)
		);
		expect(merged.filePreviewTabs[2].content).toBe('body-B');
		expect(merged.filePreviewTabs[2].projectedContentHash).toBeUndefined();
		expect(merged.filePreviewTabs[0].content).toBe('existing-v2');
	});
});

describe('readDeferredContent', () => {
	it('returns a snoozed tab transcript and the command content', () => {
		expect(readDeferredContent(storedAgent(), 'agent-1', 'tab-s', true)).toEqual({
			logs: [{ id: 's1', timestamp: 3 }],
			shellLogs: [{ id: 'sh1' }],
			agentCommands: [{ command: '/ship' }],
			aiCommandHistory: ['one'],
		});
	});

	it('throws for a missing agent or tab rather than answering empty', () => {
		expect(() => readDeferredContent(undefined, 'gone', null, true)).toThrow(/no longer exists/);
		expect(() => readDeferredContent(storedAgent(), 'agent-1', 'gone', false)).toThrow(
			/no longer exists/
		);
	});
});

describe('mergeDeferredSessionContent', () => {
	it('keeps document history beyond the ordinary log cap when a browser saves', () => {
		const logs = Array.from({ length: 200 }, (_, i) => ({ id: `message-${i}`, timestamp: i }));
		const stored = storedAgent({
			aiTabs: [
				{ id: 'document-chat', documentOrigin: { path: '/docs/plan.md' }, hidden: true, logs },
			],
		});
		const incoming = projectWebSession(stored);
		incoming.aiTabs[0].logs = [{ id: 'new-message', timestamp: 201 }];
		const merged = mergeDeferredSessionContent(incoming, stored);
		expect(merged.aiTabs[0].logs).toEqual([...logs, { id: 'new-message', timestamp: 201 }]);
		expect(merged.aiTabs[0].documentOrigin).toEqual({ path: '/docs/plan.md' });
	});

	it('passes an unmarked record through untouched', () => {
		const incoming = storedAgent();
		expect(mergeDeferredSessionContent(incoming, undefined)).toBe(incoming);
	});

	it('restores unloaded transcripts and folds in entries the browser appended', () => {
		const stored = storedAgent();
		const incoming = {
			...projectWebSession(stored),
			name: 'Renamed',
			aiTabs: [
				{ id: 'tab-a', logs: [{ id: 'a2', timestamp: 9 }] },
				{ id: 'tab-b', logs: [] },
			],
		};
		const merged = mergeDeferredSessionContent(incoming, stored);
		expect(merged.name).toBe('Renamed');
		expect(merged.aiTabs[0].logs.map((l: { id: string }) => l.id)).toEqual(['a1', 'a2']);
		expect(merged.aiTabs[1].logs.map((l: { id: string }) => l.id)).toEqual(['b1']);
		expect(merged.snoozedTabs[0].tab.logs.map((l: { id: string }) => l.id)).toEqual(['s1']);
		expect(merged.aiLogs).toEqual([{ id: 'legacy-1' }]);
		expect(merged.shellLogs).toEqual([{ id: 'sh1' }]);
		expect(merged.agentCommands).toEqual([{ command: '/ship' }]);
		expect(merged.aiCommandHistory).toEqual(['one']);
		expect(merged.deferredContent).toBeUndefined();
	});

	it('merges a deferred transcript in time order and caps activity before prompts (#2266)', () => {
		const prompt = { id: 'u1', timestamp: 1, source: 'user' };
		const reply = { id: 'r1', timestamp: 2, source: 'stdout' };
		const activity = Array.from({ length: 100 }, (_, i) => ({
			id: `t${i}`,
			timestamp: 10 + i,
			source: 'tool',
		}));
		const stored = storedAgent({ aiTabs: [{ id: 'tab-a', logs: [reply, ...activity] }] });
		// A client that slept still holds the older prompt; it must land first.
		const incoming = {
			...projectWebSession(stored),
			aiTabs: [{ id: 'tab-a', logs: [prompt] }],
		};
		const logs = mergeDeferredSessionContent(incoming, stored).aiTabs[0].logs;
		expect(logs).toHaveLength(100);
		expect(logs.slice(0, 3).map((l: { id: string }) => l.id)).toEqual(['u1', 'r1', 't2']);
	});

	it('drops a deferred tab another client closed instead of resurrecting it', () => {
		const stored = storedAgent({
			aiTabs: [{ id: 'tab-a', logs: [{ id: 'a1' }] }],
			unifiedTabOrder: [{ type: 'ai', id: 'tab-a' }],
			activeTabId: 'tab-a',
		});
		const incoming = { ...projectWebSession(storedAgent()), activeTabId: 'tab-b' };
		const merged = mergeDeferredSessionContent(incoming, stored);
		expect(merged.aiTabs.map((t: { id: string }) => t.id)).toEqual(['tab-a']);
		expect(merged.unifiedTabOrder).toEqual([{ type: 'ai', id: 'tab-a' }]);
		expect(merged.activeTabId).toBe('tab-a');
	});

	it('refuses a marked record with no stored counterpart', () => {
		expect(() => mergeDeferredSessionContent(projectWebSession(storedAgent()), undefined)).toThrow(
			/invalid deferred content/
		);
	});
});

describe('command discovery scope', () => {
	it('does not merge deferred commands from another provider or account', () => {
		const stored = storedAgent({
			agentCommandsScope: 'claude-account',
			agentCommands: [{ command: '/claude-only' }],
		});
		const incoming = {
			...stored,
			agentCommandsScope: 'codex-account',
			agentCommands: [{ command: '/codex-only' }],
			deferredContent: { commands: true, tabIds: [] },
		};
		expect(mergeDeferredSessionContent(incoming, stored).agentCommands).toEqual([
			{ command: '/codex-only' },
		]);
	});
});

// The rules a browser's `!command` cards follow, at the function itself. The
// save handlers run a three-way merge after it, which hides a wrong answer here
// whenever the browser sent a baseline; these do not go through that merge.
describe('keepHostTabLogs', () => {
	const row = (id: string, timestamp: number) => ({ id, timestamp, source: 'stdout', text: id });
	const card = (status: string, id = 'card') => ({
		...row(id, 200),
		shellCommand: { command: 'make', status },
	});
	const withLogs = (logs: unknown[]) =>
		({ id: 'a', aiTabs: [{ id: 't1', logs }] }) as StoredSession;
	const keep = (host: unknown[], seen: unknown[], sent: unknown[]) =>
		(keepHostTabLogs(withLogs(sent), withLogs(host), withLogs(seen)) as any).aiTabs[0].logs;

	it('keeps a card that is new to both sides', () => {
		expect(keep([row('h1', 100)], [row('h1', 100)], [row('h1', 100), card('done')])).toEqual([
			row('h1', 100),
			card('done'),
		]);
	});

	it.each(['running', 'done'])(
		'leaves out a card this browser saved and the host has since removed (copy now %s)',
		(status) => {
			expect(
				keep([row('h1', 100)], [row('h1', 100), card('running')], [row('h1', 100), card(status)])
			).toEqual([row('h1', 100)]);
		}
	);

	// The card was the tab's only row, so no host row is left to date it by.
	it('leaves out a removed card when the host holds no row at all', () => {
		expect(keep([], [card('running')], [card('running')])).toEqual([]);
	});

	it('allows initial transcript hydration for a bound external session with empty host logs', () => {
		const hydrated = [row('ext-1', 100), row('ext-2', 200)];
		const incoming = {
			id: 'a',
			aiTabs: [{ id: 't1', agentSessionId: 'agy-123', logs: hydrated }],
		} as StoredSession;
		const stored = {
			id: 'a',
			aiTabs: [{ id: 't1', agentSessionId: 'agy-123', logs: [] }],
		} as StoredSession;
		const baseline = {
			id: 'a',
			aiTabs: [{ id: 't1', agentSessionId: 'agy-123', logs: [] }],
		} as StoredSession;
		expect((keepHostTabLogs(incoming, stored, baseline) as any).aiTabs[0].logs).toEqual(hydrated);
	});

	it('keeps the host copy of a card this browser did not change', () => {
		expect(
			keep(
				[row('h1', 100), card('done')],
				[row('h1', 100), card('running')],
				[row('h1', 100), card('running')]
			)
		).toEqual([row('h1', 100), card('done')]);
	});

	it('takes the change this browser made to a card the host has too', () => {
		expect(
			keep(
				[row('h1', 100), card('running')],
				[row('h1', 100), card('running')],
				[row('h1', 100), card('done')]
			)
		).toEqual([row('h1', 100), card('done')]);
	});

	it('leaves out a card older than every row the host holds', () => {
		const old = { ...card('done', 'old'), timestamp: 40 };
		expect(keep([row('h1', 100)], [row('h1', 100)], [old, row('h1', 100)])).toEqual([
			row('h1', 100),
		]);
	});

	it('keeps host rows this browser never saw, and drops rows only the browser has', () => {
		expect(
			keep([row('h1', 100), row('h2', 300)], [row('h1', 100)], [row('stale', 50), row('h1', 100)])
		).toEqual([row('h1', 100), row('h2', 300)]);
	});

	it('lets a browser remove a row it had loaded', () => {
		expect(
			keep([row('h1', 100), row('h2', 300)], [row('h1', 100), row('h2', 300)], [row('h2', 300)])
		).toEqual([row('h2', 300)]);
	});

	it('passes through sparse snoozed AI entries omitting tab without crashing or synthesizing tab', () => {
		const stored = storedAgent({
			aiTabs: [{ id: 'tab-a', logs: [row('a1', 100)] }],
			snoozedTabs: [
				{
					id: 'snz-1',
					type: 'ai',
					wakeAt: 1000,
					tab: { id: 'tab-s', logs: [row('s1', 50)] },
				},
			],
		});
		const incoming: StoredSession = {
			id: stored.id,
			aiTabs: [
				{
					id: 'tab-a',
					logs: [row('a1', 100), card('done')],
					__sparseRow: true,
				},
			],
			snoozedTabs: [
				{
					id: 'snz-1',
					type: 'ai',
					wakeAt: 2000,
					__sparseRow: true,
				},
			],
		};
		const baseline: StoredSession = {
			id: stored.id,
			aiTabs: [{ id: 'tab-a', logs: [row('a1', 100)], __sparseRow: true }],
			snoozedTabs: [{ id: 'snz-1', type: 'ai', wakeAt: 1000, __sparseRow: true }],
		};

		const kept = keepHostTabLogs(incoming, stored, baseline);
		expect(kept.snoozedTabs).toEqual([
			{
				id: 'snz-1',
				type: 'ai',
				wakeAt: 2000,
				__sparseRow: true,
			},
		]);
		expect('tab' in kept.snoozedTabs[0]).toBe(false);
		expect(kept.aiTabs[0].logs).toEqual([row('a1', 100), card('done')]);
	});

	it('falls back to stored agentSessionId for sparse tab deltas importing initial transcripts while honoring explicit null', () => {
		const stored = storedAgent({
			aiTabs: [{ id: 'tab-a', agentSessionId: 'cli-bound-1', logs: [] }],
		});
		const imported = [row('imp-1', 100), row('imp-2', 200)];

		// Sparse delta omits agentSessionId -> falls back to stored tab's agentSessionId.
		const sparseOmitted: StoredSession = {
			id: stored.id,
			aiTabs: [{ id: 'tab-a', logs: imported, __sparseRow: true }],
		};
		const sparseBaseline: StoredSession = {
			id: stored.id,
			aiTabs: [{ id: 'tab-a', logs: [], __sparseRow: true }],
		};
		expect(keepHostTabLogs(sparseOmitted, stored, sparseBaseline).aiTabs[0].logs).toEqual(imported);

		// Sparse delta explicitly sends agentSessionId: null -> honored (no fallback to stored binding).
		const sparseExplicitNull: StoredSession = {
			id: stored.id,
			aiTabs: [{ id: 'tab-a', agentSessionId: null, logs: imported, __sparseRow: true }],
		};
		expect(keepHostTabLogs(sparseExplicitNull, stored, sparseBaseline).aiTabs[0].logs).toEqual([]);
	});
});

describe('parked transcripts', () => {
	const parkedTranscript = { v: 1, file: 'agent-1/tab-b.0.json' };
	const agent = () =>
		storedAgent({
			aiTabs: [
				{ id: 'tab-a', logs: [{ id: 'a1', timestamp: 1 }] },
				{ id: 'tab-b', logs: [], parkedTranscript },
			],
		});

	it('are not shown to a client, and survive a save by one', () => {
		const projected = projectWebSession(agent());
		expect(projected.aiTabs[1]).not.toHaveProperty('parkedTranscript');
		const merged = mergeDeferredSessionContent({ ...projected, name: 'Renamed' }, agent());
		expect(merged).toMatchObject({ name: 'Renamed' });
		expect(merged.aiTabs[1].parkedTranscript).toEqual(parkedTranscript);
	});

	it('are read from their file, never answered as an empty conversation', async () => {
		expect(() => readDeferredContent(agent(), 'agent-1', 'tab-b', false)).toThrow(
			/could not be read/
		);
		const whole = await withStoredTabTranscript(agent(), 'tab-b', async (tab) => ({
			id: tab.id,
			logs: [{ id: 'b1', timestamp: 2 }],
		}));
		expect(readDeferredContent(whole, 'agent-1', 'tab-b', false).logs).toEqual([
			{ id: 'b1', timestamp: 2 },
		]);
	});
});
