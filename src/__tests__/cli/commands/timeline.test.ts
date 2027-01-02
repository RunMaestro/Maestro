/**
 * @file timeline.test.ts
 * @description Tests for `maestro-cli timeline` and `timeline show`: sources,
 * filters, the text and `--json` output, the read-more follow-ups, the Computer
 * History gate, and finding one entry by an id prefix. History and journey files are
 * real JSONL in a temp data directory, so the shared readers run for real; the
 * agent list and the Encore gate are mocked, and no agent is a git repository
 * (its cwd does not exist), so git contributes nothing.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import type { SessionInfo } from '../../../shared/types';
import type { TimelineEvent } from '../../../shared/timeline';
import { CALLER_AGENT_ID_ENV_VAR } from '../../../shared/agentDelegation';

const mockReadLiveSessions = vi.fn<() => SessionInfo[]>();
const encore = { computerHistory: false };

vi.mock('../../../cli/services/storage', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../cli/services/storage')>();
	return { ...actual, readLiveSessions: () => mockReadLiveSessions() };
});

vi.mock('../../../cli/utils/encore-gate', () => ({
	isEncoreEnabled: vi.fn((flag: 'computerHistory') => encore[flag]),
	requireEncore: vi.fn((flag: 'computerHistory') => {
		if (!encore[flag]) throw new Error('ENCORE_OFF');
	}),
}));

/** The hosted agent, and what its host answers. */
const host = { list: vi.fn() };
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/peer-resolver')>()),
	withPeerAgent: (_target: unknown, action: (resolved: unknown) => Promise<unknown>) =>
		action({ client: { history: { list: host.list } }, agent: { id: 'h1' } }),
}));

import { timeline, timelineShow } from '../../../cli/commands/timeline';
import { requireEncore } from '../../../cli/utils/encore-gate';

const NOW = Date.now();
const MIN = 60 * 1000;

const alpha = { id: 'agent-alpha', name: 'Alpha', cwd: '/nonexistent/alpha' } as SessionInfo;
const beta = { id: 'agent-beta', name: 'Beta', cwd: '/nonexistent/beta' } as SessionInfo;

let dataDir: string;
let priorDataDir: string | undefined;

function writeJsonl(file: string, rows: unknown[]): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

function output(): string {
	return spies.consoleSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
}

function jsonOutput(): {
	success: boolean;
	events?: (TimelineEvent & { time: string; agentName?: string; more?: string })[];
	notes?: string[];
	error?: string;
} {
	return JSON.parse(String(spies.consoleSpy.mock.calls[0]?.[0]));
}

