/**
 * CelebrationOverlay - Shared full-screen celebration modal chrome
 *
 * Encapsulates the common scaffolding used by Maestro's celebration overlays
 * (StandingOvationOverlay, FirstRunCelebration, KeyboardMasteryCelebration):
 * - Dark backdrop with fade-in and click-to-dismiss, optionally painted with a scene
 * - LayerStack registration via useModalLayer
 * - Confetti launcher honoring `disableConfetti` and `prefers-reduced-motion`,
 *   with unmount-safe cleanup of all delayed bursts and the delayed close timer
 * - Escape / optional Enter dismissal (IME-guarded)
 * - Centered, themed card chrome with zoom-in / fade-out close transition
 * - Opt-in "Opening Night" playbill dressing (`playbill`): a gilt-edged card
 *   under a velvet curtain band with the marquee (CelebrationPlaybill.tsx).
 *   Without it the card is plain, as the Standing Ovation wants.
 */

import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type CSSProperties,
	type ReactNode,
} from 'react';
import confetti, { type Options as ConfettiOptions } from 'canvas-confetti';
import type { Theme } from '../../types';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { Z_LAYERS } from '../../constants/zLayers';
import { isImeComposing } from '../../utils/ime';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { PlaybillHeader, type PlaybillHeaderProps } from './CelebrationPlaybill';

/** Celebratory confetti color palette shared across celebration overlays. */
export const CELEBRATION_CONFETTI_COLORS = [
	'#FFD700', // Gold
	'#FF6B6B', // Red
	'#4ECDC4', // Teal
	'#45B7D1', // Blue
	'#FFA726', // Orange
	'#BA68C8', // Purple
	'#F48FB1', // Pink
	'#FFEAA7', // Yellow
];

export type ConfettiLauncher = (options: ConfettiOptions, delayMs?: number) => void;

export interface CelebrationOverlayRenderProps {
	isClosing: boolean;
	handleClose: () => void;
}

export interface CelebrationOverlayProps {
	theme: Theme;
	priority: number;
	layerName: string;
	ariaLabel?: string;
	/** The card's border. Defaults to gilt on a playbill, the theme accent otherwise. */
	borderColor?: string;
	boxShadow?: string;
	maxWidthClass?: string;
	backdropOpacity?: number;
	/**
	 * A scene painted over the dark backdrop, behind the card (the Standing
	 * Ovation's house). Decorative: it should not take clicks, so a click on it
	 * still reaches the backdrop and closes the overlay.
	 */
	backdrop?: ReactNode;
	transitionDurationClass?: string;
	cardClassName?: string;
	cardStyle?: CSSProperties;
	closeDelayMs?: number;
	closeOnEnter?: boolean;
	disableConfetti?: boolean;
	onFireConfetti?: (launch: ConfettiLauncher) => void;
	onClose: () => void;
	/**
	 * Dress the card as an Opening Night playbill: the velvet curtain band with
	 * the marquee over the content, and a gilt edge. Off by default.
	 */
	playbill?: PlaybillHeaderProps;
	children: ReactNode | ((ctx: CelebrationOverlayRenderProps) => ReactNode);
}

/** A gilt-edged celebration card's edge and glow (the playbill, the Standing Ovation). */
export const GILT_CARD_SHADOW = `0 0 0 1px ${THEATRE_COLORS.goldBright}40, 0 24px 80px rgba(0, 0, 0, 0.75), 0 0 60px ${THEATRE_COLORS.gold}30`;

