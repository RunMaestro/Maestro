/**
 * @file handoff.test.ts
 * @description How the stored, verified pack reaches maestro-p: the path for a
 * local spawn, the pack itself (base64) for an SSH remote, nothing when the
 * handoff is off or no pack is stored, and maestro-p's read of either.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	HARNESS_RULES_DIR_NAME,
	HARNESS_RULES_FILE_ENV,
	HARNESS_RULES_PACK_ENV,
} from '../../../shared/harness-rules/contract';
import {
	encodeHarnessRulesPackEnv,
	harnessRulesDir,
	harnessRulesPackPath,
	harnessRulesSigPath,
	harnessRulesSpawnEnv,
	readHarnessRulesPackFromEnv,
	readStoredHarnessRulesPack,
	setHarnessRulesDir,
} from '../../../shared/harness-rules/handoff';

const RAW = '{"schema":1,"note":"packed"}';
const SIG = 'c2lnbmF0dXJl';

let tmp: string;

function storePack(dir: string, raw = RAW, sig = `${SIG}\n`): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(harnessRulesPackPath(dir), raw, 'utf8');
	fs.writeFileSync(harnessRulesSigPath(dir), sig, 'utf8');
}

function decodeInline(value: string): unknown {
	return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-handoff-'));
});

afterEach(() => {
	setHarnessRulesDir(null);
	vi.unstubAllEnvs();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe('harnessRulesDir / setHarnessRulesDir', () => {
	it('is off by default (null)', () => {
		expect(harnessRulesDir()).toBeNull();
	});

	it('returns a configured folder as given', () => {
		setHarnessRulesDir(tmp);
		expect(harnessRulesDir()).toBe(tmp);
	});

	it('`default` resolves under the data directory at each call', () => {
		vi.stubEnv('MAESTRO_USER_DATA', tmp);
		setHarnessRulesDir('default');
		expect(harnessRulesDir()).toBe(path.join(path.resolve(tmp), HARNESS_RULES_DIR_NAME));
		const other = path.join(tmp, 'other');
		vi.stubEnv('MAESTRO_USER_DATA', other);
		expect(harnessRulesDir()).toBe(path.join(path.resolve(other), HARNESS_RULES_DIR_NAME));
	});

	it('names the pack and its signature beside it', () => {
		expect(harnessRulesPackPath(tmp)).toBe(path.join(tmp, 'claude-code.json'));
		expect(harnessRulesSigPath(tmp)).toBe(path.join(tmp, 'claude-code.json.sig'));
	});
});

describe('harnessRulesSpawnEnv', () => {
	it('hands nothing over when the handoff is off, even with a pack stored', () => {
		storePack(tmp);
		setHarnessRulesDir(null);
		expect(harnessRulesSpawnEnv('local')).toEqual({});
		expect(harnessRulesSpawnEnv('remote')).toEqual({});
	});

	it('local: names the stored pack path', () => {
		storePack(tmp);
		setHarnessRulesDir(tmp);
		expect(harnessRulesSpawnEnv('local')).toEqual({
			[HARNESS_RULES_FILE_ENV]: path.join(tmp, 'claude-code.json'),
		});
	});

	it('remote: carries the pack itself, base64 of {pack, sig}', () => {
		storePack(tmp);
		setHarnessRulesDir(tmp);
		const env = harnessRulesSpawnEnv('remote');
		expect(Object.keys(env)).toEqual([HARNESS_RULES_PACK_ENV]);
		expect(decodeInline(env[HARNESS_RULES_PACK_ENV])).toEqual({ pack: RAW, sig: SIG });
	});

	it('remote: keeps the pack text byte for byte (the signature covers it)', () => {
		const raw = '{\n  "schema": 1,\n  "note": "café │ ❯"\n}\n';
		storePack(tmp, raw);
		setHarnessRulesDir(tmp);
		const env = harnessRulesSpawnEnv('remote');
		expect((decodeInline(env[HARNESS_RULES_PACK_ENV]) as { pack: string }).pack).toBe(raw);
	});

	it('hands nothing over when no pack is stored', () => {
		setHarnessRulesDir(tmp);
		expect(harnessRulesSpawnEnv('local')).toEqual({});
		expect(harnessRulesSpawnEnv('remote')).toEqual({});
	});

	it('hands nothing over when the folder does not exist', () => {
		setHarnessRulesDir(path.join(tmp, 'missing'));
		expect(harnessRulesSpawnEnv('local')).toEqual({});
		expect(harnessRulesSpawnEnv('remote')).toEqual({});
	});

	it('hands nothing over when the pack has no signature beside it', () => {
		fs.writeFileSync(harnessRulesPackPath(tmp), RAW, 'utf8');
		setHarnessRulesDir(tmp);
		expect(harnessRulesSpawnEnv('local')).toEqual({});
		expect(harnessRulesSpawnEnv('remote')).toEqual({});
	});

	it('hands nothing over when a signature has no pack beside it', () => {
		fs.writeFileSync(harnessRulesSigPath(tmp), SIG, 'utf8');
		setHarnessRulesDir(tmp);
		expect(harnessRulesSpawnEnv('local')).toEqual({});
		expect(harnessRulesSpawnEnv('remote')).toEqual({});
	});

	it('`default` reads the data directory the env names', () => {
		vi.stubEnv('MAESTRO_USER_DATA', tmp);
		storePack(path.join(tmp, HARNESS_RULES_DIR_NAME));
		setHarnessRulesDir('default');
		expect(harnessRulesSpawnEnv('local')).toEqual({
			[HARNESS_RULES_FILE_ENV]: path.join(
				path.resolve(tmp),
				HARNESS_RULES_DIR_NAME,
				'claude-code.json'
			),
		});
	});
});

describe('readStoredHarnessRulesPack', () => {
	it('reads the pack as is and trims the signature', () => {
		storePack(tmp, `${RAW}\n`, `  ${SIG}\n`);
		expect(readStoredHarnessRulesPack(tmp)).toEqual({ raw: `${RAW}\n`, sig: SIG });
	});

	it('returns null when either file is missing', () => {
		expect(readStoredHarnessRulesPack(tmp)).toBeNull();
		fs.writeFileSync(harnessRulesPackPath(tmp), RAW, 'utf8');
		expect(readStoredHarnessRulesPack(tmp)).toBeNull();
	});
});

describe('readHarnessRulesPackFromEnv', () => {
	const inline = encodeHarnessRulesPackEnv({ raw: RAW, sig: SIG });

	it('returns null when the env names no pack', () => {
		expect(readHarnessRulesPackFromEnv({})).toBeNull();
		expect(
			readHarnessRulesPackFromEnv({ [HARNESS_RULES_PACK_ENV]: '  ', [HARNESS_RULES_FILE_ENV]: ' ' })
		).toBeNull();
	});

	it('decodes the inline pack', () => {
		expect(readHarnessRulesPackFromEnv({ [HARNESS_RULES_PACK_ENV]: inline })).toEqual({
			raw: RAW,
			sig: SIG,
		});
	});

	it('tolerates whitespace around the inline value', () => {
		expect(readHarnessRulesPackFromEnv({ [HARNESS_RULES_PACK_ENV]: ` ${inline}\n` })).toEqual({
			raw: RAW,
			sig: SIG,
		});
	});

	it('prefers the inline pack over the file, and never reads the file then', () => {
		const readFile = vi.fn(() => 'from file');
		const source = readHarnessRulesPackFromEnv(
			{ [HARNESS_RULES_PACK_ENV]: inline, [HARNESS_RULES_FILE_ENV]: '/nowhere/pack.json' },
			readFile
		);
		expect(source).toEqual({ raw: RAW, sig: SIG });
		expect(readFile).not.toHaveBeenCalled();
	});

	it('reads the file and its .sig beside it, trimming the signature', () => {
		storePack(tmp, RAW, `${SIG}\n`);
		const file = harnessRulesPackPath(tmp);
		expect(readHarnessRulesPackFromEnv({ [HARNESS_RULES_FILE_ENV]: file })).toEqual({
			raw: RAW,
			sig: SIG,
		});
	});

	it('reads through the injected reader', () => {
		const readFile = vi.fn((file: string) => (file.endsWith('.sig') ? ` ${SIG} ` : RAW));
		expect(readHarnessRulesPackFromEnv({ [HARNESS_RULES_FILE_ENV]: 'p.json' }, readFile)).toEqual({
			raw: RAW,
			sig: SIG,
		});
		expect(readFile.mock.calls.map((call) => call[0])).toEqual(['p.json', 'p.json.sig']);
	});

	it('throws a reason when the inline value is not base64 JSON', () => {
		expect(() =>
			readHarnessRulesPackFromEnv({ [HARNESS_RULES_PACK_ENV]: 'not-base64-json' })
		).toThrow(`${HARNESS_RULES_PACK_ENV} is not base64 JSON`);
	});

	it.each([
		['no sig', { pack: RAW }],
		['a non-string pack', { pack: 1, sig: SIG }],
		['null', null],
	])('throws a reason when the inline JSON has %s', (_label, value) => {
		const encoded = Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
		expect(() => readHarnessRulesPackFromEnv({ [HARNESS_RULES_PACK_ENV]: encoded })).toThrow(
			`${HARNESS_RULES_PACK_ENV} has no pack and sig`
		);
	});

	it('throws a reason naming the file when it or its .sig cannot be read', () => {
		const file = path.join(tmp, 'missing.json');
		expect(() => readHarnessRulesPackFromEnv({ [HARNESS_RULES_FILE_ENV]: file })).toThrow(
			`${HARNESS_RULES_FILE_ENV} names ${file}, which (or its .sig) cannot be read`
		);
		fs.writeFileSync(file, RAW, 'utf8');
		expect(() => readHarnessRulesPackFromEnv({ [HARNESS_RULES_FILE_ENV]: file })).toThrow(
			/cannot be read/
		);
	});

	it('round-trips what harnessRulesSpawnEnv hands a remote', () => {
		storePack(tmp);
		setHarnessRulesDir(tmp);
		expect(readHarnessRulesPackFromEnv(harnessRulesSpawnEnv('remote'))).toEqual({
			raw: RAW,
			sig: SIG,
		});
		expect(readHarnessRulesPackFromEnv(harnessRulesSpawnEnv('local'))).toEqual({
			raw: RAW,
			sig: SIG,
		});
	});
});
