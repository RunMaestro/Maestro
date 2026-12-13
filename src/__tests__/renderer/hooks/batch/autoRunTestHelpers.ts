import { vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAutoRunHandlers } from '../../../../renderer/hooks/batch/useAutoRunHandlers';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession as baseCreateMockSession } from '../../../helpers/mockSession';
import type { BatchRunConfig, Session } from '../../../../renderer/types';

export function createAutoRunSession(overrides: Partial<Session> = {}): Session {
	return baseCreateMockSession({
		id: 'test-session-1',
		isGitRepo: true,
		autoRunFolderPath: '/test/autorun',
		autoRunSelectedFile: 'Phase 1',
		autoRunContent: '# Phase 1\n\nInitial content',
		autoRunContentVersion: 1,
		autoRunMode: 'edit',
		...overrides,
	});
}

export function createWorktreeAutoRunSession(overrides: Partial<Session> = {}): Session {
	return createAutoRunSession({
		id: 'parent-session-1',
		name: 'Parent Agent',
		cwd: '/projects/my-repo',
		fullPath: '/projects/my-repo',
		projectRoot: '/projects/my-repo',
		autoRunFolderPath: '/projects/autorun-docs',
		autoRunContent: '# Phase 1',
		worktreeConfig: { basePath: '/projects/worktrees', watchEnabled: false },
		...overrides,
	});
}

/** Seed useSessionStore so handlers resolve Session via selectActiveSession(getState()). */
export function seedActiveSession(session: Session | null, extraSessions: Session[] = []): void {
	if (!session) {
		useSessionStore.setState({ sessions: [], activeSessionId: null } as any);
		return;
	}
	const byId = new Map<string, Session>();
	for (const s of extraSessions) byId.set(s.id, s);
	byId.set(session.id, session);
	useSessionStore.setState({
		sessions: Array.from(byId.values()),
		activeSessionId: session.id,
	} as any);
}

export function createAutoRunDeps(overrides: Record<string, unknown> = {}) {
	return {
		setSessions: vi.fn(),
		setAutoRunDocumentList: vi.fn(),
		setAutoRunDocumentTree: vi.fn(),
		setAutoRunIsLoadingDocuments: vi.fn(),
		setAutoRunSetupModalOpen: vi.fn(),
		setBatchRunnerModalOpen: vi.fn(),
		setActiveRightTab: vi.fn(),
		setRightPanelOpen: vi.fn(),
		setActiveFocus: vi.fn(),
		setSuccessFlashNotification: vi.fn(),
		autoRunDocumentList: ['Phase 1', 'Phase 2', 'Phase 3'],
		startBatchRun: vi.fn(),
		...overrides,
	};
}

export function mountAutoRunHandlers(
	session: Session | null,
	depsOverrides: Record<string, unknown> = {},
	extraSessions: Session[] = []
) {
	seedActiveSession(session, extraSessions);
	const deps = createAutoRunDeps(depsOverrides);
	const hook = renderHook(() => useAutoRunHandlers(deps as any));
	return { ...hook, deps };
}

export async function runWorktreeStartBatch(
	session: Session | null,
	config: BatchRunConfig,
	extraSessions: Session[] = [],
	depsOverrides: Record<string, unknown> = {}
) {
	const mounted = mountAutoRunHandlers(
		session,
		{ autoRunDocumentList: ['Phase 1', 'Phase 2'], ...depsOverrides },
		extraSessions
	);
	await act(async () => {
		await mounted.result.current.handleStartBatchRun(config);
	});
	return mounted;
}
