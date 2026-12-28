/**
 * ShowMoreButton
 *
 * The centered "Show N more (M hidden)" control under a Usage Dashboard list
 * that reveals its rows a page at a time, or "Show N more" when one click
 * reveals them all (no `pageSize`). When nothing is hidden it renders
 * "Show fewer" if the caller passes `onCollapse`, and nothing otherwise.
 */

import { memo } from 'react';
import type { Theme } from '../../types';
import { formatNumber } from '../../../shared/formatters';

interface ShowMoreButtonProps {
	/** Rows not yet shown. */
	hidden: number;
	/** Rows one click reveals (the list's page size). Omit when one click reveals every row. */
	pageSize?: number;
	onShowMore: () => void;
	/** Offered once every row is shown, to fold the list back to its first page. */
	onCollapse?: () => void;
	theme: Theme;
	testId?: string;
}

export const ShowMoreButton = memo(function ShowMoreButton({
	hidden,
	pageSize,
	onShowMore,
	onCollapse,
	theme,
	testId,
}: ShowMoreButtonProps) {
	if (hidden <= 0 && !onCollapse) return null;
	const showMoreLabel =
		pageSize === undefined
			? `Show ${formatNumber(hidden)} more`
			: `Show ${formatNumber(Math.min(hidden, pageSize))} more (${formatNumber(hidden)} hidden)`;
	return (
		<div className="flex justify-center mt-3">
			<button
				type="button"
				onClick={hidden > 0 ? onShowMore : onCollapse}
				className="px-3 py-1 rounded text-xs border"
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				data-testid={testId}
			>
				{hidden > 0 ? showMoreLabel : 'Show fewer'}
			</button>
		</div>
	);
});
