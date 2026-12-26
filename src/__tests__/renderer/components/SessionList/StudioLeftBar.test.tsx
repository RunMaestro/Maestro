import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { StudioAttention } from '../../../../renderer/components/SessionList/StudioAttention';
import { StudioProjectThreadsSection } from '../../../../renderer/components/SessionList/StudioProjectThreadsSection';
import { StudioRow } from '../../../../renderer/components/SessionList/StudioRow';
import type { SessionItemDisplayPrefs } from '../../../../renderer/components/SessionItem';
import { useStudioAttention } from '../../../../renderer/hooks/session/useStudioAttention';
import { useStudioThreadsStore } from '../../../../renderer/stores/studioThreadsStore';
import type { Session } from '../../../../renderer/types';
import { studioStatusIn } from '../../../../renderer/utils/studioStatus';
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
