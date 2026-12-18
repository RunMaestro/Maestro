/**
 * @file release-winget.test.ts
 * @description Guards the WinGet job in release.yml: it runs after the release
 * is published, only for stable vX.Y.Z tags, with its token held in a
 * tag-only environment and the third-party action pinned to a commit.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const root = path.resolve(__dirname, '../../..');

interface Step {
	uses?: string;
	with?: Record<string, string>;
}
interface Job {
	needs?: string | string[];
	if?: string;
	environment?: string;
	steps: Step[];
}
const jobs = (
	yaml.load(readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8')) as {
		jobs: Record<string, Job>;
	}
).jobs;
const winget = jobs.winget;
const submit = winget.steps[0];

describe('release workflow: WinGet', () => {
	it('runs after the release job publishes, not from a release event', () => {
		expect(winget.needs).toBe('release');
		expect(winget.if).toContain("needs.release.result == 'success'");
	});

	it('stays off until WINGET_ENABLED is set after the first manual submission', () => {
		expect(winget.if).toContain("vars.WINGET_ENABLED == 'true'");
	});

	it('only submits stable vX.Y.Z tags', () => {
		expect(winget.if).toContain("startsWith(github.ref_name, 'v')");
		expect(winget.if).toContain("!contains(github.ref_name, '-')");
	});

	it('reads its token from the tag-only environment', () => {
		expect(winget.environment).toBe('winget-publish');
		expect(submit.with?.token).toBe('${{ secrets.WINGET_TOKEN }}');
	});

	it('pins the third-party action to a full commit SHA', () => {
		expect(submit.uses).toMatch(/^vedantmgoyal9\/winget-releaser@[0-9a-f]{40}$/);
	});

	it('submits only the NSIS setup installer, never the portable exe', () => {
		const pattern = new RegExp(submit.with?.['installers-regex'] ?? '');
		expect(pattern.test('Maestro-Setup-1.0.5-x64.exe')).toBe(true);
		expect(pattern.test('Maestro-Portable-1.0.5-x64.exe')).toBe(false);
		expect(submit.with?.identifier).toBe('RunMaestro.Maestro');
	});
});
