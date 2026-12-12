/**
 * PhoneBottomSheet - the bottom-sheet shell every phone surface that is a
 * popover on desktop is drawn in.
 *
 * An anchored popover is unusable at 390px: measured off a 40px control it runs
 * past the bottom of the screen with no way to scroll it and no way to dismiss
 * it. The sheet is full width, capped at a share of the viewport, scrolls
 * inside, carries its own close button, and goes away on a swipe down from its
 * grip or a tap on the scrim.
 */

import React, { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { Theme } from '../../types';
import { useSwipeGestures } from '../../hooks/utils/useSwipeGestures';

/**
 * How long after the sheet opens a tap on its scrim is ignored. A sheet opened
 * by a long-press ends with the finger lifting off the control, and the browser
 * can follow that release with synthesized mouse and click events at the
 * finger's position - which is now the scrim, since the sheet covers the
 * control. Without this the sheet closed the instant the user let go. A real
 * tap on the scrim comes well after the user has read the menu.
 */
export const PHONE_SHEET_SCRIM_ARM_MS = 500;

export interface PhoneBottomSheetProps {
	/** Whether the sheet is open. Nothing renders while false. */
	open: boolean;
	/** Close it. The X, the scrim, and the grip swipe all call this. */
	onClose: () => void;
	theme: Theme;
	/** Accessible name for the dialog. */
	ariaLabel: string;
	/** Optional unified sheet title rendered beside the 44px bare close button. */
	title?: string;
	/** Optional secondary line under the unified sheet title. */
	subtitle?: string;
	/**
	 * How tall the panel may grow, as a CSS length. `80dvh` for a menu that
	 * should stay out of the way, `50dvh` for a panel the user works inside.
	 */
	maxHeight?: string;
	/**
	 * Ref for the SCRIM, not the panel. `TabOverlayPortal` hands its hover
	 * overlay's ref here so click-outside treats the whole screen as inside the
	 * menu, leaving the sheet to own its own dismissal.
	 */
	scrimRef?: (el: HTMLDivElement | null) => void;
	/** Extra class on the scrim (its `maestro-tab-sheet` styling hook). */
	scrimClassName?: string;
	/** Extra class on the scrolling body (a caller's own styling hook). */
	bodyClassName?: string;
	/**
	 * How long scrim taps are ignored after opening. Defaults to
	 * {@link PHONE_SHEET_SCRIM_ARM_MS}; pass 0 for a sheet opened by a plain tap,
	 * where no synthesized click trails the gesture.
	 */
	scrimArmMs?: number;
	/** Optional custom header rendered below the grip when `title` is not used. */
	header?: React.ReactNode;
	testId?: string;
	children: React.ReactNode;
}

export function PhoneBottomSheet({
	open,
	onClose,
	theme,
	ariaLabel,
	title,
	subtitle,
	maxHeight = '80dvh',
	scrimRef,
	scrimClassName = '',
	bodyClassName = '',
	scrimArmMs = PHONE_SHEET_SCRIM_ARM_MS,
	header,
	testId,
	children,
}: PhoneBottomSheetProps) {
	// Swipe-down lives on the grip/header row only. The body scrolls, and a swipe
	// that starts inside a scrolled list must scroll it, not dismiss the sheet.
	const gripSwipe = useSwipeGestures({ onSwipeDown: onClose, enabled: open });

	const openedAtRef = useRef(0);
	useEffect(() => {
		if (open) openedAtRef.current = Date.now();
	}, [open]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [open, onClose]);

	const closeFromScrim = useCallback(() => {
		if (Date.now() - openedAtRef.current < scrimArmMs) return;
		onClose();
	}, [onClose, scrimArmMs]);

	if (!open) return null;

	return createPortal(
		<div
			ref={scrimRef}
			className={`maestro-phone-sheet fixed inset-x-0 top-0 z-[150] flex flex-col justify-end ${scrimClassName}`}
			style={{
				height: 'var(--maestro-viewport-height, 100dvh)',
				paddingTop: 'var(--maestro-top-inset, 0px)',
				backgroundColor: theme.mode === 'light' ? 'rgba(15, 23, 42, 0.32)' : 'rgba(0, 0, 0, 0.58)',
			}}
			onClick={closeFromScrim}
			data-testid={testId}
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label={ariaLabel}
				className="maestro-phone-sheet__panel flex flex-col rounded-t-2xl shadow-2xl border-t min-h-0"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					maxHeight: `min(${maxHeight}, calc(var(--maestro-viewport-height, 100dvh) - var(--maestro-top-inset, 0px) - 12px))`,
				}}
				onClick={(e) => e.stopPropagation()}
			>
				<div
					className="maestro-phone-sheet__grip shrink-0 select-none"
					data-testid={testId ? `${testId}-grip` : undefined}
					{...gripSwipe.handlers}
				>
					<div className="flex justify-center pt-2.5 pb-1">
						<span
							className="h-1 w-9 rounded-full opacity-60"
							style={{ backgroundColor: theme.colors.border }}
							aria-hidden="true"
						/>
					</div>
					{title ? (
						<div
							className="flex items-center justify-between gap-2 pl-4 pr-1.5 pb-2.5 border-b"
							style={{ borderColor: theme.colors.border }}
						>
							<div className="min-w-0">
								<div
									className="text-sm font-semibold truncate"
									style={{ color: theme.colors.textMain }}
								>
									{title}
								</div>
								{subtitle && (
									<div className="text-xs truncate mt-0.5" style={{ color: theme.colors.textDim }}>
										{subtitle}
									</div>
								)}
							</div>
							<button
								type="button"
								onClick={onClose}
								aria-label="Close"
								title="Close"
								className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))] outline-none"
								style={{ color: theme.colors.textDim }}
							>
								<X className="w-4 h-4" />
							</button>
						</div>
					) : (
						<div className="flex items-center justify-end px-2 pb-1">
							<button
								type="button"
								onClick={onClose}
								aria-label="Close"
								title="Close"
								className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors active:bg-[var(--studio-active,var(--bg-hover-wash))] outline-none"
								style={{ color: theme.colors.textDim }}
							>
								<X className="w-4 h-4" />
							</button>
						</div>
					)}
				</div>
				{!title && header}
				<div
					data-phone-sheet-body
					className={`overflow-y-auto scrollbar-thin min-h-0 ${bodyClassName}`}
					style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
				>
					{children}
				</div>
			</div>
		</div>,
		document.body
	);
}
