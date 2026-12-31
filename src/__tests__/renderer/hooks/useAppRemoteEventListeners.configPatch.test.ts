/**
 * @file useAppRemoteEventListeners.configPatch.test.ts
 * @description Covers the `maestro:remoteUpdateSessionConfig` branch, which
 * applies `maestro-cli update-agent` patches to a session. Scoped to the
 * context-window provenance rules from finding AD1: the allowlist has to carry
 * `contextWindowSource`, and clearing the window has to clear its provenance.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useDebouncedPersistence } from '../../../renderer/hooks/utils/useDebouncedPersistence';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { closeTab, createTab } from '../../../renderer/utils/tabHelpers';
import type { Session } from '../../../renderer/types';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import {
	dispatchRemoteEvent,
	mountRemoteEventListeners,
} from './remote/remoteEventListenersHarness';

const RESPONSE_CHANNEL = 'remote:updateSessionConfig:response:test';

const makeSession = (overrides: Partial<Session> = {}): Session =>
	createMockSession({
		name: 'Agent',
		projectRoot: '/project',
		cwd: '/project',
		activeTabId: null as unknown as string,
		...overrides,
	});

/** Dispatch a config patch and return what was written onto the session. */
async function applyPatch(
	session: Session,
	configPatch: Record<string, unknown>
): Promise<Partial<Session>> {
	useSessionStore.setState({ sessions: [session] });
	mountRemoteEventListeners([session], { startBatchRun: vi.fn().mockResolvedValue(undefined) });

	await act(async () => {
		dispatchRemoteEvent('maestro:remoteUpdateSessionConfig', {
			sessionId: session.id,
			configPatch,
			responseChannel: RESPONSE_CHANNEL,
		});
		// Let the handler's awaited persist call settle.
		await Promise.resolve();
	});

	const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id);
	expect(updated).toBeDefined();
	return updated!;
}

beforeEach(() => {
	vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(undefined as never);
	// Not part of the shared preload mock in setup.ts, so stub it here rather
	// than widening the global surface for one branch.
	(
		window.maestro.process as unknown as Record<string, unknown>
	).sendRemoteUpdateSessionConfigResponse = vi.fn();
});

afterEach(() => {
	registerSessionPersistenceFlush(null);
	cleanup();
	useSessionStore.setState({ sessions: [] });
});

describe('remoteUpdateSessionConfig - a tab of a desktop host', () => {
	it("writes a Federation client's pins on the tab, an empty list too", async () => {
		const pin = {
			id: 'p1',
			logId: 'l1',
			source: 'stdout',
			timestamp: 10,
			title: 'Plan',
			excerpt: 'Plan',
			pinnedAt: 20,
		};
		const session = makeSession({ aiTabs: [createMockAITab({ id: 't1' })], activeTabId: 't1' });
		const pinned = await applyPatch(session, { tabId: 't1', pinnedMessages: [pin] });
		expect(pinned.aiTabs?.[0].pinnedMessages).toEqual([pin]);
		cleanup();
		const cleared = await applyPatch(pinned as Session, { tabId: 't1', pinnedMessages: [] });
		expect(cleared.aiTabs?.[0].pinnedMessages).toEqual([]);
	});
});

