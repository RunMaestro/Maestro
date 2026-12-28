/**
 * The files behind parked transcripts (`src/shared/parkedTranscript.ts` has the marker and the
 * rules). One implementation for every process that reads or writes the sessions store: the desktop
 * main process, `maestro-cli`, and a headless host.
 *
 * Two promises make parking safe:
 *
 * - `write()` answers a marker only after the file is on the disk (flushed) and has been read back
 *   and matched. The caller drops the rows from the store after that, so a crash at any point leaves
 *   the rows in the store, in the file, or in both.
 * - `read()` answers every row the marker promised or throws `ParkedTranscriptError`. It never
 *   answers fewer rows, and never an empty list, for a file that is missing or damaged.
 *
 * Files are named by content, so parking a tab again writes a new file and never replaces the one an
 * older copy of the sessions file (a backup, a synced folder) still names. Nothing here deletes.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
	PARKED_TRANSCRIPT_VERSION,
	carriesParkedTranscript,
	describeParkedRows,
	isTranscriptParked,
	readParkedTranscript,
	unparkedTab,
	type ParkableRow,
	type ParkableTab,
	type ParkedTranscript,
} from '../../parkedTranscript';
import { normalizeRootRelativePath } from '../../pathContainment';
import { atomicWriteFile } from './atomic-write';

export type ParkedTranscriptErrorCode = 'missing' | 'damaged' | 'unreadable';

/** A parked transcript that could not be read. The rows are not known to be empty. */
export class ParkedTranscriptError extends Error {
	constructor(
		readonly code: ParkedTranscriptErrorCode,
		message: string
	) {
		super(message);
		this.name = 'ParkedTranscriptError';
	}
}

interface ParkedTranscriptFile {
	version: number;
	agentId: string;
	tabId: string;
	rows: ParkableRow[];
}

export interface ParkedTranscriptStore {
	/** Write `rows` to a file and prove it is there. Throws, with nothing to undo, on any failure. */
	write(
		agentId: string,
		tabId: string,
		rows: ParkableRow[],
		now?: number
	): Promise<ParkedTranscript>;
	/** The rows of the tab's file. Throws `ParkedTranscriptError`. */
	read<R extends ParkableRow>(tab: ParkableTab): Promise<R[]>;
	readSync<R extends ParkableRow>(tab: ParkableTab): R[];
	/** `tab` with its whole transcript in `logs`; the same object when it is not parked. */
	unpark<T extends ParkableTab>(tab: T): Promise<T>;
	unparkSync<T extends ParkableTab>(tab: T): T;
	/** An agent record with every open tab unparked; the same object when none is parked. */
	unparkAgentSync<T extends object>(agent: T): T;
}

const sha256 = (value: string | Buffer): string =>
	crypto.createHash('sha256').update(value).digest('hex');

/** An id as one safe path segment. Ids are UUIDs; anything else is named by its hash. */
const segment = (id: string): string =>
	/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) ? id : sha256(id).slice(0, 32);

/** `getDir()` is asked on each use, so a host can configure its folder after import. */
export function createParkedTranscriptStore(getDir: () => string): ParkedTranscriptStore {
	const locate = (tab: ParkableTab): { marker: ParkedTranscript; filePath: string } => {
		const marker = readParkedTranscript(tab);
		const relative = marker && normalizeRootRelativePath(marker.file);
		if (!marker || !relative) {
			throw new ParkedTranscriptError(
				'unreadable',
				'This version of Maestro cannot read where the transcript is stored. Update Maestro, then try again.'
			);
		}
		return { marker, filePath: path.join(getDir(), relative) };
	};

	const missingOr = (error: unknown, filePath: string): ParkedTranscriptError => {
		const code = (error as NodeJS.ErrnoException).code;
		return code === 'ENOENT' || code === 'ENOTDIR'
			? new ParkedTranscriptError('missing', `The transcript file is missing: ${filePath}`)
			: new ParkedTranscriptError(
					'unreadable',
					`The transcript file could not be read (${code ?? String(error)}): ${filePath}`
				);
	};

	const parse = <R extends ParkableRow>(
		bytes: Buffer,
		marker: ParkedTranscript,
		filePath: string
	): R[] => {
		const damaged = () =>
			new ParkedTranscriptError('damaged', `The transcript file is damaged: ${filePath}`);
		if (sha256(bytes) !== marker.sha256) throw damaged();
		const file = JSON.parse(bytes.toString('utf-8')) as ParkedTranscriptFile;
		if (!Array.isArray(file.rows) || file.rows.length !== marker.rows) throw damaged();
		return file.rows as R[];
	};

	const readSync = <R extends ParkableRow>(tab: ParkableTab): R[] => {
		const { marker, filePath } = locate(tab);
		let bytes: Buffer;
		try {
			bytes = fs.readFileSync(filePath);
		} catch (error) {
			throw missingOr(error, filePath);
		}
		return parse<R>(bytes, marker, filePath);
	};

	const read = async <R extends ParkableRow>(tab: ParkableTab): Promise<R[]> => {
		const { marker, filePath } = locate(tab);
		let bytes: Buffer;
		try {
			bytes = await fs.promises.readFile(filePath);
		} catch (error) {
			throw missingOr(error, filePath);
		}
		return parse<R>(bytes, marker, filePath);
	};

	const unparkSync = <T extends ParkableTab>(tab: T): T =>
		isTranscriptParked(tab) ? unparkedTab(tab, readSync(tab)) : tab;

	return {
		async write(agentId, tabId, rows, now = Date.now()) {
			if (rows.length === 0) throw new Error('An empty transcript is never parked');
			const file: ParkedTranscriptFile = {
				version: PARKED_TRANSCRIPT_VERSION,
				agentId,
				tabId,
				rows,
			};
			const contents = JSON.stringify(file);
			const hash = sha256(contents);
			const agentDir = segment(agentId);
			const name = `${segment(tabId)}.${hash.slice(0, 16)}.json`;
			const marker: ParkedTranscript = {
				v: PARKED_TRANSCRIPT_VERSION,
				file: `${agentDir}/${name}`,
				sha256: hash,
				bytes: Buffer.byteLength(contents),
				...describeParkedRows(rows),
				parkedAt: now,
			};
			const alreadyThere = await read({ parkedTranscript: marker }).then(
				() => true,
				() => false
			);
			if (!alreadyThere) {
				await fs.promises.mkdir(path.join(getDir(), agentDir), { recursive: true, mode: 0o700 });
				await atomicWriteFile(path.join(getDir(), agentDir, name), contents, {
					mode: 0o600,
					durable: true,
				});
				await read({ parkedTranscript: marker });
			}
			return marker;
		},
		read,
		readSync,
		async unpark(tab) {
			return isTranscriptParked(tab) ? unparkedTab(tab, await read(tab)) : tab;
		},
		unparkSync,
		unparkAgentSync(agent) {
			if (!carriesParkedTranscript(agent)) return agent;
			const { aiTabs } = agent as unknown as { aiTabs: ParkableTab[] };
			return { ...agent, aiTabs: aiTabs.map(unparkSync) };
		},
	};
}
