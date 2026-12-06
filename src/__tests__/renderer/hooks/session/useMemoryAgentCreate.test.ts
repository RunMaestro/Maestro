/**
 * Tests for useMemoryAgentCreate: memory files are prepared before
 * the agent exists, the agent is created the Manual Setup way with its naming line already
 * in the New Session Message, then finish binds the memory to its exact id; a failed finish
 * takes only that line back out. Other creates (duplicates) drop a copied naming line.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
	combineSessionMessages,
	useMemoryAgentCreate,
	type CreateSessionArgs,
} from '../../../../renderer/hooks/session/useMemoryAgentCreate';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { useNotificationStore } from '../../../../renderer/stores/notificationStore';
import { memoryAgentSessionMessage } from '../../../../shared/memoryKit';
import { createMockSession } from '../../../helpers/mockSession';

const NSM = memoryAgentSessionMessage('Dev');
const prepare = vi.fn();
const finish = vi.fn();
const release = vi.fn();

function args(overrides: Partial<Record<number, unknown>> = {}): CreateSessionArgs {
	const base: unknown[] = ['claude-code', '/repo', 'Dev'];
	for (const [i, v] of Object.entries(overrides)) base[Number(i)] = v;
	return base as unknown as CreateSessionArgs;
}

/** Mimics createNewSession: appends an agent with the message it was given and returns its id. */
const fakeCreate = vi.fn(async (...a: CreateSessionArgs) => {
	const created = createMockSession({ id: 'new-agent', cwd: a[1], newSessionMessage: a[4] });
	useSessionStore.getState().setSessions((prev) => [...prev, created]);
	return 'new-agent';
});
const agent = () => useSessionStore.getState().sessions.find((s) => s.id === 'new-agent');
const openAsMemoryAgent = () =>
	useModalStore
		.getState()
		.openModal('newInstance', { duplicatingSessionId: null, memoryAgent: true });

beforeEach(() => {
	useSessionStore.getState().setSessions([createMockSession({ id: 'existing', cwd: '/repo' })]);
	useModalStore.getState().closeModal('newInstance');
	fakeCreate.mockClear();
	prepare.mockReset().mockResolvedValue({ success: true, memoryName: 'Dev', output: '' });
	finish.mockReset().mockResolvedValue({ success: true, memoryName: 'Dev', output: '' });
	release.mockReset().mockResolvedValue({ success: true, memoryName: 'Dev', output: '' });
	(window.maestro as unknown as { memoryKit: unknown }).memoryKit = { prepare, finish, release };
});

describe('combineSessionMessages', () => {
	it('puts the memory line first and keeps an existing message', () => {
		expect(combineSessionMessages(NSM)).toBe(NSM);
		expect(combineSessionMessages(NSM, '  ')).toBe(NSM);
		expect(combineSessionMessages(NSM, 'Be terse.')).toBe(`${NSM}\n\nBe terse.`);
		expect(combineSessionMessages(NSM, `${NSM}\n\nBe terse.`)).toBe(`${NSM}\n\nBe terse.`);
		// A naming line copied from another Memory Agent is replaced, never stacked.
		const other = memoryAgentSessionMessage('Other');
		expect(combineSessionMessages(NSM, `${other}\n\nBe terse.`)).toBe(`${NSM}\n\nBe terse.`);
		expect(combineSessionMessages(NSM, other)).toBe(NSM);
	});
});