describe('remoteUpdateSessionConfig - a tab opened, patched and closed inside the debounce', () => {
	it('leaves no copy of the closed tab on disk', async () => {
		const session = makeSession({
			aiTabs: [createMockAITab({ id: 't1' })],
			activeTabId: 't1',
			unifiedTabOrder: [{ type: 'ai', id: 't1' }],
		});
		// The disk, written as `sessions:setMany` writes it: a three-way merge per agent.
		let disk = structuredClone(session) as unknown as Record<string, unknown>;
		vi.mocked(window.maestro.sessions.setMany).mockImplementation((async (
			updates: Record<string, unknown>[],
			_removeIds: string[],
			baselines: Record<string, unknown>[] = []
		) => {
			for (const update of structuredClone(updates))
				disk = mergeSessionPersistenceChanges(update, disk, structuredClone(baselines[0]));
			return true;
		}) as never);
		const diskTabIds = () => (disk.aiTabs as Array<{ id: string }>).map((tab) => tab.id);

		useSessionStore.setState({ sessions: [session], sessionsReadOk: true });
		const { result } = renderHook(() => useDebouncedPersistence({ current: true }));
		registerSessionPersistenceFlush((sessions) => result.current.flushNow(sessions));
		await act(async () => void (await result.current.flushNow([session])));

		// A Federation client opens a tab here and sends the tab's defaults right after.
		const opened = createTab(session, { id: 't2', activate: false })!.session;
		await applyPatch(opened, { tabId: 't2', saveToHistory: true });
		await vi.waitFor(() => expect(diskTabIds()).toEqual(['t1', 't2']));

		const live = useSessionStore.getState().sessions[0];
		const closed = closeTab(live, 't2')!.session;
		await act(async () => {
			useSessionStore.setState({ sessions: [closed] });
			await result.current.flushNow([closed]);
		});

		expect(diskTabIds()).toEqual(['t1']);
		expect(disk.unifiedTabOrder).toEqual([{ type: 'ai', id: 't1' }]);
	});
});

describe('remoteUpdateSessionConfig - context window provenance (finding AD1)', () => {
	it('writes contextWindowSource through the editable-key allowlist', async () => {
		// Without the allowlist entry the CLI writes the number but not its
		// provenance, so the deliberate edit stays outranked by the provider's
		// report and silently does not apply.
		const updated = await applyPatch(makeSession(), {
			customContextWindow: 120000,
			contextWindowSource: 'user-edited',
		});

		expect(updated.customContextWindow).toBe(120000);
		expect(updated.contextWindowSource).toBe('user-edited');
	});

	it('clears provenance when a patch clears the window, even alone', async () => {
		// Review of PR #1362. A patch carrying only `customContextWindow: null`
		// left a stale 'user-edited' behind, so the next window set without
		// provenance inherited precedence nobody asked for.
		const updated = await applyPatch(
			makeSession({ customContextWindow: 120000, contextWindowSource: 'user-edited' }),
			{ customContextWindow: null }
		);

		expect(updated.customContextWindow).toBeUndefined();
		expect(updated.contextWindowSource).toBeUndefined();
	});

	it('leaves provenance alone when the patch does not touch the window', async () => {
		const updated = await applyPatch(
			makeSession({ customContextWindow: 120000, contextWindowSource: 'user-edited' }),
			{ customModel: 'opus' }
		);

		expect(updated.customModel).toBe('opus');
		expect(updated.contextWindowSource).toBe('user-edited');
	});
});

describe('remoteUpdateSessionConfig - run settings from a conductor', () => {
	it('stores them, and refuses the whole patch for a value it could not run with', async () => {
		const additionalDirectories = [{ path: '/data', read: true, write: false }];
		const updated = await applyPatch(makeSession(), {
			additionalDirectories,
			retryOnTokenExhaustion: false,
		});
		expect(updated).toMatchObject({ additionalDirectories, retryOnTokenExhaustion: false });

		cleanup();
		const refused = await applyPatch(makeSession({ toolType: 'claude-code' }), {
			customModel: 'opus',
			cyberAccessProgram: 'daybreak_blue',
		});
		expect(refused.customModel).toBeUndefined();
		expect(refused.cyberAccessProgram).toBeUndefined();
	});
});

