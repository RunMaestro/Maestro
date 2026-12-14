import type { CSSProperties } from 'react';
import roseSrc from '../../assets/theatre/rose.svg';
import './StandingOvation.css';

/** Where one thrown rose comes down, and how it lies once it lands. */
export interface OvationRose {
	/** Horizontal position of the landing spot, % of the stage width. */
	left: number;
	/** How far from the bottom of the window it comes to rest, % of the window height. */
	restBottom: number;
	/** Delay before it is thrown, ms. */
	delayMs: number;
	/** Time in the air, ms. */
	durationMs: number;
	/** Angle as it leaves the hand, and as it lies on the boards, degrees. */
	spinFrom: number;
	spinTo: number;
	/** Drawn size, px wide. */
	size: number;
}

/**
 * The roses thrown on the stage. Fixed rather than random, so the scene is
 * the same every night (and in a screenshot): they land along the front of
 * the stage, clear of the card in the middle, and stay there.
 */
export const OVATION_ROSES: readonly OvationRose[] = [
	{ left: 9, restBottom: 7, delayMs: 250, durationMs: 1700, spinFrom: -120, spinTo: 14, size: 46 },
	{ left: 19, restBottom: 3, delayMs: 700, durationMs: 1500, spinFrom: 160, spinTo: -22, size: 52 },
	{ left: 27, restBottom: 9, delayMs: 1150, durationMs: 1800, spinFrom: -60, spinTo: 34, size: 40 },
	{ left: 71, restBottom: 8, delayMs: 450, durationMs: 1650, spinFrom: 90, spinTo: -160, size: 44 },
	{
		left: 80,
		restBottom: 2,
		delayMs: 950,
		durationMs: 1550,
		spinFrom: -170,
		spinTo: 196,
		size: 54,
	},
	{ left: 90, restBottom: 6, delayMs: 1400, durationMs: 1750, spinFrom: 40, spinTo: -8, size: 42 },
	{
		left: 38,
		restBottom: 1.5,
		delayMs: 1700,
		durationMs: 1600,
		spinFrom: 130,
		spinTo: 172,
		size: 48,
	},
	{
		left: 62,
		restBottom: 2.5,
		delayMs: 1950,
		durationMs: 1700,
		spinFrom: -90,
		spinTo: 8,
		size: 46,
	},
];

/**
 * The house behind the Standing Ovation card: the audience on its feet, the
 * velvet legs either side, the valance across the top, and roses thrown onto
 * the stage once. Stage dressing in fixed colours, the same in every theme.
 *
 * Decorative and click-through: clicks fall to the backdrop under it, which
 * closes the overlay. Under `prefers-reduced-motion` the roses are not thrown
 * and the crowd stands still; while the window is in the background
 * (`html.motion-paused`, listed in index.css) the crowd's cheer pauses.
 */
export function StandingOvationScene() {
	return (
		<div className="ovation-scene" aria-hidden="true" data-testid="standing-ovation-scene">
			<div className="ovation-crowd" />
			<div className="ovation-house-light" />
			<div className="ovation-valance" />
			<div className="ovation-leg ovation-leg--left" />
			<div className="ovation-leg ovation-leg--right" />
			<div className="ovation-roses">
				{OVATION_ROSES.map((rose, i) => (
					<img
						key={i}
						src={roseSrc}
						alt=""
						draggable={false}
						className="ovation-rose"
						data-testid="standing-ovation-rose"
						style={
							{
								left: `${rose.left}%`,
								width: rose.size,
								'--rose-rest': `calc(100vh - ${rose.restBottom}vh - ${rose.size}px)`,
								'--rose-from': `${rose.spinFrom}deg`,
								'--rose-to': `${rose.spinTo}deg`,
								animationDelay: `${rose.delayMs}ms`,
								animationDuration: `${rose.durationMs}ms`,
							} as CSSProperties
						}
					/>
				))}
			</div>
		</div>
	);
}
