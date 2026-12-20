/**
 * The "Opening Night" playbill the fanfare celebrations wear (the first Auto
 * Run, a Keyboard Mastery level): a velvet curtain band with the marquee, a
 * programme of what plays next, and the velvet and gilt buttons. The shell
 * (`CelebrationOverlay`) draws the header when given its `playbill` prop; the
 * celebrations compose the rest. Theatre art stays on these celebrations only,
 * never on a work surface.
 */
import type { ReactNode } from 'react';
import { Trophy, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { theatreGoldOn } from '../../utils/theatrePalette';
import { MarqueeSign } from './MarqueeSign';
import { TheatreButton } from './TheatreButton';
import { FittingLabel } from './FittingLabel';
import './TheatreModal.css';
import './CelebrationPlaybill.css';

export interface PlaybillHeaderProps {
	/** The small line under the sign (what opened tonight). */
	subtitle: ReactNode;
	/** An optional gilt line under the subtitle (a standing ovation). */
	note?: ReactNode;
}

/** The velvet curtain band with the lit marquee reading OPENING NIGHT. */
export function PlaybillHeader({ subtitle, note }: PlaybillHeaderProps) {
	return (
		<header className="playbill-header" data-testid="playbill-header">
			<div className="playbill-header-sign">
				<MarqueeSign chase={false}>
					<h1 className="marquee-sign-title playbill-sign-title">OPENING NIGHT</h1>
				</MarqueeSign>
			</div>
			<p className="theatre-mono playbill-subtitle" data-testid="playbill-subtitle">
				{subtitle}
			</p>
			{note && (
				<p className="playbill-note" data-testid="playbill-note">
					{note}
				</p>
			)}
		</header>
	);
}

export interface PlaybillProgrammeItem {
	icon: LucideIcon;
	iconColor: string;
	title: ReactNode;
	detail: ReactNode;
}

/** "Next on the programme": the acts that follow, on the themed card body. */
export function PlaybillProgramme({
	theme,
	items,
}: {
	theme: Theme;
	items: PlaybillProgrammeItem[];
}) {
	const gilt = theatreGoldOn(theme.colors.bgSidebar);
	return (
		<section className="space-y-2" aria-labelledby="playbill-programme-heading">
			<h2
				id="playbill-programme-heading"
				className="theatre-mono text-2xs font-semibold m-0"
				style={{ color: gilt }}
			>
				Next on the programme
			</h2>
			<ol className="space-y-2 m-0 p-0 list-none">
				{items.map(({ icon: Icon, iconColor, title, detail }, i) => (
					<li
						key={i}
						className="flex items-start gap-3 p-3 rounded-lg"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderLeft: `2px solid ${gilt}`,
						}}
					>
						<Icon className="w-4 h-4 mt-0.5 flex-shrink-0" style={{ color: iconColor }} />
						<div>
							<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								{title}
							</p>
							<p className="text-xs" style={{ color: theme.colors.textDim }}>
								{detail}
							</p>
						</div>
					</li>
				))}
			</ol>
		</section>
	);
}

interface PlaybillActionsProps {
	theme: Theme;
	isClosing: boolean;
	onBow: () => void;
	/** The bow button's label while the curtain comes down. */
	closingLabel: string;
	/** Offers the gilt Join Global Leaderboard button when set. */
	onJoinLeaderboard?: () => void;
}

/** Take a Bow (velvet), Join Global Leaderboard (gilt), and the dismiss hint. */
export function PlaybillActions({
	theme,
	isClosing,
	onBow,
	closingLabel,
	onJoinLeaderboard,
}: PlaybillActionsProps) {
	return (
		<div className="space-y-3">
			<TheatreButton tone="velvet" className="w-full" onClick={onBow} disabled={isClosing}>
				{isClosing ? closingLabel : 'Take a Bow'}
			</TheatreButton>
			{onJoinLeaderboard && (
				<TheatreButton
					tone="gold"
					className="w-full px-3"
					onClick={onJoinLeaderboard}
					disabled={isClosing}
				>
					<FittingLabel
						label="Join Global Leaderboard"
						shortLabel="Leaderboard"
						icon={<Trophy className="w-4 h-4" />}
					/>
				</TheatreButton>
			)}
			<p className="text-xs text-center m-0" style={{ color: theme.colors.textDim }}>
				Press Enter or Escape to dismiss
			</p>
		</div>
	);
}
