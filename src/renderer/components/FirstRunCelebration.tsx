/**
 * FirstRunCelebration.tsx
 *
 * Celebratory modal that appears when the user completes their first Auto Run,
 * dressed as an Opening Night playbill: the marquee over a velvet curtain, the
 * run printed on a ticket (running time, acts performed), what plays next, and
 * Take a Bow. Confetti on open and on the bow.
 *
 * A first run past 15 minutes earns a standing ovation: a gilt note on the
 * bill and a bigger confetti burst.
 */

import { useCallback } from 'react';
import { Rocket, FileText, ArrowRight } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { formatDurationVerbose as formatDuration } from '../../shared/formatters';
import {
	CelebrationOverlay,
	CELEBRATION_CONFETTI_COLORS,
	type ConfettiLauncher,
} from './ui/CelebrationOverlay';
import { PlaybillActions, PlaybillProgramme } from './ui/CelebrationPlaybill';
import {
	TheatreTicket,
	TheatreTicketHeading,
	TheatreTicketLine,
	TheatreTicketRow,
} from './ui/TheatreTicket';
import playbillArt from '../assets/theatre/playbill.webp';

// 15 minutes in milliseconds - threshold for "Standing Ovation" variation
const STANDING_OVATION_THRESHOLD_MS = 15 * 60 * 1000;

interface FirstRunCelebrationProps {
	theme: Theme;
	/** Duration of the first Auto Run in milliseconds */
	elapsedTimeMs: number;
	/** Number of tasks completed */
	completedTasks: number;
	/** Total number of tasks */
	totalTasks: number;
	/** Callback when modal is dismissed */
	onClose: () => void;
	/** Callback to open leaderboard registration */
	onOpenLeaderboardRegistration?: () => void;
	/** Whether the user is already registered for the leaderboard */
	isLeaderboardRegistered?: boolean;
	/** Whether confetti animations are disabled by user preference */
	disableConfetti?: boolean;
}

/**
 * FirstRunCelebration - Modal celebrating the user's first Auto Run completion
 */
export function FirstRunCelebration({
	theme,
	elapsedTimeMs,
	completedTasks,
	totalTasks,
	onClose,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	disableConfetti = false,
}: FirstRunCelebrationProps): JSX.Element {
	// Determine if this qualifies for "Standing Ovation" variation
	const isStandingOvation = elapsedTimeMs >= STANDING_OVATION_THRESHOLD_MS;

	const goldColor = '#FFD700';

	const handleFireConfetti = useCallback(
		(launch: ConfettiLauncher) => {
			const defaults = {
				particleCount: isStandingOvation ? 600 : 400,
				angle: 90,
				spread: 100,
				startVelocity: isStandingOvation ? 80 : 60,
				gravity: 0.8,
				decay: 0.9,
				drift: 1.5,
				scalar: 1.2,
				ticks: 300,
				flat: false,
				shapes: ['circle', 'star', 'square'] as ('circle' | 'star' | 'square')[],
				colors: CELEBRATION_CONFETTI_COLORS,
			};

			launch({ ...defaults, origin: { x: 0.5, y: 1 } });
			launch({ ...defaults, particleCount: defaults.particleCount / 2, origin: { x: 0.1, y: 1 } });
			launch({ ...defaults, particleCount: defaults.particleCount / 2, origin: { x: 0.9, y: 1 } });

			if (isStandingOvation) {
				launch(
					{
						...defaults,
						particleCount: 100,
						shapes: ['star'] as 'star'[],
						colors: [goldColor, '#FFA500', '#FFD700'],
						origin: { x: 0.5, y: 0.3 },
						startVelocity: 40,
						spread: 360,
					},
					500
				);
			}
		},
		[isStandingOvation, goldColor]
	);

	return (
		<CelebrationOverlay
			theme={theme}
			priority={MODAL_PRIORITIES.STANDING_OVATION}
			layerName="First Auto Run Celebration"
			closeDelayMs={1000}
			disableConfetti={disableConfetti}
			onFireConfetti={handleFireConfetti}
			onClose={onClose}
			playbill={{
				subtitle: 'Your first Auto Run',
				note: isStandingOvation
					? 'A standing ovation: it played on its own for over 15 minutes'
					: undefined,
			}}
		>
			{({ isClosing, handleClose }) => (
				<div className="px-8 pt-6 pb-8 space-y-6">
					<TheatreTicket
						stubWidth={120}
						testId="first-run-ticket"
						stub={
							<>
								<img
									src={playbillArt}
									alt=""
									aria-hidden="true"
									draggable={false}
									className="playbill-art w-[76px]"
								/>
								<span className="theatre-mono text-3xs font-semibold">Opening Night</span>
							</>
						}
					>
						<TheatreTicketHeading>First Auto Run</TheatreTicketHeading>
						<div className="theatre-ticket-grid theatre-ticket-grid--single">
							<TheatreTicketRow label="Running time" testId="first-run-running-time">
								{formatDuration(elapsedTimeMs)}
							</TheatreTicketRow>
							<TheatreTicketRow label="Acts performed" testId="first-run-acts">
								{completedTasks} of {totalTasks}
							</TheatreTicketRow>
						</div>
						<TheatreTicketLine className="playbill-ticket-line">
							A well-tuned Auto Run can play for hours, even days.
						</TheatreTicketLine>
					</TheatreTicket>

					<PlaybillProgramme
						theme={theme}
						items={[
							{
								icon: FileText,
								iconColor: theme.colors.success,
								title: 'Explore the additional Auto Run documents',
								detail: 'We created multiple documents that build on each other',
							},
							{
								icon: Rocket,
								iconColor: theme.colors.accent,
								title: 'Continue building your project',
								detail: 'Select a document in the Auto Run tab to run the next phase',
							},
							{
								icon: ArrowRight,
								iconColor: theme.colors.textDim,
								title: 'Or start fresh with new ideas',
								detail: `Use ${formatShortcutKeys(['Meta', 'Shift', 'n'])} to open the wizard anytime`,
							},
						]}
					/>

					<PlaybillActions
						theme={theme}
						isClosing={isClosing}
						onBow={handleClose}
						closingLabel="Bravo!"
						onJoinLeaderboard={
							onOpenLeaderboardRegistration && !isLeaderboardRegistered
								? () => {
										handleClose();
										setTimeout(() => {
											onOpenLeaderboardRegistration();
										}, 1100); // Wait for close animation
									}
								: undefined
						}
					/>
				</div>
			)}
		</CelebrationOverlay>
	);
}

export default FirstRunCelebration;
