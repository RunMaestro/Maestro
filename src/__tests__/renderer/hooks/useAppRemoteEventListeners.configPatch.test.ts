/**
 * @file useAppRemoteEventListeners.configPatch.test.ts
 * @description Covers the `maestro:remoteUpdateSessionConfig` branch, which
 * applies `maestro-cli update-agent` patches to a session. Scoped to the
 * context-window provenance rules from finding AD1 (the allowlist has to carry
 * `contextWindowSource`, and clearing the window has to clear its provenance), and
 * the Memory Agent local-only refusals.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useAppRemoteEventListeners } from '../../../renderer/hooks/remote/useAppRemoteEventListeners';
import type { Session } from '../../../renderer/types';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import { MEMORY_AGENT_SSH_REFUSAL, memoryAgentSessionMessage } from '../../../shared/memoryKit';

const RESPONSE_CHANNEL = 'remote:updateSessionConfig:response:test';

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'session-1',
		name: 'Agent',
		toolType: 'claude-code',
		projectRoot: '/project',
		cwd: '/project',
		aiTabs: [],
		activeTabId: null,
		...overrides,
	} as unknown as Session;
}

/** Only the deps this branch actually touches; the rest are inert spies. */
function makeDeps(session: Session) {
	return {
		sessionsRef: { current: [session] },
		setActiveSessionId: vi.fn(),
		setSessions: vi.fn(),
		setGroups: vi.fn(),
		handleOpenFileTab: vi.fn(),
		refreshFileTree: vi.fn(),
		handleAutoRunRefresh: vi.fn(),
		startBatchRun: vi.fn().mockResolvedValue(undefined),
		stopBatchRun: vi.fn(),
		resumeAfterError: vi.fn(),
		skipCurrentDocument: vi.fn(),
		abortBatchOnError: vi.fn(),
	} as unknown as Parameters<typeof useAppRemoteEventListeners>[0];
}

/** Dispatch a config patch and return what was written onto the session. */
async function applyPatch(
	session: Session,
	configPatch: Record<string, unknown>
): Promise<Partial<Session>> {
	const deps = makeDeps(session);
	renderHook(() => useAppRemoteEventListeners(deps));

	await act(async () => {
		window.dispatchEvent(
			new CustomEvent('maestro:remoteUpdateSessionConfig', {
				detail: { sessionId: session.id, configPatch, responseChannel: RESPONSE_CHANNEL },
			})
		);
		// Let the handler's awaited persist call settle.
		await Promise.resolve();
	});

	const setSessions = (deps as unknown as { setSessions: ReturnType<typeof vi.fn> }).setSessions;
	expect(setSessions).toHaveBeenCalled();
	const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
	return updater([session])[0];
}

beforeEach(() => {
	vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(undefined as never);
	// Not part of the shared preload mock in setup.ts, so stub it here rather
	// than widening the global surface for one branch.
	(
		window.maestro.process as unknown as Record<string, unknown>
	).sendRemoteUpdateSessionConfigResponse = vi.fn();
});

afterEach(() => cleanup());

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

