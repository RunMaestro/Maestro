import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliPrompts, noteCliPrompt } from '../../../main/pianola/pianola-cli-prompts';

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-prompts-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const note = (message: Record<string, unknown>): void => noteCliPrompt(message, () => dir);

describe('prompts of the command line', () => {
	it('are known after a restart, for their agent only, and their text is not kept', () => {
		note({ type: 'send_command', sessionId: 'a', command: 'Merge it, secret-word.' });
		note({ type: 'new_ai_tab_with_prompt', sessionId: 'a', prompt: 'Deploy it.' });
		note({ type: 'get_sessions' });
		const known = cliPrompts(dir);
		expect(known('a', 'Merge it, secret-word.\n')).toBe(true);
		expect(known('a', 'Deploy it.')).toBe(true);
		expect(known('b', 'Deploy it.')).toBe(false);
		expect(known('a', 'Publish it.')).toBe(false);
		for (const file of fs.readdirSync(dir))
			expect(fs.readFileSync(path.join(dir, file), 'utf8')).not.toContain('secret-word');
	});

	it('leave no trace while Pianola is off', () => {
		noteCliPrompt({ sessionId: 'a', command: 'x' }, () => null);
		expect(fs.readdirSync(dir)).toEqual([]);
	});

	it('count as such when nobody can tell any more', () => {
		note({ sessionId: 'a', command: 'x' });
		const [file] = fs.readdirSync(dir);
		fs.writeFileSync(path.join(dir, file), '{broken');
		expect(cliPrompts(dir)('a', 'Publish it.')).toBe(true);
	});
});
