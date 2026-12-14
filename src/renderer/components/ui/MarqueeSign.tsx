import { useId, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import { useElementSize } from '../../hooks/ui/useElementWidth';
import './MarqueeSign.css';

/**
 * The runmaestro.ai house marquee: a gilt board rimmed with chasing bulbs,
 * under an ornate scrollwork crest, swaying a little on its hangers. Ported
 * from the site's `MarqueeSign` (`src/components/v3/MarqueeSign.tsx` and the
 * `.v3-marquee*` / `.v3-bulbs*` rules of `v3.css`).
 *
 * Two changes from the site. The bulbs are laid out from the board's measured
 * size, so every side holds a whole number of evenly spaced bulbs and none is
 * cut off at a corner (the site repeats a fixed 20px tile, which clips the
 * last bulb of a column). And the colours are fixed rather than themed: the
 * sign is stage dressing and reads the same in every theme.
 *
 * With no children it shows MAESTRO in circus lettering. That face (Maestro
 * Marquee, a subset of Rye, see `assets/theatre/OFL.txt`) holds only those
 * seven capitals, so other text falls back to a serif.
 *
 * Motion: the bulbs chase, the title glows and the sign sways. All of it stops
 * under `prefers-reduced-motion` and while the window is not in front
 * (`html.motion-paused`, see `utils/motionPause.ts`).
 */

/** Centre-to-centre bulb spacing the layout aims for, px. */
const BULB_PITCH = 20;
/** The bulb rows and columns sit this far in from the board's inner edge, px. */
const BULB_INSET = 12;
/** A side's bulbs start this far in from the corner, px. */
const BULB_CORNER = 24;
/** Half a bulb's box (`.marquee-bulbs > i` is 18px), which holds its glow, px. */
export const MARQUEE_BULB_RADIUS = 9;
/** Air between the outer edge of a bulb's glow and the lettering, px. */
const BULB_TEXT_GAP = 6;
/**
 * How deep the bulb ring reaches into the board from its inner edge, px: the
 * inset of the bulb centres, plus a bulb, plus air. The board's padding starts
 * at this depth (`--marquee-ring` in MarqueeSign.css), so the text box sits
 * inside the ring at any font size and no bulb lands on a letter.
 */
export const MARQUEE_RING_DEPTH = BULB_INSET + MARQUEE_BULB_RADIUS + BULB_TEXT_GAP;

interface Bulb {
	x: number;
	y: number;
}

/** Evenly spaced points from `from` to `to`, about `BULB_PITCH` apart, at least two. */
function spread(from: number, to: number): number[] {
	const length = Math.max(0, to - from);
	const gaps = Math.max(1, Math.round(length / BULB_PITCH));
	return Array.from({ length: gaps + 1 }, (_, i) => from + (length * i) / gaps);
}

/**
 * Bulb centres around a board's inner box of `width` x `height`, in order
 * round the rim (top left to right, down the right, bottom right to left, up
 * the left), so alternate bulbs light together and the light chases round.
 */
export function layoutMarqueeBulbs(width: number, height: number): Bulb[] {
	if (width < BULB_CORNER * 2 || height < BULB_CORNER * 2) return [];
	const xs = spread(BULB_CORNER, width - BULB_CORNER);
	const ys = spread(BULB_CORNER, height - BULB_CORNER);
	const top = xs.map((x) => ({ x, y: BULB_INSET }));
	const right = ys.map((y) => ({ x: width - BULB_INSET, y }));
	const bottom = [...xs].reverse().map((x) => ({ x, y: height - BULB_INSET }));
	const left = [...ys].reverse().map((y) => ({ x: BULB_INSET, y }));
	return [...top, ...right, ...bottom, ...left];
}

function Crest() {
	// The gradients are referenced by id, so each sign needs its own.
	const id = useId().replace(/:/g, '');
	const gold = `marquee-crest-gold-${id}`;
	const shade = `marquee-crest-shade-${id}`;
	const profile =
		'M0 110 C 34 110, 46 100, 70 96 C 90 92, 100 84, 118 80 C 138 76, 150 72, 166 56 C 178 44, 186 36, 200 36 C 214 36, 222 44, 234 56 C 250 72, 262 76, 282 80 C 300 84, 310 92, 330 96 C 354 100, 366 110, 400 110 Z';
	return (
		<svg
			className="marquee-sign-crest"
			viewBox="0 0 400 110"
			preserveAspectRatio="none"
			aria-hidden="true"
		>
			<defs>
				<linearGradient id={gold} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" stopColor="#fbe08a" />
					<stop offset="0.5" stopColor="#d9a520" />
					<stop offset="1" stopColor="#9a7018" />
				</linearGradient>
				<linearGradient id={shade} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" stopColor="#7c5a12" />
					<stop offset="1" stopColor="#4a3208" />
				</linearGradient>
			</defs>
			{/* Shadow copy, offset down. */}
			<path d={profile} fill={`url(#${shade})`} transform="translate(0 4)" />
			{/* The pediment: two tiers of scrollwork rising to the rosette. */}
			<path d={profile} fill={`url(#${gold})`} stroke="#5a3d10" strokeWidth="2" />
			{/* Inner rail, following the profile. */}
			<path
				d="M28 108 C 50 104, 64 96, 84 90 C 104 84, 118 80, 140 74 C 158 69, 168 62, 180 50 C 188 42, 194 40, 200 40 C 206 40, 212 42, 220 50 C 232 62, 242 69, 260 74 C 282 80, 296 84, 316 90 C 336 96, 350 104, 372 108"
				fill="none"
				stroke="#2c1850"
				strokeWidth="1.6"
				opacity="0.5"
			/>
			{/* Beading along the inner rail. */}
			<g fill="#fff3c2" opacity="0.9">
				{[52, 76, 100, 124, 148, 252, 276, 300, 324, 348].map((x) => {
					const t = Math.abs(x - 200);
					const y = 108 - Math.max(0, 150 - t) * 0.36;
					return <circle key={x} cx={x} cy={y} r="1.7" />;
				})}
			</g>
			{/* Scroll volutes at the shoulders, curling outward. */}
			<g fill="none" stroke="#5a3d10" strokeWidth="2.4" strokeLinecap="round">
				<path d="M150 78 c -14 0, -22 -12, -12 -20 c 8 -6, 18 0, 14 8 c -3 5, -9 5, -11 0 c -1 -3, 2 -5, 4 -3" />
				<path d="M250 78 c 14 0, 22 -12, 12 -20 c -8 -6, -18 0, -14 8 c 3 5, 9 5, 11 0 c 1 -3, -2 -5, -4 -3" />
				<path d="M92 96 c -10 0, -16 -9, -9 -15 c 6 -4, 13 0, 10 6 c -2 3, -6 3, -7 0" />
				<path d="M308 96 c 10 0, 16 -9, 9 -15 c -6 -4, -13 0, -10 6 c 2 3, 6 3, 7 0" />
			</g>
			{/* Leaf flourishes either side of the rosette. */}
			<g fill="#5a3d10" opacity="0.85">
				<path d="M170 64 c 6 -10, 14 -14, 22 -14 c -4 6, -10 12, -22 14 z" />
				<path d="M230 64 c -6 -10, -14 -14, -22 -14 c 4 6, 10 12, 22 14 z" />
			</g>
			{/* The rosette. */}
			<circle cx="200" cy="62" r="24" fill="#2c1850" stroke="#5a3d10" strokeWidth="2.2" />
			<circle cx="200" cy="62" r="19" fill="none" stroke={`url(#${gold})`} strokeWidth="2.2" />
			<g fill="#f4c430" transform="translate(200 62)">
				<circle r="3.4" />
				{[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
					<ellipse key={a} cx="0" cy="-9.5" rx="2.4" ry="5.5" transform={`rotate(${a})`} />
				))}
			</g>
		</svg>
	);
}

