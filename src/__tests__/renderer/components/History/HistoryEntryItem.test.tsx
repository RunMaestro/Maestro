import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HistoryEntryItem } from '../../../../renderer/components/History/HistoryEntryItem';
import { SemanticMatchLine } from '../../../../renderer/components/SemanticSearch';
import type { HistoryEntry } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

const entry: HistoryEntry = {
	id: 'hit',
	type: 'USER',
	timestamp: 1,
	summary: 'Fixed the login race',
	projectPath: '/project',
};

function renderItem(overrides: Partial<HistoryEntry>, snippet: string) {
	const { container } = render(
		<HistoryEntryItem
			entry={{ ...entry, ...overrides }}
			index={0}
			isSelected={false}
			theme={mockTheme}
			onOpenDetailModal={() => {}}
			matchContent={
				<SemanticMatchLine theme={mockTheme} score={0.47} snippet={snippet} query="login" />
			}
		/>
	);
	return {
		card: container.querySelector<HTMLElement>('[data-history-entry="hit"]')!,
		match: container.querySelector<HTMLElement>('[data-semantic-match]')!,
	};
}

/** True when `a` comes before `b` in document order. */
const precedes = (a: Node, b: Node) =>
	Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('HistoryEntryItem search match', () => {
	afterEach(cleanup);

	it('draws the match inside the card, between the summary and the footer', () => {
		const { card, match } = renderItem({ elapsedTimeMs: 5000 }, 'The token refresh raced.');

		expect(card).toContainElement(match);
		expect(match).toHaveTextContent('47%');
		expect(match).toHaveTextContent('The token refresh raced.');
		expect(precedes(screen.getByText(entry.summary), match)).toBe(true);
		expect(precedes(match, screen.getByTestId('history-entry-footer'))).toBe(true);
	});

	it('keeps the score in the card when the hit has no snippet and the entry has no footer', () => {
		const { card, match } = renderItem({}, '');

		expect(card).toContainElement(match);
		expect(match).toHaveTextContent('47%');
		expect(screen.queryByTestId('history-entry-footer')).toBeNull();
	});
});
