import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	MAX_MOUNTED_TERMINAL_SESSIONS,
	selectSessionIdsSignature,
	useTerminalMounting,
} from '../../../../renderer/hooks/terminal/useTerminalMounting';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../helpers/mockSession';
import type { Session, TerminalTab } from '../../../../renderer/types';

function makeTerminalTab(id: string, overrides: Partial<TerminalTab> = {}): TerminalTab {
	return {
		id,
		name: null,
		shellType: 'zsh',
		pid: 0,
		cwd: '/repo',
		createdAt: 1,
		state: 'exited',
		...overrides,
	};
}

function makeSessionWithTerminal(id: string, overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id,
		terminalTabs: [makeTerminalTab(`${id}-t1`)],
		activeTerminalTabId: `${id}-t1`,
		fileTree: [{ name: 'huge.ts', type: 'file', fullPath: '/repo/huge.ts' }],
		aiLogs: [{ id: 'l1', timestamp: 1, source: 'stdout', text: 'large log payload' }],
		...overrides,
	});
}

describe('useTerminalMounting', () => {
	beforeEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' } as any);
	});

	it('stores only a narrow TerminalViewSessionSlice without fileTree or aiTabs/logs', () => {
		const session = makeSessionWithTerminal('s1');
		useSessionStore.setState({ sessions: [session], activeSessionId: 's1' } as any);

		const { result } = renderHook(({ active }) => useTerminalMounting(active), {
			initialProps: { active: session as Session | null },
		});

		expect(result.current.mountedTerminalSessionIds).toEqual(['s1']);
		const stored = result.current.mountedTerminalSessionsRef.current.get('s1');
		expect(stored).toBeDefined();
		expect(stored?.id).toBe('s1');
		expect(stored?.terminalTabs).toBe(session.terminalTabs);
		expect('fileTree' in (stored as Record<string, unknown>)).toBe(false);
		expect('aiTabs' in (stored as Record<string, unknown>)).toBe(false);
		expect('aiLogs' in (stored as Record<string, unknown>)).toBe(false);
		expect('shellLogs' in (stored as Record<string, unknown>)).toBe(false);
	});

	it('enforces MAX_MOUNTED_TERMINAL_SESSIONS LRU cap while preserving active and tiled sessions', () => {
		const sessions: Session[] = [];
		for (let i = 0; i < MAX_MOUNTED_TERMINAL_SESSIONS + 2; i++) {
			const id = `s-${i}`;
			// Mark s-0 as a tiled session so LRU eviction must skip it and evict s-1 instead.
			const tiledOverrides: Partial<Session> =
				i === 0
					? {
							activeGroupId: 'grp-1',
							tabGroups: [
								{
									id: 'grp-1',
									name: 'Split',
									focusedPaneId: 'p1',
									layout: { kind: 'leaf', id: 'p1', tab: { type: 'terminal', id: 's-0-t1' } },
								},
							],
						}
					: {};
			sessions.push(makeSessionWithTerminal(id, tiledOverrides));
		}
		useSessionStore.setState({ sessions, activeSessionId: sessions[0].id } as any);

		const { result, rerender } = renderHook(({ active }) => useTerminalMounting(active), {
			initialProps: { active: sessions[0] as Session | null },
		});

		for (let i = 1; i < sessions.length; i++) {
			rerender({ active: sessions[i] });
		}

		expect(result.current.mountedTerminalSessionIds).toHaveLength(MAX_MOUNTED_TERMINAL_SESSIONS);
		expect(result.current.mountedTerminalSessionsRef.current.size).toBe(
			MAX_MOUNTED_TERMINAL_SESSIONS
		);
		// Tiled session s-0 and active session s-7 are protected from eviction.
		expect(result.current.mountedTerminalSessionIds).toContain('s-0');
		expect(result.current.mountedTerminalSessionIds).toContain(sessions[sessions.length - 1].id);
		// Oldest non-tiled dormant/exited sessions s-1 and s-2 were evicted LRU.
		expect(result.current.mountedTerminalSessionIds).not.toContain('s-1');
		expect(result.current.mountedTerminalSessionIds).not.toContain('s-2');
	});

	it('never evicts background sessions with a live or starting PTY', () => {
		const sessions: Session[] = [];
		for (let i = 0; i < MAX_MOUNTED_TERMINAL_SESSIONS + 3; i++) {
			const id = `live-${i}`;
			let tabOverrides: Partial<TerminalTab> = { pid: 0, state: 'exited' };
			if (i === 0) {
				// Live PTY by PID
				tabOverrides = { pid: 4321, state: 'idle' };
			} else if (i === 1) {
				// Live ConPTY with pid 0 but ptyInitialized true
				tabOverrides = { pid: 0, ptyInitialized: true, state: 'idle' };
			} else if (i === 2) {
				// Running/starting state
				tabOverrides = { pid: 0, state: 'starting' as TerminalTab['state'] };
			}
			sessions.push(
				makeSessionWithTerminal(id, {
					terminalTabs: [makeTerminalTab(`${id}-t1`, tabOverrides)],
				})
			);
		}
		useSessionStore.setState({ sessions, activeSessionId: sessions[0].id } as any);

		const { result, rerender } = renderHook(({ active }) => useTerminalMounting(active), {
			initialProps: { active: sessions[0] as Session | null },
		});
		for (let i = 1; i < sessions.length; i++) {
			rerender({ active: sessions[i] });
		}

		// Live/starting PTY sessions (live-0, live-1, live-2) are all preserved.
		expect(result.current.mountedTerminalSessionIds).toContain('live-0');
		expect(result.current.mountedTerminalSessionIds).toContain('live-1');
		expect(result.current.mountedTerminalSessionIds).toContain('live-2');
		// Active session is preserved.
		expect(result.current.mountedTerminalSessionIds).toContain(sessions[sessions.length - 1].id);
		// Dormant/exited oldest sessions (live-3, live-4, live-5) were evicted instead.
		expect(result.current.mountedTerminalSessionIds).not.toContain('live-3');
		expect(result.current.mountedTerminalSessionIds).not.toContain('live-4');
		expect(result.current.mountedTerminalSessionIds).not.toContain('live-5');
	});

	it('evicts sessions deleted from sessionStore and sessions whose terminal tabs are all closed', () => {
		const s1 = makeSessionWithTerminal('s1');
		const s2 = makeSessionWithTerminal('s2');
		useSessionStore.setState({ sessions: [s1, s2], activeSessionId: 's1' } as any);

		const { result, rerender } = renderHook(({ active }) => useTerminalMounting(active), {
			initialProps: { active: s1 as Session | null },
		});
		rerender({ active: s2 });
		expect(result.current.mountedTerminalSessionIds).toEqual(['s1', 's2']);

		// Close last terminal tab on s2 -> removed immediately
		rerender({ active: { ...s2, terminalTabs: [], activeTerminalTabId: null } });
		expect(result.current.mountedTerminalSessionIds).toEqual(['s1']);
		expect(result.current.mountedTerminalSessionsRef.current.has('s2')).toBe(false);

		// Delete s1 from store -> evicted
		act(() => {
			useSessionStore.getState().removeSession('s1');
		});
		expect(result.current.mountedTerminalSessionIds).toEqual([]);
		expect(result.current.mountedTerminalSessionsRef.current.has('s1')).toBe(false);
	});

	it('selectSessionIdsSignature returns a primitive string stable across log updates and sensitive to membership', () => {
		const s1 = makeSessionWithTerminal('s1');
		const s2 = makeSessionWithTerminal('s2');
		const sigA = selectSessionIdsSignature({ sessions: [s1, s2] });
		const sigB = selectSessionIdsSignature({
			sessions: [
				{
					...s1,
					aiLogs: [...s1.aiLogs, { id: 'l2', timestamp: 2, source: 'stdout', text: 'new' }],
				},
				s2,
			],
		});
		const sigC = selectSessionIdsSignature({ sessions: [s2] });
		expect(typeof sigA).toBe('string');
		expect(sigA).toBe(sigB);
		expect(sigA).not.toBe(sigC);
	});
});
