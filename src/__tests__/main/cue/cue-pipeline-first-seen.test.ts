/**
 * The record of when each Cue pipeline was first seen. Runs against a real
 * scratch data directory and real cue.yaml files, because the dates come from
 * the disk.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import {
	loadPipelineFirstSeen,
	recordPipelinesSeen,
} from '../../../main/cue/cue-pipeline-first-seen';
import type { CueSubscription } from '../../../shared/cue/contracts';

const NOW = Date.UTC(2026, 11, 30, 12);
const DAY = 86_400_000;
const noRuns = () => new Map<string, number>();

function sub(name: string, pipeline?: string): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'go',
		interval_minutes: 5,
		...(pipeline ? { pipeline_name: pipeline } : {}),
	};
}

describe('cue-pipeline-first-seen', () => {
	let dataDir = '';
	const roots: string[] = [];

	/** A project whose cue.yaml was last written at `ms`. */
	function project(ms: number, existing?: string): { id: string; projectRoot: string } {
		const projectRoot = existing ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cue-first-seen-root-'));
		if (!existing) roots.push(projectRoot);
		const file = path.join(projectRoot, '.maestro', 'cue.yaml');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'subscriptions: []\n');
		fs.utimesSync(file, ms / 1000, ms / 1000);
		return { id: 'agent-1', projectRoot };
	}

	const dates = () => Object.fromEntries(loadPipelineFirstSeen());

	beforeEach(() => {
		dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-first-seen-data-'));
		roots.push(dataDir);
		vi.stubEnv('MAESTRO_USER_DATA', dataDir);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('dates an unknown pipeline by the earliest proof that it existed', () => {
		recordPipelinesSeen(
			project(NOW - 2 * DAY),
			[sub('Ran-chain-1'), sub('other', 'Never ran')],
			() => new Map([['Ran', NOW - 9 * DAY]])
		);
		expect(dates()).toEqual({ Ran: NOW - 9 * DAY, 'Never ran': NOW - 2 * DAY });
	});

	it('keeps the first date when the config changes later, and dates only the addition', () => {
		const first = project(NOW);
		recordPipelinesSeen(first, [sub('Old')], noRuns);

		vi.setSystemTime(NOW + 3 * DAY);
		const lookUp = vi.fn(noRuns);
		recordPipelinesSeen(
			project(NOW + 3 * DAY, first.projectRoot),
			[sub('Old'), sub('New')],
			lookUp
		);

		expect(lookUp).toHaveBeenCalledExactlyOnceWith(
			new Map([['New', [{ subscription: 'New', sessionIds: ['agent-1'] }]]])
		);
		expect(dates()).toEqual({ Old: NOW, New: NOW + 3 * DAY });
	});

	// The graph editor and a hand edit rename without telling anyone.
	it('gives a renamed pipeline its old date, whoever renamed it', () => {
		const first = project(NOW);
		recordPipelinesSeen(first, [sub('a', 'Old'), sub('b', 'Old')], noRuns);

		vi.setSystemTime(NOW + DAY);
		recordPipelinesSeen(
			project(NOW + DAY, first.projectRoot),
			[sub('a', 'Renamed'), sub('b', 'Renamed'), sub('c', 'Renamed')],
			noRuns
		);
		expect(dates()).toEqual({ Renamed: NOW });
	});

	it('dates a pipeline split off one that is still there as new', () => {
		const first = project(NOW);
		recordPipelinesSeen(first, [sub('a', 'Old'), sub('b', 'Old')], noRuns);

		vi.setSystemTime(NOW + DAY);
		recordPipelinesSeen(
			project(NOW + DAY, first.projectRoot),
			[sub('a', 'Old'), sub('b', 'Split')],
			noRuns
		);
		expect(dates()).toEqual({ Old: NOW, Split: NOW + DAY });
	});

	it('keeps the old name until the last file that uses it is renamed', () => {
		const one = project(NOW);
		const two = project(NOW);
		recordPipelinesSeen(one, [sub('a', 'Old')], noRuns);
		recordPipelinesSeen(two, [sub('b', 'Old')], noRuns);

		recordPipelinesSeen(one, [sub('a', 'New')], noRuns);
		expect(dates()).toEqual({ Old: NOW, New: NOW });

		recordPipelinesSeen(two, [sub('b', 'New')], noRuns);
		expect(dates()).toEqual({ New: NOW });
	});

	it('uses the oldest file of a pipeline that spans several, in any load order', () => {
		const recent = project(NOW - DAY);
		const old = project(NOW - 10 * DAY);
		recordPipelinesSeen(recent, [sub('a', 'Shared')], noRuns);
		recordPipelinesSeen(old, [sub('b', 'Shared')], noRuns);
		expect(dates()).toEqual({ Shared: NOW - 10 * DAY });
	});

	it('reads the run history of every file a pipeline spans, in any load order', () => {
		recordPipelinesSeen(project(NOW), [sub('a', 'Shared')], noRuns);
		recordPipelinesSeen(
			project(NOW),
			[sub('b', 'Shared')],
			() => new Map([['Shared', NOW - 30 * DAY]])
		);
		expect(dates()).toEqual({ Shared: NOW - 30 * DAY });
	});

	it('keeps the earlier date when a rename reuses the name of a deleted pipeline', () => {
		const old = project(NOW - 10 * DAY);
		const other = project(NOW);
		recordPipelinesSeen(old, [sub('a', 'Old')], noRuns);
		recordPipelinesSeen(other, [sub('b', 'Target')], noRuns);
		recordPipelinesSeen(other, [], noRuns);

		recordPipelinesSeen(project(NOW, old.projectRoot), [sub('a', 'Target')], noRuns);
		expect(dates()).toEqual({ Target: NOW - 10 * DAY });
	});

	// It runs inside the engine's trigger wiring: a throw would stop automation.
	it('does not throw when the run history cannot be read, and retries on the next load', () => {
		const source = project(NOW);
		recordPipelinesSeen(source, [sub('Digest')], () => {
			throw new Error('database disk image is malformed');
		});
		expect(dates()).toEqual({});

		recordPipelinesSeen(source, [sub('Digest')], noRuns);
		expect(dates()).toEqual({ Digest: NOW });
	});

	it('leaves the record alone when it exists but cannot be read', () => {
		const recordFile = path.join(dataDir, 'cue-pipeline-first-seen.json');
		// A directory in its place fails the read with EISDIR, on every platform.
		fs.mkdirSync(recordFile);
		recordPipelinesSeen(project(NOW), [sub('Digest')], noRuns);
		expect(fs.statSync(recordFile).isDirectory()).toBe(true);
		expect(fs.readdirSync(dataDir)).toEqual(['cue-pipeline-first-seen.json']);
	});
});
