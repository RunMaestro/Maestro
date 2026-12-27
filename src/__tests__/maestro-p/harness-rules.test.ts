/**
 * @file harness-rules.test.ts
 * @description src/maestro-p/harness-rules.ts: the dialog rules one maestro-p
 * run answers with (built-ins, merged with the signed pack handed over in the
 * environment), and reading the Claude Code version a binary runs.
 *
 * loadDialogRules verifies against the compiled-in public keys, so the
 * contract module is mocked to hold a key made in this test.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
	makeTestSigningKey,
	signedPack,
	testRuleWire,
	TEST_EXPIRES_AT,
	TEST_NOW,
} from '../shared/harness-rules/packFixture';

const testKeys = vi.hoisted(() => ({}) as Record<string, string | null>);

vi.mock('../../shared/harness-rules/contract', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../shared/harness-rules/contract')>();
	return { ...actual, HARNESS_RULES_PUBLIC_KEYS: testKeys };
});

import { detectClaudeVersion, loadDialogRules } from '../../maestro-p/harness-rules';
import {
	HARNESS_RULES_FILE_ENV,
	HARNESS_RULES_PACK_ENV,
} from '../../shared/harness-rules/contract';
import { BUILT_IN_HARNESS_RULES } from '../../shared/harness-rules/builtInRules';
import { encodeHarnessRulesPackEnv } from '../../shared/harness-rules/handoff';

const key = makeTestSigningKey();
const otherKey = makeTestSigningKey();
const builtInIds = BUILT_IN_HARNESS_RULES.map((r) => r.id);
/** A binary that is on no PATH, so a version lookup finds nothing. */
const NO_CLAUDE = 'maestro-test-no-such-claude-binary';

let tmp: string;
let stderr: MockInstance<typeof process.stderr.write>;

function stderrText(): string {
	return stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('');
}

