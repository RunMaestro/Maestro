/**
 * @file release-versions.test.ts
 * @description Guards the version rules `release.mjs` applies: the channel
 * parity, the next version after a release, and the line jump a draft asks for
 * by naming a new A.B version in its tag or title.
 */

import { describe, expect, it } from 'vitest';
import {
	channelMismatch,
	findLineJumps,
	jumpProblem,
	nextVersion,
	rcBehindMainProblem,
	versionInTitle,
} from '../../../scripts/lib/release-versions.mjs';

let nextId = 1;
const draft = (tag_name: string, name = `${tag_name} | Title`, body = 'notes') => ({
	id: nextId++,
	tag_name,
	name,
	body,
});

describe('release versions: channel parity', () => {
	it('keeps main on an even minor and rc on an odd minor with -RC', () => {
		expect(channelMismatch('main', '1.2.0')).toBeNull();
		expect(channelMismatch('rc', '1.3.0-RC')).toBeNull();
		expect(channelMismatch('main', '1.1.0')).toMatch(/EVEN minor/);
		expect(channelMismatch('rc', '1.2.0-RC')).toMatch(/ODD minor/);
		expect(channelMismatch('main', '1.2.0-RC')).toMatch(/never carry an -RC/);
	});

	it('skips the parity rule before 1.0', () => {
		expect(channelMismatch('main', '0.17.9')).toBeNull();
		expect(channelMismatch('rc', '0.18.3-RC')).toBeNull();
	});
});

describe('release versions: next version after a release', () => {
	it('moves the patch on both channels while rc stays above main', () => {
		expect(nextVersion('main', '1.0.6', null)).toBe('1.0.7');
		expect(nextVersion('rc', '1.1.5-RC', '1.0.6')).toBe('1.1.6-RC');
	});

	it('moves rc to the line above main once main has caught up', () => {
		expect(nextVersion('rc', '1.1.5-RC', '1.2.0')).toBe('1.3.0-RC');
		expect(nextVersion('rc', '1.1.5-RC', '2.0.0')).toBe('2.1.0-RC');
	});
});

describe('release versions: rc above main', () => {
	it('flags rc on or below main', () => {
		expect(rcBehindMainProblem('1.1.5-RC', '1.0.6')).toBeNull();
		expect(rcBehindMainProblem('1.1.5-RC', '1.2.0')).toMatch(/1\.3\.0-RC/);
		expect(rcBehindMainProblem('1.3.0-RC', '1.2.0')).toBeNull();
	});
});

describe('release versions: line jumps', () => {
	it('reads the version a draft title leads with', () => {
		expect(versionInTitle('v1.2.0 | Margin Notes')).toBe('1.2.0');
		expect(versionInTitle('v1.3.0-rc | Traveling Light')).toBe('1.3.0-RC');
		expect(versionInTitle('Margin Notes')).toBeNull();
	});

	it('only accepts a newer line, at patch 0, on the right channel', () => {
		expect(jumpProblem('main', '1.0.6', '1.2.0', null)).toBeNull();
		expect(jumpProblem('main', '1.0.6', '2.0.0', null)).toBeNull();
		expect(jumpProblem('main', '1.0.6', '1.2.1', null)).toMatch(/patch 0/);
		expect(jumpProblem('main', '1.0.6', '1.1.0', null)).toMatch(/EVEN minor/);
		expect(jumpProblem('main', '1.2.0', '1.0.0', null)).toMatch(/does not start a line above/);
		expect(jumpProblem('rc', '1.1.5-RC', '1.3.0-RC', '1.2.0')).toBeNull();
		expect(jumpProblem('rc', '1.1.5-RC', '1.3.0-RC', '1.4.0')).toMatch(/1\.5\.0-RC/);
	});

	it('finds a jump in a draft tag', () => {
		const asking = draft('v1.2.0');
		const { candidates, rejected } = findLineJumps('main', '1.0.6', [asking], null);
		expect(rejected).toEqual([]);
		expect(candidates).toEqual([{ to: '1.2.0', via: 'tag', draft: asking }]);
	});

	it('finds a jump in the title of the current draft', () => {
		const asking = draft('v1.0.6', 'v1.2.0 | Margin Notes');
		const { candidates } = findLineJumps('main', '1.0.6', [asking], null);
		expect(candidates).toEqual([{ to: '1.2.0', via: 'title', draft: asking }]);
	});

	it('ignores drafts on the current line, older lines, and the other channel', () => {
		const drafts = [draft('v1.0.6'), draft('v1.0.7'), draft('v1.0.4'), draft('v1.3.0-RC')];
		expect(findLineJumps('main', '1.0.6', drafts, null)).toEqual({
			candidates: [],
			rejected: [],
		});
	});

	it('reports a jump that breaks a rule instead of ignoring it', () => {
		const wrongParity = draft('v1.0.6', 'v1.1.0 | Oops');
		const { candidates, rejected } = findLineJumps('main', '1.0.6', [wrongParity], null);
		expect(candidates).toEqual([]);
		expect(rejected).toHaveLength(1);
		expect(rejected[0].problem).toMatch(/EVEN minor/);
	});

	it('makes rc follow main up when nothing asks and rc has fallen behind', () => {
		const current = draft('v1.1.5-RC');
		const { candidates } = findLineJumps('rc', '1.1.5-RC', [current], '1.2.0');
		expect(candidates).toEqual([{ to: '1.3.0-RC', via: 'follow', draft: current }]);
	});

	it('asks nothing of rc while it is above main', () => {
		expect(findLineJumps('rc', '1.1.5-RC', [draft('v1.1.5-RC')], '1.0.6')).toEqual({
			candidates: [],
			rejected: [],
		});
	});
});
