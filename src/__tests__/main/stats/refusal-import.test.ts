/**
 * Tests for importing past refusals: which turns are taken, whose they are, and that
 * a cancelled, repeated or refused import leaves the record right. The transcripts
 * and the parse tasks are real; the workers fall back to this thread.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { RefusalEvent } from '../../../shared/stats-types';

const { listTranscripts, historyFiles, cueRun, importEvents, announce, since } = vi.hoisted(() => ({
	listTranscripts: vi.fn(),
	historyFiles: new Map<string, string>(),
	cueRun: vi.fn(),
	importEvents: vi.fn(),
	announce: vi.fn(),
	since: { value: 0, ready: true },
}));
vi.mock('../../../main/stats/lifetime-usage/lifetime-usage-service', () => ({
	listClaudeTranscripts: listTranscripts,
}));
vi.mock('../../../main/history-manager', () => ({
	getHistoryManager: () => ({
		listSessionsWithHistory: async () => [...historyFiles.keys()],
		getHistoryFilePath: async (id: string) => historyFiles.get(id) ?? null,
	}),
}));
vi.mock('../../../main/cue/cue-db', () => ({ findCueRunOfTurn: cueRun }));
vi.mock('../../../main/stats/record-refusal', () => ({ announceRefusals: announce }));
vi.mock('../../../main/stats/singleton', () => ({
	getStatsDB: () => ({
		isReady: () => since.ready,
		getRefusalsSince: () => since.value,
		importRefusalEvents: importEvents,
	}),
}));
vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

import {
	cancelRefusalImport,
	getRefusalImport,
	startRefusalImport,
} from '../../../main/stats/refusal-import';

const DAY_MS = 86_400_000;
const NOW = Date.now();
const settings = (on = true) => ({
	get: (key: string) => (key === 'encoreFeatures' ? { usageStats: true } : on),
});

describe('refusal import', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-refusal-import-'));
		vi.clearAllMocks();
		historyFiles.clear();
		cueRun.mockReturnValue(null);
		importEvents.mockImplementation((events: RefusalEvent[]) => events.length);
		since.value = NOW;
		since.ready = true;
	});
	afterEach(() => fs.rm(dir, { recursive: true, force: true }));

	/** A transcript with one refused turn per `[message id, days ago]`. */
	async function transcript(session: string, turns: Array<[string, number]>, mtimeMs = NOW) {
		const filePath = path.join(dir, `${session}.jsonl`);
		const rows = turns.flatMap(([id, daysAgo]) => [
			{
				type: 'user',
				uuid: `u-${id}`,
				timestamp: new Date(NOW - daysAgo * DAY_MS).toISOString(),
				message: { content: 'hi' },
			},
			{ type: 'assistant', message: { id, model: 'opus', stop_reason: 'refusal' } },
		]);
		await fs.writeFile(filePath, rows.map((row) => JSON.stringify(row)).join('\n'));
		return { filePath, sessionKey: session, mtimeMs, sizeBytes: 1 };
	}

	async function history(agentId: string, entries: object[]) {
		const filePath = path.join(dir, `history-${agentId}.jsonl`);
		await fs.writeFile(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n'));
		historyFiles.set(agentId, filePath);
	}

	const ended = () =>
		vi.waitFor(() => expect(getRefusalImport().status).not.toBe('running'), { interval: 5 });
	const written = () => importEvents.mock.calls[0][0] as RefusalEvent[];

	it('takes each message once, from the range and before the record began', async () => {
		since.value = NOW - 2 * DAY_MS;
		listTranscripts.mockResolvedValue([
			await transcript('s1', [
				['recorded-live', 1],
				['m1', 3],
				['too-old', 9],
			]),
			// A resumed session starts with the rows of the one it came from.
			await transcript('s2', [
				['m1', 3],
				['m2', 4],
			]),
			await transcript('s3', [['untouched-file', 3]], NOW - 20 * DAY_MS),
		]);

		startRefusalImport(7, settings());
		await ended();

		expect(written().map((row) => row.messageId)).toEqual(['m1', 'm2']);
		expect(getRefusalImport()).toMatchObject({
			status: 'done',
			totalFiles: 2,
			doneFiles: 2,
			found: 2,
			imported: 2,
		});
		expect(announce).toHaveBeenCalledTimes(1);
	});

	it('counts one turn once when a resumed copy lacks the refused message', async () => {
		const whole = await transcript('s1', [['m1', 1]]);
		const copy = await transcript('s2', [['m1', 1]]);
		const [prompt] = (await fs.readFile(copy.filePath, 'utf8')).split('\n');
		const notice = {
			type: 'system',
			subtype: 'model_refusal_no_fallback',
			refusedUserMessageUuid: 'u-m1',
		};
		await fs.writeFile(copy.filePath, `${prompt}\n${JSON.stringify(notice)}`);

		const ids: string[] = [];
		for (const files of [
			[whole, copy],
			[copy, whole],
		]) {
			listTranscripts.mockResolvedValue(files);
			startRefusalImport(7, settings());
			await ended();
			ids.push(...importEvents.mock.lastCall![0].map((row: RefusalEvent) => row.id));
		}
		expect(ids).toEqual(['import-u-m1', 'import-u-m1']);
	});

	it('names the agent and surface from History, then the Cue run log, else neither', async () => {
		listTranscripts.mockResolvedValue([
			await transcript('chat', [['m1', 1]]),
			await transcript('cue', [['m2', 1]]),
			await transcript('outside', [['m3', 1]]),
		]);
		await history('agent-1', [
			{ type: 'AUTO', agentSessionId: 'other', summary: '"agentSessionId":"outside"' },
			{ type: 'USER', agentSessionId: 'chat' },
		]);
		cueRun.mockImplementation((id: string) =>
			id === 'cue' ? { runId: 'run-1', agentId: 'agent-2' } : null
		);

		startRefusalImport(7, settings());
		await ended();

		const byId = new Map(written().map((row) => [row.messageId, row]));
		expect(byId.get('m1')).toMatchObject({ sessionId: 'agent-1', surface: 'chat' });
		expect(byId.get('m2')).toMatchObject({ sessionId: 'agent-2', surface: 'cue', runId: 'run-1' });
		expect(byId.get('m3')).toMatchObject({ sessionId: '', surface: 'unknown' });
	});

	it('writes nothing when cancelled, and refuses a second import while one runs', async () => {
		listTranscripts.mockResolvedValue([await transcript('s1', [['m1', 1]])]);
		startRefusalImport(7, settings());
		expect(() => startRefusalImport(7, settings())).toThrow('already running');
		cancelRefusalImport();
		await ended();
		expect(getRefusalImport()).toMatchObject({ status: 'cancelled', imported: 0 });
		expect(importEvents).not.toHaveBeenCalled();
	});

	it('counts a file it cannot read and imports the rest', async () => {
		const gone = { ...(await transcript('s1', [])), filePath: path.join(dir, 'gone.jsonl') };
		listTranscripts.mockResolvedValue([gone, await transcript('s2', [['m2', 1]])]);
		startRefusalImport(7, settings());
		await ended();
		expect(getRefusalImport()).toMatchObject({ status: 'done', unreadableFiles: 1, imported: 1 });
	});

	it('says why it failed, and can start again', async () => {
		listTranscripts.mockRejectedValueOnce(new Error('disk gone')).mockResolvedValue([]);
		startRefusalImport(7, settings());
		await ended();
		expect(getRefusalImport()).toMatchObject({ status: 'failed', error: 'disk gone' });
		startRefusalImport(7, settings());
		await ended();
		expect(getRefusalImport()).toMatchObject({ status: 'done' });
	});

	it('does not start with bad days, with statistics off, or with no database', () => {
		for (const days of [0, 1.5, 'x', undefined]) {
			expect(() => startRefusalImport(days, settings())).toThrow('whole number');
		}
		expect(() => startRefusalImport(7, settings(false))).toThrow('statistics are off');
		since.ready = false;
		expect(() => startRefusalImport(7, settings())).toThrow('not open');
		expect(listTranscripts).not.toHaveBeenCalled();
	});
});
