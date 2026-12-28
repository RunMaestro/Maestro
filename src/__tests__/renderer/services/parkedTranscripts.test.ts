import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	__resetParkedTranscriptsForTests,
	ensureTabTranscript,
	parkIdleTranscripts,
	startTranscriptParking,
	useTranscriptLoadStore,
	withTabTranscript,
} from '../../../renderer/services/parkedTranscripts';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import {
	PARKED_TRANSCRIPT_VERSION,
	describeParkedRows,
	type ParkedTranscript,
} from '../../../shared/parkedTranscript';
import type { AITab, LogEntry } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const rows: LogEntry[] = [
	{ id: 'u', timestamp: 1, source: 'user', text: 'Question' },
	{ id: 'r', timestamp: 2, source: 'stdout', text: 'Answer' },
];
const marker: ParkedTranscript = {
	v: PARKED_TRANSCRIPT_VERSION,
	file: 'agent/hidden.0.json',
	sha256: 'a'.repeat(64),
	bytes: 1,
	parkedAt: 3,
	...describeParkedRows(rows),
};
const owns = () => true;
const park = vi.fn();
const read = vi.fn();
const tab = () => useSessionStore.getState().sessions[0].aiTabs[1];

function seed(over: Partial<AITab> = {}): void {
	useSessionStore.setState({
		initialLoadComplete: true,
		sessionsReadOk: true,
		sessions: [
			createMockSession({
				id: 'agent',
				activeTabId: 'shown',
				executionQueue: [],
				aiTabs: [
					createMockAITab({ id: 'shown' }),
					createMockAITab({ id: 'hidden', hidden: true, state: 'idle', logs: rows, ...over }),
				],
			}),
		],
	});
}
const seedParked = (over: Partial<AITab> = {}) =>
	seed({ logs: [], parkedTranscript: marker, ...over });

beforeEach(() => {
	__resetParkedTranscriptsForTests();
	park.mockReset().mockResolvedValue({ ok: true, marker });
	read.mockReset().mockResolvedValue({ ok: true, rows });
	window.maestro.sessions.parkTranscript = park;
	window.maestro.sessions.readParkedTranscript = read;
	seed();
});
afterEach(() => useSessionStore.setState({ sessions: [] }));

describe('parking', () => {
	it('swaps the rows for the marker only after main has the file', async () => {
		park.mockImplementation(async (_agent, _tab, sent) => {
			expect(sent).toBe(rows);
			expect(tab().logs).toBe(rows);
			return { ok: true, marker };
		});
		expect(await parkIdleTranscripts(owns)).toBe(1);
		expect(tab()).toMatchObject({ logs: [], parkedTranscript: marker });
	});

	it.each([
		['main holds the tab', () => park.mockResolvedValue({ ok: false, held: 'a turn is running' })],
		['the write fails', () => park.mockRejectedValue(new Error('ENOSPC'))],
	])('keeps the rows when %s', async (_label, arrange) => {
		arrange();
		expect(await parkIdleTranscripts(owns)).toBe(0);
		expect(tab().logs).toBe(rows);
		expect(tab().parkedTranscript).toBeUndefined();
	});

	it.each<[string, Partial<AITab>]>([
		['gets a row', { logs: [...rows, { id: 'n', timestamp: 3, source: 'user', text: 'More' }] }],
		['is revealed', { hidden: false }],
	])('keeps the rows of a tab that %s during the write', async (_label, change) => {
		park.mockImplementation(async () => {
			updateAiTab('agent', 'hidden', (current) => ({ ...current, ...change }));
			return { ok: true, marker };
		});
		expect(await parkIdleTranscripts(owns)).toBe(0);
		expect(tab().logs).toEqual(change.logs ?? rows);
	});

	it('leaves an agent of another window, and a store that was never read, alone', async () => {
		expect(await parkIdleTranscripts(() => false)).toBe(0);
		useSessionStore.setState({ sessionsReadOk: false });
		expect(await parkIdleTranscripts(owns)).toBe(0);
		expect(park).not.toHaveBeenCalled();
	});
});

describe('loading', () => {
	it('puts the whole transcript back, with a row that arrived meanwhile', async () => {
		seedParked({ logs: [{ id: 'n', timestamp: 3, source: 'user', text: 'More' }] });
		expect(await ensureTabTranscript('agent', 'hidden')).toBe(true);
		expect(tab().logs.map((row) => row.id)).toEqual(['u', 'r', 'n']);
		expect(tab().parkedTranscript).toBeUndefined();
	});

	it('shares one read between callers, and does not park the tab again at once', async () => {
		seedParked();
		await Promise.all([
			ensureTabTranscript('agent', 'hidden'),
			ensureTabTranscript('agent', 'hidden'),
		]);
		expect(read).toHaveBeenCalledOnce();
		expect(await parkIdleTranscripts(owns)).toBe(0);
	});

	it('records a failure, keeps the marker, and works on a retry', async () => {
		seedParked();
		read.mockResolvedValueOnce({ ok: false, code: 'missing', message: 'The file is missing' });
		expect(await ensureTabTranscript('agent', 'hidden')).toBe(false);
		expect(tab()).toMatchObject({ logs: [], parkedTranscript: marker });
		expect(useTranscriptLoadStore.getState().failures).toEqual({
			'agent:hidden': 'The file is missing',
		});
		expect(await ensureTabTranscript('agent', 'hidden')).toBe(true);
		expect(useTranscriptLoadStore.getState().failures).toEqual({});
	});

	it('loads a tab when it is revealed, and does not repeat a failed load by itself', async () => {
		seedParked();
		const stop = startTranscriptParking(owns);
		try {
			expect(read).not.toHaveBeenCalled();
			read.mockResolvedValue({ ok: false, code: 'damaged', message: 'Damaged' });
			updateAiTab('agent', 'hidden', (current) => ({ ...current, hidden: false }));
			await vi.waitFor(() => expect(useTranscriptLoadStore.getState().failures).not.toEqual({}), {
				interval: 5,
			});
			updateAiTab('agent', 'hidden', (current) => ({ ...current, name: 'Renamed' }));
			expect(read).toHaveBeenCalledOnce();
		} finally {
			stop();
		}
	});
});

it('reads a copy without touching the store, and answers nothing when it cannot', async () => {
	seedParked();
	const session = useSessionStore.getState().sessions[0];
	expect((await withTabTranscript(session, 'hidden'))?.aiTabs[1].logs).toEqual(rows);
	expect(tab().parkedTranscript).toBe(marker);
	read.mockResolvedValue({ ok: false, code: 'missing', message: 'Missing' });
	expect(await withTabTranscript(session, 'hidden')).toBeUndefined();
});
