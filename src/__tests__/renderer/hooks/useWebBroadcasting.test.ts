import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useWebBroadcasting } from '../../../renderer/hooks';
import type { RightPanelHandle } from '../../../renderer/components/RightPanel';
import type { RefObject } from 'react';
import type { CueLogPayload } from '../../../shared/cue-log-types';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';

type ExternalChangeHandler = (sessionId?: string) => Promise<void>;

// Type for the window.maestro.history mock
type HistoryMock = {
	onExternalChange: Mock<(handler: ExternalChangeHandler) => () => void>;
	hasLocalShared: Mock<(projectPath: string) => Promise<boolean>>;
	reload: Mock<() => Promise<boolean>>;
};

describe('useWebBroadcasting', () => {
	let originalMaestro: typeof window.maestro;
	let historyMock: HistoryMock;
	let externalChangeHandler: ExternalChangeHandler | null = null;
	let cueActivityHandler: ((payload: CueLogPayload) => void) | null = null;
	let cueUnsubscribeFn: Mock;
	let unsubscribeFn: Mock;

	const createRightPanelRef = (): RefObject<RightPanelHandle | null> => ({
		current: {
			refreshHistoryPanel: vi.fn(),
			focusAutoRun: vi.fn(),
			toggleAutoRunExpanded: vi.fn(),
		},
	});

	beforeEach(() => {
		externalChangeHandler = null;
		cueActivityHandler = null;
		unsubscribeFn = vi.fn();
		cueUnsubscribeFn = vi.fn();
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'agent-1', cwd: '/project', projectRoot: '/project' }),
				createMockSession({ id: 'agent-2', cwd: '/other', projectRoot: '/other' }),
			],
			activeSessionId: 'agent-1',
		});

		historyMock = {
			onExternalChange: vi.fn((handler: ExternalChangeHandler) => {
				externalChangeHandler = handler;
				return unsubscribeFn;
			}),
			hasLocalShared: vi.fn().mockResolvedValue(false),
			reload: vi.fn().mockResolvedValue(true),
		};

		originalMaestro = window.maestro;
		window.maestro = {
			...originalMaestro,
			history: {
				...originalMaestro?.history,
				...historyMock,
			},
			cue: {
				...originalMaestro?.cue,
				onActivityUpdate: vi.fn((handler: (payload: CueLogPayload) => void) => {
					cueActivityHandler = handler;
					return cueUnsubscribeFn;
				}),
			},
		} as unknown as typeof window.maestro;
	});

	afterEach(() => {
		window.maestro = originalMaestro;
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		vi.clearAllMocks();
	});

	it('should subscribe to external history changes on mount', () => {
		const rightPanelRef = createRightPanelRef();

		renderHook(() => useWebBroadcasting({ rightPanelRef }));

		expect(historyMock.onExternalChange).toHaveBeenCalledOnce();
		expect(historyMock.onExternalChange).toHaveBeenCalledWith(expect.any(Function));
	});

	it('should unsubscribe on unmount', () => {
		const rightPanelRef = createRightPanelRef();

		const { unmount } = renderHook(() => useWebBroadcasting({ rightPanelRef }));

		expect(unsubscribeFn).not.toHaveBeenCalled();

		unmount();

		expect(unsubscribeFn).toHaveBeenCalledOnce();
		expect(cueUnsubscribeFn).toHaveBeenCalledOnce();
	});

	it('should refresh the panel when no agent id is supplied', async () => {
		const rightPanelRef = createRightPanelRef();

		renderHook(() => useWebBroadcasting({ rightPanelRef }));

		expect(externalChangeHandler).toBeDefined();

		// Trigger external change
		await act(async () => {
			await externalChangeHandler?.();
		});

		expect(historyMock.reload).not.toHaveBeenCalled();
		await waitFor(() => {
			expect(rightPanelRef.current?.refreshHistoryPanel).toHaveBeenCalledOnce();
		});
	});

	it('should handle null rightPanelRef gracefully', async () => {
		const rightPanelRef: RefObject<RightPanelHandle | null> = { current: null };

		renderHook(() => useWebBroadcasting({ rightPanelRef }));

		// Trigger external change when ref is null - should not throw
		await act(async () => {
			await externalChangeHandler?.();
		});
	});

	describe('narrowing to the active agent', () => {
		const refreshesFor = async (changedId: string): Promise<number> => {
			const rightPanelRef = createRightPanelRef();
			renderHook(() => useWebBroadcasting({ rightPanelRef }));
			await act(async () => {
				await externalChangeHandler?.(changedId);
			});
			return (rightPanelRef.current!.refreshHistoryPanel as Mock).mock.calls.length;
		};

		it('should refresh when the active agent changed', async () => {
			expect(await refreshesFor('agent-1')).toBe(1);
			expect(historyMock.hasLocalShared).not.toHaveBeenCalled();
		});

		it('should ignore a change to another agent', async () => {
			expect(await refreshesFor('agent-2')).toBe(0);
			expect(historyMock.hasLocalShared).toHaveBeenCalledWith('/project');
		});

		it('should read the active agent when the event arrives', async () => {
			const rightPanelRef = createRightPanelRef();
			renderHook(() => useWebBroadcasting({ rightPanelRef }));
			useSessionStore.setState({ activeSessionId: 'agent-2' });

			await act(async () => {
				await externalChangeHandler?.('agent-1');
			});
			expect(rightPanelRef.current?.refreshHistoryPanel).not.toHaveBeenCalled();

			await act(async () => {
				await externalChangeHandler?.('agent-2');
			});
			expect(rightPanelRef.current?.refreshHistoryPanel).toHaveBeenCalledOnce();
		});

		it('should match an id that the file name sanitized', async () => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'agent:1.x' })],
				activeSessionId: 'agent:1.x',
			});
			expect(await refreshesFor('agent_1_x')).toBe(1);
		});

		it('should refresh on any change when the project holds entries from other hosts', async () => {
			historyMock.hasLocalShared.mockResolvedValue(true);
			expect(await refreshesFor('agent-2')).toBe(1);
		});

		it('should refresh on any change when the active agent syncs history over SSH', async () => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'agent-1',
						cwd: '/remote',
						sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1', syncHistory: true },
					}),
				],
			});
			expect(await refreshesFor('agent-2')).toBe(1);
			expect(historyMock.hasLocalShared).not.toHaveBeenCalled();
		});

		it('should refresh when the other-host check fails', async () => {
			historyMock.hasLocalShared.mockRejectedValue(new Error('ipc failed'));
			expect(await refreshesFor('agent-2')).toBe(1);
		});
	});

	describe('Cue runs', () => {
		const finished = (sessionId: string): CueLogPayload => ({
			type: 'runFinished',
			runId: 'run-1',
			sessionId,
			subscriptionName: 'sub',
			status: 'completed',
		});

		it('should refresh when Cue reports a run for the active agent', () => {
			const rightPanelRef = createRightPanelRef();
			renderHook(() => useWebBroadcasting({ rightPanelRef }));

			act(() => cueActivityHandler?.(finished('agent-1')));

			expect(rightPanelRef.current?.refreshHistoryPanel).toHaveBeenCalledOnce();
		});

		it('should ignore Cue activity that is not for the active agent', () => {
			const rightPanelRef = createRightPanelRef();
			renderHook(() => useWebBroadcasting({ rightPanelRef }));

			act(() => {
				cueActivityHandler?.(finished('agent-2'));
				cueActivityHandler?.({ type: 'engineStarted' });
			});

			expect(rightPanelRef.current?.refreshHistoryPanel).not.toHaveBeenCalled();
		});
	});

	it('should return empty object', () => {
		const rightPanelRef = createRightPanelRef();

		const { result } = renderHook(() => useWebBroadcasting({ rightPanelRef }));

		expect(result.current).toEqual({});
	});

	it('should resubscribe when rightPanelRef changes', () => {
		const rightPanelRef1 = createRightPanelRef();
		const rightPanelRef2 = createRightPanelRef();

		const { rerender } = renderHook(({ rightPanelRef }) => useWebBroadcasting({ rightPanelRef }), {
			initialProps: { rightPanelRef: rightPanelRef1 },
		});

		expect(historyMock.onExternalChange).toHaveBeenCalledTimes(1);
		expect(unsubscribeFn).not.toHaveBeenCalled();

		// Change the ref
		rerender({ rightPanelRef: rightPanelRef2 });

		// Should unsubscribe old and subscribe new
		expect(unsubscribeFn).toHaveBeenCalledOnce();
		expect(historyMock.onExternalChange).toHaveBeenCalledTimes(2);
	});
});
