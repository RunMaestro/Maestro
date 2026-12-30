import { useState } from 'react';
import { ipcErrorMessage } from '../../utils/ipcErrorMessage';
import { refreshPianolaFeed } from './usePianolaFeed';

/**
 * Shared state and handler for owner-approved commit-pinned merges across Goals
 * and Verified Results. Disables all merge buttons while any merge is running
 * and preserves `recordingWarning` alongside the `Merged` badge when git merge
 * succeeded but run persistence warned.
 */
export function useMergeReviewed() {
	const [mergingId, setMergingId] = useState<string | null>(null);
	const [mergeError, setMergeError] = useState<string | null>(null);
	const [mergeWarning, setMergeWarning] = useState<string | null>(null);
	const [mergedIds, setMergedIds] = useState<Record<string, boolean>>({});

	const handleMergeReviewed = async (runId: string): Promise<void> => {
		if (!window.maestro.pianola.mergeReviewed || mergingId !== null) return;
		setMergingId(runId);
		setMergeError(null);
		setMergeWarning(null);
		try {
			const res = await window.maestro.pianola.mergeReviewed(runId);
			if (!res.ok) {
				setMergeError(res.error ?? 'Reviewed merge did not complete.');
			} else {
				setMergedIds((prev) => ({ ...prev, [runId]: true }));
				if (res.recordingWarning) {
					setMergeWarning(res.recordingWarning);
				}
				await refreshPianolaFeed();
			}
		} catch (err) {
			setMergeError(ipcErrorMessage(err));
		} finally {
			setMergingId(null);
		}
	};

	return {
		mergingId,
		busy: mergingId !== null,
		mergeError,
		mergeWarning,
		mergedIds,
		handleMergeReviewed,
	};
}