describe('remoteUpdateSessionConfig - a Move Back restore (#2195)', () => {
	const moved = () =>
		makeSession({
			liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
		} as unknown as Partial<Session>);

	beforeEach(() => vi.mocked(window.maestro.sessions.setMany).mockClear());

	async function dispatchRestore(session: Session, configPatch: Record<string, unknown>) {
		const deps = makeDeps(session);
		renderHook(() => useAppRemoteEventListeners(deps));
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent('maestro:remoteUpdateSessionConfig', {
					detail: { sessionId: session.id, configPatch, responseChannel: RESPONSE_CHANNEL },
				})
			);
			await Promise.resolve();
			await Promise.resolve();
		});
		const respond = (
			window.maestro.process as unknown as {
				sendRemoteUpdateSessionConfigResponse: ReturnType<typeof vi.fn>;
			}
		).sendRemoteUpdateSessionConfigResponse;
		return {
			setSessions: (deps as unknown as { setSessions: ReturnType<typeof vi.fn> }).setSessions,
			reply: respond.mock.calls.at(-1)?.[1] as { success: boolean; error?: string },
		};
	}

	it('refuses a restore that reaches the window after its deadline, and applies nothing', async () => {
		const { setSessions, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
			restoreBy: Date.now() - 1,
		});
		expect(reply).toEqual({
			success: false,
			error: 'The move back reached this window after Maestro stopped waiting for it',
		});
		expect(setSessions).not.toHaveBeenCalled();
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
		const { setSessions } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
			restoreBy: Date.now() + 60_000,
		});
		expect(window.maestro.sessions.setMany).toHaveBeenCalledOnce();
		expect(setSessions).not.toHaveBeenCalled();
		expect(respond.mock.calls.length).toBe(answersBefore);
		await act(async () => {
			landSave(true);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(respond.mock.calls.at(-1)?.[1]).toEqual({ success: true });
		expect(setSessions).toHaveBeenCalled();
		const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
		expect((updater([moved()])[0] as unknown as { liftedTo?: unknown }).liftedTo).toBeUndefined();
	});

	it('a save that fails applies nothing here, so the host may run what it held', async () => {
		vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(new Error('disk full'));
		const { setSessions, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
		});
		expect(reply).toEqual({ success: false, error: 'Could not save the agent: disk full' });
		expect(setSessions).not.toHaveBeenCalled();
	});

	it('a save that answers false (the write did not happen) is refused the same way (#2197)', async () => {
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false as never);
		const { setSessions, reply } = await dispatchRestore(moved(), {
			returnedFromHost: { tabs: [] },
		});
		expect(reply).toEqual({
			success: false,
			error: 'Could not save the agent: the write did not reach the disk',
		});
		expect(setSessions).not.toHaveBeenCalled();
	});
});

describe('remoteRenameSession during a Move Back restore (#2199)', () => {
	it('writes only the name: a restore saved meanwhile keeps its cleared host pointer', async () => {
		(window.maestro.process as unknown as Record<string, unknown>).sendRemoteRenameSessionResponse =
			vi.fn();
		const moved = makeSession({
			liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
		} as unknown as Partial<Session>);
		renderHook(() => useAppRemoteEventListeners(makeDeps(moved)));
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent('maestro:remoteRenameSession', {
					detail: { sessionId: moved.id, newName: 'Renamed', responseChannel: 'rename:test' },
				})
			);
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

describe('Memory Agents stay local (update-agent)', () => {
	const naming = memoryAgentSessionMessage('Agent');
	const remote = () =>
		window.maestro.process as unknown as Record<string, ReturnType<typeof vi.fn>>;

	beforeEach(() => {
		remote().sendRemoteUpdateSessionSshResponse = vi.fn();
	});

	async function dispatch(session: Session, type: string, detail: Record<string, unknown>) {
		const deps = makeDeps(session);
		renderHook(() => useAppRemoteEventListeners(deps));
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(type, {
					detail: { sessionId: session.id, responseChannel: RESPONSE_CHANNEL, ...detail },
				})
			);
			await Promise.resolve();
		});
		return (deps as unknown as { setSessions: ReturnType<typeof vi.fn> }).setSessions;
	}

	it('refuses --ssh-remote on a Memory Agent and leaves it local', async () => {
		const setSessions = await dispatch(
			makeSession({ newSessionMessage: naming }),
			'maestro:remoteUpdateSessionSsh',
			{ sshPatch: { enabled: true, remoteId: 'remote-1' } }
		);
		expect(setSessions).not.toHaveBeenCalled();
		expect(remote().sendRemoteUpdateSessionSshResponse).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: MEMORY_AGENT_SSH_REFUSAL,
		});
	});

	it('refuses the memory naming line on an SSH agent', async () => {
		const setSessions = await dispatch(
			makeSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			} as unknown as Partial<Session>),
			'maestro:remoteUpdateSessionConfig',
			{ configPatch: { newSessionMessage: naming } }
		);
		expect(setSessions).not.toHaveBeenCalled();
		expect(remote().sendRemoteUpdateSessionConfigResponse).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: MEMORY_AGENT_SSH_REFUSAL,
		});
	});

	it('treats the legacy session-wide sshRemoteId as SSH too', async () => {
		const setSessions = await dispatch(
			makeSession({ sshRemoteId: 'remote-1' } as unknown as Partial<Session>),
			'maestro:remoteUpdateSessionConfig',
			{ configPatch: { newSessionMessage: naming } }
		);
		expect(setSessions).not.toHaveBeenCalled();
		expect(remote().sendRemoteUpdateSessionConfigResponse).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: MEMORY_AGENT_SSH_REFUSAL,
		});
	});

	it('still lets an ordinary SSH agent change its New Session Message', async () => {
		const updated = await applyPatch(
			makeSession({
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			} as unknown as Partial<Session>),
			{ newSessionMessage: 'Be terse.' }
		);
		expect(updated.newSessionMessage).toBe('Be terse.');
	});
});

