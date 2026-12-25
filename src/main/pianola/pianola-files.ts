/**
 * Pianola's own files in Maestro's data folder: which ones cannot be read, and
 * putting one aside. Nothing here deletes or rewrites a file; a damaged one is
 * renamed next to where it was, and only when the user asked for it.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
	PIANOLA_ASKS_FILENAME,
	PIANOLA_DECISIONS_FILENAME,
	PIANOLA_PLANS_FILENAME,
	PIANOLA_PROFILES_FILENAME,
	PIANOLA_PROGRAMS_FILENAME,
	PIANOLA_RULES_FILENAME,
	PIANOLA_SUGGESTIONS_FILENAME,
	PIANOLA_SUPERVISOR_FILENAME,
} from '../../shared/pianola/storage';

const FILES = {
	rules: PIANOLA_RULES_FILENAME,
	decisions: PIANOLA_DECISIONS_FILENAME,
	watching: PIANOLA_SUPERVISOR_FILENAME,
	profiles: PIANOLA_PROFILES_FILENAME,
	suggestions: PIANOLA_SUGGESTIONS_FILENAME,
	plans: PIANOLA_PLANS_FILENAME,
	programs: PIANOLA_PROGRAMS_FILENAME,
	asks: PIANOLA_ASKS_FILENAME,
} as const;

export type PianolaFileId = keyof typeof FILES;

export interface PianolaDamagedFile {
	id: PianolaFileId;
	name: string;
	/** Full path, for showing it in its folder. */
	path: string;
	/** The system's own words. */
	error: string;
	/** The content is unusable, so putting it aside helps. False when something merely blocks it. */
	canSetAside: boolean;
}

export const isPianolaFileId = (value: unknown): value is PianolaFileId =>
	Object.keys(FILES).some((id) => id === value);

export function pianolaFileDamage(dir: string, id: PianolaFileId): PianolaDamagedFile | null {
	const name = FILES[id];
	const file = { id, name, path: path.join(dir, name) };
	let content: string;
	try {
		content = fs.readFileSync(file.path, 'utf-8');
	} catch (error) {
		const { code, message } = error as NodeJS.ErrnoException;
		if (code === 'ENOENT') return null;
		return { ...file, error: message, canSetAside: code === 'EISDIR' };
	}
	// The decision log is one record per line, and a bad line only loses itself.
	if (id === 'decisions') return null;
	try {
		JSON.parse(content);
		return null;
	} catch (error) {
		return { ...file, error: (error as Error).message, canSetAside: true };
	}
}

export function damagedPianolaFiles(dir: string): PianolaDamagedFile[] {
	return (Object.keys(FILES) as PianolaFileId[]).flatMap((id) => pianolaFileDamage(dir, id) ?? []);
}

/** Rename a damaged file and return its new name. A file that reads fine is left alone. */
export function setAsidePianolaFile(dir: string, id: PianolaFileId, now = new Date()): string {
	const found = pianolaFileDamage(dir, id);
	if (!found?.canSetAside) throw new Error('This file can be read again. Nothing was changed.');
	const stamp = now.toISOString().replace(/[:.]/g, '-');
	const backup = `${found.name}.damaged-${stamp}`;
	fs.renameSync(found.path, path.join(dir, backup));
	return backup;
}
