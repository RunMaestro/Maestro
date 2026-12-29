import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BriefingEntry } from '../../../../renderer/components/PianolaDashboard/briefing';
import { NeedsYou } from '../../../../renderer/components/PianolaDashboard/NeedsYou';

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
