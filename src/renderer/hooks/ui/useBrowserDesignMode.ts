/**
 * The Design Mode state of one browser tab: whether it is on, whether the page can
 * be picked from, whether the picker is up, and the hand-off of a pick.
 *
 * Shared by the two views of a browser tab: the webview in the app and the page
 * streamed to the web interface. Each gives `pageReady` (what its page needs before
 * it can be picked from) and draws BrowserDesignModeLayer while `armed`.
 *
 * Design Mode is per-tab state on the tab itself (`tab.designMode`), so it survives
 * page loads, tab switches, keep-alive remounts and restarts. A page that cannot be
 * picked from only hides the picker; it never turns Design Mode off, so a load that
 * passes through the blank URL (or a page the address bar cannot show) keeps it on.
 */
import { useCallback, useRef } from 'react';
import type { BrowserTab } from '../../../shared/browserPage';
import type { DesignPickTargets } from '../../services/designModePick';
import type { DesignPickCapture } from '../../utils/designModePicker';
import { useDesignModePanelCollapse } from './useDesignModePanelCollapse';

/** What a host gives a browser tab view so its picks reach the agent. */
export interface BrowserDesignModeProps {
	/**
	 * Hands a Design Mode pick to the agent: an element the user clicked or a
	 * region they dragged out, with its cropped screenshot (null when there is
	 * none). `reveal` false means the user keeps picking. `targetTabId` is the
	 * pick card's "To" choice (an AI tab, or `NEW_AI_TAB`). Resolves the id of the
	 * AI tab it landed in, or null when it could not be delivered. The Design Mode toggle is
	 * only offered when this is provided.
	 */
	onDesignPick?: (
		capture: DesignPickCapture & { note: string; reveal: boolean; targetTabId?: string }
	) => Promise<string | null>;
	/**
	 * Queues a pick (an element or a region) as its own message for the agent
	 * instead of adding it to the draft, and the user keeps picking. Resolves the
	 * tab it was queued on, or null when it could not be queued. The
	 * pick card offers Queue only when this is provided.
	 */
	onDesignQueue?: (
		capture: DesignPickCapture & { note: string; targetTabId?: string }
	) => Promise<{ aiTabId: string; tabName: string } | null>;
	/** The AI tabs the pick card's "To" dropdown offers (see BrowserDesignModeLayer). */
	designTargets?: DesignPickTargets;
}

interface UseBrowserDesignModeOptions extends Pick<
	BrowserDesignModeProps,
	'onDesignPick' | 'onDesignQueue'
> {
	tab: BrowserTab;
	/** The view has a live page to script and capture. */
	pageReady: boolean;
	/** The tab is the active surface with nothing open over it. */
	isActive: boolean;
	/** The user is looking at the tab, even with a dialog open over it. */
	isCurrent: boolean;
	onUpdateTab: (tabId: string, updates: Partial<BrowserTab>) => void;
}

export function useBrowserDesignMode({
	tab,
	pageReady,
	isActive,
	isCurrent,
	onUpdateTab,
	onDesignPick,
	onDesignQueue,
}: UseBrowserDesignModeOptions) {
	const designMode = tab.designMode === true;
	const available = !!onDesignPick && pageReady;
	// Read by the callbacks below, which stay the same for the life of the view: an
	// imperative handle is built once around `toggle`.
	const latest = useRef({
		designMode,
		available,
		tabId: tab.id,
		onUpdateTab,
		onDesignPick,
		onDesignQueue,
	});
	latest.current = {
		designMode,
		available,
		tabId: tab.id,
		onUpdateTab,
		onDesignPick,
		onDesignQueue,
	};

	// Written through onUpdateTab, which lands in the store's single-tab browser
	// updater (updateBrowserTab). The ref moves ahead of the store round trip, so a
	// second toggle in the same tick flips the new value.
	const setDesignMode = useCallback((on: boolean) => {
		if (latest.current.designMode === on) return;
		latest.current.designMode = on;
		latest.current.onUpdateTab(latest.current.tabId, { designMode: on });
	}, []);
	// Off is always allowed: a sticky flag must never be stuck on a tab that cannot
	// show the picker (the blank page).
	const toggle = useCallback(() => {
		if (latest.current.designMode) setDesignMode(false);
		else if (latest.current.available) setDesignMode(true);
	}, [setDesignMode]);
	const exit = useCallback(() => setDesignMode(false), [setDesignMode]);

	// Design Mode stays on after a pick either way. Without keepPicking the pick
	// reveals the chat, which takes this tab off screen; the picker re-arms when the
	// tab is shown again.
	const deliver = useCallback(
		async (capture: DesignPickCapture, note: string, keepPicking: boolean, targetTabId?: string) =>
			(await latest.current.onDesignPick?.({
				...capture,
				note,
				reveal: !keepPicking,
				targetTabId,
			})) ?? null,
		[]
	);
	// Queueing never leaves Design Mode: the user is lining up more picks.
	const queue = useCallback(
		async (capture: DesignPickCapture, note: string, targetTabId?: string) =>
			(await latest.current.onDesignQueue?.({ ...capture, note, targetTabId })) ?? null,
		[]
	);

	// The side bars fold while Design Mode is up in a tab the user is looking at.
	// Keyed on isCurrent, not isActive: a dialog un-arms the overlay, but the page
	// must not reflow behind it (see useDesignModePanelCollapse).
	useDesignModePanelCollapse(designMode && available && isCurrent);

	return {
		designMode,
		available,
		/**
		 * The overlay is up only while this tab is the active surface. A hidden or
		 * covered tab keeps the flag but draws no picker, so it swallows nothing, and
		 * showing the tab again re-arms it: a fresh layer that takes focus and probes
		 * from the center.
		 */
		armed: designMode && available && isActive,
		toggle,
		exit,
		deliver,
		queue: onDesignQueue ? queue : undefined,
	};
}
