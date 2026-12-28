/**
 * KeyboardMasteryCelebration.tsx
 *
 * Celebratory modal that appears when users reach a new keyboard mastery level,
 * dressed as an Opening Night playbill: the marquee over a velvet curtain, the
 * keyboard patron at her piano beside a ticket printed with the level (role,
 * mastery, who is up next), and Take a Bow. Confetti scales with the level.
 */

import { useCallback, useMemo } from 'react';
import type { Theme, Shortcut } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { KEYBOARD_MASTERY_LEVELS } from '../constants/keyboardMastery';
import { DEFAULT_SHORTCUTS } from '../constants/shortcuts';
import { isMacOSKeyboard } from '../utils/platformUtils';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { THEATRE_COLORS } from '../utils/theatrePalette';
import { PATRON_ART } from '../constants/patronArt';
import { CelebrationOverlay, type ConfettiLauncher } from './ui/CelebrationOverlay';
import { PlaybillActions } from './ui/CelebrationPlaybill';
import {
	TheatreTicket,
	TheatreTicketHeading,
	TheatreTicketLine,
	TheatreTicketRow,
} from './ui/TheatreTicket';

interface KeyboardMasteryCelebrationProps {
	theme: Theme;
	level: number; // 0-4 (Beginner, Student, Performer, Virtuoso, Maestro)
	onClose: () => void;
	shortcuts?: Record<string, Shortcut>;
	/** Whether confetti animations are disabled by user preference */
	disableConfetti?: boolean;
}

// Confetti gold
const goldColor = '#FFD700';

// Different confetti intensities per level
const confettiIntensity: Record<number, { particleCount: number; spread: number }> = {
	0: { particleCount: 50, spread: 50 }, // Beginner
	1: { particleCount: 100, spread: 60 }, // Student
	2: { particleCount: 200, spread: 80 }, // Performer
	3: { particleCount: 300, spread: 100 }, // Virtuoso
	4: { particleCount: 500, spread: 120 }, // Maestro - big celebration!
};

/**
 * The bill's subtitle for a level: "Keyboard Student", and so on. The top
 * level's name already says it ("Keyboard Maestro").
 */
export function keyboardBilling(levelName: string): string {
	return levelName.startsWith('Keyboard') ? levelName : `Keyboard ${levelName}`;
}

/**
 * KeyboardMasteryCelebration - Modal celebrating the user reaching a new mastery level
 */
