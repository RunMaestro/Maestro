import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { BriefingEntry } from '../../../../renderer/components/PianolaDashboard/briefing';
import { NeedsYou } from '../../../../renderer/components/PianolaDashboard/NeedsYou';
import { AskCard } from '../../../../renderer/components/PianolaDashboard/ProgramItems';
import type { AskRow } from '../../../../renderer/components/PianolaDashboard/programs';
import { subscribeToInAppDeepLinks } from '../../../../renderer/utils/openMaestroLink';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/components/PianolaDashboard/usePianolaFeed', () => ({
	changePianolaAttention: vi.fn().mockResolvedValue(undefined),
	refreshPianolaFeed: vi.fn().mockResolvedValue(undefined),
}));

const entryA: BriefingEntry = {
	type: 'prompt',
	key: 'prompt:agent-a:tab-a',
	name: 'Agent Alpha',
	line: 'Needs confirmation A',
	since: 1000,
	agentId: 'agent-a',
	tabId: 'tab-a',
	prompt: {
		key: 'prompt:agent-a:tab-a',
		agentId: 'agent-a',
		tabId: 'tab-a',
		agentName: 'Agent Alpha',
		text: 'Needs confirmation A',
		since: 1000,
	},
};

const entryB: BriefingEntry = {
	type: 'prompt',
	key: 'prompt:agent-b:tab-b',
	name: 'Agent Beta',
	line: 'Needs confirmation B',
	since: 2000,
	agentId: 'agent-b',
	tabId: 'tab-b',
	prompt: {
		key: 'prompt:agent-b:tab-b',
		agentId: 'agent-b',
		tabId: 'tab-b',
		agentName: 'Agent Beta',
		text: 'Needs confirmation B',
		since: 2000,
	},
};

describe('NeedsYou keyboard triage', () => {
	it('preserves focus inside the inbox list across j/k switches so subsequent keys and o work', () => {
		const onOpen = vi.fn();
		const { container } = render(
			<NeedsYou
				theme={mockTheme}
				entries={[entryA, entryB]}
				approval={null}
				decisions={[]}
				rules={[]}
				onOpen={onOpen}
				onMakeRule={vi.fn()}
				onEditRule={vi.fn()}
			/>
		);

		const list = container.querySelector('ul.pnl-only')!;
		const openBtnA = screen.getByRole('button', { name: 'Open chat' });
		openBtnA.focus();
		expect(document.activeElement).toBe(openBtnA);

		// Press j while focus is inside card A; card A collapses and card B opens with focus kept in list.
		fireEvent.keyDown(document.activeElement!, { key: 'j' });
		expect(screen.getByText('Needs confirmation B')).toBeInTheDocument();
		expect(list.contains(document.activeElement)).toBe(true);

		// Press o on the currently focused element to open Agent Beta's chat.
		fireEvent.keyDown(document.activeElement!, { key: 'o' });
		expect(onOpen).toHaveBeenCalledWith('agent-b', 'tab-b');

		// Press k to navigate back to Agent Alpha while focus stays inside the list.
		fireEvent.keyDown(document.activeElement!, { key: 'k' });
		expect(list.contains(document.activeElement)).toBe(true);
		fireEvent.keyDown(document.activeElement!, { key: 'o' });
		expect(onOpen).toHaveBeenCalledWith('agent-a', 'tab-a');
	});
});

describe('AskCard', () => {
	const ask: AskRow = {
		id: 'ask-1',
		title: 'Where should it go?',
		detail: 'Plain text',
		severity: 'medium',
		options: [
			{ label: 'Deploy to staging', value: 'staging', recommended: true },
			{ label: 'Hold', value: 'hold' },
		],
		since: 1000,
		updatedAt: '2026-10-01T00:00:00Z',
	};
	const show = (extra: Partial<AskRow> = {}) =>
		render(<AskCard ask={{ ...ask, ...extra }} theme={mockTheme} onOpen={vi.fn()} />);
	const resolveAsk = () => vi.mocked(window.maestro.pianola.resolveAsk);
	beforeEach(() => {
		resolveAsk().mockClear();
	});

	it('records an option with the note on one click', async () => {
		show();
		fireEvent.click(screen.getByRole('button', { name: 'Add a note' }));
		fireEvent.change(screen.getByPlaceholderText('Note'), { target: { value: 'after lunch' } });
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: /Deploy to staging/ }));
		});
		expect(resolveAsk()).toHaveBeenCalledExactlyOnceWith(
			'ask-1',
			'staging',
			'after lunch',
			ask.updatedAt
		);
	});

	it('only selects an option of an urgent ask until Decide is pressed', async () => {
		show({ severity: 'critical' });
		fireEvent.click(screen.getByRole('button', { name: 'Hold' }));
		expect(resolveAsk()).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Decide' }));
		});
		expect(resolveAsk()).toHaveBeenCalledExactlyOnceWith('ask-1', 'hold', undefined, ask.updatedAt);
	});

	it('drops a picked answer when the question is replaced, and keeps it when only repeated', () => {
		const view = (extra: Partial<AskRow>) => {
			const row = { ...ask, severity: 'critical' as const, ...extra };
			return (
				<NeedsYou
					theme={mockTheme}
					entries={[
						{ type: 'ask', key: 'ask:1', name: 'Pianola', line: row.title, since: 1, ask: row },
					]}
					approval={null}
					decisions={[]}
					rules={[]}
					onOpen={vi.fn()}
					onMakeRule={vi.fn()}
					onEditRule={vi.fn()}
				/>
			);
		};
		const { rerender } = render(view({}));
		fireEvent.click(screen.getByRole('button', { name: 'Hold' }));
		rerender(view({ updatedAt: '2026-10-01T00:01:00Z' }));
		expect(screen.getByRole('textbox')).toHaveValue('hold');
		// The same options with their fields in another order are still the same question.
		const reordered = ask.options?.map(
			(option) => Object.fromEntries(Object.entries(option).reverse()) as typeof option
		);
		rerender(view({ options: reordered, updatedAt: '2026-10-01T00:01:30Z' }));
		expect(screen.getByRole('textbox')).toHaveValue('hold');
		rerender(view({ title: 'Delete the backups?', updatedAt: '2026-10-01T00:02:00Z' }));
		expect(screen.getByRole('textbox')).toHaveValue('');
	});

	it('renders Markdown in the detail, follows a maestro link, and keeps bare tags readable', () => {
		const followed = vi.fn();
		const unsubscribe = subscribeToInAppDeepLinks(followed);
		show({ detail: '**Blocked** on <name>, see [the chat](maestro://session/a1/tab/t1)' });
		expect(screen.getByText('Blocked').tagName).toBe('STRONG');
		expect(screen.getByText(/<name>/)).toBeInTheDocument();
		fireEvent.click(screen.getByText('the chat'));
		unsubscribe();
		expect(followed).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'a1', tabId: 't1' })
		);
	});
});
