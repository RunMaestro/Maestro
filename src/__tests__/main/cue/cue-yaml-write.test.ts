/**
 * @file cue-yaml-write.test.ts
 * @description Unit tests for the shared write-side cue.yaml helpers extracted
 * from `cue-self-destruct.ts` and `cli/commands/cue-schedule.ts` so the
 * comment-preservation and atomic-write logic lives in one place.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
	extractLeadingCommentBlock,
	writeCueYamlAtomicSync,
} from '../../../main/cue/cue-yaml-write';
import { withCueYamlLock } from '../../../main/cue/config/cue-yaml-lock';

describe('extractLeadingCommentBlock', () => {
	it('captures the leading comment + blank lines including the trailing newline', () => {
		const raw = '# Pipeline: Tasks (color: #abc)\n# second line\n\nsubscriptions:\n  - name: x\n';
		expect(extractLeadingCommentBlock(raw)).toBe(
			'# Pipeline: Tasks (color: #abc)\n# second line\n\n'
		);
	});

	it('returns an empty string when the file opens with content', () => {
		expect(extractLeadingCommentBlock('subscriptions:\n  - name: x\n')).toBe('');
	});

	it('stops at the first non-comment, non-blank line', () => {
		const raw = '# header\nsubscriptions: []\n# trailing comment is NOT part of the header\n';
		expect(extractLeadingCommentBlock(raw)).toBe('# header\n');
	});
});

describe('writeCueYamlAtomicSync', () => {
	let dir = '';

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-write-'));
	});

	afterEach(() => {
		if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('writes the content and leaves no temp file behind', () => {
		const target = path.join(dir, 'cue.yaml');
		writeCueYamlAtomicSync(target, 'subscriptions: []\n');
		expect(fs.readFileSync(target, 'utf-8')).toBe('subscriptions: []\n');
		expect(fs.existsSync(target + '.tmp')).toBe(false);
	});

	it('overwrites an existing file in place', () => {
		const target = path.join(dir, 'cue.yaml');
		fs.writeFileSync(target, 'old\n', 'utf-8');
		writeCueYamlAtomicSync(target, 'new\n');
		expect(fs.readFileSync(target, 'utf-8')).toBe('new\n');
	});

	it('rethrows and preserves the original file when the rename target is unwritable', () => {
		// Point at a path whose parent does not exist so writeFileSync throws; the
		// original (here, absent) file must be left untouched and the error surfaced.
		const target = path.join(dir, 'no-such-subdir', 'cue.yaml');
		expect(() => writeCueYamlAtomicSync(target, 'data\n')).toThrow();
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.existsSync(target + '.tmp')).toBe(false);
	});

	it('writes through a unique O_EXCL 0o600 temp file without touching a pre-existing .tmp sentinel', () => {
		const target = path.join(dir, 'cue.yaml');
		// Pre-create the old fixed `.tmp` filename to prove writeCueYamlAtomicSync
		// uses a unique PID+random temp path and never clobbers or collides with it.
		const legacyTmp = target + '.tmp';
		fs.writeFileSync(legacyTmp, 'untouched-sentinel', 'utf-8');

		writeCueYamlAtomicSync(target, 'subscriptions: []\n');

		expect(fs.readFileSync(target, 'utf-8')).toBe('subscriptions: []\n');
		expect(fs.readFileSync(legacyTmp, 'utf-8')).toBe('untouched-sentinel');
		const entries = fs.readdirSync(dir).sort();
		expect(entries).toEqual(['cue.yaml', 'cue.yaml.tmp']);
		if (process.platform !== 'win32') {
			const mode = fs.statSync(target).mode & 0o777;
			expect(mode).toBe(0o600);
		}
	});
});

describe('withCueYamlLock', () => {
	it('serializes concurrent writers targeting the same projectRoot', async () => {
		const order: string[] = [];
		const first = withCueYamlLock('/tmp/shared-root', async () => {
			order.push('first:start');
			await new Promise((resolve) => setTimeout(resolve, 25));
			order.push('first:end');
			return 'a';
		});
		const second = withCueYamlLock('/tmp/shared-root/', async () => {
			order.push('second:start');
			order.push('second:end');
			return 'b';
		});

		const results = await Promise.all([first, second]);
		expect(results).toEqual(['a', 'b']);
		expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
	});

	it('supports re-entrant nested locks on the same projectRoot without deadlocking', async () => {
		const result = await withCueYamlLock('/tmp/reentrant-root', async () => {
			return await withCueYamlLock('/tmp/reentrant-root', async () => 'nested-ok');
		});
		expect(result).toBe('nested-ok');
	});

	it('does not poison subsequent writers when an earlier writer throws', async () => {
		const failing = withCueYamlLock('/tmp/error-root', async () => {
			throw new Error('boom');
		});
		const succeeding = withCueYamlLock('/tmp/error-root', async () => 'recovered');

		await expect(failing).rejects.toThrow('boom');
		await expect(succeeding).resolves.toBe('recovered');
	});
});
