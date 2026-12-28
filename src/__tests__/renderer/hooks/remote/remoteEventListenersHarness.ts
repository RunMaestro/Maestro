import { renderHook } from '@testing-library/react';
import { vi, type Mock } from 'vitest';
import { useAppRemoteEventListeners } from '../../../../renderer/hooks/remote/useAppRemoteEventListeners';
import type { Session } from '../../../../renderer/types';

export type RemoteEventListenerDeps = Parameters<typeof useAppRemoteEventListeners>[0];

export function createRemoteEventListenerDeps(
	sessions: Session[] = [],
	overrides: Partial<Record<string, unknown>> = {}
) {
	const sessionsRef = (overrides.sessionsRef as { current: Session[] } | undefined) ?? {
		current: sessions,
	};
	const setActiveSessionId = (overrides.setActiveSessionId as Mock | undefined) ?? vi.fn();
	const setSessions = (overrides.setSessions as Mock | undefined) ?? vi.fn();
	const setGroups = (overrides.setGroups as Mock | undefined) ?? vi.fn();
	const startBatchRun = (overrides.startBatchRun as Mock | undefined) ?? vi.fn();

	const deps = {
		sessionsRef,
		setActiveSessionId,
		setSessions,
		setGroups,
		handleOpenFileTab: vi.fn(),
		refreshFileTree: vi.fn(),
		handleAutoRunRefresh: vi.fn(),
		startBatchRun,
		stopBatchRun: vi.fn(),
		resumeAfterError: vi.fn(),
		skipCurrentDocument: vi.fn(),
		abortBatchOnError: vi.fn(),
		...overrides,
	} as unknown as RemoteEventListenerDeps;

	return { deps, sessionsRef, setActiveSessionId, setSessions, setGroups, startBatchRun };
}

export function mountRemoteEventListeners(
	sessions: Session[] = [],
	overrides: Partial<Record<string, unknown>> = {}
) {
	const bundle = createRemoteEventListenerDeps(sessions, overrides);
	const hook = renderHook(() => useAppRemoteEventListeners(bundle.deps));
	return { ...hook, ...bundle };
}

/** Run the reducer that setSessions was called with against the given state. */
export function applySessionUpdate(setSessions: Mock, sessions: Session[]): Session[] {
	const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
	return updater(sessions);
}

/** Dispatch a custom remote event on `window`. */
export function dispatchRemoteEvent(eventName: string, detail: Record<string, unknown>): void {
	window.dispatchEvent(new CustomEvent(eventName, { detail }));
}

/** Let pending async remote handler microtasks + timers settle. */
export const flushRemoteEvents = (): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, 0));
