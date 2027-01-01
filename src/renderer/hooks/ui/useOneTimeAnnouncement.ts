import { useCallback, useEffect, useRef, useState } from 'react';
import {
	announcementSeenKey,
	getAnnouncementVariant,
	hasAnnouncementEnded,
	type Announcement,
	type AnnouncementVariant,
} from '../../constants/oneTimeAnnouncement';
import { useLayerStack } from '../../contexts/LayerStackContext';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { isTextEntryTarget } from '../../utils/messageScrollNavigation';
import { captureException } from '../../utils/sentry';
import { useEventListener } from '../utils/useEventListener';

/** Time for the startup update check and first-run modals to open first. */
export const STARTUP_GRACE_SECONDS = 20;
/** Unbroken quiet required before the message may appear. */
export const QUIET_SECONDS = 10;

/**
 * Whether this install was in use before now. Agents are the usual signal; the
 * first-run flags also catch a user who has deleted every agent. Read it before
 * the first-run series can set those flags.
 */
function isExistingUser(): boolean {
	const settings = useSettingsStore.getState();
	return (
		useSessionStore.getState().sessions.length > 0 ||
		settings.typographyPromptSeen ||
		settings.themePromptSeen ||
		settings.updatesPromptSeen ||
		settings.agentPowersPromptSeen
	);
}

/** Whether the user is in Maestro and not in the middle of writing something. */
function isUserAtRest(): boolean {
	if (document.hidden || !document.hasFocus()) return false;
	const active = document.activeElement;
	// Keys typed into a guest page never reach this document, so a focused one
	// has to count as typing.
	if (active?.tagName === 'WEBVIEW' || active?.tagName === 'IFRAME') return false;
	if (!isTextEntryTarget(active)) return true;
	// An unsent draft under the caret means a paused thought, not a finished one.
	const text = 'value' in active! ? (active as HTMLInputElement).value : active!.textContent;
	return !text;
}

/**
 * Decides when a one-time announcement appears. Returns the copy to show, or
 * null. Mount it only while there is an announcement.
 *
 * Runs in the primary desktop window only. The seen flag goes through the raw
 * settings API rather than the settings store, because its key differs for each
 * announcement.
 */
export function useOneTimeAnnouncement(announcement: Announcement): {
	variant: AnnouncementVariant | null;
	dismiss: () => void;
} {
	const seenKey = announcementSeenKey(announcement.id);
	const isLifecycleOwner = useIsLifecycleOwner();
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	const ready = isLifecycleOwner && settingsLoaded && sessionsLoaded;

	const [waiting, setWaiting] = useState(false);
	const [variant, setVariant] = useState<AnnouncementVariant | null>(null);

	useEffect(() => {
		if (!ready || hasAnnouncementEnded(announcement, Date.now())) return;
		const existingUser = isExistingUser();
		let cancelled = false;

		const decide = async () => {
			const seen = await window.maestro.settings.get(seenKey);
			if (cancelled || seen) return;
			if (existingUser) {
				setWaiting(true);
			} else {
				// Rule a fresh install out for good, or its second launch would look
				// like an existing user's.
				await window.maestro.settings.set(seenKey, true);
			}
		};
		decide().catch((error) =>
			captureException(error, { extra: { context: 'oneTimeAnnouncement' } })
		);

		return () => {
			cancelled = true;
		};
	}, [ready, announcement, seenKey]);

	// Read through a ref, at the moment it is needed: opening a modal does not
	// have to re-render this hook for the count to be right.
	const layerStack = useLayerStack();
	const layerStackRef = useRef(layerStack);
	layerStackRef.current = layerStack;

	const quietSecondsRef = useRef(0);
	const resetQuiet = () => {
		quietSecondsRef.current = 0;
	};
	const activity = { target: document, enabled: waiting, capture: true, passive: true };
	useEventListener('keydown', resetQuiet, activity);
	useEventListener('input', resetQuiet, activity);
	useEventListener('pointerdown', resetQuiet, activity);
	useEventListener('wheel', resetQuiet, activity);

	useEffect(() => {
		if (!waiting) return;
		let elapsedSeconds = 0;
		quietSecondsRef.current = 0;

		const show = async (current: AnnouncementVariant) => {
			// Saved before it is drawn, so a crash or quit cannot repeat it. A write
			// the disk refused resolves false: showing then would repeat every launch.
			const saved = await window.maestro.settings.set(seenKey, true);
			if (saved !== false) setVariant(current);
		};

		const timer = setInterval(() => {
			const now = Date.now();
			if (hasAnnouncementEnded(announcement, now)) {
				setWaiting(false);
				return;
			}
			elapsedSeconds += 1;
			const quiet = layerStackRef.current.layerCount === 0 && isUserAtRest();
			quietSecondsRef.current = quiet ? quietSecondsRef.current + 1 : 0;
			if (elapsedSeconds < STARTUP_GRACE_SECONDS || quietSecondsRef.current < QUIET_SECONDS) return;
			// Null before the start time: Maestro can stay open across it.
			const current = getAnnouncementVariant(announcement, now);
			if (!current) return;

			setWaiting(false);
			show(current).catch((error) =>
				captureException(error, { extra: { context: 'oneTimeAnnouncement' } })
			);
		}, 1000);
		return () => clearInterval(timer);
	}, [waiting, announcement, seenKey]);

	const dismiss = useCallback(() => setVariant(null), []);
	return { variant, dismiss };
}
