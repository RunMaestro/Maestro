import { MarqueeSign } from '../ui/MarqueeSign';
import './UpdateMarquee.css';

/** The version as the sign spells it: `1.1.6` or `v1.1.6` becomes `V 1.1.6`. */
export function marqueeVersionLabel(version: string): string {
	return `V ${version.trim().replace(/^v/i, '')}`.toUpperCase();
}

interface UpdateMarqueeProps {
	/** The version on the bill: the new release, or the one running when up to date. */
	version: string;
	/** A new release is out: the bulbs chase and the caption reads "Now showing". */
	updateAvailable: boolean;
}

/**
 * The top of the update screen: the house exterior at night with the marquee
 * over the doors, the version on the board. A new release is "Now showing"
 * with chasing bulbs; the running version, when it is the latest, is "Now
 * playing" with every bulb lit and still. Stage dressing in fixed colours.
 * Under `prefers-reduced-motion` the bulbs stay lit and still (MarqueeSign.css).
 */
export function UpdateMarquee({ version, updateAvailable }: UpdateMarqueeProps) {
	return (
		<div
			className="update-marquee"
			data-testid="update-marquee"
			data-state={updateAvailable ? 'available' : 'current'}
		>
			{/* Positioned by a wrapper: the sign's own transform is its sway. */}
			<div className="update-marquee-sign">
				<MarqueeSign chase={updateAvailable}>
					<span className="marquee-sign-title update-marquee-version">
						{marqueeVersionLabel(version)}
					</span>
				</MarqueeSign>
			</div>
			<p className="update-marquee-caption">{updateAvailable ? 'Now showing' : 'Now playing'}</p>
		</div>
	);
}
