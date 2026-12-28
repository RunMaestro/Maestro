import type { CSSProperties } from 'react';
import { MarqueeSign } from '../ui/MarqueeSign';
import { copyAppDiagnostics } from '../../services/copyDiagnostics';
import { useAppStartedAt } from '../../hooks/ui/useAppStartedAt';
import { describeAppUptime } from '../../../shared/appUptime';
import { ABOUT_MEDALLION_MIN, aboutHeroMinHeight, aboutHeroOverlap } from './aboutLayout';
import '../ui/TheatreModal.css';
import './AboutTheatre.css';

interface AboutHeroProps {
	/** Size of the conductor's medallion, px: its top half hangs over the foot of
	    the hall, so the hall keeps that much clear under the sign. */
	medallion?: number;
}

/**
 * About Maestro's hero: the concert hall, darkened, between two velvet legs,
 * with the house marquee over the version plate. The hall is as tall as its
 * floor for the medallion, and the sign follows its height. Stage dressing in
 * fixed colours; a click on the version copies what a bug report needs. The
 * plate ends with how long this Maestro has been up.
 */
export function AboutHero({ medallion = ABOUT_MEDALLION_MIN }: AboutHeroProps) {
	const style = {
		minHeight: aboutHeroMinHeight(medallion),
		'--about-hero-overlap': `${aboutHeroOverlap(medallion)}px`,
	} as CSSProperties;
	const appStartedAt = useAppStartedAt();
	const uptime = appStartedAt === undefined ? null : describeAppUptime(appStartedAt);

	return (
		<div className="about-hero" style={style} data-testid="about-hero">
			<div className="about-hero-leg about-hero-leg--left" aria-hidden="true" />
			<div className="about-hero-leg about-hero-leg--right" aria-hidden="true" />
			<div className="about-hero-stage">
				{/* Sized by a wrapper: the sign's own transform is its sway. */}
				<div className="about-hero-sign">
					<MarqueeSign />
				</div>
				<div className="about-hero-plate">
					<span className="theatre-mono">Agent Orchestration Command Center</span>
					<span className="about-hero-plate-dot" aria-hidden="true">
						·
					</span>
					<button
						type="button"
						className="about-hero-version"
						data-testid="about-version"
						title="Copy version, commit, OS and architecture"
						onClick={() =>
							void copyAppDiagnostics({ version: __APP_VERSION__, commitHash: __COMMIT_HASH__ })
						}
					>
						v{__APP_VERSION__}
						{__COMMIT_HASH__ && ` (${__COMMIT_HASH__})`}
					</button>
					{uptime && (
						<>
							<span className="about-hero-plate-dot" aria-hidden="true">
								·
							</span>
							<span
								className="theatre-mono"
								title={`Running since ${uptime.since}`}
								data-testid="about-uptime"
							>
								up {uptime.duration}
							</span>
						</>
					)}
				</div>
			</div>
		</div>
	);
}
