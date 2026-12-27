/**
 * @vitest-environment node
 *
 * Real-SQL tests for the stream-timed token speed table (stats schema v16):
 * every timed call folds into its provider's model-hour, and reads hand back
 * the same bucket shape the transcript path builds.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { canLoadNodeSqlite, openNodeSqliteDb } from '../../helpers/nodeSqlite';

import { runMigrations } from '../../../main/stats/migrations';
import { CREATE_META_TABLE_SQL } from '../../../main/stats/schema';
import {
	recordTokenSpeedSample,
	getTokenSpeedSources,
	getTokenHourPeaks,
	raiseTokenHourPeaks,
	rememberThroughputRecord,
	clearTokenSpeedCache,
} from '../../../main/stats/token-speed';
import { localHourStart, summarizeTokenSpeed } from '../../../shared/tokenSpeed';
import { emptyThroughputRecord, measureThroughput } from '../../../shared/throughputLevels';

const HOUR = new Date(2026, 10, 15, 14, 0, 0).getTime();

describe.skipIf(!canLoadNodeSqlite())('token_speed_hourly', () => {
	let db: Database.Database;

	beforeEach(() => {
		clearTokenSpeedCache();
		db = openNodeSqliteDb<Database.Database>();
		runMigrations(db);
	});

	it('raises the busiest token hours and never lowers them', () => {
		db.prepare(CREATE_META_TABLE_SQL).run();
		expect(getTokenHourPeaks(db)).toEqual({
			maxOutputTokensPerHour: 0,
			maxTokensPerHour: 0,
			observedAt: 0,
		});

		raiseTokenHourPeaks(db, { maxOutputTokensPerHour: 50, maxTokensPerHour: 900 }, HOUR);
		raiseTokenHourPeaks(db, { maxOutputTokensPerHour: 70, maxTokensPerHour: 100 }, HOUR + 1);

		expect(getTokenHourPeaks(db)).toEqual({
			maxOutputTokensPerHour: 70,
			maxTokensPerHour: 900,
			observedAt: HOUR + 1,
		});
	});

	it('folds calls into one bucket per provider, model and local hour', () => {
		recordTokenSpeedSample(db, 'pi', {
			endMs: HOUR + 60_000,
			durationMs: 4_000,
			model: 'gpt-5.5',
			inputTokens: 1000,
			outputTokens: 200,
		});
		recordTokenSpeedSample(db, 'pi', {
			endMs: HOUR + 30 * 60_000,
			durationMs: 6_000,
			model: 'gpt-5.5',
			inputTokens: 3000,
			outputTokens: 400,
		});
		recordTokenSpeedSample(db, 'opencode', {
			endMs: HOUR + 90 * 60_000,
			durationMs: 2_000,
			model: '',
			inputTokens: 10,
			outputTokens: 20,
		});

		expect(getTokenSpeedSources(db)).toEqual([
			{
				agentType: 'opencode',
				buckets: [
					{
						startMs: localHourStart(HOUR + 90 * 60_000),
						model: '',
						calls: 1,
						inputTokens: 10,
						outputTokens: 20,
						durationMs: 2_000,
					},
				],
			},
			{
				agentType: 'pi',
				buckets: [
					{
						startMs: HOUR,
						model: 'gpt-5.5',
						calls: 2,
						inputTokens: 4000,
						outputTokens: 600,
						durationMs: 10_000,
					},
				],
			},
		]);
	});

	it('reads only the hours a window starting mid-hour can include', () => {
		const sample = { durationMs: 2_000, model: 'm', inputTokens: 1, outputTokens: 1 };
		recordTokenSpeedSample(db, 'pi', { ...sample, endMs: HOUR - 2 * 3_600_000 });
		recordTokenSpeedSample(db, 'pi', { ...sample, endMs: HOUR + 10 * 60_000 });
		const [pi] = getTokenSpeedSources(db, HOUR + 30 * 60_000);
		expect(pi.buckets.map((b) => b.startMs)).toEqual([HOUR]);
	});

	it('feeds the same summary the transcript buckets do', () => {
		recordTokenSpeedSample(db, 'copilot-cli', {
			endMs: HOUR + 60_000,
			durationMs: 10_000,
			model: '',
			inputTokens: 0,
			outputTokens: 500,
		});
		const summary = summarizeTokenSpeed(getTokenSpeedSources(db), {
			agentLabel: (id) => id,
			modelKey: (m) => m || 'unknown',
			modelLabel: (k) => k,
			nowMs: HOUR + 3_600_000,
			measurableAgents: ['copilot-cli'],
		});
		expect(summary.measuredAgents).toEqual(['copilot-cli']);
		expect(summary.measurableAgents).toEqual(['copilot-cli']);
		expect(summary.overall.avgOutputTps).toBe(50);
	});
});

describe.skipIf(!canLoadNodeSqlite())('rememberThroughputRecord', () => {
	let db: Database.Database;

	beforeEach(() => {
		clearTokenSpeedCache();
		db = openNodeSqliteDb<Database.Database>();
		// StatsDB.initialize() creates this table before it runs migrations.
		db.prepare(CREATE_META_TABLE_SQL).run();
		runMigrations(db);
	});

	it('keeps a record after the transcripts behind it are gone, and raises it when beaten', () => {
		const first = measureThroughput(new Map([[HOUR, 2_304_000]]));
		expect(rememberThroughputRecord(db, first)).toEqual(first);
		expect(rememberThroughputRecord(db, emptyThroughputRecord())).toEqual(first);

		const weaker = measureThroughput(new Map([[HOUR + 3_600_000, 1_000]]));
		expect(rememberThroughputRecord(db, weaker)).toEqual(first);

		const better = measureThroughput(new Map([[HOUR + 3_600_000, 7_200_000]]));
		expect(rememberThroughputRecord(db, better)).toEqual(better);
		expect(rememberThroughputRecord(db, emptyThroughputRecord())).toEqual(better);
	});
});
