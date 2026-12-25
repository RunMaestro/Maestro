import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { StudioProjectThreadsSection } from '../../../../renderer/components/SessionList/StudioProjectThreadsSection';
import { useStudioThreadsStore } from '../../../../renderer/stores/studioThreadsStore';
import type { Session } from '../../../../renderer/types';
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

const renderSection = (conversations: Session[], activeSessionId = 'none') =>
	render(
		<StudioProjectThreadsSection
			theme={mockTheme}
			conversations={conversations}
			getWorktreeChildren={() => []}
			worktreeChildrenFor={() => []}
			renderWorktreeChildren={() => null}
			attention={{ batchSessionIds: new Set(), stuckOutageIds: new Set() }}
			activeSessionId={activeSessionId}
			activeGroupChatId={null}
			onSelectSession={vi.fn()}
		/>
	);

beforeEach(() => {
	useStudioThreadsStore.setState({ collapsedProjects: {}, projectFolders: [] });
});

describe('StudioProjectThreadsSection', () => {
	it('says a thread failed even while its failure is unread', () => {
		renderSection([thread('Rotate keys', { state: 'error' })]);
		const row = screen.getByRole('button', { name: /^Rotate keys ?Failed/ });
		expect(within(row).queryByText('Unread')).not.toBeInTheDocument();
	});

	it('says a thread is waiting on the user while its turn is still open', () => {
		renderSection([
			thread('Rebase', {
				state: 'waiting_input',
				aiTabs: [createMockAITab({ id: 'rebase-tab', state: 'busy' })],
			}),
		]);
		expect(screen.getByRole('button', { name: /^Rebase ?Needs you/ })).toBeInTheDocument();
	});

	it('names unread news in words, and only while the thread is not open', () => {
		renderSection([thread('Export'), thread('Notes')], 'Notes');
		expect(screen.getByRole('button', { name: /^Export ?Unread/ })).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /^Notes ?Unread/ })).not.toBeInTheDocument();
	});

	it('says every hidden state on a collapsed project, apart from its thread count', () => {
		renderSection([
			thread('Export'),
			thread('Rotate keys', { state: 'error' }),
			thread('Migrate', { state: 'error' }),
			thread('Rebase', { state: 'waiting_input' }),
		]);
		fireEvent.click(screen.getByRole('button', { name: 'billing' }));
		expect(screen.queryByText('Rotate keys')).not.toBeInTheDocument();
		const header = screen.getByRole('button', {
			name: /billing ?4 threads ?Needs you ?2 ?Failed ?Unread/,
		});
		expect(header).toHaveAttribute('aria-expanded', 'false');
	});
});
