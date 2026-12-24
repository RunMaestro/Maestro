/**
 * Command mode on a headless host, with real processes: one card per run, stored when the command
 * starts and when it ends, and a run asked for twice (its first answer was lost) runs once.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatShellCommandRequest } from '../../../chatShellCommands';
import { isWindows } from '../../../platformDetection';
import type { AgentRecord } from '../../store/records';
import type { LogEntryRecord } from '../../store/transcript';
import { createProcessRegistry } from '../processes';
import { createRuntimeShellCommands } from '../shell-commands';

let cwd: string;
beforeEach(() => {
	cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-shell-')));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function setup(agent: Partial<AgentRecord> = {}) {
	const tab = { id: 't1', logs: [] as LogEntryRecord[] };
	const record = {
		id: 'a1',
		name: 'Archer',
		toolType: 'claude-code',
		cwd,
		aiTabs: [tab],
		...agent,
	};
	const transcriptChanged = vi.fn();
	const registry = createProcessRegistry();
	const shell = createRuntimeShellCommands({
		paths: { settingsFile: path.join(cwd, 'no-settings.json') },
		repository: {
			getAgent: (id) => (id === 'a1' ? (record as AgentRecord) : undefined),
			getTab: (_agentId, tabId) => (tabId === 't1' ? tab : undefined),
			appendTranscript: async (_agentId, _tabId, entries) => {
				tab.logs.push(...entries);
				return { ok: true, value: undefined } as never;
			},
			replaceTranscriptEntry: async (_agentId, _tabId, entry) => {
				tab.logs = tab.logs.map((log) => (log.id === entry.id ? entry : log));
				return { ok: true, value: undefined } as never;
			},
		},
		registry,
		bus: { subscribe: () => () => {} },
		transcriptChanged,
	});
	const ask = async (request: Partial<ChatShellCommandRequest>) => {
		const answer = await shell('a1', { action: 'read', tabId: 't1', runId: 'r1', ...request });
		if (!answer.ok) throw new Error(`${answer.error.code}: ${answer.error.message}`);
		return answer.value;
	};
	const ended = () =>
		vi.waitFor(
			() => expect((tab.logs[0].shellCommand as { status: string }).status).not.toBe('running'),
			{ timeout: 8_000, interval: 10 }
		);
	return { tab, ask, ended, shell, registry, transcriptChanged };
}

describe.skipIf(isWindows())('createRuntimeShellCommands', () => {
	it('stores one card with the output, exit code, and sender, and starts a known run id once', async () => {
		const { tab, ask, ended, registry, transcriptChanged } = setup();
		const run = {
			action: 'run' as const,
			command: 'echo ran >> count; pwd; echo "$GREETING"; echo oops >&2; exit 3',
			originHost: 'laptop',
			env: { GREETING: 'hi there' },
		};
		expect(await ask(run)).toMatchObject({ runId: 'r1', tabId: 't1', cwd, status: 'running' });
		expect(tab.logs[0]).toMatchObject({ id: 'r1', sentFrom: 'laptop' });
		// No turn: a message sent meanwhile is not held behind it.
		expect(registry.isBusy('a1')).toBe(false);
		await ask(run);
		await ended();
		expect(await ask(run)).toMatchObject({ status: 'finished', exitCode: 3 });

		expect(tab.logs).toHaveLength(1);
		expect(fs.readFileSync(path.join(cwd, 'count'), 'utf-8')).toBe('ran\n');
		for (const line of [cwd, 'hi there', 'oops']) expect(tab.logs[0].text).toContain(line);
		expect(transcriptChanged).toHaveBeenCalledTimes(2);
	});

	it('answers the output from the character a follower names', async () => {
		const { ask, ended } = setup();
		await ask({ action: 'run', command: 'printf abcdef' });
		await ended();
		expect((await ask({ rawFrom: 4 })).raw).toBe('ef');
	});

	it('stops a running command and says it was stopped', async () => {
		const { ask, ended } = setup();
		await ask({ action: 'run', command: 'echo up; exec sleep 30' });
		await vi.waitFor(async () => expect((await ask({ rawFrom: 0 })).raw).toContain('up'), {
			timeout: 8_000,
			interval: 10,
		});
		await ask({ action: 'stop' });
		await ended();
		expect(await ask({})).toMatchObject({ status: 'cancelled', output: 'up' });
	});

	it('closes a card whose host stopped mid-command, instead of leaving it running for good', async () => {
		const { tab, ask } = setup();
		tab.logs.push({
			id: 'r1',
			timestamp: 1,
			source: 'stdout',
			text: 'half',
			shellCommand: { command: 'make', cwd, status: 'running' },
		});
		expect((await ask({})).status).toBe('interrupted');
		expect(tab.logs[0]).toMatchObject({
			text: expect.stringContaining('half'),
			shellCommand: { status: 'cancelled' },
		});
	});
});

describe('what a headless host refuses', () => {
	it.each([
		['an agent of another host', { liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }],
		['an agent it reaches over SSH', { sessionSshRemoteConfig: { enabled: true, remoteId: 'r' } }],
	])('runs nothing here for %s', async (_name, agent) => {
		const { tab, shell } = setup(agent as Partial<AgentRecord>);
		expect(await shell('a1', { action: 'run', tabId: 't1', command: 'ls' })).toMatchObject({
			ok: false,
			error: { code: 'rejected' },
		});
		expect(tab.logs).toHaveLength(0);
	});
});
