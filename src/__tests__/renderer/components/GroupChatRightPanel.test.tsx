/**
 * Tests for the Participants tab of GroupChatRightPanel: which live output
 * buffer each card's Peek panel shows.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { GroupChatRightPanel } from '../../../renderer/components/GroupChatRightPanel';
import { DEFAULT_SHORTCUTS } from '../../../renderer/constants/shortcuts';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import {
	MODERATOR_LIVE_OUTPUT_NAME,
	type GroupChatParticipant,
} from '../../../shared/group-chat-types';
import { mockTheme } from '../../helpers/mockTheme';

const NO_OUTPUT = '(no live output yet)';

function assistantLine(text: string): string {
	return `${JSON.stringify({
		type: 'assistant',
		message: { content: [{ type: 'text', text }] },
	})}\n`;
}

async function renderPanel(participants: GroupChatParticipant[]) {
	render(
		<GroupChatRightPanel
			theme={mockTheme}
			groupChatId="gc-1"
			participants={participants}
			participantStates={new Map()}
			isOpen
			onToggle={() => {}}
			width={300}
			setWidthState={() => {}}
			shortcuts={DEFAULT_SHORTCUTS}
			moderatorAgentId="claude-code"
			moderatorSessionId="group-chat-gc-1-moderator"
			moderatorState="busy"
			historyEntries={[]}
			isLoadingHistory={false}
			costs={{ totalUsd: 0, byParticipant: {}, estimated: new Set(), incomplete: new Set() }}
			activeTab="participants"
			onTabChange={() => {}}
		/>
	);
	// Let the color preferences load on mount settle.
	await act(async () => {});
}

describe('GroupChatRightPanel peek', () => {
	beforeEach(() => {
		useGroupChatStore.setState({ participantLiveOutput: new Map() });
	});

	it("shows the moderator's live output as it streams", async () => {
		await renderPanel([]);
		fireEvent.click(screen.getByRole('button', { name: 'Peek at live output' }));
		expect(screen.getByText(NO_OUTPUT)).toBeInTheDocument();

		act(() =>
			useGroupChatStore
				.getState()
				.appendParticipantLiveOutput(
					`gc-1:${MODERATOR_LIVE_OUTPUT_NAME}`,
					assistantLine('choosing an agent')
				)
		);

		expect(screen.getByText(/choosing an agent/)).toBeInTheDocument();
		expect(screen.queryByText(NO_OUTPUT)).not.toBeInTheDocument();
	});

	it('does not show a participant named "Moderator" on the moderator card', async () => {
		useGroupChatStore.setState({
			participantLiveOutput: new Map([['gc-1:Moderator', assistantLine('participant work')]]),
		});
		await renderPanel([
			{ name: 'Moderator', agentId: 'claude-code', sessionId: 'participant-1', addedAt: 0 },
		]);

		// The moderator card is always first.
		const [moderatorPeek, participantPeek] = screen.getAllByRole('button', {
			name: 'Peek at live output',
		});
		fireEvent.click(moderatorPeek);
		expect(screen.getByText(NO_OUTPUT)).toBeInTheDocument();
		expect(screen.queryByText(/participant work/)).not.toBeInTheDocument();

		fireEvent.click(participantPeek);
		expect(screen.getByText(/participant work/)).toBeInTheDocument();
	});
});
