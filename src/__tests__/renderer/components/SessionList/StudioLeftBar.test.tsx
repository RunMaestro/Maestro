import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { StudioAttention } from '../../../../renderer/components/SessionList/StudioAttention';
import { StudioProjectThreadsSection } from '../../../../renderer/components/SessionList/StudioProjectThreadsSection';
import { StudioPulse } from '../../../../renderer/components/SessionList/StudioPulse';
import { StudioRow } from '../../../../renderer/components/SessionList/StudioRow';
import type { SessionItemDisplayPrefs } from '../../../../renderer/components/SessionItem';
import { useStudioAttention } from '../../../../renderer/hooks/session/useStudioAttention';
import { useStudioThreadsStore } from '../../../../renderer/stores/studioThreadsStore';
import type { LogEntry, Session } from '../../../../renderer/types';
import {
	studioAttentionReason,
	studioHeaderTone,
	studioStatusIn,
	tabHasCompletedReply,
} from '../../../../renderer/utils/studioStatus';
import { createMockAITab } from '../../../helpers/mockTab';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const thread = (name: string, overrides: Partial<Session> = {}) =>
	createMockSession({
		id: name,
		name,
		sessionKind: 'conversation',
		projectRoot: '/work/billing',
		cwd: '/work/billing',
		aiTabs: [createMockAITab({ id: `${name}-tab`, hasUnread: true })],
		...overrides,
	});
const idle = { batchSessionIds: new Set<string>(), stuckOutageIds: new Set<string>() };
const statusOf = (session: Session) => studioStatusIn(session, idle, false);
const row = (session: Session, isActive = false, reason?: string) => (
	<StudioRow
		key={session.id}
		session={session}
		theme={mockTheme}
		prefs={{} as SessionItemDisplayPrefs}
		status={studioStatusIn(session, idle, isActive)}
		age="3h"
		isActive={isActive}
		reason={reason}
		onSelect={vi.fn()}
		onContextMenu={vi.fn()}
	/>
);

beforeEach(() => {
	useStudioThreadsStore.setState({ collapsedProjects: {}, projectFolders: [] });
});

describe('a row says its state in words, not only by a mark', () => {
	it.each([
		['failed even while its failure is unread', { state: 'error' as const }, 'Failed'],
		[
			'waiting while its turn is still open',
			{
				state: 'waiting_input' as const,
				aiTabs: [createMockAITab({ id: 'open', state: 'busy' })],
			},
			'Needs you',
		],
		['unread', {}, 'Unread'],
	])('%s', (_case, overrides, word) => {
		render(row(thread('Rebase', overrides)));
		expect(screen.getByRole('button', { name: new RegExp(`^Rebase ?${word}`) })).toBeTruthy();
	});

	it('has no news to tell while its thread is open', () => {
		render(row(thread('Notes'), true));
		expect(screen.getByRole('button', { name: /^Notes ?3h$/ })).toBeTruthy();
	});
});

it('keeps saying who needs you while the shortcut numbers show', () => {
	render(
		<StudioRow
			session={thread('Rebase', { state: 'waiting_input' })}
			theme={mockTheme}
			prefs={{} as SessionItemDisplayPrefs}
			status="waiting"
			age="3h"
			isActive={false}
			jumpNumber="1"
			onSelect={vi.fn()}
			onContextMenu={vi.fn()}
		/>
	);
	expect(screen.getByRole('button', { name: /^Rebase ?Needs you ?1$/ })).toBeTruthy();
});

it('says a chat failed while another chat of the agent still works, and not once it runs again', () => {
	const agentError = { type: 'unknown', message: 'Boom', timestamp: 1 } as Session['agentError'];
	const agent = (failedTab: 'idle' | 'busy') =>
		thread('Agent', {
			state: 'error',
			agentError,
			aiTabs: [
				createMockAITab({ id: 'failed', state: failedTab, agentError }),
				createMockAITab({ id: 'working', state: 'busy' }),
			],
		});
	expect(statusOf(agent('idle'))).toBe('failed');
	expect(statusOf(agent('busy'))).toBe('working');
});

it('reads what an agent wants from each of its chats, not from the last one', () => {
	const step = (
		source: LogEntry['source'],
		text: string,
		status?: 'running' | 'completed'
	): LogEntry => ({
		id: `${source}-${text}`,
		timestamp: 1,
		source,
		text,
		...(status && { metadata: { toolState: { status } } }),
	});
	const agent = (...otherChat: LogEntry[]) =>
		thread('Agent', {
			state: 'waiting_input',
			aiTabs: [
				createMockAITab({
					id: 'asks',
					logs: [step('user', 'Go'), step('tool', 'Bash', 'running')],
				}),
				createMockAITab({ id: 'other', logs: [step('user', 'Hi'), ...otherChat] }),
			],
		});
	expect(studioAttentionReason(agent(), 'waiting')).toBe('Wants to run a command');
	expect(studioAttentionReason(agent(step('tool', 'Edit', 'running')), 'waiting')).toBe(
		'Waiting for your answer'
	);
});