export function KeyboardMasteryCelebration({
	theme,
	level,
	onClose,
	shortcuts,
	disableConfetti = false,
}: KeyboardMasteryCelebrationProps): JSX.Element {
	// Determine level info
	const levelInfo = KEYBOARD_MASTERY_LEVELS[level] || KEYBOARD_MASTERY_LEVELS[0];
	const isMaestro = level === 4;

	// Get help shortcut for display. macOS symbols read fine unseparated (⌘/);
	// the spelled-out Windows/Linux names need the '+' joiner (Ctrl+/).
	const isMac = isMacOSKeyboard();
	const helpShortcut = useMemo(() => {
		const activeShortcuts = shortcuts || DEFAULT_SHORTCUTS;
		const helpKeys = activeShortcuts.help?.keys || ['Meta', '/'];
		return formatShortcutKeys(helpKeys, isMac ? '' : '+');
	}, [shortcuts, isMac]);

	const handleFireConfetti = useCallback(
		(launch: ConfettiLauncher) => {
			const intensity = confettiIntensity[level] || confettiIntensity[0];
			const colors = isMaestro
				? ['#FFD700', '#FFA500', '#9B59B6', '#E91E63', '#00BCD4'] // Gold-heavy for Maestro
				: ['#9B59B6', '#E91E63', '#00BCD4', '#4CAF50', '#FF9800']; // Purple-heavy for others

			launch({
				particleCount: intensity.particleCount,
				spread: intensity.spread,
				origin: { x: 0.5, y: 0.6 },
				colors,
				shapes: ['circle', 'star'] as ('circle' | 'star')[],
				scalar: 1.2,
			});

			if (isMaestro) {
				launch(
					{
						particleCount: 100,
						spread: 360,
						origin: { x: 0.5, y: 0.4 },
						colors: [goldColor],
						shapes: ['star'] as 'star'[],
						scalar: 1.5,
					},
					300
				);
			}
		},
		[level, isMaestro]
	);

	// Get next level info for encouragement message
	const nextLevel =
		level < KEYBOARD_MASTERY_LEVELS.length - 1 ? KEYBOARD_MASTERY_LEVELS[level + 1] : null;

	return (
		<CelebrationOverlay
			theme={theme}
			priority={MODAL_PRIORITIES.KEYBOARD_MASTERY}
			layerName="Keyboard Mastery Level Up Celebration"
			ariaLabel="Keyboard Mastery Level Up"
			backdropOpacity={0.8}
			transitionDurationClass="duration-300"
			closeDelayMs={800}
			disableConfetti={disableConfetti}
			onFireConfetti={handleFireConfetti}
			onClose={onClose}
			playbill={{ subtitle: keyboardBilling(levelInfo.name) }}
		>
			{({ isClosing, handleClose }) => (
				<div className="px-6 pt-5 pb-6 space-y-5">
					<div className="flex items-center gap-4">
						<img
							src={PATRON_ART.keyboard}
							alt=""
							aria-hidden="true"
							draggable={false}
							className="playbill-art w-[108px] flex-shrink-0"
							data-testid="keyboard-mastery-patron"
						/>
						<TheatreTicket
							stubWidth={88}
							className="flex-1 min-w-0"
							testId="keyboard-mastery-ticket"
							stub={
								<>
									<span className="theatre-mono text-3xs font-semibold">Level</span>
									<span className="playbill-stub-figure" data-testid="keyboard-mastery-level">
										{level + 1}
									</span>
									<span className="text-2xs italic">of {KEYBOARD_MASTERY_LEVELS.length}</span>
								</>
							}
						>
							<TheatreTicketHeading>Keyboard Mastery</TheatreTicketHeading>
							<div className="theatre-ticket-grid theatre-ticket-grid--single">
								<TheatreTicketRow label="Role">{levelInfo.name}</TheatreTicketRow>
								<TheatreTicketRow label="Mastery">{levelInfo.threshold}%+</TheatreTicketRow>
								<TheatreTicketRow label="Up next" testId="keyboard-mastery-next">
									{nextLevel ? nextLevel.name : 'Top of the bill'}
								</TheatreTicketRow>
							</div>
							<div className="flex gap-1 mt-2" aria-hidden="true">
								{KEYBOARD_MASTERY_LEVELS.map((l, i) => (
									<span
										key={l.id}
										className="h-1.5 flex-1 rounded-full"
										data-reached={i <= level ? 'true' : 'false'}
										style={{
											backgroundColor:
												i <= level
													? i === KEYBOARD_MASTERY_LEVELS.length - 1
														? THEATRE_COLORS.gold
														: THEATRE_COLORS.ticketInkSoft
													: 'rgba(42, 20, 64, 0.15)',
										}}
									/>
								))}
							</div>
							<TheatreTicketLine className="playbill-ticket-line">
								{levelInfo.description}
							</TheatreTicketLine>
						</TheatreTicket>
					</div>

					<div className="space-y-1.5 text-xs text-center" style={{ color: theme.colors.textDim }}>
						<p className="m-0">
							{isMaestro
								? "You've mastered all keyboard shortcuts!"
								: `Keep using shortcuts to reach ${nextLevel?.name || 'the next level'}!`}
						</p>
						<p className="m-0">
							Press{' '}
							<span
								className="font-mono px-1.5 py-0.5 rounded"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								{helpShortcut}
							</span>{' '}
							to see all shortcuts and your progress
						</p>
					</div>

					<PlaybillActions
						theme={theme}
						isClosing={isClosing}
						onBow={handleClose}
						closingLabel="Bravo!"
					/>
				</div>
			)}
		</CelebrationOverlay>
	);
}

export default KeyboardMasteryCelebration;
