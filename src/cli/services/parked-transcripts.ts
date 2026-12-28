/**
 * Parked transcripts for the commands that read the sessions file themselves. Not part of
 * `storage.ts`: every `maestro-cli` start loads that module, and only a few commands need this one.
 */

import * as path from 'path';
import {
	createParkedTranscriptStore,
	ParkedTranscriptError,
} from '../../shared/maestro-lib/store/parked-transcripts';
import { type ParkableTab } from '../../shared/parkedTranscript';
import { PARKED_TRANSCRIPTS_DIR } from '../../shared/syncPath';
import { getSyncDir } from './storage';

const parkedTranscripts = createParkedTranscriptStore(() =>
	path.join(getSyncDir(), PARKED_TRANSCRIPTS_DIR)
);

/**
 * A stored tab with its whole transcript in `logs`: an idle hidden tab keeps it in a file of its own
 * (`src/shared/parkedTranscript.ts`). When that file cannot be read the reason goes to stderr and the
 * tab comes back as stored, so one bad file does not hide every other tab from a listing.
 */
export function withStoredTranscript<T extends ParkableTab & { id?: string }>(tab: T): T {
	try {
		return parkedTranscripts.unparkSync(tab);
	} catch (error) {
		if (!(error instanceof ParkedTranscriptError)) throw error;
		console.error(
			`Warning: tab ${tab.id ?? ''} is listed without its transcript. ${error.message}`
		);
		return tab;
	}
}
