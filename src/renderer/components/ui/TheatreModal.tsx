import { useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Modal, type ModalProps } from './Modal';
import { GhostIconButton } from './GhostIconButton';
import { GiltFrameBorder } from './GiltFrame';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { getViewportSize } from '../../utils/modalSizing';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { THEATRE_FRAME_THICKNESS, theatreModalDefaultSize } from './theatreModalSize';
import './TheatreModal.css';

interface TheatreModalBarProps {
	title: string;
	/** The X. */
	onClose: () => void;
	/** Gilt controls or an emblem at the bar's left end. */
	leading?: ReactNode;
}

/** The velvet bar: whatever leads it, the title in letterspaced mono, and the close X, in gilt. */
export function TheatreModalBar({ title, onClose, leading }: TheatreModalBarProps) {
	return (
		<div className="theatre-bar" data-testid="theatre-modal-bar">
			<div className="flex items-center gap-1">{leading}</div>
			<h2 className="theatre-mono theatre-bar-title">{title}</h2>
			<GhostIconButton onClick={onClose} color={THEATRE_COLORS.goldBright} ariaLabel="Close modal">
				<X className="w-4 h-4" />
			</GhostIconButton>
		</div>
	);
}

type TheatreModalOwnedProps =
	| 'customHeader'
	| 'showHeader'
	| 'headerIcon'
	| 'headerVariant'
	| 'headerActions'
	| 'subtitle'
	| 'showCloseButton'
	| 'frame'
	| 'width'
	| 'defaultSize'
	| 'fitContentHeight';

export interface TheatreModalProps extends Omit<ModalProps, TheatreModalOwnedProps> {
	/** The card's width when nothing is saved. Its height fits the content. */
	width: number;
	/** Gilt controls or an emblem at the velvet bar's left end. */
	barLeading?: ReactNode;
	/** What the bar's X does. Defaults to `onClose` (which also answers Escape
	    and the backdrop). */
	onCloseButton?: () => void;
}

/**
 * A modal dressed as the runmaestro.ai house: hung in the gilt frame, under
 * the velvet bar, the card as tall as its content up to every pixel the window
 * leaves once the frame hangs at full weight (that cap follows the window; a
 * height the user drags to replaces it). About Maestro and the leaderboard
 * registration it opens share it, so the two read as one theatre surface.
 */
export function TheatreModal({
	width,
	barLeading,
	onCloseButton,
	title,
	onClose,
	children,
	...modalProps
}: TheatreModalProps) {
	const [defaultSize, setDefaultSize] = useState(() =>
		theatreModalDefaultSize(getViewportSize(), width)
	);
	useEventListener('resize', () => {
		const next = theatreModalDefaultSize(getViewportSize(), width);
		setDefaultSize((current) =>
			current.width === next.width && current.height === next.height ? current : next
		);
	});

	return (
		<Modal
			{...modalProps}
			title={title}
			onClose={onClose}
			width={width}
			defaultSize={defaultSize}
			fitContentHeight
			showHeader
			customHeader={
				<TheatreModalBar title={title} onClose={onCloseButton ?? onClose} leading={barLeading} />
			}
			frame={
				<GiltFrameBorder placement="outside" thickness={THEATRE_FRAME_THICKNESS} fitToViewport />
			}
		>
			{children}
		</Modal>
	);
}
