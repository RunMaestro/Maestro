import type { CSSProperties, ReactNode } from 'react';
import './GiltFrame.css';

/**
 * The ornate gold frame of the Did You Know art, at any size and thickness.
 *
 * The Did You Know modal stretches one fixed-shape painting
 * (`did-you-know-frame.png`), which only works for a dialog that keeps the
 * painting's proportions. This frame is the same gold cut into sixteen pieces
 * (four corners, four edge cartouches, and a repeating rail tile either side
 * of each cartouche), so it follows a tall, resizable surface without
 * distorting an ornament. Layout lives in `GiltFrame.css`; the pieces are in
 * `assets/gilt-frame/`, cut by `scripts/cut-gilt-frame.py` so they meet with
 * no seam.
 *
 * `thickness` is the TOP rail in CSS pixels. The bottom rail matches it and
 * the side rails come out 4/3 of it. At 48 every piece is drawn 1:1 on a 2x
 * screen, the size the pieces are cut for; thinner rails draw them smaller.
 */
export const GILT_FRAME_DEFAULT_THICKNESS = 22;

type Side = 't' | 'b' | 'l' | 'r';

function Edge({ side }: { side: Side }) {
	return (
		<div className={`gilt-edge gilt-edge--${side}`}>
			<i className="gilt-sp" />
			<i className="gilt-rail" />
			<i className="gilt-orn" />
			<i className="gilt-rail" />
			<i className="gilt-sp" />
		</div>
	);
}

interface GiltFrameBorderProps {
	/** Top rail thickness in px. */
	thickness?: number;
	/**
	 * `inside` paints the frame over the edge of its positioned parent (the
	 * parent must leave that room as padding, which `<GiltFrame>` does).
	 * `outside` hangs it around the parent's box, so the opening is exactly the
	 * parent and nothing inside it is covered. The parent must not clip
	 * overflow, and needs free space around it: the side rails reach about
	 * 4/3 of `thickness`.
	 */
	placement?: 'inside' | 'outside';
	/**
	 * With `outside`: treat `thickness` as the largest rail, and shrink the
	 * frame to the room the viewport leaves around the parent (centred), down
	 * to `minThickness`, so a heavy frame never hangs off a small window.
	 */
	fitToViewport?: boolean;
	/** The thinnest rail `fitToViewport` shrinks to, px. */
	minThickness?: number;
	className?: string;
}

/** The frame alone: decorative, click-through, absolutely positioned. */
export function GiltFrameBorder({
	thickness = GILT_FRAME_DEFAULT_THICKNESS,
	placement = 'inside',
	fitToViewport = false,
	minThickness = 12,
	className = '',
}: GiltFrameBorderProps) {
	const fits = fitToViewport && placement === 'outside';
	const frame = (
		<div
			className={`gilt-frame ${placement === 'outside' ? 'gilt-frame--outside' : ''} ${className}`.trim()}
			style={
				fits
					? ({
							'--gilt-fr-max': `${thickness}px`,
							'--gilt-fr-min': `${minThickness}px`,
						} as CSSProperties)
					: ({ '--gilt-fr': `${thickness}px` } as CSSProperties)
			}
			aria-hidden="true"
			data-testid="gilt-frame"
		>
			<Edge side="t" />
			<Edge side="b" />
			<Edge side="l" />
			<Edge side="r" />
			<i className="gilt-corner gilt-corner--tl" />
			<i className="gilt-corner gilt-corner--tr" />
			<i className="gilt-corner gilt-corner--bl" />
			<i className="gilt-corner gilt-corner--br" />
		</div>
	);
	return fits ? (
		<div className="gilt-fit" aria-hidden="true">
			{frame}
		</div>
	) : (
		frame
	);
}

interface GiltFrameProps {
	children: ReactNode;
	/** Top rail thickness in px. */
	thickness?: number;
	className?: string;
	style?: CSSProperties;
}

/** Anything, framed: the frame takes its room inside this element's box. */
export function GiltFrame({
	children,
	thickness = GILT_FRAME_DEFAULT_THICKNESS,
	className = '',
	style,
}: GiltFrameProps) {
	return (
		<div
			className={`gilt ${className}`.trim()}
			style={{ ...style, '--gilt-fr': `${thickness}px` } as CSSProperties}
		>
			<div className="gilt-body">{children}</div>
			<GiltFrameBorder thickness={thickness} />
		</div>
	);
}
