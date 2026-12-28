/**
 * The rules as they were when the user last approved a watch list for planned
 * tasks. The approval itself only keeps a fingerprint, which cannot say what has
 * changed since. This copy is for showing that. It never authorizes anything.
 */

import * as fs from 'fs';
import * as path from 'path';
import { validatePianolaRules } from '../../shared/pianola/storage';
import type { PianolaRule } from '../../shared/pianola/types';
import { isRecord } from '../../shared/typeGuards';
import { pianolaRuleSetRevision } from './rule-set-revision';

const FILENAME = 'maestro-pianola-approved-rules.json';

/** The approved rules, or null when the copy is missing or belongs to another approval. */
export function readApprovedRules(dir: string, revision: string): PianolaRule[] | null {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, FILENAME), 'utf-8'));
		if (!isRecord(raw) || !(revision in raw)) return null;
		const rules = validatePianolaRules(raw[revision]);
		return pianolaRuleSetRevision(rules) === revision ? rules : null;
	} catch {
		return null;
	}
}

/** Keep the copies `inUse` still points at, plus this one. */
export function writeApprovedRules(
	dir: string,
	rules: readonly PianolaRule[],
	inUse: readonly string[]
): void {
	const kept: Record<string, readonly PianolaRule[]> = {};
	for (const revision of inUse) {
		const old = readApprovedRules(dir, revision);
		if (old) kept[revision] = old;
	}
	kept[pianolaRuleSetRevision(rules)] = rules;
	const file = path.join(dir, FILENAME);
	const draft = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(draft, JSON.stringify(kept, null, '\t'));
	fs.renameSync(draft, file);
}
