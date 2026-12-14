import { MarqueeSign } from '../ui/MarqueeSign';
import './AboutTheatre.css';

/**
 * About Maestro's hero: the concert hall, darkened, between two velvet legs,
 * with the house marquee over the version plate. Stage dressing in fixed
 * colours; the version stays selectable so it can be copied into a report.
 */
export function AboutHero() {
	return (
		<div className="about-hero" data-testid="about-hero">
			<div className="about-hero-leg about-hero-leg--left" aria-hidden="true" />
			<div className="about-hero-leg about-hero-leg--right" aria-hidden="true" />
			{/* Positioned by a wrapper: the sign's own transform is its sway. */}
			<div className="about-hero-sign">
				<MarqueeSign />
			</div>
			<div className="about-hero-plate">
				<span className="about-mono">Agent Orchestration Command Center</span>
				<span className="about-hero-plate-dot" aria-hidden="true">
					·
				</span>
				<span className="about-hero-version" data-testid="about-version">
					v{__APP_VERSION__}
					{__COMMIT_HASH__ && ` (${__COMMIT_HASH__})`}
				</span>
			</div>
		</div>
	);
}
