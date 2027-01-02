/**
 * Tests for useTranscriptBackfill - scroll-to-top history loading (issue #1407).
 *
 * An AI tab only holds the newest slice of its conversation, so the behaviours
 * that matter are: a page of older history actually lands at the head of the
 * tab, successive pages widen the read window rather than re-reading the same
 * one, the caller is told how many entries were prepended (so the render window
 * can absorb them), and the hook stops once the transcript is exhausted.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useTranscriptBackfill } from '../../../../renderer/hooks/agent/useTranscriptBackfill';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { AITab, Session } from '../../../../renderer/types';

const read = vi.fn();
const readHandoffRows = vi.fn();

/** A provider transcript message as agentSessions.read returns it. */
function message(n: number) {
	return {
		type: n % 2 === 0 ? 'user' : 'assistant',
		content: `message ${n}`,
		timestamp: new Date(1_700_000_000_000 + n * 1000).toISOString(),
		uuid: `uuid-${n}`,
	};
}

/** The newest `count` of a `total`-message transcript, as storage would page it. */
function page(total: number, count: number) {
	const start = Math.max(0, total - count);
	return {
		messages: Array.from({ length: total - start }, (_, i) => message(start + i)),
		total,
		hasMore: start > 0,
	};
}

const makeTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		agentSessionId: 'agent-session-1',
		createdAt: 0,
		...overrides,
	});

function seedStore(tab: AITab): Session {
	const session = createMockSession({
		id: 'sess-1',
		toolType: 'claude-code',
		projectRoot: '/repo',
		activeTabId: tab.id,
		aiTabs: [tab],
	} as Partial<Session>);
	useSessionStore.setState({ sessions: [session] } as never);
	return session;
}

/** Logs on the seeded tab, read back out of the store. */
function storedLogs(): string[] {
	const tab = useSessionStore.getState().sessions[0]?.aiTabs?.[0];
	return (tab?.logs ?? []).map((l) => l.text);
}

beforeEach(() => {
	vi.clearAllMocks();
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		initialLoadComplete: false,
		removedWorktreePaths: new Set(),
	} as never);
	(window as any).maestro = {
		...((window as any).maestro || {}),
		agentSessions: { read, readHandoffRows },
	};
	readHandoffRows.mockResolvedValue([]);
});