describe('remoteUpdateSessionConfig - taking the memory naming line back out', () => {
	const naming = memoryAgentSessionMessage('Agent');
	const respond = () =>
		(window.maestro.process as unknown as Record<string, ReturnType<typeof vi.fn>>)
			.sendRemoteUpdateSessionConfigResponse;

	async function strip(session: Session, settle: () => Promise<void> = async () => {}) {
		useSessionStore.setState({ sessions: [session] } as never);
		renderHook(() => useAppRemoteEventListeners(makeDeps(session)));
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent('maestro:remoteUpdateSessionConfig', {
					detail: {
						sessionId: session.id,
						configPatch: { stripMemoryNamingLine: true },
						responseChannel: RESPONSE_CHANNEL,
					},
				})
			);
			await settle();
			await Promise.resolve();
			await Promise.resolve();
		});
	}

	// What is stored after the flush; by default the store's own (stripped) records.
	const getAll = vi.fn();
	beforeEach(() => {
		vi.mocked(window.maestro.sessions.setMany).mockClear();
		getAll.mockReset().mockImplementation(async () => useSessionStore.getState().sessions);
		(window.maestro.sessions as unknown as Record<string, unknown>).getAll = getAll;
	});
	afterEach(() => registerSessionPersistenceFlush(null));

	it('strips only the naming line and answers with the tracked flush, never a raw write', async () => {
		const flush = vi.fn().mockResolvedValue(true);
		registerSessionPersistenceFlush(flush);
		await strip(makeSession({ newSessionMessage: `${naming}\n\nBe terse.` }));
		expect(useSessionStore.getState().sessions[0].newSessionMessage).toBe('Be terse.');
		expect((flush.mock.calls[0][0] as Session[])[0].newSessionMessage).toBe('Be terse.');
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		expect(respond()).toHaveBeenCalledWith(RESPONSE_CHANNEL, { success: true });
	});

	it('reports an unconfirmed flush instead of answering success', async () => {
		registerSessionPersistenceFlush(vi.fn().mockResolvedValue(false));
		await strip(makeSession({ newSessionMessage: naming }));
		expect(respond()).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: 'the change is not saved yet; it stays pending for the next save',
		});
	});

	it('reports failure when no tracked flush is registered', async () => {
		await strip(makeSession({ newSessionMessage: naming }));
		expect(respond()).toHaveBeenCalledWith(
			RESPONSE_CHANNEL,
			expect.objectContaining({ success: false })
		);
	});

	it('reports a naming line another save kept, read back from what is stored', async () => {
		registerSessionPersistenceFlush(vi.fn().mockResolvedValue(true));
		// A conflicting save from another window won the merge and still carries the line.
		getAll.mockResolvedValue([{ id: 'session-1', newSessionMessage: naming }]);
		await strip(makeSession({ newSessionMessage: naming }));
		expect(getAll).toHaveBeenCalled();
		expect(respond()).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: 'another save kept the naming line; remove it in Edit Agent',
		});
	});

	it('reports an agent missing from the stored sessions', async () => {
		registerSessionPersistenceFlush(vi.fn().mockResolvedValue(true));
		getAll.mockResolvedValue([]);
		await strip(makeSession({ newSessionMessage: naming }));
		expect(respond()).toHaveBeenCalledWith(RESPONSE_CHANNEL, {
			success: false,
			error: 'the agent is not in the stored sessions',
		});
	});

	it('never writes a draft edited while the flush waits outside the tracked baseline', async () => {
		let release!: (persisted: boolean) => void;
		registerSessionPersistenceFlush(
			vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)))
		);
		await strip(makeSession({ newSessionMessage: naming }), async () => {
			// A draft edit lands while the tracked flush is still writing, then is undone.
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({ ...s, name: 'Draft' })),
			}));
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({ ...s, name: 'Agent' })),
			}));
			release(true);
		});
		// Only the tracked flush (which owns the baselines) ever writes; no direct save follows it.
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		expect(respond()).toHaveBeenCalledWith(RESPONSE_CHANNEL, { success: true });
	});
});
