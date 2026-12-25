import type { CSSProperties } from 'react';
import { layoutWordmark, WORDMARK_TEXT } from '../../../shared/wordmark';

export interface WordmarkProps {
	/** Size (a font-size class, the mark is 1em tall) and any layout classes. */
	className?: string;
	/** Colour and layout only. */
	style?: CSSProperties;
	/** Rendered element. `h1` for a page's own heading, `span` inside chrome. */
	as?: 'h1' | 'h2' | 'span' | 'div';
	testId?: string;
}

const { widthEm, viewBox, letters } = layoutWordmark();

/**
 * The MAESTRO wordmark.
 *
 * Exists so the brand mark is rendered from ONE place. It is drawn as outlines
 * (see src/shared/wordmark.ts), so it never waits on a font file and never
 * follows the user's interface font: the boot splash and the running app show
 * the same shape from the first paint.
 *
 * Size is not fixed here - a header and an About screen legitimately draw the
 * same mark at different scales, so that arrives via `className`.
 */
export function Wordmark({ className = '', style, as: Tag = 'span', testId }: WordmarkProps) {
	return (
		<Tag
			className={`inline-flex items-center ${className}`.trim()}
			data-testid={testId}
			style={style}
		>
			<svg
				role="img"
				aria-label={WORDMARK_TEXT}
				viewBox={viewBox}
				width={`${widthEm}em`}
				height="1em"
				fill="currentColor"
				className="shrink-0"
			>
				{letters.map(({ x, d }) => (
					<path key={x} transform={`translate(${x} 0)`} d={d} />
				))}
			</svg>
		</Tag>
	);
}

export default Wordmark;