beforeEach(() => {
	testKeys.t1 = key.x;
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-p-harness-rules-'));
	stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
	for (const id of Object.keys(testKeys)) delete testKeys[id];
	stderr.mockRestore();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe('loadDialogRules', () => {
	it('with no pack in the env, the built-ins and serial null, silently', () => {
		const resolved = loadDialogRules(NO_CLAUDE, { PATH: '' }, TEST_NOW);
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBeUndefined();
		expect(stderr).not.toHaveBeenCalled();
	});

	it('merges a valid inline pack (the SSH handoff) and reports its serial', () => {
		const pack = signedPack(key, {
			serial: 9,
			rules: [testRuleWire(), testRuleWire({ id: 'add-dir-v2', replaces: 'add-dir' })],
		});
		const env = { PATH: '', [HARNESS_RULES_PACK_ENV]: encodeHarnessRulesPackEnv(pack) };
		const resolved = loadDialogRules(NO_CLAUDE, env, TEST_NOW);
		expect(resolved.problem).toBeUndefined();
		expect(resolved.serial).toBe(9);
		expect(resolved.applied).toEqual(['pick-color', 'add-dir-v2']);
		expect(resolved.rules.map((r) => r.id)).toEqual([
			'workspace-trust',
			'add-dir-v2',
			'account-switch',
			'account-switch-copy',
			'lsp-recommendation',
			'resume-full-session',
			'pick-color',
		]);
		expect(stderr).not.toHaveBeenCalled();
	});

	it('merges a valid pack named by file (the local handoff)', () => {
		const pack = signedPack(key, { serial: 3 });
		const file = path.join(tmp, 'claude-code.json');
		fs.writeFileSync(file, pack.raw, 'utf8');
		fs.writeFileSync(`${file}.sig`, `${pack.sig}\n`, 'utf8');
		const resolved = loadDialogRules(
			NO_CLAUDE,
			{ PATH: '', [HARNESS_RULES_FILE_ENV]: file },
			TEST_NOW
		);
		expect(resolved.problem).toBeUndefined();
		expect(resolved.serial).toBe(3);
		expect(resolved.applied).toEqual(['pick-color']);
	});

	it('a pack signed by an unknown key falls back to the built-ins and says why on stderr', () => {
		const pack = signedPack(otherKey);
		const env = { PATH: '', [HARNESS_RULES_PACK_ENV]: encodeHarnessRulesPackEnv(pack) };
		const resolved = loadDialogRules(NO_CLAUDE, env, TEST_NOW);
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe('bad signature');
		expect(stderrText()).toBe(
			'maestro-p: harness rules pack not used (bad signature); answering dialogs with the built-in rules.\n'
		);
	});

	it('an expired pack falls back with a note', () => {
		const pack = signedPack(key);
		const env = { PATH: '', [HARNESS_RULES_PACK_ENV]: encodeHarnessRulesPackEnv(pack) };
		const resolved = loadDialogRules(NO_CLAUDE, env, Date.parse(TEST_EXPIRES_AT));
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe(`expired at ${TEST_EXPIRES_AT}`);
		expect(stderrText()).toContain(`(expired at ${TEST_EXPIRES_AT})`);
	});

	it('an inline value that cannot be decoded falls back with the read problem', () => {
		const env = { PATH: '', [HARNESS_RULES_PACK_ENV]: 'garbage' };
		const resolved = loadDialogRules(NO_CLAUDE, env, TEST_NOW);
		expect(resolved.rules.map((r) => r.id)).toEqual(builtInIds);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toBe(`${HARNESS_RULES_PACK_ENV} is not base64 JSON`);
		expect(stderrText()).toContain(`(${HARNESS_RULES_PACK_ENV} is not base64 JSON)`);
	});

	it('a named file that cannot be read falls back with the read problem', () => {
		const file = path.join(tmp, 'missing.json');
		const resolved = loadDialogRules(
			NO_CLAUDE,
			{ PATH: '', [HARNESS_RULES_FILE_ENV]: file },
			TEST_NOW
		);
		expect(resolved.serial).toBeNull();
		expect(resolved.problem).toContain(`${HARNESS_RULES_FILE_ENV} names ${file}`);
		expect(stderr).toHaveBeenCalledTimes(1);
	});

	it('a claude-ranged rule matches the version read off the install path', () => {
		const versionsDir = path.join(tmp, 'claude', 'versions');
		fs.mkdirSync(versionsDir, { recursive: true });
		const bin = path.join(versionsDir, '2.1.330');
		fs.writeFileSync(bin, '', 'utf8');
		const pack = signedPack(key, {
			rules: [
				testRuleWire({ id: 'fits', claude: '>=2.1.326' }),
				testRuleWire({ id: 'too-old', claude: '<2.1.0' }),
			],
		});
		const env = { PATH: '', [HARNESS_RULES_PACK_ENV]: encodeHarnessRulesPackEnv(pack) };
		const resolved = loadDialogRules(bin, env, TEST_NOW);
		expect(resolved.applied).toEqual(['fits']);
		expect(resolved.skipped).toEqual([
			{ id: 'too-old', reason: 'not for this Claude Code or Maestro version' },
		]);
	});
});

describe('detectClaudeVersion', () => {
	it('reads the version off a path under versions/', () => {
		const dir = path.join(tmp, 'share', 'claude', 'versions');
		fs.mkdirSync(dir, { recursive: true });
		const bin = path.join(dir, '2.1.326');
		fs.writeFileSync(bin, '', 'utf8');
		expect(detectClaudeVersion(bin, { PATH: '' })).toBe('2.1.326');
	});

	it.skipIf(process.platform === 'win32')(
		'follows a `claude` on PATH through its symlink to versions/<v>',
		() => {
			const versionsDir = path.join(tmp, 'share', 'claude', 'versions');
			const binDir = path.join(tmp, 'bin');
			fs.mkdirSync(versionsDir, { recursive: true });
			fs.mkdirSync(binDir, { recursive: true });
			const real = path.join(versionsDir, '2.1.340-beta.2');
			fs.writeFileSync(real, '', 'utf8');
			fs.symlinkSync(real, path.join(binDir, 'claude'));
			expect(detectClaudeVersion('claude', { PATH: binDir })).toBe('2.1.340-beta.2');
		}
	);

	it.skipIf(process.platform === 'win32')(
		'asks the binary `--version` when its path names no version',
		() => {
			const bin = path.join(tmp, 'claude');
			fs.writeFileSync(bin, '#!/bin/sh\necho "2.1.401 (Claude Code)"\n', { mode: 0o755 });
			expect(detectClaudeVersion(bin, { PATH: '/usr/bin:/bin' })).toBe('2.1.401');
		}
	);

	it.skipIf(process.platform === 'win32')('null when `--version` prints no version', () => {
		const bin = path.join(tmp, 'claude');
		fs.writeFileSync(bin, '#!/bin/sh\necho "unknown"\n', { mode: 0o755 });
		expect(detectClaudeVersion(bin, { PATH: '/usr/bin:/bin' })).toBeNull();
	});

	it('null when the binary is on no PATH and cannot be run', () => {
		expect(detectClaudeVersion(NO_CLAUDE, { PATH: '' })).toBeNull();
		expect(detectClaudeVersion(path.join(tmp, 'missing', 'claude'), { PATH: '' })).toBeNull();
	});
});
