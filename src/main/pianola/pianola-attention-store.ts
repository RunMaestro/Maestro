/** Where what the person dismissed is kept, so it stays dismissed after a restart. */

import * as fs from 'fs';
import * as path from 'path';
import {
	applyPianolaAttention,
	readPianolaAttention,
	type PianolaAttention,
	type PianolaAttentionChange,
} from '../../shared/pianola/pianola-attention';
import { atomicWriteJsonSync } from '../utils/atomic-json-store';

const FILENAME = 'maestro-pianola-attention.json';

export function readAttention(dir: string): PianolaAttention {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(path.join(dir, FILENAME), 'utf-8'));
	} catch {
		// Missing or damaged: dismissed proposals come back once, nothing else is lost.
	}
	return readPianolaAttention(raw);
}

/** Read, change and write in one turn, so two windows cannot overwrite each other. */
export function changeAttention(
	dir: string,
	change: PianolaAttentionChange,
	now = Date.now()
): PianolaAttention {
	const next = applyPianolaAttention(readAttention(dir), change, now);
	atomicWriteJsonSync(path.join(dir, FILENAME), next);
	return next;
}
