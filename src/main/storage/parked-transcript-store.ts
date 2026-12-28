/**
 * The main process's parked transcripts: the logs of idle hidden AI tabs, one file per tab under
 * `<syncPath>/parked-transcripts/`. The store itself is shared with the CLI and a headless host
 * (`src/shared/maestro-lib/store/parked-transcripts.ts`); this module points it at the app's folder
 * and adds the checks only the main process can make before a tab parks.
 */

import * as path from 'path';

import {
	PARKED_TRANSCRIPT_UNREADABLE,
	carriesParkedTranscript,
	isTranscriptParked,
	unparkedTab,
	type ParkableRow,
	type ParkableTab,
	type ParkedTranscript,
} from '../../shared/parkedTranscript';
import { PARKED_TRANSCRIPTS_DIR } from '../../shared/syncPath';
import {
	ParkedTranscriptError,
	createParkedTranscriptStore,
	type ParkedTranscriptErrorCode,
} from '../../shared/maestro-lib/store/parked-transcripts';
import type { StoredSession } from '../stores/types';
import { captureException } from '../utils/sentry';
import { logger } from '../utils/logger';
import { relocateSessionImages } from './session-image-store';

let baseDir: string | null = null;

/** Set once at startup, to the folder that holds `maestro-sessions.json`. */
export function configureParkedTranscripts(dir: string): void {
	baseDir = dir;
}

export const parkedTranscripts = createParkedTranscriptStore(() => {
	if (!baseDir) {
		throw new Error('Parked transcripts not configured - call configureParkedTranscripts() first');
	}
	return path.join(baseDir, PARKED_TRANSCRIPTS_DIR);
});

/** What `sessions:readParkedTranscript` answers. A failure is data, so its reason survives IPC. */
export type ParkedTranscriptReadResult =
	| { ok: true; rows: ParkableRow[] }
	| { ok: false; code: ParkedTranscriptErrorCode; message: string };

/** What `sessions:parkTranscript` answers. `held` names why the tab must keep its rows for now. */
export type ParkTranscriptResult =
	| { ok: true; marker: ParkedTranscript }
	| { ok: false; held: string };

/**
 * Write one tab's rows to its file and answer the marker for it. Pasted images still inline as
 * base64 move to the image store first, as they do on every save. The sessions store is not touched:
 * the renderer that owns the tab swaps the rows for the marker, and its normal save carries both.
 */
export async function parkTabTranscript(
	agentId: string,
	tabId: string,
	rows: ParkableRow[]
): Promise<ParkedTranscript> {
	const { sessions } = await relocateSessionImages([
		{ id: agentId, aiTabs: [{ id: tabId, logs: rows }] },
	]);
	return parkedTranscripts.write(agentId, tabId, sessions[0].aiTabs[0].logs);
}

/** The rows of a parked tab's file, or why they could not be read. */
export async function readParkedRows(tab: ParkableTab): Promise<ParkedTranscriptReadResult> {
	try {
		return { ok: true, rows: await parkedTranscripts.read(tab) };
	} catch (error) {
		if (!(error instanceof ParkedTranscriptError)) throw error;
		logger.error(`Parked transcript not loaded: ${error.message}`, 'Sessions');
		captureException(error, { operation: 'parkedTranscript:read', code: error.code });
		return { ok: false, code: error.code, message: error.message };
	}
}

/**
 * A stored tab with its whole transcript, for a synchronous reader of the sessions store. A file
 * that cannot be read is logged and the tab comes back as stored, still parked: test
 * `isTranscriptParked()` on the answer before treating its rows as the conversation.
 */
export function withStoredTranscriptSync<T extends ParkableTab>(tab: T): T {
	if (!isTranscriptParked(tab)) return tab;
	try {
		return parkedTranscripts.unparkSync(tab);
	} catch (error) {
		if (!(error instanceof ParkedTranscriptError)) throw error;
		logger.error(`Parked transcript not loaded: ${error.message}`, 'Sessions');
		captureException(error, { operation: 'parkedTranscript:readSync', code: error.code });
		return tab;
	}
}

/**
 * A stored agent for a client that does not know the marker: every open tab with its rows in place.
 * A file that cannot be read becomes a row that says so, never an empty conversation.
 */
export async function withParkedTabsForOldClient(session: StoredSession): Promise<StoredSession> {
	if (!carriesParkedTranscript(session)) return session;
	const aiTabs = [];
	for (const tab of session.aiTabs) {
		if (!isTranscriptParked(tab)) {
			aiTabs.push(tab);
			continue;
		}
		const read = await readParkedRows(tab);
		aiTabs.push(
			unparkedTab(
				tab,
				read.ok
					? read.rows
					: [
							{
								id: `parked-unreadable-${tab.id}`,
								timestamp: Date.now(),
								source: 'system',
								text: `${PARKED_TRANSCRIPT_UNREADABLE} ${read.message}`,
							},
						]
			)
		);
	}
	return { ...session, aiTabs };
}
