/**
 * Finishes a performance capture when the main process says its trace buffer is
 * about to overflow.
 *
 * Chromium records into a fixed-size buffer and silently drops events once it
 * fills - the capture keeps "running" while recording less and less of what
 * happens. Two field captures were lost that way before anything watched for
 * it, retaining 22% and 43% of their windows.
 *
 * The main process now watches buffer usage and emits `profilingAutoStopped`
 * before that point. All this hook does is start the ordinary stop-and-save
 * flow (in the background, since nobody asked for it) that the user's own "End
 * Performance Profiling" runs. Deliberately not a second stop path: an automatic stop and a
 * manual one produce identical bundles because they ARE the same code.
 *
 * Mounted once, app-wide. The palette is not a valid home for this - it only
 * exists while it is open, and a capture is usually running with it closed.
 */

import { useEffect } from 'react';
import {
	runProfilingCaptureInBackground,
	startProfilingCapture,
} from '../../services/profilingCapture';
import { notifyToast } from '../../stores/notificationStore';
import { useUIStore } from '../../stores/uiStore';

export function useProfilingAutoStop(): void {
	useEffect(() => {
		const unsubscribe = window.maestro?.debug?.onProfilingAutoStopped?.((event) => {
			useUIStore.getState().setProfilingBufferPercent(event.bufferPercent ?? 0);

			// Nobody asked for this stop, so nobody is waiting on a modal: run the
			// ordinary stop-and-save flow straight into the background. A later
			// toast reports the saved path.
			startProfilingCapture();
			runProfilingCaptureInBackground();

			const seconds = Math.round((event.elapsedMs ?? 0) / 1000);
			// Announced after the background start on purpose: with in-app toasts
			// off both fall back to the single-slot Center Flash, and the reason
			// for an unrequested stop is the one the user needs to see.
			notifyToast({
				color: 'yellow',
				title: 'Profiling',
				// Say why, because the user did not ask for this and the honest
				// reason is also the useful one: how long a recording can run is set
				// by how busy the app is, not by how long the user waits.
				message: `Trace buffer full after ${seconds}s. Capture ended early to keep it complete - saving to your Desktop.`,
				dismissible: true,
				flashWhenToastsOff: true,
			});
		});

		return () => {
			unsubscribe?.();
		};
	}, []);
}
