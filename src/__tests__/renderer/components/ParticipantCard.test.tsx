/**
 * @file ParticipantCard.test.tsx
 * @description The card's actions are icon-only, so the hover overlay is the
 * only visible text that says what each one does.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ParticipantCard } from '../../../renderer/components/ParticipantCard';
import type { GroupChatParticipant } from '../../../shared/group-chat-types';
import { mockTheme } from '../../helpers/mockTheme';

function participant(name: string): GroupChatParticipant {
	return { name, agentId: 'claude-code', sessionId: `group-chat-${name}`, addedAt: 0 };
}

function renderParticipant() {
	const onContextReset = vi.fn();
	const onRemove = vi.fn(() => true);
	render(
		<ParticipantCard
			theme={mockTheme}
			participant={participant('Alice')}
			state="idle"
			groupChatId="chat-1"
			onContextReset={onContextReset}
			onRemove={onRemove}
		/>
	);
	return { onContextReset, onRemove };
}

function hover(name: string): HTMLElement {
	const button = screen.getByRole('button', { name });
	fireEvent.mouseEnter(button.parentElement!);
	return button;
}

describe('ParticipantCard action overlays', () => {
	it.each([
		['Reset context', /summarize the current session and start fresh/i],
		['Remove participant', /from the group chat \(asks you to confirm\)/i],
		['Peek at live output', /show live output/i],
	])('explains %s on hover, with no native tooltip on top', (name, text) => {
		renderParticipant();
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

		const button = hover(name);
		expect(screen.getByRole('tooltip')).toHaveTextContent(text);
		expect(button).not.toHaveAttribute('title');

		fireEvent.mouseLeave(button.parentElement!);
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
	});

	it('asks for confirmation before it removes, as the overlay says', () => {
		const { onRemove } = renderParticipant();

		fireEvent.click(hover('Remove participant'));
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
		expect(onRemove).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
	});

	it('gives the moderator card a Peek overlay that follows the panel state', () => {
		render(
			<ParticipantCard theme={mockTheme} participant={participant('Moderator')} state="idle" />
		);
		expect(screen.getAllByRole('button')).toHaveLength(1);

		const peek = hover('Peek at live output');
		expect(screen.getByRole('tooltip')).toHaveTextContent('Show live output');

		fireEvent.click(peek);
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
		expect(peek).toHaveAttribute('aria-pressed', 'true');

		hover('Peek at live output');
		expect(screen.getByRole('tooltip')).toHaveTextContent('Hide live output');
	});
});
