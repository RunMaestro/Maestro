/**
 * useReviewDelivery - the sending half of a Review tray, shared by the Git Diff
 * viewer and the File Preview: which AI tab takes the review (the tray's "To"
 * dropdown) and one delivery at a time.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import type { ReviewTrayDestination } from '../../components/ReviewComments';
import { useSessionStore } from '../../stores/sessionStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { aiTabTargetOptions, listAiTabTargets } from '../../utils/aiTabTargets';
import { NEW_AI_TAB } from '../../../shared/aiTabTarget';

export interface UseReviewDeliveryOptions {
	/** Agent the review goes to. */
	sessionId?: string;
	/** The review being written. A tab choice belongs to it and to no other. */
	reviewKey: string;
	/** Whether the tray is showing. Without it the agent's tabs are not read. */
	active: boolean;
	/** Layer the open menu registers at, above the view that hosts the tray. */
	layerPriority: number;
}

export interface ReviewDelivery {
	destination: ReviewTrayDestination;
	/** Names the chosen tab on the Send button, so the two cannot disagree. Studio only. */
	sendLabel?: string;
	/** A delivery is on its way. */
	sending: boolean;
	/**
	 * Run `send` with the chosen tab, unless a delivery is already on its way.
	 * `send` resolves true when the review was delivered: the next one then
	 * starts on New Tab again.
	 */
	deliver: (send: (targetTab: string) => Promise<boolean>) => Promise<void>;
}

export function useReviewDelivery({
	sessionId,
	reviewKey,
	active,
	layerPriority,
}: UseReviewDeliveryOptions): ReviewDelivery {
	const session = useSessionStore((s) =>
		active && sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined
	);
	const options = useMemo(
		() => (session ? aiTabTargetOptions(listAiTabTargets(session), session.activeTabId) : []),
		[session]
	);

	// Every review starts on New Tab, and a chosen tab that has since closed (or
	// been hidden) falls back to it in plain sight. In Studio the thread is what
	// is being reviewed, so it starts on the conversation on screen.
	const studio = useSettingsStore(selectStudioEnabled);
	const [chosen, setChosen] = useState<{ key: string; tabId: string } | null>(null);
	const fallback = (studio && session?.activeTabId) || NEW_AI_TAB;
	const targetTab =
		chosen?.key === reviewKey && options.some((option) => option.value === chosen.tabId)
			? chosen.tabId
			: fallback;

	// A hosted agent's new tab is a round trip away. The ref stops a second click
	// in the meantime from opening a second tab; the state greys the buttons.
	const sendingRef = useRef(false);
	const [sending, setSending] = useState(false);
	const deliver = useCallback(
		async (send: (targetTab: string) => Promise<boolean>) => {
			if (sendingRef.current) return;
			sendingRef.current = true;
			setSending(true);
			try {
				if (await send(targetTab)) setChosen(null);
			} finally {
				sendingRef.current = false;
				setSending(false);
			}
		},
		[targetTab]
	);

	return {
		destination: {
			options,
			value: targetTab,
			onChange: (tabId) => setChosen({ key: reviewKey, tabId }),
			layerPriority,
		},
		sendLabel: !studio
			? undefined
			: targetTab === NEW_AI_TAB
				? 'Send to a new tab'
				: targetTab === session?.activeTabId
					? 'Send to this thread'
					: 'Send to that tab',
		sending,
		deliver,
	};
}
