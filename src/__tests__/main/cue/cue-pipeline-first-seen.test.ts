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

const NOW = Date.UTC(2026, 11, 30, 12);
const DAY = 86_400_000;
const noRuns = () => new Map<string, number>();

describe('cue-pipeline-first-seen', () => {
	let dataDir = '';
	let projectRoot = '';

	function writtenAt(ms: number): void {
		const file = path.join(projectRoot, '.maestro', 'cue.yaml');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, 'subscriptions: []\n');
		fs.utimesSync(file, ms / 1000, ms / 1000);
	}

	beforeEach(() => {
		dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-first-seen-data-'));
		projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-first-seen-root-'));
		vi.stubEnv('MAESTRO_USER_DATA', dataDir);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		for (const dir of [dataDir, projectRoot]) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('dates an unknown pipeline by the earliest proof that it existed', () => {
		writtenAt(NOW - 2 * DAY);
		recordPipelinesSeen(
			projectRoot,
			[{ name: 'Ran-chain-1' }, { name: 'sub', pipeline_name: 'Never ran' }],
			() => new Map([['Ran', NOW - 9 * DAY]])
		);
		expect(loadPipelineFirstSeen()).toEqual(
			new Map([
				['Ran', NOW - 9 * DAY],
				['Never ran', NOW - 2 * DAY],
			])
		);
	});

	it('keeps the first date when the config changes later, and dates only the addition', () => {
		writtenAt(NOW);
		recordPipelinesSeen(projectRoot, [{ name: 'Old' }], noRuns);

		vi.setSystemTime(NOW + 3 * DAY);
		writtenAt(NOW + 3 * DAY);
		const lookUp = vi.fn(noRuns);
		recordPipelinesSeen(projectRoot, [{ name: 'Old' }, { name: 'New' }], lookUp);

		expect(lookUp).toHaveBeenCalledExactlyOnceWith(['New']);
		expect(loadPipelineFirstSeen()).toEqual(
			new Map([
				['Old', NOW],
				['New', NOW + 3 * DAY],
			])
		);
	});

	// It runs inside the engine's trigger wiring: a throw would stop automation.
	it('does not throw when the run history cannot be read, and retries on the next load', () => {
		writtenAt(NOW);
		recordPipelinesSeen(projectRoot, [{ name: 'Digest' }], () => {
			throw new Error('database disk image is malformed');
		});
		expect(loadPipelineFirstSeen().size).toBe(0);

		recordPipelinesSeen(projectRoot, [{ name: 'Digest' }], noRuns);
		expect(loadPipelineFirstSeen().get('Digest')).toBe(NOW);
	});
});
