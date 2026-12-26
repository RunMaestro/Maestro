/** Where the person's plain-word instructions are kept. */

import * as fs from 'fs';
import * as path from 'path';
import {
	MAX_INSTRUCTION_CHARS,
	readPianolaInstructions,
	type PianolaInstructions,
	type SharingVerdict,
} from '../../shared/pianola/turn/instructions';
import { atomicWriteJsonSync } from '../utils/atomic-json-store';

const FILENAME = 'maestro-pianola-instructions.json';

/** Throws when the file is there but cannot be read: nothing may be decided without the limits in it. */
export function readInstructions(dir: string): PianolaInstructions {
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(dir, FILENAME), 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return readPianolaInstructions(null);
		throw error;
	}
	return readPianolaInstructions(JSON.parse(raw));
}

/** Answers about texts that are gone go with them. */
function save(dir: string, next: PianolaInstructions): PianolaInstructions {
	const present = new Set([
		next.everywhere,
		...Object.values(next.agents),
		...Object.values(next.groups),
	]);
	const kept = {
		...next,
		sharing: Object.fromEntries(
			Object.entries(next.sharing ?? {}).filter(([text]) => present.has(text))
		),
	};
	atomicWriteJsonSync(path.join(dir, FILENAME), kept);
	return kept;
}

/** Keep what a saved text says about pushing. */
export const writeSharing = (
	dir: string,
	text: string,
	verdict: SharingVerdict
): PianolaInstructions => {
	const current = readInstructions(dir);
	return save(dir, { ...current, sharing: { ...current.sharing, [text]: verdict } });
};

/** Save one text. An empty one for an agent or group clears it; for everywhere it stays empty. */
export function writeInstructions(
	dir: string,
	subject: 'everywhere' | { agentId: string } | { groupId: string },
	text: string
): PianolaInstructions {
	const clean = text.trim().slice(0, MAX_INSTRUCTION_CHARS);
	const current = readInstructions(dir);
	const put = (texts: Record<string, string>, id: string): Record<string, string> => {
		const { [id]: _was, ...rest } = texts;
		return clean ? { ...rest, [id]: clean } : rest;
	};
	const next: PianolaInstructions =
		subject === 'everywhere'
			? { ...current, everywhere: clean }
			: 'agentId' in subject
				? { ...current, agents: put(current.agents, subject.agentId) }
				: { ...current, groups: put(current.groups, subject.groupId) };
	return save(dir, next);
}