describe('useMemoryAgentCreate', () => {
	it('leaves ordinary Manual Setup untouched', async () => {
		useModalStore.getState().openModal('newInstance', { duplicatingSessionId: null });
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() => result.current(...args({ 4: 'Be terse.' })));
		expect(fakeCreate.mock.calls[0][4]).toBe('Be terse.');
		expect(prepare).not.toHaveBeenCalled();
		expect(finish).not.toHaveBeenCalled();
	});

	it('drops a copied naming line from a duplicate', async () => {
		useModalStore.getState().openModal('newInstance', { duplicatingSessionId: 'existing' });
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() => result.current(...args({ 4: `${NSM}\n\nBe terse.` })));
		expect(fakeCreate.mock.calls[0][4]).toBe('Be terse.');
		expect(prepare).not.toHaveBeenCalled();
	});

	it('prepares memory first, creates with the naming line set, then finishes for that exact id', async () => {
		openAsMemoryAgent();
		const order: string[] = [];
		prepare.mockImplementation(async () => {
			order.push('prepare');
			return { success: true, memoryName: 'Dev', output: '' };
		});
		const create = vi.fn(async (...a: CreateSessionArgs) => {
			order.push('create');
			return fakeCreate(...a);
		});
		finish.mockImplementation(async () => {
			order.push('finish');
			return { success: true, memoryName: 'Dev', output: '' };
		});
		const { result } = renderHook(() => useMemoryAgentCreate(create));
		await act(() => result.current(...args({ 4: 'Be terse.' })));
		expect(order).toEqual(['prepare', 'create', 'finish']);
		expect(prepare).toHaveBeenCalledWith({
			cwd: '/repo',
			agentName: 'Dev',
			toolType: 'claude-code',
		});
		expect(create.mock.calls[0][4]).toBe(`${NSM}\n\nBe terse.`);
		expect(finish).toHaveBeenCalledWith({
			cwd: '/repo',
			memoryName: 'Dev',
			agentId: 'new-agent', // not 'existing', although it shares the folder
		});
		expect(agent()?.newSessionMessage).toBe(`${NSM}\n\nBe terse.`);
	});

	it('gives the reserved name back when creation was refused', async () => {
		openAsMemoryAgent();
		const refused = vi.fn(async () => undefined);
		const { result } = renderHook(() => useMemoryAgentCreate(refused));
		await act(() => result.current(...args()));
		expect(finish).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledWith({ cwd: '/repo', memoryName: 'Dev' });
	});

	it('binds an agent that was added although creation reported no id', async () => {
		openAsMemoryAgent();
		const addedThenFailed = vi.fn(async (...a: CreateSessionArgs) => {
			await fakeCreate(...a);
			return undefined;
		});
		const { result } = renderHook(() => useMemoryAgentCreate(addedThenFailed));
		await act(() => result.current(...args()));
		expect(release).not.toHaveBeenCalled();
		expect(finish).toHaveBeenCalledWith({ cwd: '/repo', memoryName: 'Dev', agentId: 'new-agent' });
	});

	it('skips memory for an SSH remote agent and creates it without a copied naming line', async () => {
		openAsMemoryAgent();
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() =>
			result.current(
				...args({
					4: combineSessionMessages(NSM, 'Be terse.'),
					11: { enabled: true, remoteId: 'r1' },
				})
			)
		);
		expect(prepare).not.toHaveBeenCalled();
		expect(fakeCreate.mock.calls[0][4]).toBe('Be terse.');
	});

	it('creates the agent without memory (or a copied naming line) when prepare fails', async () => {
		openAsMemoryAgent();
		prepare.mockResolvedValue({ success: false, memoryName: '', output: '', error: 'no bash' });
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() => result.current(...args({ 4: combineSessionMessages(NSM, 'Be terse.') })));
		expect(fakeCreate.mock.calls[0][4]).toBe('Be terse.');
		expect(finish).not.toHaveBeenCalled();
	});

	it('says why when the memory calls themselves throw', async () => {
		openAsMemoryAgent();
		const toasts = () => useNotificationStore.getState().toasts.map((t) => t.message);
		prepare.mockRejectedValue(new Error('No handler registered'));
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() => result.current(...args()));
		expect(toasts().some((m) => /memory setup did not run \(.*No handler registered/.test(m))).toBe(
			true
		);
		prepare.mockResolvedValue({ success: true, memoryName: 'Dev', output: '' });
		finish.mockRejectedValue(new Error('channel closed'));
		await act(() => result.current(...args()));
		expect(toasts().some((m) => /memory setup did not finish \(.*channel closed/.test(m))).toBe(
			true
		);
	});

	it('takes only the naming line back out when finish fails, keeping later edits', async () => {
		openAsMemoryAgent();
		finish.mockImplementation(async () => {
			// The user edits the message while finish runs.
			useSessionStore
				.getState()
				.setSessions((prev) =>
					prev.map((s) =>
						s.id === 'new-agent' ? { ...s, newSessionMessage: `${s.newSessionMessage} Edited.` } : s
					)
				);
			return { success: false, memoryName: 'Dev', output: '', error: 'boom' };
		});
		const { result } = renderHook(() => useMemoryAgentCreate(fakeCreate));
		await act(() => result.current(...args({ 4: 'Be terse.' })));
		expect(agent()?.newSessionMessage).toBe('Be terse. Edited.');
	});
});
