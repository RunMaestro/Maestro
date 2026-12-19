/**
 * Tests for hermes-home.ts - which Hermes home (and so which memory store) an
 * agent's Hermes process uses. Each case is one rule of Hermes v1.0.0's own
 * resolution (`hermes_constants.py`, `_apply_profile_override` in
 * `hermes_cli/main.py`).
 */

import { describe, it, expect } from 'vitest';
import * as path from 'path';
import {
	resolveHermesHome,
	scanHermesProfileFlag,
	type HermesHomeInput,
} from '../../../../shared/maestro-lib/providers/hermes-home';

const HOME = '/Users/me';

function input(overrides: Partial<HermesHomeInput> = {}): HermesHomeInput {
	return {
		homeDir: HOME,
		platform: 'darwin',
		readActiveProfile: () => undefined,
		...overrides,
	};
}

describe('resolveHermesHome', () => {
	it('uses ~/.hermes when nothing is set', () => {
		expect(resolveHermesHome(input())).toBe(path.posix.join(HOME, '.hermes'));
	});

	it('appends HERMES_DATA_DIR_SUFFIX to the default folder name', () => {
		expect(resolveHermesHome(input({ dataDirSuffix: '-dev' }))).toBe(
			path.posix.join(HOME, '.hermes-dev')
		);
	});

	it('uses %LOCALAPPDATA%\\hermes on Windows', () => {
		expect(
			resolveHermesHome(
				input({ platform: 'win32', homeDir: 'C:\\Users\\me', localAppData: 'D:\\AppData' })
			)
		).toBe('D:\\AppData\\hermes');
	});

	it('falls back to <home>\\AppData\\Local on Windows when LOCALAPPDATA is unset', () => {
		expect(resolveHermesHome(input({ platform: 'win32', homeDir: 'C:\\Users\\me' }))).toBe(
			'C:\\Users\\me\\AppData\\Local\\hermes'
		);
	});

	it('uses HERMES_HOME when it is set', () => {
		expect(resolveHermesHome(input({ hermesHome: '/srv/hermes' }))).toBe('/srv/hermes');
	});

	it('expands a leading ~ in HERMES_HOME', () => {
		expect(resolveHermesHome(input({ hermesHome: '~/hermes-work' }))).toBe(
			path.posix.join(HOME, 'hermes-work')
		);
	});

	it('refuses a relative HERMES_HOME, which depends on the directory Hermes starts in', () => {
		expect(() => resolveHermesHome(input({ hermesHome: 'hermes-data' }))).toThrow(
			'HERMES_HOME must be an absolute path'
		);
	});

	it('follows the sticky active_profile under the default root', () => {
		const seen: string[] = [];
		const home = resolveHermesHome(
			input({
				readActiveProfile: (root) => {
					seen.push(root);
					return 'work\n';
				},
			})
		);
		expect(seen).toEqual([path.posix.join(HOME, '.hermes')]);
		expect(home).toBe(path.posix.join(HOME, '.hermes', 'profiles', 'work'));
	});

	it('treats an active_profile of "default" as the root', () => {
		expect(resolveHermesHome(input({ readActiveProfile: () => 'default' }))).toBe(
			path.posix.join(HOME, '.hermes')
		);
	});

	it('keeps HERMES_HOME when active_profile says "default"', () => {
		expect(
			resolveHermesHome(
				input({
					hermesHome: path.posix.join(HOME, '.hermes', 'custom'),
					readActiveProfile: () => 'default',
				})
			)
		).toBe(path.posix.join(HOME, '.hermes', 'custom'));
	});

	it('reads active_profile in a custom HERMES_HOME root', () => {
		const seen: string[] = [];
		const home = resolveHermesHome(
			input({
				hermesHome: '/srv/hermes',
				readActiveProfile: (root) => {
					seen.push(root);
					return 'ops';
				},
			})
		);
		expect(seen).toEqual(['/srv/hermes']);
		expect(home).toBe('/srv/hermes/profiles/ops');
	});

	it('keeps a HERMES_HOME that already points at a profile folder, ignoring active_profile', () => {
		expect(
			resolveHermesHome(
				input({
					hermesHome: path.posix.join(HOME, '.hermes', 'profiles', 'work'),
					readActiveProfile: () => 'other',
				})
			)
		).toBe(path.posix.join(HOME, '.hermes', 'profiles', 'work'));
	});

	it('lets -p in the launch arguments win over active_profile', () => {
		expect(
			resolveHermesHome(input({ args: ['-p', 'Coder'], readActiveProfile: () => 'work' }))
		).toBe(path.posix.join(HOME, '.hermes', 'profiles', 'coder'));
	});

	it('resolves -p against the root of a HERMES_HOME profile folder', () => {
		expect(
			resolveHermesHome(
				input({
					hermesHome: path.posix.join(HOME, '.hermes', 'profiles', 'work'),
					args: ['--profile', 'other'],
				})
			)
		).toBe(path.posix.join(HOME, '.hermes', 'profiles', 'other'));
	});

	it('resolves -p against the root a custom profile folder sits in', () => {
		expect(
			resolveHermesHome(input({ hermesHome: '/srv/hermes/profiles/a', args: ['--profile=b'] }))
		).toBe('/srv/hermes/profiles/b');
	});

	it('treats -p default as the root', () => {
		expect(
			resolveHermesHome(input({ args: ['-p', 'default'], readActiveProfile: () => 'w' }))
		).toBe(path.posix.join(HOME, '.hermes'));
	});
});

describe('scanHermesProfileFlag', () => {
	it('reads -p, --profile and --profile=, folding case', () => {
		expect(scanHermesProfileFlag(['-p', 'Work'])).toBe('work');
		expect(scanHermesProfileFlag(['--yolo', '--profile', 'ops'])).toBe('ops');
		expect(scanHermesProfileFlag(['--profile=Lab'])).toBe('lab');
	});

	it('stops at --', () => {
		expect(scanHermesProfileFlag(['--', '-p', 'work'])).toBeUndefined();
	});

	it('ignores a value that cannot be a profile name', () => {
		expect(scanHermesProfileFlag(['-p', '--verbose'])).toBeUndefined();
		expect(scanHermesProfileFlag(['-p', '../escape'])).toBeUndefined();
	});

	it('returns undefined with no flag', () => {
		expect(scanHermesProfileFlag(['--model', 'x'])).toBeUndefined();
		expect(scanHermesProfileFlag([])).toBeUndefined();
	});
});
