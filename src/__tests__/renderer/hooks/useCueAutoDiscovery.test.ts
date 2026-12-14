import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCueAutoDiscovery } from '../../../renderer/hooks/useCueAutoDiscovery';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { EncoreFeatureFlags, Session } from '../../../renderer/types';
import { logger } from '../../../renderer/utils/logger';
import { resolveHostProjectRoot } from '../../../shared/hostVisibleProjectRoot';
import { createMockSession } from '../../helpers/mockSession';

const FLAGS = { maestroCue: true } as EncoreFeatureFlags;
const agent = (id: string, projectRoot: string) =>
	createMockSession({ id, cwd: projectRoot, fullPath: projectRoot, projectRoot });

describe('useCueAutoDiscovery', () => {
	/** Main's copy of the agents: only what a save has landed, as `cue:refreshSession` sees it. */
	let savedAgents: Session[];
	/** The root main read cue.yaml from, per successful registration. */
	let registered: string[];
	const removeSession = vi.fn(async () => {});
	const originalMaestro = window.maestro;

	beforeEach(() => {
		vi.useFakeTimers();
		savedAgents = [];
		registered = [];
		removeSession.mockClear();
		vi.spyOn(logger, 'error').mockImplementation(() => {});
		window.maestro = {
			...originalMaestro,
			cue: {
				...originalMaestro?.cue,
				enable: vi.fn(async () => {}),
				removeSession,
				refreshSession: vi.fn(async (id: string, root: string) => {
					registered.push(`${id} ${resolveHostProjectRoot(root, savedAgents, [], id)}`);
				}),
			},
		} as typeof window.maestro;
		registerSessionPersistenceFlush(async (latest) => {
			await Promise.resolve();
			savedAgents = latest ?? useSessionStore.getState().sessions;
		});
	});

	afterEach(() => {
		registerSessionPersistenceFlush(null);
		window.maestro = originalMaestro;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	/** Mount with these agents already saved, and let the startup scan finish. */
	async function startWith(sessions: Session[]) {
		savedAgents = sessions;
		useSessionStore.setState({ sessions, sessionsLoaded: true });
		renderHook(() => useCueAutoDiscovery(FLAGS));
		await act(() => vi.advanceTimersByTimeAsync(1500));
		registered.length = 0;
	}

	const changeAgents = (sessions: Session[]) =>
		act(async () => {
			useSessionStore.setState({ sessions });
			await vi.advanceTimersByTimeAsync(0);
		});

	it('registers a new agent that is not saved yet', async () => {
		await startWith([]);

		await changeAgents([agent('new', '/work/new')]);

		expect(registered).toEqual(['new /work/new']);
		expect(logger.error).not.toHaveBeenCalled();
	});

	it('registers an agent created just before the startup scan', async () => {
		useSessionStore.setState({ sessions: [], sessionsLoaded: true });
		renderHook(() => useCueAutoDiscovery(FLAGS));
		await changeAgents([agent('early', '/work/early')]);

		await act(() => vi.advanceTimersByTimeAsync(1500));

		expect(registered).toEqual(['early /work/early']);
	});

	it('registers an agent created just before Cue is switched on', async () => {
		useSessionStore.setState({ sessions: [], sessionsLoaded: true });
		const { rerender } = renderHook(({ flags }) => useCueAutoDiscovery(flags), {
			initialProps: { flags: { maestroCue: false } as EncoreFeatureFlags },
		});
		await changeAgents([agent('new', '/work/new')]);

		rerender({ flags: FLAGS });
		await act(() => vi.advanceTimersByTimeAsync(0));

		expect(registered).toEqual(['new /work/new']);
	});

	it('reads the new directory of an agent that just moved', async () => {
		await startWith([agent('a', '/work/old')]);

		await changeAgents([agent('a', '/work/new')]);

		expect(removeSession).toHaveBeenCalledWith('a');
		expect(registered).toEqual(['a /work/new']);
	});

	it('saves once for a batch of new agents', async () => {
		await startWith([]);
		const save = vi.fn(async (latest?: Session[]) => {
			savedAgents = latest ?? savedAgents;
		});
		registerSessionPersistenceFlush(save);

		await changeAgents([agent('a', '/work/a'), agent('b', '/work/b')]);

		expect(registered).toEqual(['a /work/a', 'b /work/b']);
		expect(save).toHaveBeenCalledTimes(1);
	});

	it('does not register an agent that closed while the save ran', async () => {
		await startWith([]);
		let finishSave: () => void = () => {};
		registerSessionPersistenceFlush((latest) => {
			savedAgents = latest ?? savedAgents;
			return new Promise<void>((resolve) => (finishSave = resolve));
		});

		await changeAgents([agent('gone', '/work/gone')]);
		await changeAgents([]);
		await act(async () => finishSave());

		expect(registered).toEqual([]);
	});

	it('skips an agent that closed while the startup scan waited for the save', async () => {
		let finishSave: () => void = () => {};
		registerSessionPersistenceFlush((latest) => {
			savedAgents = latest ?? useSessionStore.getState().sessions;
			return new Promise<boolean>((resolve) => {
				finishSave = () => resolve(true);
			});
		});
		const kept = agent('kept', '/work/kept');
		const gone = agent('gone', '/work/gone');
		savedAgents = [kept, gone];
		useSessionStore.setState({ sessions: [kept, gone], sessionsLoaded: true });
		renderHook(() => useCueAutoDiscovery(FLAGS));

		// Start the startup scan so it awaits the flush.
		await act(() => vi.advanceTimersByTimeAsync(1200));
		expect(registered).toEqual([]);

		// Close `gone` while the startup save is still in flight.
		await changeAgents([kept]);
		expect(removeSession).toHaveBeenCalledWith('gone');

		// Once the save finishes, only `kept` should be refreshed.
		await act(async () => {
			finishSave();
			await vi.advanceTimersByTimeAsync(0);
		});

		expect(registered).toEqual(['kept /work/kept']);
	});

	it('skips a moved agent whose root changed while the startup scan waited for the save', async () => {
		const finishSaves: Array<() => void> = [];
		registerSessionPersistenceFlush((latest) => {
			savedAgents = latest ?? useSessionStore.getState().sessions;
			return new Promise<boolean>((resolve) => {
				finishSaves.push(() => resolve(true));
			});
		});
		const moved = agent('moved', '/work/old');
		savedAgents = [moved];
		useSessionStore.setState({ sessions: [moved], sessionsLoaded: true });
		renderHook(() => useCueAutoDiscovery(FLAGS));

		await act(() => vi.advanceTimersByTimeAsync(1200));
		expect(registered).toEqual([]);

		// Move `moved` to a new root while the startup save is in flight.
		await changeAgents([agent('moved', '/work/new')]);
		await act(async () => {
			for (const finish of finishSaves) finish();
			await vi.advanceTimersByTimeAsync(0);
		});

		// The startup worker must not refresh the stale `/work/old` root.
		expect(window.maestro.cue.refreshSession).not.toHaveBeenCalledWith('moved', '/work/old');
		expect(registered).not.toContain('moved /work/old');
		expect(registered).toContain('moved /work/new');
	});

	it('skips closed or moved agents when Cue is switched on during a save', async () => {
		const finishSaves: Array<() => void> = [];
		registerSessionPersistenceFlush((latest) => {
			savedAgents = latest ?? useSessionStore.getState().sessions;
			return new Promise<boolean>((resolve) => {
				finishSaves.push(() => resolve(true));
			});
		});
		const kept = agent('kept', '/work/kept');
		const gone = agent('gone', '/work/gone');
		const moved = agent('moved', '/work/old');
		savedAgents = [kept, gone, moved];
		useSessionStore.setState({ sessions: [kept, gone, moved], sessionsLoaded: true });
		const { rerender } = renderHook(({ flags }) => useCueAutoDiscovery(flags), {
			initialProps: { flags: { maestroCue: false } as EncoreFeatureFlags },
		});

		rerender({ flags: FLAGS });
		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(registered).toEqual([]);

		await changeAgents([kept, agent('moved', '/work/new')]);
		await act(async () => {
			for (const finish of finishSaves) finish();
			await vi.advanceTimersByTimeAsync(0);
		});

		expect(window.maestro.cue.refreshSession).not.toHaveBeenCalledWith('moved', '/work/old');
		expect(registered).not.toContain('gone /work/gone');
		expect(registered).not.toContain('moved /work/old');
		expect(registered).toContain('kept /work/kept');
	});
});