describe('remoteUpdateSessionConfig - a Move Back restore (#2195)', () => {
	const moved = () =>
		makeSession({
			liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
		} as unknown as Partial<Session>);

	beforeEach(() => vi.mocked(window.maestro.sessions.setMany).mockClear());

	async function dispatchRestore(session: Session, configPatch: Record<string, unknown>) {
		useSessionStore.setState({ sessions: [session] });
		const updateSpy = vi.spyOn(useSessionStore.getState(), 'updateSession');
		updateSpy.mockClear();
		mountRemoteEventListeners([session], {
			startBatchRun: vi.fn().mockResolvedValue(undefined),
		});
		await act(async () => {
			dispatchRemoteEvent('maestro:remoteUpdateSessionConfig', {
				sessionId: session.id,
				configPatch,
				responseChannel: RESPONSE_CHANNEL,
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		const respond = (
			window.maestro.process as unknown as {
				sendRemoteUpdateSessionConfigResponse: ReturnType<typeof vi.fn>;
			}
		).sendRemoteUpdateSessionConfigResponse;
		return {
			updateSpy,
			reply: respond.mock.calls.at(-1)?.[1] as { success: boolean; error?: string },
		};
	}

	it('refuses a restore that reaches the window after its deadline, and applies nothing', async () => {
		const { updateSpy, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
			restoreBy: Date.now() - 1,
		});
		expect(reply).toEqual({
			success: false,
			error: 'The move back reached this window after Maestro stopped waiting for it',
		});
		expect(updateSpy).not.toHaveBeenCalled();
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
	});

	it('applies a restore in time, saved before it is shown', async () => {
		// The save is still on its way: nothing is shown and nothing is answered until it lands (#2199).
		let landSave!: (written: boolean) => void;
		vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(
			() => new Promise<boolean>((resolve) => (landSave = resolve))
		);
		const respond = (
			window.maestro.process as unknown as {
				sendRemoteUpdateSessionConfigResponse: ReturnType<typeof vi.fn>;
			}
		).sendRemoteUpdateSessionConfigResponse;
		const answersBefore = respond.mock.calls.length;
		const { updateSpy } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
			restoreBy: Date.now() + 60_000,
		});
		expect(window.maestro.sessions.setMany).toHaveBeenCalledOnce();
		expect(updateSpy).not.toHaveBeenCalled();
		expect(respond.mock.calls.length).toBe(answersBefore);
		await act(async () => {
			landSave(true);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(respond.mock.calls.at(-1)?.[1]).toEqual({ success: true });
		expect(updateSpy).toHaveBeenCalled();
		const updated = useSessionStore.getState().sessions[0] as unknown as { liftedTo?: unknown };
		expect(updated.liftedTo).toBeUndefined();
	});

	it('a save that fails applies nothing here, so the host may run what it held', async () => {
		vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(new Error('disk full'));
		const { updateSpy, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
		});
		expect(reply).toEqual({ success: false, error: 'Could not save the agent: disk full' });
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it('a save that answers false (the write did not happen) is refused the same way (#2197)', async () => {
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false as never);
		const { updateSpy, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
		});
		expect(reply).toEqual({
			success: false,
			error: 'Could not save the agent: the write did not reach the disk',
		});
		expect(updateSpy).not.toHaveBeenCalled();
	});
});

describe('remoteRenameSession during a Move Back restore (#2199)', () => {
	it('writes only the name: a restore saved meanwhile keeps its cleared host pointer', async () => {
		(window.maestro.process as unknown as Record<string, unknown>).sendRemoteRenameSessionResponse =
			vi.fn();
		const moved = makeSession({
			liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
		} as unknown as Partial<Session>);
		mountRemoteEventListeners([moved], { startBatchRun: vi.fn().mockResolvedValue(undefined) });
		await act(async () => {
			dispatchRemoteEvent('maestro:remoteRenameSession', {
				sessionId: moved.id,
				newName: 'Renamed',
				responseChannel: 'rename:test',
			});
			await Promise.resolve();
		});
		const [updates, removeIds, baselines] = vi
			.mocked(window.maestro.sessions.setMany)
			.mock.calls.at(-1) as unknown as [Session[], string[], Session[]];
		expect(removeIds).toEqual([]);
		expect(baselines).toEqual([moved]);
		// What main's merge makes of it, with the restore already on disk.
		const { liftedTo: _pointer, ...restored } = moved as unknown as Record<string, unknown>;
		const written = mergeSessionPersistenceChanges(
			updates[0] as unknown as Record<string, unknown>,
			restored,
			baselines[0] as unknown as Record<string, unknown>
		);
		expect(written.name).toBe('Renamed');
		expect(written.liftedTo).toBeUndefined();
	});
});
