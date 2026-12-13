/**
 * KeyboardMasteryCelebration.tsx
 *
 * Celebratory modal that appears when users reach a new keyboard mastery level.
 * Features music-themed confetti animation, level-specific messaging,
 * and encouraging progression guidance.
 */

import { useCallback, useMemo } from 'react';
import { Keyboard, Trophy, Sparkles } from 'lucide-react';
import type { Theme, Shortcut } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { KEYBOARD_MASTERY_LEVELS } from '../constants/keyboardMastery';
import { DEFAULT_SHORTCUTS } from '../constants/shortcuts';
import { isMacOSKeyboard } from '../utils/platformUtils';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { CelebrationOverlay, type ConfettiLauncher } from './ui/CelebrationOverlay';

interface KeyboardMasteryCelebrationProps {
	theme: Theme;
	level: number; // 0-4 (Beginner, Student, Performer, Virtuoso, Maestro)
	onClose: () => void;
	shortcuts?: Record<string, Shortcut>;
	/** Whether confetti animations are disabled by user preference */
	disableConfetti?: boolean;
}

// Music-themed colors
const goldColor = '#FFD700';
const musicPurple = '#9B59B6';

// Different confetti intensities per level
const confettiIntensity: Record<number, { particleCount: number; spread: number }> = {
	0: { particleCount: 50, spread: 50 }, // Beginner
	1: { particleCount: 100, spread: 60 }, // Student
	2: { particleCount: 200, spread: 80 }, // Performer
	3: { particleCount: 300, spread: 100 }, // Virtuoso
	4: { particleCount: 500, spread: 120 }, // Maestro - big celebration!
};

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
			borderColor={isMaestro ? goldColor : musicPurple}
			maxWidthClass="max-w-md"
			backdropOpacity={0.8}
			transitionDurationClass="duration-300"
			closeDelayMs={800}
			disableConfetti={disableConfetti}
			onFireConfetti={handleFireConfetti}
			onClose={onClose}
		>
			{({ isClosing, handleClose }) => (
				<>
					{/* Header */}
					<div
						className="relative px-6 pt-6 pb-4 text-center"
						style={{
							background: `linear-gradient(180deg, ${isMaestro ? goldColor : musicPurple}20 0%, transparent 100%)`,
						}}
					>
						{/* Icon */}
						<div className="flex justify-center mb-4">
							<div
								className="relative p-4 rounded-full animate-bounce"
								style={{
									background: isMaestro
										? `linear-gradient(135deg, ${goldColor} 0%, #FFA500 100%)`
										: `linear-gradient(135deg, ${musicPurple} 0%, #E91E63 100%)`,
									boxShadow: `0 0 30px ${isMaestro ? goldColor : musicPurple}60`,
								}}
							>
								{isMaestro ? (
									<Trophy className="w-8 h-8 text-white" />
								) : (
									<Keyboard className="w-8 h-8 text-white" />
								)}
							</div>
						</div>

						{/* Title */}
						<h1
							className="text-2xl font-bold mb-1"
							style={{
								color: isMaestro ? goldColor : theme.colors.textMain,
								textShadow: isMaestro ? `0 0 20px ${goldColor}60` : undefined,
							}}
						>
							{isMaestro ? 'Keyboard Maestro!' : 'Level Up!'}
						</h1>

						<p className="text-lg" style={{ color: theme.colors.textMain }}>
							You've reached{' '}
							<span style={{ color: isMaestro ? goldColor : musicPurple, fontWeight: 600 }}>
								{isMaestro ? 'the highest level' : levelInfo.name}
							</span>
						</p>
					</div>

					{/* Content */}
					<div className="px-6 pb-6">
						{/* Level description */}
						<div
							className="flex items-center justify-center gap-2 p-3 rounded-lg mb-4"
							style={{ backgroundColor: theme.colors.bgActivity }}
						>
							<Sparkles className="w-4 h-4" style={{ color: musicPurple }} />
							<span className="text-sm" style={{ color: theme.colors.textDim }}>
								{levelInfo.description}
							</span>
						</div>

						{/* Progress indicator */}
						<div className="flex items-center justify-center gap-1 mb-4">
							{KEYBOARD_MASTERY_LEVELS.map((l, i) => (
								<div
									key={l.id}
									className="w-8 h-1.5 rounded-full transition-colors"
									style={{
										backgroundColor:
											i <= level ? (i === 4 ? goldColor : musicPurple) : theme.colors.border,
									}}
								/>
							))}
						</div>

						{/* Encouragement message */}
						<p className="text-xs text-center mb-2" style={{ color: theme.colors.textDim }}>
							{isMaestro
								? "You've mastered all keyboard shortcuts!"
								: `Keep using shortcuts to reach ${nextLevel?.name || 'the next level'}!`}
						</p>

						{/* Shortcut hint */}
						<p className="text-xs text-center mb-4" style={{ color: theme.colors.textDim }}>
							Press{' '}
							<span
								className="font-mono px-1.5 py-0.5 rounded"
								style={{ backgroundColor: theme.colors.bgActivity }}
							>
								{helpShortcut}
							</span>{' '}
							to see all shortcuts and your progress
						</p>

						{/* Close button */}
						<button
							onClick={handleClose}
							disabled={isClosing}
							className="w-full py-2.5 rounded-lg font-medium transition-all hover:scale-[1.02] disabled:opacity-70"
							style={{
								background: isMaestro
									? `linear-gradient(135deg, ${musicPurple} 0%, ${goldColor} 100%)`
									: `linear-gradient(135deg, ${musicPurple} 0%, #E91E63 100%)`,
								color: '#FFFFFF',
								boxShadow: `0 4px 20px ${musicPurple}40`,
							}}
						>
							{isClosing ? 'Onwards!' : 'Continue'}
						</button>

						<p className="text-xs text-center mt-3" style={{ color: theme.colors.textDim }}>
							Press Enter or Escape to dismiss
						</p>
					</div>
				</>
			)}
		</CelebrationOverlay>
	);
}

export default KeyboardMasteryCelebration;
