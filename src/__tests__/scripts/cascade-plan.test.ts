/**
 * @file cascade-plan.test.ts
 * @description Guards what `cascade.mjs` sends to each branch and when it stops.
 */

import { describe, expect, it } from 'vitest';
import {
	STAGES,
	commitProblem,
	planStage,
	pushPids,
	syncProblem,
} from '../../../scripts/lib/cascade-plan.mjs';

const [main, rc, acappella] = STAGES;
const settled = { hasChanges: false, trackedDirty: false, ahead: 0, hasSource: true };
const dirty = { ...settled, hasChanges: true, trackedDirty: true };

describe('planStage', () => {
	it('sends nothing to a settled main or rc', () => {
		expect(planStage(main, settled)).toEqual([]);
		expect(planStage(rc, settled)).toEqual([]);
	});

	it('commits before it syncs, and builds last', () => {
		expect(planStage(acappella, { ...dirty, hasSource: false })).toEqual([
			'/commit',
			'/maestro-sync-with-rc',
			'/maestro-build',
		]);
	});

	it('sends /commit for commits that were never pushed', () => {
		expect(planStage(main, { ...settled, ahead: 2 })).toEqual(['/commit']);
	});

	it('syncs rc from main only when main moved', () => {
		expect(planStage(rc, { ...settled, hasSource: false })).toEqual(['/maestro-sync-with-main']);
	});
});

describe('pushPids', () => {
	it('finds git push processes, by bare name or full path', () => {
		const listing = [
			'  101 /usr/bin/git push origin main',
			'  102 git push',
			'  103 git -C /x push --force-with-lease',
		].join('\n');
		expect(pushPids(listing)).toEqual(['101', '102', '103']);
	});

	it('ignores other git commands and unrelated processes', () => {
		const listing = [
			'  201 git status --porcelain',
			'  202 git rev-parse origin/main',
			'  203 node scripts/cascade.mjs',
			'  204 /usr/bin/pushd-helper',
		].join('\n');
		expect(pushPids(listing)).toEqual([]);
	});

	it('returns nothing for an empty listing', () => {
		expect(pushPids('')).toEqual([]);
	});
});

describe('stage gates', () => {
	it('stops on uncommitted or unpushed work', () => {
		expect(commitProblem(main, dirty)).toContain('uncommitted');
		expect(commitProblem(main, { ...settled, ahead: 1 })).toContain('unpushed');
	});

	it('lets a stray untracked file through', () => {
		expect(commitProblem(main, { ...settled, hasChanges: true })).toBeNull();
	});

	it('stops when the back-merge did not land', () => {
		expect(syncProblem(rc, { ...settled, hasSource: false })).toContain('origin/main');
		expect(syncProblem(rc, settled)).toBeNull();
	});
});
