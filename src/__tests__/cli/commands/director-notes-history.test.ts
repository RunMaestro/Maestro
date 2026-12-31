/**
 * `maestro-cli director-notes history`: Relay rows count in the unfiltered
 * totals, and `--search` runs the same matcher as the Director's Notes search
 * box, over the whole lookback window, before --limit.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { HistoryEntry } from '../../../shared/types';

const mockReadHistory = vi.fn<() => HistoryEntry[]>();
const mockReadFromHost = vi.fn();

vi.mock('../../../cli/services/peer-resolver', () => ({
	hostCallError: (peer: string, error: { message: string }) =>
		new Error(`${peer}: ${error.message}`),
	readFromHost: (...args: unknown[]) => mockReadFromHost(...args),
}));

vi.mock('../../../cli/services/storage', () => ({
	readSessions: () => [
		{ id: 'agent-a', name: 'Test Agent' },
		{ id: 'agent-1', name: 'Proxmox', groupId: 'g-infra' },
	],
	readGroups: () => [{ id: 'g-infra', name: 'INFRA', emoji: '' }],
	resolveGroupId: (name: string) => {
		if (name.toLowerCase() === 'infra') return 'g-infra';
		throw new Error(`Group not found: ${name}`);
	},
	readHistory: () => mockReadHistory(),
	readSettings: () => ({
		encoreFeatures: { directorNotes: true },
		directorNotesSettings: { defaultLookbackDays: 7 },
	}),
}));

import { directorNotesHistory } from '../../../cli/commands/director-notes-history';

afterEach(() => {
	vi.restoreAllMocks();
	mockReadHistory.mockReset();
	mockReadFromHost.mockReset();
});

describe('Director Notes Relay history totals', () => {
	beforeEach(() => {
		mockReadHistory.mockReturnValue(
			(['USER', 'RELAY', 'RELAY'] as const).map((type, index) => ({
				id: `entry-${index}`,
				type,
				timestamp: index + 1,
				summary: 'Recorded turn',
				sessionId: 'agent-a',
				projectPath: '/p',
			}))
		);
	});

	it.each(['json', 'text', 'markdown'] as const)(
		'counts Relay in unfiltered totals and the %s summary when rows are filtered',
		(format) => {
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			directorNotesHistory({ days: '0', filter: 'relay', format });
			const output = String(log.mock.calls[0]?.[0]);
			if (format === 'json') {
				expect(JSON.parse(output)).toMatchObject({
					stats: { agentCount: 1, userCount: 1, relayCount: 2, totalCount: 3 },
					total: 2,
					showing: 2,
				});
			} else {
				expect(output).toContain('2 relay');
				expect(output).toMatch(/Entries:\s+3|3 entries/);
			}
		}
	);
});

const entry = (overrides: Partial<HistoryEntry>): HistoryEntry => ({
	id: 'e',
	type: 'USER',
	sessionId: 'agent-1',
	projectPath: '/p',
	timestamp: Date.now() - 1000,
	summary: 'Heartbeat',
	...overrides,
});

describe('director-notes history --search', () => {
	let logSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
	});

	const runJson = (search?: string, limit?: string) => {
		directorNotesHistory({ json: true, search, limit });
		return JSON.parse(String(logSpy.mock.calls[0][0]));
	};

	it('keeps only matches, including a hit on the tab name, before applying --limit', () => {
		mockReadHistory.mockReturnValue([
			...Array.from({ length: 5 }, (_, i) => entry({ id: `noise-${i}` })),
			entry({ id: 'tab-hit', sessionName: 'Banaco Persona Desktop Setup Check' }),
			entry({ id: 'response-hit', fullResponse: 'The PERSONAS seat desktop' }),
		]);

		const out = runJson('persona', '1');

		expect(out.total).toBe(2);
		expect(out.entries.map((e: { id: string }) => e.id)).toHaveLength(1);
		// Stats describe the window, not the search.
		expect(out.stats.totalCount).toBe(7);
	});

	it('returns everything when no search is given', () => {
		mockReadHistory.mockReturnValue([entry({ id: 'a' }), entry({ id: 'b' })]);

		expect(runJson().total).toBe(2);
	});
});

describe('director-notes history --group', () => {
	it.each([
		[['infra'], ['grouped']],
		[['Ungrouped'], ['loose']],
		[
			['infra', 'ungrouped'],
			['grouped', 'loose'],
		],
	])('%j lists and counts only those agents', (group, ids) => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		mockReadHistory.mockReturnValue([
			entry({ id: 'grouped' }),
			entry({ id: 'loose', sessionId: 'agent-a' }),
		]);

		directorNotesHistory({ json: true, group });

		const out = JSON.parse(String(log.mock.calls[0][0]));
		expect(out.entries.map((e: { id: string }) => e.id).sort()).toEqual(ids);
		expect(out.stats.totalCount).toBe(ids.length);
	});
});

describe('director-notes history with a hosted agent', () => {
	/** `agent-1` is hosted; the read runs against `listed`, as the resolver would run it. */
	const hostedOn = (listed: unknown) =>
		mockReadFromHost.mockImplementation((agent: { id: string }, read: any) =>
			agent.id !== 'agent-1'
				? undefined
				: read({
						peer: 'station',
						agent: { id: 'host-agent' },
						client: { history: { list: async () => listed } },
					}).then(
						(value: unknown) => ({ peer: 'station', value }),
						(error: Error) => ({ peer: 'station', error: error.message })
					)
		);

	it("adds the host's entries to the local agent, each once", async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		mockReadHistory.mockReturnValue([entry({ id: 'before-move' }), entry({ id: 'on-both' })]);
		hostedOn({
			ok: true,
			value: [
				entry({ id: 'after-move', sessionId: 'host-agent' }),
				entry({ id: 'on-both', sessionId: 'host-agent' }),
				entry({ id: 'other-agent', sessionId: 'someone-else' }),
			],
		});

		await directorNotesHistory({ json: true });

		const out = JSON.parse(String(log.mock.calls[0][0]));
		expect(out.entries.map((e: { id: string }) => e.id).sort()).toEqual([
			'after-move',
			'before-move',
			'on-both',
		]);
		expect(out.stats.agentCount).toBe(1);
		expect(out.unreadHosts).toBeUndefined();
	});

	it('lists the local entries and names a host that did not answer', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		mockReadHistory.mockReturnValue([entry({ id: 'before-move' })]);
		hostedOn({ ok: false, error: { message: 'offline' } });

		await directorNotesHistory({ json: true });

		const out = JSON.parse(String(log.mock.calls[0][0]));
		expect(out.total).toBe(1);
		expect(out.unreadHosts).toEqual([
			{ agentId: 'agent-1', agentName: 'Proxmox', host: 'station', error: 'station: offline' },
		]);
	});
});
