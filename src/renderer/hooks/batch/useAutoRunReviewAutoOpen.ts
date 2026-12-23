/**
 * Open a finished Auto Run's review by itself, without cutting in on the user.
 *
 * A run's end queues its review and marks its agent as waiting
 * (`autoRunReviewStore.pendingAutoOpen`). This hook opens it only while that
 * agent is the active one, at the first moment the user is free: no other
 * modal up, and not typing, dictating, or holding an unsent message in the
 * focused field (`userInputHold()`). Until then it asks again when the hold
 * should lift. A run of another agent waits (its Left Bar row shows the unread
 * dot) and opens once the user switches to that agent.
 *
 * With the `autoRunProgrammeAutoOpen` setting off it opens nothing and drops
 * the reviews already waiting, however the setting was changed (the programme,
 * Settings, or `maestro-cli settings set`).
 *
 * Mounted once, beside the programme modal (`AppStandaloneModals`).
 */

import { useEffect, useState } from 'react';
import { useHasOpenModal } from '../../contexts/LayerStackContext';
import {
	openPendingAutoRunReview,
	stopWaitingAutoRunReviews,
} from '../../services/autoRunProgramme';
import { selectReviewWaiting, useAutoRunReviewStore } from '../../stores/autoRunReviewStore';
import { selectModalOpen, useModalStore } from '../../stores/modalStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { userInputHold } from '../../utils/userInputActivity';

export function useAutoRunReviewAutoOpen(): void {
	const autoOpen = useSettingsStore((s) => s.autoRunProgrammeAutoOpen);
	const activeSessionId = useSessionStore((s) => s.activeSessionId);
	const waiting = useAutoRunReviewStore(selectReviewWaiting(activeSessionId));
	const programmeOpen = useModalStore(selectModalOpen('autoRunProgramme'));
	const otherModalOpen = useHasOpenModal();
	// Bumped when a hold should have lifted, to ask again.
	const [recheck, setRecheck] = useState(0);

	useEffect(() => {
		if (!autoOpen) stopWaitingAutoRunReviews();
	}, [autoOpen]);

	useEffect(() => {
		// Another modal re-runs this effect when it closes, and switching agents
		// re-runs it too, so neither needs a timer.
		if (!autoOpen || !activeSessionId || !waiting || programmeOpen || otherModalOpen) return;
		const hold = userInputHold();
		if (!hold) {
			openPendingAutoRunReview(activeSessionId);
			return;
		}
		const timer = setTimeout(() => setRecheck((n) => n + 1), hold.retryInMs);
		return () => clearTimeout(timer);
	}, [autoOpen, activeSessionId, waiting, programmeOpen, otherModalOpen, recheck]);
}
