/**
 * Open a finished Auto Run's review by itself, without cutting in on the user.
 *
 * A run's end queues its review and asks for it to open
 * (`autoRunReviewStore.autoOpenPending`). This hook opens it at the first moment
 * the user is free: no other modal up, and not typing, dictating, or holding an
 * unsent message in the focused field (`userInputHold()`). Until then it asks
 * again when the hold should lift. Runs that finish in the meantime wait in the
 * same queue, behind the first.
 *
 * Mounted once, beside the programme modal (`AppStandaloneModals`).
 */

import { useEffect, useState } from 'react';
import { useHasOpenModal } from '../../contexts/LayerStackContext';
import { openPendingAutoRunReview } from '../../services/autoRunProgramme';
import { useAutoRunReviewStore } from '../../stores/autoRunReviewStore';
import { selectModalOpen, useModalStore } from '../../stores/modalStore';
import { userInputHold } from '../../utils/userInputActivity';

export function useAutoRunReviewAutoOpen(): void {
	const pending = useAutoRunReviewStore((s) => s.autoOpenPending);
	const queued = useAutoRunReviewStore((s) => s.queue.reviews.length > 0);
	const programmeOpen = useModalStore(selectModalOpen('autoRunProgramme'));
	const otherModalOpen = useHasOpenModal();
	// Bumped when a hold should have lifted, to ask again.
	const [recheck, setRecheck] = useState(0);

	useEffect(() => {
		// Another modal re-runs this effect when it closes, so it needs no timer.
		if (!pending || !queued || programmeOpen || otherModalOpen) return;
		const hold = userInputHold();
		if (!hold) {
			openPendingAutoRunReview();
			return;
		}
		const timer = setTimeout(() => setRecheck((n) => n + 1), hold.retryInMs);
		return () => clearTimeout(timer);
	}, [pending, queued, programmeOpen, otherModalOpen, recheck]);
}
