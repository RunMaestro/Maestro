/**
 * A card held for a context translation review stays small whatever its stored reason is. One
 * stored 925,190-character reason once filled the whole chat.
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { QueuedItemsList } from '../../../renderer/components/QueuedItemsList';
import type { QueuedItem } from '../../../renderer/types';
import { TRANSLATION_HOLD_REASON_MAX_CHARS } from '../../../shared/maestro-lib/translation/limitations';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const item: QueuedItem = {
	id: 'q1',
	timestamp: 1,
	tabId: 'tab-1',
	type: 'message',
	text: 'Continue the benchmark',
	paused: true,
	translationHold: {
		provider: 'codex',
		reason: 'malformed-native-record: Native record 1 cannot be parsed. '.repeat(10_063),
	},
};

describe('QueuedItemsList translation hold', () => {
	it('bounds an oversized reason and its tooltips, and leaves the review as the way in', () => {
		const onReview = vi.fn();
		renderWithLayerStack(
			<QueuedItemsList executionQueue={[item]} theme={mockTheme} onReviewTranslation={onReview} />
		);

		const shown = screen.getByTestId('queued-translation-hold-reason').textContent ?? '';
		expect(shown).toMatch(/^malformed-native-record: /);
		expect(shown.length).toBeLessThanOrEqual(TRANSLATION_HOLD_REASON_MAX_CHARS);
		const titles = [...document.querySelectorAll('[title]')].map((el) => el.getAttribute('title'));
		expect(Math.max(...titles.map((title) => title?.length ?? 0))).toBeLessThan(
			TRANSLATION_HOLD_REASON_MAX_CHARS + 100
		);
		expect(screen.getByText('Continue the benchmark')).toBeInTheDocument();

		fireEvent.click(screen.getByTestId('queued-review-translation'));
		expect(onReview).toHaveBeenCalledWith(item);
	});
});