function BulbLayer({ bulbs, className }: { bulbs: Bulb[]; className: string }) {
	return (
		<span className={`marquee-bulbs ${className}`} aria-hidden="true">
			{bulbs.map((b, i) => (
				<i key={i} style={{ left: b.x, top: b.y }} />
			))}
		</span>
	);
}

interface MarqueeSignProps {
	/** What sits on the board. The default is the house name. */
	children?: ReactNode;
	/** The scrollwork crest with the rosette over the board. */
	crest?: boolean;
	/**
	 * The bulbs chase round the rim. `false` lights every bulb and holds them
	 * still (a house with nothing new on the bill); the sign still sways.
	 */
	chase?: boolean;
	className?: string;
	style?: CSSProperties;
}

export function MarqueeSign({
	children,
	crest = true,
	chase = true,
	className = '',
	style,
}: MarqueeSignProps) {
	const boardRef = useRef<HTMLDivElement>(null);
	// The padding box (inside the gilt rim), which is where the bulbs sit.
	const { width, height } = useElementSize(boardRef);
	const bulbs = useMemo(() => layoutMarqueeBulbs(width, height), [width, height]);
	return (
		<div
			className={['marquee-sign', !chase && 'marquee-sign--still', className]
				.filter(Boolean)
				.join(' ')}
			style={style}
			data-chase={chase ? 'on' : 'off'}
		>
			{crest && <Crest />}
			<div
				ref={boardRef}
				className="marquee-sign-board"
				style={{ '--marquee-ring': `${MARQUEE_RING_DEPTH}px` } as CSSProperties}
			>
				<BulbLayer bulbs={bulbs} className="marquee-bulbs--off" />
				<BulbLayer bulbs={bulbs.filter((_, i) => i % 2 === 0)} className="marquee-bulbs--a" />
				<BulbLayer bulbs={bulbs.filter((_, i) => i % 2 === 1)} className="marquee-bulbs--b" />
				{children ?? <span className="marquee-sign-title">MAESTRO</span>}
			</div>
		</div>
	);
}

export default MarqueeSign;
