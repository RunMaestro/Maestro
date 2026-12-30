/**
 * HamburgerDropdown - positioning shell for the Left Bar hamburger menu.
 *
 * Desktop / tablet: the classic anchored dropdown below the menu button.
 *
 * Phones: the shared <PhoneBottomSheet>, which keeps clear of the iOS status bar
 * (a header drawn under it is dimmed and dead to taps), scrolls inside, and closes
 * from its X, the scrim, or a swipe down on its grip.
 */

import React from 'react';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';

interface HamburgerDropdownProps {
	theme: Theme;
	/** Bottom sheet (true, phones) vs anchored dropdown (false). */
	isPhone: boolean;
	onClose: () => void;
	dataTour?: string;
	children: React.ReactNode;
}

export function HamburgerDropdown({
	theme,
	isPhone,
	onClose,
	dataTour,
	children,
}: HamburgerDropdownProps) {
	if (!isPhone) {
		return (
			<div
				className="absolute top-full left-0 -mt-px w-[26rem] max-h-[calc(100vh-120px)] rounded-lg z-[100] overflow-y-auto scrollbar-thin"
				data-tour={dataTour}
				style={{
					...elevatedSurfaceStyle(theme),
				}}
			>
				{children}
			</div>
		);
	}

	return (
		<PhoneBottomSheet
			open
			onClose={onClose}
			theme={theme}
			ariaLabel="Menu"
			title="Menu"
			// Tall for a long menu, but short of full so there is scrim left to tap.
			maxHeight="90dvh"
			scrimArmMs={0}
		>
			{children}
		</PhoneBottomSheet>
	);
}
