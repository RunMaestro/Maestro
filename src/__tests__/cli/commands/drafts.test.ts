/**
 * Tests for the `maestro-cli drafts` verbs.
 *
 * The CLI's own half is what is pinned here:
 *
 *  - A write names its drafts or says `--all`. No arguments is an error that
 *    never reaches the desktop, so a script cannot send everything by accident.
 *  - Tab ids resolve against the current `list`, with unique-prefix matching.
 *  - A send across agents goes out as one request per agent, so each request is
 *    answered by the window that holds that agent.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(() => 'agent-1'),
	getSessionById: vi.fn(),
	readSessions: vi.fn(() => []),
	getSessionHistoryMtimeMs: vi.fn(() => 0),
}));

import {
	draftsAttach,
	draftsDelete,
	draftsEdit,
	draftsList,
	draftsSend,
} from '../../../cli/commands/drafts';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { parseDraftCommandRequest, type DraftMessageSummary } from '../../../shared/draftCommands';
import path from 'node:path';

const draft = (tabId: string, agentId: string): DraftMessageSummary => ({
	agentId,
	agentName: agentId === 'agent-1' ? 'Alpha' : 'Bravo',
	tabId,
	tabName: tabId.toUpperCase(),
	text: `draft in ${tabId}`,
	imageCount: 0,
	designPickCount: 0,
	waits: false,
});

const DRAFTS = [
	draft('tab-aaa', 'agent-1'),
	draft('tab-abb', 'agent-1'),
	draft('tab-ccc', 'agent-2'),
];

/** Every message the command sent, in order. */
let sent: Array<Record<string, unknown>>;
/** Agents whose writes the desktop refuses. */
let failingAgents: string[];

function stubDesktop(): void {
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>) => {
				sent.push(msg);
				if (msg.action === 'attach') {
					const parsed = parseDraftCommandRequest(msg);
					if (!parsed.ok) return { success: false, error: parsed.error };
					return { success: true, attachment: { paths: ['/project/report.pdf'], errors: [] } };
				}
				if (msg.action === 'list') {
					const scoped = msg.sessionId ? DRAFTS.filter((d) => d.agentId === msg.sessionId) : DRAFTS;
					return { success: true, drafts: scoped };
				}
				if (failingAgents.includes(msg.sessionId as string)) {
					return { success: false, error: 'window gone' };
				}
				const ids = (msg.tabIds as string[] | undefined) ?? [];
				return { success: true, drafts: DRAFTS.filter((d) => ids.includes(d.tabId)) };
			}),
		} as never)
	);
}

const writes = () => sent.filter((m) => m.type === 'draft_command' && m.action !== 'list');

describe('maestro-cli drafts', () => {
	let exitSpy: MockInstance;
	let logSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		sent = [];
		failingAgents = [];
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		// `failCommand` never returns; the stand-in throws to keep that control flow.
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit');
		});
		stubDesktop();
	});

	async function expectExit(run: Promise<void>): Promise<void> {
		await expect(run).rejects.toThrow('process.exit');
		expect(exitSpy).toHaveBeenCalledWith(1);
	}

	it('sends a station attachment the desktop parser accepts', async () => {
		await draftsAttach('tab-aaa', ['report.pdf'], {
			agent: 'agent-1',
			placement: 'project',
			json: true,
		});
		expect(parseDraftCommandRequest(sent[0])).toEqual({
			ok: true,
			request: {
				action: 'attach',
				sessionId: 'agent-1',
				attachment: {
					sessionId: 'agent-1',
					tabId: 'tab-aaa',
					files: [path.resolve('report.pdf')],
					placement: 'project',
				},
			},
		});
		expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({
			success: true,
			attachment: { paths: ['/project/report.pdf'] },
		});
	});

	it('lists drafts as JSON', async () => {
		await draftsList({ json: true });
		const output = JSON.parse(logSpy.mock.calls[0][0] as string);
		expect(output).toMatchObject({ success: true, count: 3 });
		expect(sent[0]).toMatchObject({ type: 'draft_command', action: 'list' });
	});

	it('refuses a send with neither tab ids nor --all, without writing anything', async () => {
		await expectExit(draftsSend([], { json: true }));
		expect(sent).toHaveLength(0);
	});

	it('refuses tab ids together with --all', async () => {
		await expectExit(draftsDelete(['tab-aaa'], { all: true, json: true }));
		expect(sent).toHaveLength(0);
	});

	it('sends --all as one request per agent, each naming its own tabs', async () => {
		await draftsSend([], { all: true, json: true });

		expect(writes()).toEqual([
			{
				type: 'draft_command',
				action: 'send',
				sessionId: 'agent-1',
				tabIds: ['tab-aaa', 'tab-abb'],
			},
			{ type: 'draft_command', action: 'send', sessionId: 'agent-2', tabIds: ['tab-ccc'] },
		]);
		const output = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string);
		expect(output).toMatchObject({ success: true, count: 3 });
	});

	it('reports what was sent when another agent fails, and exits 1', async () => {
		failingAgents = ['agent-1'];
		await draftsSend([], { all: true, json: true });
		const { exitCode } = process;
		process.exitCode = undefined;
		expect(exitCode).toBe(1);

		const output = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string);
		expect(output).toMatchObject({
			success: false,
			count: 1,
			drafts: [{ tabId: 'tab-ccc' }],
			failed: [{ agentId: 'agent-1', tabIds: ['tab-aaa', 'tab-abb'], error: 'window gone' }],
		});
	});

	it('resolves a unique prefix and fails an ambiguous one', async () => {
		await draftsDelete(['tab-c'], { json: true });
		expect(writes()).toEqual([
			{ type: 'draft_command', action: 'delete', sessionId: 'agent-2', tabIds: ['tab-ccc'] },
		]);

		sent = [];
		await expectExit(draftsDelete(['tab-a'], { json: true }));
		expect(writes()).toHaveLength(0);
	});

	it('scopes --all to --agent', async () => {
		await draftsSend([], { all: true, agent: 'agent-2', json: true });
		expect(writes()).toEqual([
			{ type: 'draft_command', action: 'send', sessionId: 'agent-2', tabIds: ['tab-ccc'] },
		]);
	});

	it('edits one draft, addressed to its own agent', async () => {
		await draftsEdit('tab-ccc', 'rewritten', { json: true });
		expect(writes()).toEqual([
			{
				type: 'draft_command',
				action: 'edit',
				sessionId: 'agent-2',
				tabIds: ['tab-ccc'],
				text: 'rewritten',
			},
		]);
	});
});
