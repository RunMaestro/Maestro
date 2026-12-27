/**
 * Prompts that came in over the command line, so that none of them passes for the person's
 * own words. An agent can be behind any of them, and in a chat they look like every other
 * message. They still say what to do; they only never allow anything.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isStringArray } from '../../shared/typeGuards';
import { atomicWriteJsonSync } from '../utils/atomic-json-store';

const FILENAME = 'maestro-pianola-cli-prompts.json';
/** Older ones are long out of the messages that a chat is judged by. */
const KEPT = 2000;

/** The text itself is never written down. */
const markOf = (agentId: string, text: string): string =>
	crypto.createHash('sha256').update(`${agentId}\0${text.trim()}`).digest('hex').slice(0, 32);

/** The known marks, or null when the file cannot be read. */
function read(dir: string): string[] | null {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, FILENAME), 'utf-8'));
		return isStringArray(raw) ? raw : null;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
	}
}

/** Remember a prompt of the command line, before it reaches a chat. Other messages pass. */
export function noteCliPrompt(
	message: Record<string, unknown>,
	/** Asked only for a prompt. Null while Pianola is off. */
	folder: () => string | null
): void {
	const { sessionId } = message;
	const text = message.command ?? message.prompt;
	if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim()) return;
	const dir = folder();
	const known = dir && read(dir);
	if (!known) return;
	const mark = markOf(sessionId, text);
	if (!known.includes(mark))
		atomicWriteJsonSync(path.join(dir, FILENAME), [...known, mark].slice(-KEPT));
}

/** Whether a message in an agent's chat came over the command line. Unknown counts as yes. */
export function cliPrompts(dir: string): (agentId: string, text: string) => boolean {
	const known = read(dir);
	if (!known) return () => true;
	const marks = new Set(known);
	return (agentId, text) => marks.has(markOf(agentId, text));
}