it('says every hidden state on a collapsed project, apart from its thread count', () => {
	const threads = [
		thread('Export'),
		thread('Rotate keys', { state: 'error' }),
		thread('Migrate', { state: 'error' }),
		thread('Rebase', { state: 'waiting_input' }),
	];
	render(
		<StudioProjectThreadsSection
			theme={mockTheme}
			projects={[
				{
					key: 'billing',
					path: '/work/billing',
					name: 'billing',
					threads,
					held: threads,
					lastActivityAt: 0,
					saved: false,
					canCreateQuickThread: true,
					olderCount: 0,
					showsOlder: false,
				},
			]}
			isActive={() => false}
			statusOf={statusOf}
			renderThread={(session) => row(session)}
			onToggleOlder={vi.fn()}
		/>
	);
	fireEvent.click(screen.getByRole('button', { name: 'billing' }));
	expect(screen.queryByText('Rotate keys')).toBeNull();
	expect(
		screen.getByRole('button', { name: /billing ?Needs you ?2 ?Failed ?Unread ?4 threads/ })
	).toHaveAttribute('aria-expanded', 'false');
});

describe('the group that waits for you', () => {
	const failed = (name: string) => thread(name, { state: 'error' });
	const waiting = (name: string) => thread(name, { state: 'waiting_input' });
	const names = (result: { current: ReturnType<typeof useStudioAttention> }) =>
		result.current.map(({ session }) => session.name);

	it('adds a newcomer after those already waiting, and keeps failures behind them', () => {
		const { result, rerender } = renderHook(
			({ sessions }) => useStudioAttention(sessions, statusOf, false),
			{ initialProps: { sessions: [waiting('B'), failed('X'), thread('A')] } }
		);
		expect(names(result)).toEqual(['B', 'X']);
		rerender({ sessions: [waiting('A'), waiting('B'), failed('X')] });
		expect(names(result)).toEqual(['B', 'A', 'X']);
		rerender({ sessions: [waiting('A'), thread('B'), failed('X')] });
		expect(names(result)).toEqual(['A', 'X']);
	});

	it('neither admits nor drops a row while the pointer or keyboard is in the list', () => {
		const { result, rerender } = renderHook(
			({ sessions, held }) => useStudioAttention(sessions, statusOf, held),
			{ initialProps: { sessions: [waiting('A'), thread('B')], held: false } }
		);
		rerender({ sessions: [thread('A'), waiting('B')], held: true });
		expect(names(result)).toEqual(['A']);
		rerender({ sessions: [thread('A'), waiting('B')], held: false });
		expect(names(result)).toEqual(['B']);
	});

	it('draws three and counts the rest by what they want', () => {
		const items = [waiting('A'), waiting('B'), waiting('C'), waiting('D'), failed('X')].map(
			(session) => ({ session, kind: statusOf(session) as 'waiting' | 'failed' })
		);
		render(
			<StudioAttention
				items={items}
				open={false}
				onToggleOpen={vi.fn()}
				renderRow={(session, reason) => row(session, false, reason)}
			/>
		);
		expect(screen.queryByText('D')).toBeNull();
		expect(screen.getByRole('button', { name: '1 more needs you, 1 failed' })).toBeTruthy();
	});
});

describe('StudioPulse and header status parity', () => {
	it('deduplicates Pianola-watched waiting threads, shows retries, and delegates jump via onSelectThread', () => {
		const watchedWaiting = thread('WatchedWait', { state: 'waiting_input' });
		const unwatchedWaiting = thread('UnwatchedWait', { state: 'waiting_input' });
		const retrying = thread('RetryingThread');
		const onSelectThread = vi.fn();
		const statusWithRetry = (s: Session) => (s.id === 'RetryingThread' ? 'retrying' : statusOf(s));

		render(
			<StudioPulse
				sessions={[watchedWaiting, unwatchedWaiting, retrying]}
				statusOf={statusWithRetry}
				pianolaWatchedIds={new Set([watchedWaiting.id])}
				onSelectThread={onSelectThread}
			/>
		);

		const waitPill = screen.getByRole('button', { name: /1 waiting/i });
		expect(waitPill).toBeTruthy();
		expect(screen.getByRole('button', { name: /1 retrying/i })).toBeTruthy();
		fireEvent.click(waitPill);
		expect(onSelectThread).toHaveBeenCalledWith(unwatchedWaiting.id);
	});

	it('keeps an excluded worktree visible in StudioPulse even when its parent is watched by Pianola', () => {
		const parent = thread('ParentAgent', { state: 'idle' });
		const excludedWorktree = thread('ExcludedWorktree', {
			parentSessionId: parent.id,
			state: 'waiting_input',
		});
		const onSelectThread = vi.fn();

		render(
			<StudioPulse
				sessions={[parent, excludedWorktree]}
				statusOf={statusOf}
				pianolaWatchedIds={new Set([parent.id])}
				onSelectThread={onSelectThread}
			/>
		);

		const waitPill = screen.getByRole('button', { name: /1 waiting/i });
		expect(waitPill).toBeTruthy();
		fireEvent.click(waitPill);
		expect(onSelectThread).toHaveBeenCalledWith(excludedWorktree.id);
	});

	it('treats scheduled Auto Run resumes as retrying and does not mark empty deferred tabs as done', () => {
		const emptyDeferred = thread('Deferred', {
			deferredContent: { tabIds: ['Deferred-tab'], shell: false },
			aiTabs: [createMockAITab({ id: 'Deferred-tab', logs: [] })],
		});
		expect(tabHasCompletedReply(emptyDeferred, emptyDeferred.aiTabs[0])).toBe(false);
		expect(studioHeaderTone(emptyDeferred, emptyDeferred.aiTabs[0], false, true, true)).toBe(
			'retrying'
		);
		expect(studioHeaderTone(emptyDeferred, emptyDeferred.aiTabs[0], false, true, false)).toBe(
			'failed'
		);
	});
});