describe('useTranscriptBackfill', () => {
	it('reads the pending native owner and tags imported entries', async () => {
		const tab = makeTab({
			tabProvider: 'codex',
			agentSessionId: 'older-codex',
			pendingTranslation: 'opencode',
			providerSessions: { opencode: { agentSessionId: 'latest-opencode' } },
		});
		const session = seedStore(tab);
		read.mockResolvedValue(page(2, 2));
		const { result } = renderHook(() => useTranscriptBackfill(session, tab));
		await act(async () => {
			result.current.loadEarlier();
		});
		await waitFor(() => expect(result.current.reachedStart).toBe(true));
		expect(read).toHaveBeenCalledWith(
			'opencode',
			'/repo',
			'latest-opencode',
			expect.any(Object),
			undefined
		);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(
			expect.arrayContaining([expect.objectContaining({ turnProvider: 'opencode' })])
		);
	});

	it('drops a read after the provider changes with the same native ID before rerender', async () => {
		const tab = makeTab({ tabProvider: 'codex' });
		const session = seedStore(tab);
		let finish!: (value: ReturnType<typeof page>) => void;
		read.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			})
		);
		const { result, rerender } = renderHook(
			({ session, tab }) => useTranscriptBackfill(session, tab),
			{ initialProps: { session, tab } }
		);
		act(() => result.current.loadEarlier());
		const switched = { ...tab, tabProvider: 'opencode' as const };
		useSessionStore.setState({ sessions: [{ ...session, aiTabs: [switched] }] });
		await act(async () => {
			finish(page(2, 2));
		});
		expect(storedLogs()).toEqual([]);
		rerender({ session: { ...session, aiTabs: [switched] }, tab: switched });
		expect(result.current.isLoading).toBe(false);
		read.mockResolvedValue(page(2, 2));
		await act(async () => {
			result.current.loadEarlier();
		});
		expect(read).toHaveBeenLastCalledWith(
			'opencode',
			'/repo',
			tab.agentSessionId,
			expect.objectContaining({ limit: 750 }),
			undefined
		);
	});

	it('prepends older history above what the tab already shows', async () => {
		// Tab holds the newest 2 of a 10-message transcript.
		const visible = [message(8), message(9)].map((m) => ({
			id: m.uuid,
			timestamp: new Date(m.timestamp).getTime(),
			source: 'user' as const,
			text: m.content,
		}));
		const session = seedStore(makeTab({ logs: visible }));
		read.mockResolvedValue(page(10, 10));

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		// All 8 older messages land at the head; the 2 already on screen are not duplicated.
		expect(storedLogs()).toEqual([
			...Array.from({ length: 8 }, (_, i) => `message ${i}`),
			'message 8',
			'message 9',
		]);
	});

	it('brings the hand-off rows of the page it prepends, and repeats none on screen', async () => {
		const pill = (id: string, n: number) => ({
			id,
			timestamp: 1_700_000_000_000 + n * 1000,
			source: 'system' as const,
			text: id,
			delegation: { kind: 'dispatch' },
		});
		const visible = [
			{
				id: 'uuid-2',
				timestamp: pill('', 2).timestamp,
				source: 'user' as const,
				text: 'message 2',
			},
			pill('pill on screen', 2.5),
		];
		const session = seedStore(makeTab({ logs: visible as AITab['logs'] }));
		read.mockResolvedValue(page(3, 3));
		readHandoffRows.mockResolvedValue([pill('older pill', 0.5), pill('pill on screen', 2.5)]);

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);
		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		expect(storedLogs()).toEqual([
			'message 0',
			'older pill',
			'message 1',
			'message 2',
			'pill on screen',
		]);
	});

	it('reports the prepended count so the render window can absorb it', async () => {
		const session = seedStore(makeTab({ logs: [] }));
		read.mockResolvedValue(page(4, 4));
		const onPrepend = vi.fn();

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0], {
				onPrepend,
			})
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		expect(onPrepend).toHaveBeenCalledWith(4);
	});

	it('reads from the configured SSH remote before the agent has spawned', async () => {
		// Runtime `sshRemoteId` is empty after a restart; the saved config names the host.
		const tab = makeTab({ logs: [] });
		const session = createMockSession({
			id: 'sess-1',
			toolType: 'claude-code',
			projectRoot: '/repo',
			activeTabId: tab.id,
			aiTabs: [tab],
			sshRemoteId: undefined,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'studio', workingDirOverride: '/remote' },
		} as Partial<Session>);
		useSessionStore.setState({ sessions: [session] } as never);
		read.mockResolvedValue(page(2, 2));

		const { result } = renderHook(() => useTranscriptBackfill(session, tab));

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		expect(read.mock.calls[0][1]).toBe('/remote');
		expect(read.mock.calls[0][4]).toBe('studio');
	});

	it('widens the read window on each successive page', async () => {
		const session = seedStore(makeTab({ logs: [] }));
		read.mockResolvedValue(page(2000, 750));

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));
		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		// The first window is seeded from TRANSCRIPT_RESUME_READ_LIMIT (500), not
		// from the tab's entry count, so it clears the depth the resume path
		// already put on screen. Each further page adds one TRANSCRIPT_BACKFILL_PAGE.
		expect(read.mock.calls[0][3]).toEqual({ offset: 0, limit: 750, omitToolUse: true });
		expect(read.mock.calls[1][3]).toEqual({ offset: 0, limit: 1000, omitToolUse: true });
	});

	it('stops once the window covers the whole transcript', async () => {
		const session = seedStore(makeTab({ logs: [] }));
		read.mockResolvedValue(page(3, 3)); // hasMore: false

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.reachedStart).toBe(true));

		act(() => result.current.loadEarlier());
		expect(read).toHaveBeenCalledTimes(1);
	});

	it('does nothing for a tab with no agent session on disk', () => {
		const session = seedStore(makeTab({ agentSessionId: null }));

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		expect(read).not.toHaveBeenCalled();
	});

	it('surfaces a retryable error when the read fails', async () => {
		const session = seedStore(makeTab({ logs: [] }));
		read.mockRejectedValue(new Error('ENOENT'));

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.error).toBe('Could not load earlier messages'));

		// A failed read must not latch the hook shut - the user can retry.
		expect(result.current.reachedStart).toBe(false);
		read.mockResolvedValue(page(2, 2));
		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.error).toBeNull());
		expect(storedLogs()).toEqual(['message 0', 'message 1']);
	});

	// A tool-heavy conversation shows far fewer entries than the provider
	// messages they were built from, so a window sized from the entry count can
	// land entirely inside what is already on screen. That read prepends nothing
	// while hasMore stays true, and the user is parked at scrollTop 0 with no way
	// to fire another scroll event - so one loadEarlier() has to keep widening
	// until it actually makes progress.
	it('keeps widening within one load until a page falls above the visible transcript', async () => {
		// 1200 messages on disk; the tab already shows the newest 1000 of them,
		// but as only 40 entries. Windows of 750 and 1000 are both inside that.
		const TOTAL = 1200;
		const VISIBLE_COVERS = 1000;
		const visible = Array.from({ length: 40 }, (_, i) => {
			const n = TOTAL - VISIBLE_COVERS + i * 25;
			const m = message(n);
			return {
				id: m.uuid,
				timestamp: new Date(m.timestamp).getTime(),
				source: 'user' as const,
				text: m.content,
			};
		});
		const session = seedStore(makeTab({ logs: visible }));
		read.mockImplementation((_a: string, _b: string, _c: string, opts: { limit: number }) =>
			Promise.resolve(page(TOTAL, opts.limit))
		);

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		// Two reads landed inside the visible range and prepended nothing; the
		// third (limit 1250) reaches past it. One user gesture, real progress.
		expect(read.mock.calls.map((c: unknown[]) => (c[3] as { limit: number }).limit)).toEqual([
			750, 1000, 1250,
		]);
		expect(storedLogs()[0]).toBe('message 0');
	});

	it('gives up widening after a bounded number of steps rather than looping forever', async () => {
		// Every read comes back entirely inside the visible transcript.
		const visible = [{ id: 'uuid-0', timestamp: 0, source: 'user' as const, text: 'message 0' }];
		const session = seedStore(makeTab({ logs: visible }));
		read.mockResolvedValue({ messages: [message(0)], total: 99999, hasMore: true });

		const { result } = renderHook(() =>
			useTranscriptBackfill(session, useSessionStore.getState().sessions[0].aiTabs![0])
		);

		act(() => result.current.loadEarlier());
		await waitFor(() => expect(result.current.isLoading).toBe(false));

		expect(read).toHaveBeenCalledTimes(8);
		// Not latched shut: the next scroll picks up where this left off.
		expect(result.current.reachedStart).toBe(false);
		expect(result.current.error).toBeNull();
	});

	// A read that outlives its tab must not write into whatever tab replaced it,
	// or the new tab's render window gets shifted by the old tab's prepend count
	// and its "beginning of conversation" state is decided by the wrong file.
	it('discards a read that resolves after the tab changed', async () => {
		const session = seedStore(makeTab({ logs: [] }));
		let release!: (v: unknown) => void;
		read.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			})
		);
		const onPrepend = vi.fn();

		const { result, rerender } = renderHook(
			({ tab }: { tab: AITab }) => useTranscriptBackfill(session, tab, { onPrepend }),
			{ initialProps: { tab: useSessionStore.getState().sessions[0].aiTabs![0] } }
		);

		act(() => result.current.loadEarlier());

		// User switches to a different tab while the read is still outstanding.
		rerender({ tab: makeTab({ id: 'tab-2', agentSessionId: 'agent-session-2' }) });

		// The old tab's read now lands, claiming the whole transcript.
		await act(async () => {
			release(page(3, 3));
			await Promise.resolve();
		});

		expect(onPrepend).not.toHaveBeenCalled();
		expect(storedLogs()).toEqual([]);
		// hasMore was false on that stale page, but it belonged to the old tab.
		expect(result.current.reachedStart).toBe(false);
	});
});
