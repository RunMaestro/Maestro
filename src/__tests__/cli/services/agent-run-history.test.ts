/**
 * The run history on the real fs, driven through the store: whatever retention
 * pushes out of the bounded files must still be readable.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	appendAgentRunEvent,
	getAgentRun,
	importAgentRuns,
	listAgentRuns,
	readAgentRunEventHistory,
	readAgentRunEvents,
	readAgentRuns,
	writeAgentRuns,
	type AgentRun,
	type AgentRunEvent,
} from '../../../cli/services/agent-run-store';
import { appendRunsToHistory, findRunInHistory } from '../../../cli/services/agent-run-history';

const DECEMBER = Date.UTC(2026, 11, 10);
const JANUARY = Date.UTC(2027, 0, 10);

let tmpDir: string;
let historyDir: string;
let archivePath: string;
let previousUserData: string | undefined;

beforeEach(() => {
	previousUserData = process.env.MAESTRO_USER_DATA;
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-history-'));
	process.env.MAESTRO_USER_DATA = tmpDir;
	historyDir = path.join(tmpDir, 'maestro-agent-run-history');
	archivePath = path.join(tmpDir, 'maestro-agent-runs.1.json');
});

afterEach(() => {
	if (previousUserData === undefined) delete process.env.MAESTRO_USER_DATA;
	else process.env.MAESTRO_USER_DATA = previousUserData;
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

const run = (id: string, updatedAt: number, overrides: Partial<AgentRun> = {}): AgentRun => ({
	id,
	createdAt: updatedAt,
	updatedAt,
	provider: 'claude-code',
	status: 'completed',
	artifacts: [],
	touchedFiles: [],
	checks: [],
	reviews: [],
	...overrides,
});

const runs = (count: number, prefix: string, startAt: number): AgentRun[] =>
	Array.from({ length: count }, (_, index) => run(`${prefix}-${index}`, startAt + index));

const event = (id: string, runId: string, timestamp: number): AgentRunEvent => ({
	id,
	runId,
	timestamp,
	type: 'status',
});

const historyFile = (name: string): string => path.join(historyDir, name);
const idsOf = (entries: AgentRun[]): string[] => entries.map((entry) => entry.id);

describe('runs past both caps', () => {
	it('keeps every run readable, by id and in the list', () => {
		const all = [...runs(4500, 'dec', DECEMBER), ...runs(4500, 'jan', JANUARY)];
		writeAgentRuns(all.slice(0, 4500));
		// A write replaces the live file, whose 2,000 runs come first in a read.
		writeAgentRuns([...readAgentRuns().slice(0, 2000), ...all.slice(4500)]);

		// The bounded files hold 4,000; the other 5,000 are only in the history.
		expect(readAgentRuns()).toHaveLength(4000);
		const listed = listAgentRuns({ includeHistory: true });
		expect(new Set(idsOf(listed))).toEqual(new Set(idsOf(all)));
		expect(listed).toHaveLength(9000);
		for (const id of ['dec-0', 'dec-4499', 'jan-0', 'jan-4499']) {
			expect(getAgentRun(id)?.id).toBe(id);
		}
		expect(getAgentRun('dec-99999')).toBeUndefined();
	});

	it('files runs by month and keeps fields it does not know', () => {
		appendRunsToHistory([{ ...run('a', DECEMBER), futureField: 'keep' }, run('b', JANUARY)]);

		expect(fs.readdirSync(historyDir).sort()).toEqual(['runs-2026-12.jsonl', 'runs-2027-01.jsonl']);
		expect(findRunInHistory('a')).toMatchObject({ futureField: 'keep' });
	});

	it('returns one copy of a repeated run, the newest', () => {
		appendRunsToHistory([run('a', JANUARY + 5, { status: 'merged' }), run('b', JANUARY)]);
		appendRunsToHistory([run('a', JANUARY), run('a', DECEMBER), run('b', JANUARY)]);

		expect(getAgentRun('a')?.status).toBe('merged');
		const listed = listAgentRuns({ includeHistory: true });
		expect(listed.map(({ id, updatedAt }) => [id, updatedAt])).toEqual([
			['a', JANUARY + 5],
			['b', JANUARY],
		]);
	});

	it('prefers the recent copy of a run that was reopened', () => {
		appendRunsToHistory([run('a', DECEMBER)]);
		writeAgentRuns([run('a', JANUARY, { status: 'running' })]);

		expect(getAgentRun('a')?.status).toBe('running');
		expect(listAgentRuns({ includeHistory: true })).toHaveLength(1);
		// The old copy does not match a filter that the current one fails.
		expect(listAgentRuns({ includeHistory: true, status: 'completed' })).toEqual([]);
	});

	it('pages through recent and older runs as one list, newest first', () => {
		appendRunsToHistory([...runs(5, 'dec', DECEMBER), ...runs(5, 'jan', JANUARY)]);
		writeAgentRuns([run('mid', JANUARY + 2.5), run('old', DECEMBER - 1)]);

		const page = (offset: number, limit: number) =>
			idsOf(listAgentRuns({ includeHistory: true, offset, limit }));
		expect(page(0, 4)).toEqual(['jan-4', 'jan-3', 'mid', 'jan-2']);
		expect(page(4, 4)).toEqual(['jan-1', 'jan-0', 'dec-4', 'dec-3']);
		expect(page(8, 9)).toEqual(['dec-2', 'dec-1', 'dec-0', 'old']);
	});

	it('finds a run that reaches the history after a lookup missed it', () => {
		appendRunsToHistory([run('a', JANUARY)]);
		expect(getAgentRun('b')).toBeUndefined();
		expect(getAgentRun('b')).toBeUndefined();

		appendRunsToHistory([run('b', JANUARY)]);
		expect(getAgentRun('b')?.id).toBe('b');
	});

	it('does not lose the next run to a line that was cut short', () => {
		appendRunsToHistory([run('a', JANUARY)]);
		fs.appendFileSync(historyFile('runs-2027-01.jsonl'), '{"id":"torn","upd');
		appendRunsToHistory([run('b', JANUARY)]);

		expect(idsOf(listAgentRuns({ includeHistory: true })).sort()).toEqual(['a', 'b']);
	});

	it('reads lines that cross the read chunks', () => {
		// 3 x 3 MB over a 4 MB chunk, with multi-byte text across the borders.
		const big = ['a', 'b', 'c'].map((id) =>
			run(id, JANUARY, { metadata: { note: '\u00e9'.repeat(1_500_000) } })
		);
		appendRunsToHistory(big);

		for (const expected of big) expect(getAgentRun(expected.id)).toEqual(expected);
		expect(listAgentRuns({ includeHistory: true })).toHaveLength(3);
	});

	it('keeps the archive over its cap while the history cannot be written, then catches up', () => {
		fs.writeFileSync(historyDir, 'a file where the directory must go');
		writeAgentRuns(runs(4500, 'dec', DECEMBER));
		expect(readAgentRuns()).toHaveLength(4500);

		fs.rmSync(historyDir);
		writeAgentRuns([...readAgentRuns().slice(0, 2000), ...runs(500, 'jan', JANUARY)]);
		expect(readAgentRuns()).toHaveLength(4000);
		expect(listAgentRuns({ includeHistory: true })).toHaveLength(5000);
		expect(getAgentRun('dec-0')).toBeDefined();
	});

	it('sets an archive it cannot parse aside instead of replacing it', () => {
		fs.writeFileSync(archivePath, '{"runs":[{"id":"half');
		writeAgentRuns(runs(2250, 'jan', JANUARY));

		const kept = fs.readdirSync(historyDir).filter((name) => name.startsWith('unreadable-runs-'));
		expect(kept).toHaveLength(1);
		expect(fs.readFileSync(historyFile(kept[0]), 'utf-8')).toBe('{"runs":[{"id":"half');
		expect(readAgentRuns()).toHaveLength(2250);
	});
});

describe('rotated events', () => {
	it('keeps the events of every rotation, and of the archive an older build left', () => {
		const legacyPath = path.join(tmpDir, 'maestro-agent-run-events.1.jsonl');
		const eventsPath = path.join(tmpDir, 'maestro-agent-run-events.jsonl');
		const legacy = `${JSON.stringify(event('legacy', 'a', 1))}\n`;
		fs.writeFileSync(legacyPath, legacy);

		for (let rotation = 1; rotation <= 3; rotation += 1) {
			const full = Array.from({ length: 5000 }, (_, index) =>
				JSON.stringify(event(`r${rotation}-${index}`, index === 0 ? 'a' : 'b', rotation * 10))
			);
			fs.writeFileSync(eventsPath, `${full.join('\n')}\n`);
			appendAgentRunEvent(event(`after-${rotation}`, 'c', rotation * 10 + 1));
		}

		expect(fs.readdirSync(historyDir)).toHaveLength(3);
		expect(fs.readFileSync(legacyPath, 'utf-8')).toBe(legacy);
		const ids = readAgentRunEventHistory('a').map((entry) => entry.id);
		expect(ids).toEqual(['legacy', 'r1-0', 'r2-0', 'r3-0']);
		expect(readAgentRunEventHistory('b')).toHaveLength(3 * 4999);
		expect(readAgentRunEvents('a')).toEqual([]);
	});
});

describe('importAgentRuns', () => {
	const source = (...lines: string[]): string => {
		const filePath = path.join(tmpDir, 'recovered.jsonl');
		fs.writeFileSync(filePath, lines.join('\n'));
		return filePath;
	};

	it('adds only what the store lacks, and nothing the second time', () => {
		writeAgentRuns([run('live', JANUARY)]);
		appendRunsToHistory([run('stored', DECEMBER)]);
		const file = source(
			JSON.stringify(run('live', DECEMBER)),
			JSON.stringify(run('stored', DECEMBER)),
			JSON.stringify(run('lost', DECEMBER)),
			JSON.stringify({ ...run('lost', DECEMBER + 1), futureField: 'keep' }),
			'{"id":"torn',
			JSON.stringify({ some: 'other record' })
		);

		expect(importAgentRuns(file)).toEqual({ imported: 1, skipped: 3, invalid: 2 });
		expect(findRunInHistory('lost')).toMatchObject({
			updatedAt: DECEMBER + 1,
			futureField: 'keep',
		});
		expect(importAgentRuns(file)).toEqual({ imported: 0, skipped: 4, invalid: 2 });
		expect(idsOf(listAgentRuns({ includeHistory: true }))).toEqual(['live', 'lost', 'stored']);
	});

	// Reads return the recent copy, so an imported one would be counted and hidden.
	it('skips a run the recent files hold, even when the file has a newer copy', () => {
		writeAgentRuns([run('live', DECEMBER, { status: 'running' })]);

		const counts = importAgentRuns(source(JSON.stringify(run('live', JANUARY))));

		expect(counts).toEqual({ imported: 0, skipped: 1, invalid: 0 });
		expect(getAgentRun('live')?.status).toBe('running');
	});

	it('imports more runs than one batch', () => {
		const lost = runs(1201, 'lost', DECEMBER);
		const file = source(...lost.map((entry) => JSON.stringify(entry)));

		expect(importAgentRuns(file).imported).toBe(1201);
		expect(listAgentRuns({ includeHistory: true })).toHaveLength(1201);
	});
});
