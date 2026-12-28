/**
 * @file pianola-files.test.ts
 * @description Damaged files are named, and only ever renamed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { damagedPianolaFiles, setAsidePianolaFile } from '../../../main/pianola/pianola-files';
import {
	PIANOLA_DECISIONS_FILENAME,
	PIANOLA_PLANS_FILENAME,
	PIANOLA_RULES_FILENAME,
} from '../../../shared/pianola/storage';

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-files-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('damaged Pianola files', () => {
	it('names what cannot be read and leaves healthy, missing and half-bad log files alone', () => {
		fs.writeFileSync(path.join(dir, PIANOLA_RULES_FILENAME), '[{"id":');
		fs.writeFileSync(path.join(dir, PIANOLA_PLANS_FILENAME), '{"plans":[]}');
		// One bad line only loses itself.
		fs.writeFileSync(path.join(dir, PIANOLA_DECISIONS_FILENAME), '{"id":\n');
		expect(damagedPianolaFiles(dir)).toMatchObject([{ id: 'rules', canSetAside: true }]);
	});

	it('keeps the damaged file under a new name, and refuses to touch a healthy one', () => {
		const rules = path.join(dir, PIANOLA_RULES_FILENAME);
		fs.writeFileSync(rules, 'my hand-written rules');
		const backup = setAsidePianolaFile(dir, 'rules');
		expect(fs.readFileSync(path.join(dir, backup), 'utf-8')).toBe('my hand-written rules');
		expect(fs.existsSync(rules)).toBe(false);
		fs.writeFileSync(rules, '[]');
		expect(() => setAsidePianolaFile(dir, 'rules')).toThrow();
		expect(fs.readFileSync(rules, 'utf-8')).toBe('[]');
	});
});