const spies = useCliProcessSpies({ exitBehavior: 'noop' }, () => {
	vi.stubEnv(CALLER_AGENT_ID_ENV_VAR, alpha.id);
	dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-cli-'));
	priorDataDir = process.env.MAESTRO_USER_DATA;
	process.env.MAESTRO_USER_DATA = dataDir;
	encore.computerHistory = false;
	host.list.mockReset();
	mockReadLiveSessions.mockReturnValue([alpha, beta]);
	writeJsonl(path.join(dataDir, 'history', `${alpha.id}.jsonl`), [
		{
			id: 'h-old',
			type: 'USER',
			timestamp: NOW - 3 * 24 * 60 * MIN,
			summary: 'ancient',
			projectPath: alpha.cwd,
		},
		{
			id: 'h-alpha',
			type: 'USER',
			timestamp: NOW - 30 * MIN,
			summary: 'fixed auth',
			fullResponse: 'fixed auth\n\nThe token now refreshes before it expires.',
			elapsedTimeMs: 65_000,
			tabId: 'tab-alpha-1',
			projectPath: alpha.cwd,
		},
	]);
	writeJsonl(path.join(dataDir, 'history', `${beta.id}.jsonl`), [
		{
			id: 'h-beta',
			type: 'AUTO',
			timestamp: NOW - 20 * MIN,
			summary: 'ran docs',
			projectPath: beta.cwd,
		},
	]);
	writeJsonl(path.join(dataDir, 'journey', `${alpha.id}.jsonl`), [
		{ ts: NOW - 10 * MIN, agentId: alpha.id, kind: 'file.save', target: `${alpha.cwd}/src/a.ts` },
	]);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	mockReadLiveSessions.mockReset();
	if (priorDataDir === undefined) delete process.env.MAESTRO_USER_DATA;
	else process.env.MAESTRO_USER_DATA = priorDataDir;
	fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('timeline --json', () => {
	it('merges every agent oldest first inside the default day, with names and ISO times', async () => {
		await timeline({ global: true, json: true });
		const result = jsonOutput();
		expect(result.success).toBe(true);
		expect(result.events?.map((e) => [e.source, e.agentName, e.text])).toEqual([
			['history', 'Alpha', 'USER: fixed auth'],
			['history', 'Beta', 'AUTO: ran docs'],
			['journey', 'Alpha', 'user saved src/a.ts'],
		]);
		expect(result.events?.[0]).toMatchObject({
			ref: 'h-alpha',
			time: new Date(NOW - 30 * MIN).toISOString(),
			more: `timeline show h-alpha --agent ${alpha.id}`,
		});
		// A journey line is the whole record: nothing more to read.
		expect(result.events?.[2].more).toBeUndefined();
		expect(result.notes).toEqual([]);
	});
});

describe('timeline filters', () => {
	it('defaults to the calling agent, excluding other agents and their journey entries', async () => {
		writeJsonl(path.join(dataDir, 'journey', `${beta.id}.jsonl`), [
			{ ts: NOW - MIN, agentId: beta.id, kind: 'file.save', target: `${beta.cwd}/private.ts` },
		]);
		await timeline({ json: true });
		expect(jsonOutput().events?.map((event) => event.agentId)).toEqual([alpha.id, alpha.id]);
		expect(output()).not.toContain('ran docs');
		expect(output()).not.toContain('private.ts');
	});

	it('requires explicit scope without a caller, even when only one agent exists', async () => {
		vi.stubEnv(CALLER_AGENT_ID_ENV_VAR, '');
		mockReadLiveSessions.mockReturnValue([alpha]);
		await timeline({ json: true });
		expect(jsonOutput()).toMatchObject({
			success: false,
			error: expect.stringContaining('--global'),
		});
		spies.consoleSpy.mockClear();
		await timeline({ agent: alpha.id, json: true });
		expect(jsonOutput().success).toBe(true);
	});

	it('refuses a stale caller instead of falling back to every agent', async () => {
		vi.stubEnv(CALLER_AGENT_ID_ENV_VAR, 'missing-agent');
		await timeline({ json: true });
		expect(jsonOutput().success).toBe(false);
		spies.consoleSpy.mockClear();
		await timeline({ global: true, json: true });
		expect(jsonOutput().events?.some((event) => event.agentId === beta.id)).toBe(true);
	});

	it('rejects combining --agent and --global', async () => {
		await timeline({ agent: alpha.id, global: true, json: true });
		expect(jsonOutput().error).toContain('cannot be combined');
	});

	it('--agent narrows to one agent by name', async () => {
		await timeline({ agent: 'Beta', json: true });
		expect(jsonOutput().events?.map((e) => e.ref)).toEqual(['h-beta']);
	});

	it('--since takes a duration and widens the window', async () => {
		await timeline({ agent: alpha.id, since: '15m', json: true });
		expect(jsonOutput().events?.map((e) => e.source)).toEqual(['journey']);

		spies.consoleSpy.mockClear();
		await timeline({ agent: alpha.id, since: '1w', json: true });
		expect(jsonOutput().events?.map((e) => e.ref)).toEqual(['h-old', 'h-alpha', undefined]);
	});

	it('--until, --sources, --grep, and --tail narrow the list', async () => {
		await timeline({ until: '25m', json: true });
		expect(jsonOutput().events?.map((e) => e.ref)).toEqual(['h-alpha']);

		spies.consoleSpy.mockClear();
		await timeline({ sources: 'journey', json: true });
		expect(jsonOutput().events?.map((e) => e.source)).toEqual(['journey']);

		spies.consoleSpy.mockClear();
		await timeline({ grep: 'AUTH', json: true });
		expect(jsonOutput().events?.map((e) => e.ref)).toEqual(['h-alpha']);

		spies.consoleSpy.mockClear();
		await timeline({ tail: '1', json: true });
		expect(jsonOutput().events?.map((e) => e.source)).toEqual(['journey']);
	});

	it('--per-source keeps the newest N of each source', async () => {
		await timeline({ global: true, perSource: '1', json: true });
		expect(jsonOutput().events?.map((e) => [e.source, e.ref])).toEqual([
			['history', 'h-beta'],
			['journey', undefined],
		]);
	});

	it('rejects an unknown source, naming only the sources this machine has', async () => {
		await timeline({ sources: 'history,transcripts', json: true });
		const result = jsonOutput();
		expect(result.success).toBe(false);
		expect(result.error).toContain('transcripts');
		expect(result.error).toContain('history, journey, git');
		expect(result.error).not.toContain('computer');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('rejects a malformed --since or --tail', async () => {
		await timeline({ since: 'yesterday-ish', json: true });
		expect(jsonOutput().error).toContain('Invalid --since');

		spies.consoleSpy.mockClear();
		await timeline({ tail: '5abc' });
		expect(String(spies.consoleErrorSpy.mock.calls[0]?.[0])).toContain('Invalid --tail');

		await timeline({ perSource: '-1' });
		expect(String(spies.consoleErrorSpy.mock.calls[1]?.[0])).toContain('Invalid --per-source');
		expect(spies.processExitSpy).toHaveBeenCalledTimes(3);
	});
});

describe('timeline Computer History', () => {
	it('refuses the computer source while the feature is off', async () => {
		await timeline({ sources: 'computer', json: true });
		expect(requireEncore).toHaveBeenCalledWith('computerHistory', true);
		expect(jsonOutput().success).toBe(false);
	});

	it('reads the computer source while the feature is on (an empty store reads as nothing)', async () => {
		encore.computerHistory = true;
		await timeline({ sources: 'computer,history', global: true, json: true });
		const result = jsonOutput();
		expect(result.success).toBe(true);
		expect(result.events?.map((e) => e.source)).toEqual(['history', 'history']);
	});

	it('refuses device-wide Computer History in an agent-scoped timeline', async () => {
		encore.computerHistory = true;
		await timeline({ sources: 'computer,history', json: true });
		expect(jsonOutput().error).toContain('device-wide');
		expect(jsonOutput().events).toBeUndefined();
	});
});

describe('timeline text output', () => {
	it('prints one line per event with handles, and no agent names for one agent', async () => {
		await timeline({ agent: alpha.id });
		const text = output();
		expect(text).toMatch(/history USER: fixed auth \[entry h-alpha\]$/m);
		expect(text).toMatch(/journey user saved src\/a\.ts$/m);
		expect(text).not.toContain('Alpha:');
	});

	it('ends with the read-more commands for the sources it showed', async () => {
		await timeline({ agent: alpha.id });
		const text = output();
		expect(text).toContain('Read more:');
		expect(text).toMatch(/^ {2}timeline show <entry>/m);
		expect(text).toMatch(/^ {2}journey --agent <id>/m);
		expect(text).not.toContain('git show <commit>');
	});

	it('names the agent on each line when the timeline spans agents', async () => {
		await timeline({ global: true });
		expect(output()).toMatch(/history Beta: AUTO: ran docs/);
	});

	it('notes that git was skipped for an SSH agent', async () => {
		mockReadLiveSessions.mockReturnValue([
			{ ...alpha, sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } } as SessionInfo,
		]);
		await timeline({ agent: alpha.id, json: true });
		expect(jsonOutput().notes).toEqual(['git: skipped, the agent works on an SSH remote']);
	});

	it('says so when nothing matches', async () => {
		await timeline({ grep: 'no-such-thing' });
		expect(output()).toBe('No timeline events.');
	});
});

describe('timeline show', () => {
	function showJson(): {
		success: boolean;
		agentId?: string;
		agentName?: string;
		entry?: { id: string; fullResponse?: string };
		error?: string;
	} {
		return JSON.parse(String(spies.consoleSpy.mock.calls[0]?.[0]));
	}

	it('finds an entry by an id prefix across every agent', async () => {
		await timelineShow('h-bet', { global: true, json: true });
		expect(showJson()).toMatchObject({
			success: true,
			agentId: beta.id,
			agentName: 'Beta',
			entry: { id: 'h-beta' },
		});
	});

	it('prints the reply once, the timing, and the commands that read more', async () => {
		await timelineShow('h-alpha', {});
		const text = output();
		expect(text).toMatch(/^USER turn \| .+ \| Alpha \| 1m$/m);
		expect(text).toContain('The token now refreshes before it expires.');
		// The reply opens with the summary, so the summary is not printed apart.
		expect(text).not.toContain('Summary:');
		expect(text).toContain('session show tab-alpha-1');
		expect(text).toContain(`timeline --agent ${alpha.id} --until `);
	});

	it('prints the summary apart when the reply does not open with it', async () => {
		await timelineShow('h-beta', { agent: beta.id });
		expect(output()).toContain('Summary: ran docs');
		expect(output()).not.toContain('session show');
	});

	it('searches one agent with --agent', async () => {
		await timelineShow('h-beta', { agent: 'Alpha', json: true });
		expect(showJson().success).toBe(false);
	});

	it("does not show another agent's entry unless explicitly scoped", async () => {
		await timelineShow('h-beta', { json: true });
		expect(showJson().success).toBe(false);
		spies.consoleSpy.mockClear();
		await timelineShow('h-beta', { agent: beta.id, json: true });
		expect(showJson()).toMatchObject({ success: true, agentId: beta.id });
	});

	it('requires scope when the caller is unknown and rejects conflicting flags', async () => {
		vi.stubEnv(CALLER_AGENT_ID_ENV_VAR, '');
		await timelineShow('h-alpha', { json: true });
		expect(showJson().error).toContain('Caller agent is unknown');
		spies.consoleSpy.mockClear();
		await timelineShow('h-alpha', { agent: alpha.id, global: true, json: true });
		expect(showJson().error).toContain('cannot be combined');
	});

	it('refuses a short, unknown, or ambiguous id', async () => {
		await timelineShow('h-', { json: true });
		expect(showJson().error).toContain('too short');

		spies.consoleSpy.mockClear();
		await timelineShow('5e621726', { json: true });
		expect(showJson().error).toContain('git show 5e621726');

		spies.consoleSpy.mockClear();
		writeJsonl(path.join(dataDir, 'history', `${beta.id}.jsonl`), [
			{ id: 'h-alpha-copy', type: 'USER', timestamp: NOW, summary: 'copy', projectPath: beta.cwd },
		]);
		await timelineShow('h-alpha', { global: true, json: true });
		expect(showJson().error).toContain('matches 2 entries');
		expect(spies.processExitSpy).toHaveBeenCalledTimes(3);
	});
});

describe("a hosted agent's timeline", () => {
	beforeEach(() => {
		// The real pointer and the real switch decide that this agent is hosted.
		const liftedTo = { peer: 'box', agentId: 'h1', at: 1 };
		mockReadLiveSessions.mockReturnValue([{ ...alpha, liftedTo } as SessionInfo, beta]);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({
				federationHostedAgents: true,
				migration_federationHostingDefaultOffV1: true,
			})
		);
	});

	const hosted = {
		id: 'host-entry-1',
		type: 'USER',
		timestamp: NOW - MIN,
		summary: 'ran on the host',
	};

	it('adds the turns its host recorded to the ones on this machine', async () => {
		host.list.mockResolvedValue({
			ok: true,
			value: [hosted, { ...hosted, id: 'x', timestamp: 1 }],
		});
		await timeline({ agent: alpha.id, sources: 'history', json: true });

		const texts = jsonOutput().events?.map((event) => event.ref) ?? [];
		expect(host.list).toHaveBeenCalledExactlyOnceWith('h1');
		expect(texts.at(-1)).toMatch(/^host/);
		expect(texts.length).toBeGreaterThan(1);
		expect(texts).not.toContain('x');
	});

	it("still prints this machine's events when the host cannot be read, and says so", async () => {
		host.list.mockResolvedValue({ ok: false, error: { message: 'link down' } });
		await timeline({ agent: alpha.id, sources: 'history', json: true });

		const { events, notes } = jsonOutput();
		expect(events?.length).toBeGreaterThan(0);
		expect(notes?.join()).toContain('link down');
	});

	it('opens one of its entries in full', async () => {
		host.list.mockResolvedValue({
			ok: true,
			value: [{ ...hosted, fullResponse: 'the whole reply' }],
		});
		await timelineShow('host-entry', { agent: alpha.id });
		expect(output()).toContain('the whole reply');
	});
});
