import type { CSSProperties, ReactNode } from 'react';
import type { Theme } from '../../../types';

export interface SectionCardProps {
	theme: Theme;
	children: ReactNode;
	className?: string;
	/**
	 * Draw a hairline between the card's rows. For a card whose rows are separate
	 * settings (a title, its description and its control each), where spacing
	 * alone lets one row's description read as the next row's title.
	 */
	divided?: boolean;
	'data-setting-id'?: string;
	testId?: string;
}

/**
 * The rows of a `divided` card. A child selector, not a wrapper per row, so a
 * row that renders nothing draws no line. The line takes its color from the
 * card's own variable, set from the theme below.
 */
const DIVIDED_ROWS_CLASS =
	'[&>*+*]:mt-3 [&>*+*]:pt-3 [&>*+*]:border-t [&>*+*]:border-[color:var(--settings-card-divider)]';

export function SectionCard({
	theme,
	children,
	className,
	divided = false,
	'data-setting-id': dataSettingId,
	testId,
}: SectionCardProps) {
	const rows = className ?? (divided ? '' : 'space-y-3');
	const style: CSSProperties = {
		borderColor: theme.colors.border,
		backgroundColor: theme.colors.bgMain,
		...(divided ? { ['--settings-card-divider' as string]: theme.colors.border } : {}),
	};
	return (
		<div
			data-setting-id={dataSettingId}
			data-testid={testId}
			className={`p-3 rounded border ${divided ? DIVIDED_ROWS_CLASS : ''} ${rows}`.trim()}
			style={style}
		>
			{children}
		</div>
	);
}
