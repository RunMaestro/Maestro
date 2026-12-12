import { useEffect, useState } from 'react';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isCoarsePointer } from '../../utils/touch';

export type Breakpoint = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

const BREAKPOINTS = { sm: 640, md: 768, lg: 1024, xl: 1280 } as const;

function classify(width: number): Breakpoint {
	if (width >= BREAKPOINTS.xl) return 'xl';
	if (width >= BREAKPOINTS.lg) return 'lg';
	if (width >= BREAKPOINTS.md) return 'md';
	if (width >= BREAKPOINTS.sm) return 'sm';
	return 'xs';
}

function computeIsPhone(width: number, height: number): boolean {
	if (!isWebDesktop()) return false;
	if (classify(width) === 'xs') return true;
	// Touch phone held in landscape (e.g. 844x390): short viewport height <= 500px
	// on a coarse-pointer device stays in phone layout instead of desktop chrome.
	return height <= 500 && isCoarsePointer();
}

function computeIsRightDrawer(width: number, phone: boolean): boolean {
	return phone || width < 1200;
}

function syncDocumentViewportAttrs(bp: Breakpoint, phone: boolean, rightDrawer: boolean): void {
	if (typeof document === 'undefined') return;
	document.documentElement.setAttribute('data-bp', bp);
	if (phone) {
		document.documentElement.setAttribute('data-phone', 'true');
	} else {
		document.documentElement.removeAttribute('data-phone');
	}
	if (rightDrawer) {
		document.documentElement.setAttribute('data-right-drawer', 'true');
	} else {
		document.documentElement.removeAttribute('data-right-drawer');
	}
}

function isNarrowBreakpoint(bp: Breakpoint): boolean {
	return bp === 'xs' || bp === 'sm';
}

/**
 * The non-hook form of `useViewportBreakpoint().isNarrow`, for code that runs
 * outside React - a store action or a service reacting to a tap. It reads the
 * live window width through the SAME classification the hook uses, so a caller
 * outside the component tree cannot disagree with the layout about where the
 * drawers stop being permanent columns.
 */
export function isNarrowViewportNow(): boolean {
	if (typeof window === 'undefined') return false;
	return (
		isNarrowBreakpoint(classify(window.innerWidth)) ||
		computeIsPhone(window.innerWidth, window.innerHeight)
	);
}

/**
 * Non-hook form of `isRightDrawer` for floating right-panel drawers (< 1200px or phone landscape).
 */
export function isMdDownViewportNow(): boolean {
	if (typeof window === 'undefined') return false;
	return computeIsRightDrawer(
		window.innerWidth,
		computeIsPhone(window.innerWidth, window.innerHeight)
	);
}

/**
 * Tracks the current viewport breakpoint based on window.innerWidth.
 *
 * Returns one of xs / sm / md / lg / xl plus boolean helpers for the
 * common responsive predicates the layout cares about. Side-effect
 * publishes a `data-bp` attribute on `<html>` so plain-CSS rules can
 * react without props-drilling.
 */
export function useViewportBreakpoint() {
	const initialBp = typeof window === 'undefined' ? 'lg' : classify(window.innerWidth);
	const initialPhone =
		typeof window === 'undefined' ? false : computeIsPhone(window.innerWidth, window.innerHeight);
	const initialRightDrawer =
		typeof window === 'undefined' ? false : computeIsRightDrawer(window.innerWidth, initialPhone);
	// Publish breakpoint + phone attributes synchronously during render so CSS rules
	// apply before first paint without flashing desktop chrome on narrow/phone viewports.
	syncDocumentViewportAttrs(initialBp, initialPhone, initialRightDrawer);
	const [bp, setBp] = useState<Breakpoint>(initialBp);
	const [isPhone, setIsPhone] = useState<boolean>(initialPhone);
	const [isRightDrawer, setIsRightDrawer] = useState<boolean>(initialRightDrawer);

	useEffect(() => {
		const update = () => {
			const nextBp = classify(window.innerWidth);
			const nextPhone = computeIsPhone(window.innerWidth, window.innerHeight);
			const nextRightDrawer = computeIsRightDrawer(window.innerWidth, nextPhone);
			setBp((prev) => (prev === nextBp ? prev : nextBp));
			setIsPhone((prev) => (prev === nextPhone ? prev : nextPhone));
			setIsRightDrawer((prev) => (prev === nextRightDrawer ? prev : nextRightDrawer));
			syncDocumentViewportAttrs(nextBp, nextPhone, nextRightDrawer);
		};
		update();
		window.addEventListener('resize', update);
		window.addEventListener('orientationchange', update);
		return () => {
			window.removeEventListener('resize', update);
			window.removeEventListener('orientationchange', update);
		};
	}, []);

	return {
		bp,
		isXs: bp === 'xs',
		isSm: bp === 'sm',
		isPhone,
		isRightDrawer,
		isMdDown: bp === 'xs' || bp === 'sm' || bp === 'md',
		isMdUp: bp === 'md' || bp === 'lg' || bp === 'xl',
		isLgUp: bp === 'lg' || bp === 'xl',
		isNarrow: isNarrowBreakpoint(bp),
	};
}

/**
 * Phone layout: the web-desktop bundle at the xs breakpoint (< 640px), which
 * is a phone held upright. This is THE predicate for simplifying a surface on
 * a handheld - fewer controls, icon-only buttons, full-screen drawers, sheets
 * instead of anchored popovers - so every surface makes the same call and the
 * CSS twin `html[data-runtime='web-desktop'][data-bp='xs']` matches exactly
 * what this returns.
 *
 * It is viewport-driven on purpose, not pointer-driven: space is the
 * constraint, and a desktop browser squeezed to phone width gets the same
 * layout (which is also what makes it testable without touch emulation).
 * Touch-specific GESTURES (long-press for a menu, swipe to dismiss) gate on
 * `isCoarsePointer()` separately, because a tablet has a finger without being
 * short on room. The native Electron app never reports phone layout, however
 * narrow its window: it has a keyboard and a mouse, and its users chose that
 * width.
 */
export function usePhoneLayout(): boolean {
	const { isPhone } = useViewportBreakpoint();
	return isPhone;
}

/**
 * Non-hook twin of {@link usePhoneLayout} for event handlers and module code
 * that cannot call a hook. Reads the live viewport, so it agrees with the hook
 * at the moment it is called.
 */
export function isPhoneLayout(): boolean {
	if (typeof window === 'undefined') return false;
	return computeIsPhone(window.innerWidth, window.innerHeight);
}
