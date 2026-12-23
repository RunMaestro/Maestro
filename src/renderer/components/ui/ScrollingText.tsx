/**
 * ScrollingText - one line of text that scrolls sideways when it is too long
 * for its box, so the whole line can be read. Text that fits stays still and
 * follows the parent's `text-align`.
 *
 * Put it inside the element that owns the type (a heading, a table cell). It
 * takes the full width of that element and inherits every font property:
 *
 * ```tsx
 * <h2 className="text-center"><ScrollingText text={title} /></h2>
 * ```
 *
 * The scroll is a loop over two copies of the text. Only the first is exposed
 * to assistive technology and to selection. Hovering holds the text still. It
 * also holds while the window is not in front (`html.motion-paused`, see
 * `utils/motionPause.ts`), and under `prefers-reduced-motion` the text is cut
 * with an ellipsis instead. The full text is always in the tooltip.
 *
 * This is moving text. `MarqueeSign` is the theatre's bulb-rimmed board.
 */

import { useRef, type CSSProperties } from 'react';
import { useElementSize } from '../../hooks/ui/useElementWidth';
import './ScrollingText.css';

/**
 * Sets the loop's length from the text's, so a longer line takes longer instead
 * of racing. The rest at the start of each loop is part of that length.
 */
const SCROLL_PX_PER_SECOND = 45;

export interface ScrollingTextProps {
	text: string;
}

export function ScrollingText({ text }: ScrollingTextProps) {
	// Keyed by the text: new text is measured afresh and scrolls from its start,
	// not from wherever the last one had got to.
	return <ScrollingLine key={text} text={text} />;
}

function ScrollingLine({ text }: ScrollingTextProps) {
	const boxRef = useRef<HTMLSpanElement>(null);
	const textRef = useRef<HTMLSpanElement>(null);
	const boxWidth = useElementSize(boxRef).width;
	const textWidth = useElementSize(textRef).width;
	const overflows = textWidth > boxWidth;

	return (
		<span
			ref={boxRef}
			className="scrolling-text"
			title={text}
			data-overflows={overflows}
			style={
				overflows
					? ({
							'--scrolling-text-duration': `${textWidth / SCROLL_PX_PER_SECOND}s`,
						} as CSSProperties)
					: undefined
			}
		>
			<span className="scrolling-text-track">
				<span ref={textRef} className="scrolling-text-copy">
					{text}
				</span>
				{overflows && (
					<span aria-hidden="true" className="scrolling-text-copy scrolling-text-copy--repeat">
						{text}
					</span>
				)}
			</span>
		</span>
	);
}