export function CelebrationOverlay({
	theme,
	priority,
	layerName,
	ariaLabel,
	borderColor,
	boxShadow,
	maxWidthClass = 'max-w-lg',
	backdropOpacity = 0.85,
	backdrop,
	transitionDurationClass = 'duration-500',
	cardClassName = '',
	cardStyle,
	closeDelayMs = 1000,
	closeOnEnter = true,
	disableConfetti = false,
	onFireConfetti,
	onClose,
	playbill,
	children,
}: CelebrationOverlayProps): JSX.Element {
	const edge = borderColor ?? (playbill ? THEATRE_COLORS.gold : theme.colors.accent);
	const shadow = boxShadow ?? (playbill ? GILT_CARD_SHADOW : `0 0 40px ${edge}40`);
	const containerRef = useRef<HTMLDivElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const onFireConfettiRef = useRef(onFireConfetti);
	onFireConfettiRef.current = onFireConfetti;

	const isClosingRef = useRef(false);
	const [isClosing, setIsClosing] = useState(false);
	const timeoutsRef = useRef<ReturnType<typeof setTimeout>[]>([]);

	const scheduleTimeout = useCallback((fn: () => void, delayMs: number) => {
		const id = setTimeout(fn, delayMs);
		timeoutsRef.current.push(id);
		return id;
	}, []);

	const fireConfetti = useCallback(() => {
		if (disableConfetti) return;
		if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;

		const launch: ConfettiLauncher = (options, delayMs) => {
			const trigger = () => {
				confetti({
					zIndex: Z_LAYERS.CONFETTI,
					disableForReducedMotion: true,
					...options,
				});
			};
			if (delayMs && delayMs > 0) {
				scheduleTimeout(trigger, delayMs);
			} else {
				trigger();
			}
		};

		onFireConfettiRef.current?.(launch);
	}, [disableConfetti, scheduleTimeout]);

	// Fire opening confetti once on mount and clean up all scheduled timers on unmount.
	useEffect(() => {
		fireConfetti();
		return () => {
			timeoutsRef.current.forEach(clearTimeout);
			timeoutsRef.current = [];
		};
	}, []);

	const handleClose = useCallback(() => {
		if (isClosingRef.current) return;
		isClosingRef.current = true;
		setIsClosing(true);

		fireConfetti();

		scheduleTimeout(() => {
			onCloseRef.current();
		}, closeDelayMs);
	}, [fireConfetti, scheduleTimeout, closeDelayMs]);

	const handleCloseRef = useRef(handleClose);
	handleCloseRef.current = handleClose;

	useModalLayer(priority, layerName, () => handleCloseRef.current(), { containerRef });

	useEventListener('keydown', (e) => {
		if (!closeOnEnter) return;
		const ke = e as KeyboardEvent;
		if (isImeComposing(ke)) return;
		if (ke.key === 'Enter' || ke.key === 'Escape') {
			ke.preventDefault();
			handleCloseRef.current();
		}
	});

	useEffect(() => {
		containerRef.current?.focus();
	}, []);

	return (
		<>
			<div
				className={`fixed inset-0 z-[99997] animate-in fade-in ${transitionDurationClass}`}
				onClick={handleClose}
				style={{
					backgroundColor: `rgba(0, 0, 0, ${backdropOpacity})`,
				}}
			>
				{backdrop}
			</div>

			<div
				ref={containerRef}
				className="fixed inset-0 flex items-center justify-center z-[99999] pointer-events-none p-4"
				role="dialog"
				aria-modal="true"
				aria-label={ariaLabel ?? layerName}
				tabIndex={-1}
			>
				<div
					className={`relative ${maxWidthClass} w-full rounded-2xl shadow-2xl overflow-hidden transition-all ${transitionDurationClass} pointer-events-auto ${
						isClosing ? 'opacity-0 scale-95' : 'animate-in zoom-in-95'
					} ${cardClassName}`.trim()}
					onClick={(e) => e.stopPropagation()}
					style={{
						backgroundColor: theme.colors.bgSidebar,
						border: `2px solid ${edge}`,
						boxShadow: shadow,
						...cardStyle,
					}}
				>
					{playbill && <PlaybillHeader {...playbill} />}
					{typeof children === 'function' ? children({ isClosing, handleClose }) : children}
				</div>
			</div>
		</>
	);
}
