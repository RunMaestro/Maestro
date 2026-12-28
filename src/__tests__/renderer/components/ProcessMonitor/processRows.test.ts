import { describe, expect, it } from 'vitest';
import {
	buildProcessRows,
	buildTableEntries,
	cueSourceBadgeLabel,
	filterProcessRows,
	getProcessType,
	groupProcessRows,
	parseBaseSessionId,
	parseTabId,
	sortProcessRows,
	summarizeProcessRows,
	type BuildProcessRowsInput,
} from '../../../../renderer/components/ProcessMonitor/processRows';
import type { ActiveProcess } from '../../../../renderer/components/ProcessMonitor/types';
import type { Group, GroupChat, Session } from '../../../../renderer/types';

const session = (overrides: Partial<Session> = {}): Session =>
	({
		id: 'session-1',
		name: 'Session One',
		toolType: 'claude-code',
		state: 'idle',
		inputMode: 'ai',
		cwd: '/project',
		projectRoot: '/project',
		aiPid: 0,
		terminalPid: 0,
		aiLogs: [],
		shellLogs: [],
		isGitRepo: false,
		fileTree: [],
		fileExplorerExpanded: [],
		aiTabs: [],
		activeTabId: undefined,
		...overrides,
	}) as Session;

const group = (overrides: Partial<Group> = {}): Group =>
	({
		id: 'group-1',
		name: 'My Group',
		emoji: '📦',
		isExpanded: true,
		...overrides,
	}) as Group;

const proc = (overrides: Partial<ActiveProcess>): ActiveProcess => ({
	sessionId: 'session-1-ai-tab-a',
	toolType: 'claude-code',
	pid: 100,
	cwd: '/project',
	isTerminal: false,
	isBatchMode: false,
	startTime: 1_700_000_000_000,
	...overrides,
});

describe('parseBaseSessionId', () => {
	it('strips the -ai-{tabId} tab suffix', () => {
		expect(parseBaseSessionId('abc-ai-tab-1')).toBe('abc');
	});

	it('strips the -terminal-{tabId} tab suffix', () => {
		expect(parseBaseSessionId('abc-terminal-shell-2')).toBe('abc');
	});

	it('strips the -batch-{timestamp} suffix', () => {
		expect(parseBaseSessionId('abc-batch-1700000000000')).toBe('abc');
	});

	it('strips the -synopsis-{timestamp} suffix', () => {
		expect(parseBaseSessionId('abc-synopsis-1700000000000')).toBe('abc');
	});

	it('strips the -cue-assist-{timestamp} suffix', () => {
		expect(parseBaseSessionId('abc-cue-assist-1700000000000')).toBe('abc');
	});

	it('strips a bare -ai suffix', () => {
		expect(parseBaseSessionId('abc-ai')).toBe('abc');
	});

	it('strips a bare -terminal suffix', () => {
		expect(parseBaseSessionId('abc-terminal')).toBe('abc');
	});

	it('returns input unchanged when no known suffix matches', () => {
		expect(parseBaseSessionId('cue-run-some-uuid')).toBe('cue-run-some-uuid');
	});
});

describe('getProcessType', () => {
	it('detects cue runs by prefix', () => {
		expect(getProcessType('cue-run-x')).toBe('cue');
	});
	it('detects bare terminal', () => {
		expect(getProcessType('abc-terminal')).toBe('terminal');
	});
	it('detects tab-based terminal', () => {
		expect(getProcessType('abc-terminal-tab-1')).toBe('terminal');
	});
	it('detects batch processes by timestamp suffix', () => {
		expect(getProcessType('abc-batch-1700000000000')).toBe('batch');
	});
	it('detects synopsis processes by timestamp suffix', () => {
		expect(getProcessType('abc-synopsis-1700000000000')).toBe('synopsis');
	});
	it('detects the Cue assistant by timestamp suffix', () => {
		expect(getProcessType('abc-cue-assist-1700000000000')).toBe('cue-assist');
	});
	it('detects wizard generation processes', () => {
		expect(getProcessType('inline-wizard-gen-1700000000000-abc')).toBe('wizard-gen');
	});
	it('detects wizard conversation processes', () => {
		expect(getProcessType('inline-wizard-1700000000000-abc')).toBe('wizard');
	});
	it('detects a cross-agent consult', () => {
		expect(getProcessType('cross-agent-9f1c-4ab2')).toBe('consult');
	});
	it('falls through to ai', () => {
		expect(getProcessType('abc-ai-tab-1')).toBe('ai');
	});
});

describe('parseTabId', () => {
	it('extracts the tab id from an ai process session', () => {
		expect(parseTabId('abc-ai-tab-1')).toBe('tab-1');
	});

	it('extracts the tab id from a terminal process session', () => {
		expect(parseTabId('abc-terminal-shell-1')).toBe('shell-1');
	});

	it('strips the -fp-{timestamp} variant on ai sessions', () => {
		expect(parseTabId('abc-ai-tab-7-fp-1700000000000')).toBe('tab-7');
	});

	it('returns null for unmatched session ids', () => {
		expect(parseTabId('cue-run-x')).toBeNull();
	});
});

describe('cueSourceBadgeLabel', () => {
	it('leads with CUE and spells out the trigger', () => {
		expect(cueSourceBadgeLabel('time.heartbeat')).toBe('CUE · TIME HEARTBEAT');
		expect(cueSourceBadgeLabel('cli.trigger')).toBe('CUE · CLI TRIGGER');
		expect(cueSourceBadgeLabel('github.pull_request')).toBe('CUE · GITHUB PULL REQUEST');
	});

	it('reads CUE rather than an empty pill when the event type is gone', () => {
		expect(cueSourceBadgeLabel(undefined)).toBe('CUE');
		expect(cueSourceBadgeLabel('')).toBe('CUE');
	});
});

const UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const build = (input: Partial<BuildProcessRowsInput>) =>
	buildProcessRows({ sessions: [], groups: [], groupChats: [], activeProcesses: [], ...input });

describe('buildProcessRows', () => {
	it('lists the Cue assistant under the agent it runs for', () => {
		const [row] = build({
			sessions: [session({})],
			activeProcesses: [proc({ sessionId: 'session-1-cue-assist-1700000000000' })],
		});
		expect(row).toMatchObject({
			type: 'cue-assist',
			agentName: 'Session One',
			taskName: 'Cue Assistant',
			sessionId: 'session-1',
		});
	});

	it('names an AI process by its agent and tab', () => {
		const [row] = build({
			sessions: [
				session({
					groupId: 'group-1',
					aiTabs: [{ id: 'tab-a', name: 'Review', agentSessionId: 'abc-1', logs: [] }] as never,
				}),
			],
			groups: [group()],
			activeProcesses: [proc({})],
		});
		expect(row).toMatchObject({
			type: 'ai',
			agentName: 'Session One',
			taskName: 'Review',
			tabName: 'Review',
			providerLabel: 'Claude Code',
			agentSessionId: 'abc-1',
			sessionId: 'session-1',
			tabId: 'tab-a',
			hostMode: 'local',
			section: { id: 'group-group-1', label: 'My Group' },
		});
	});

	it('says when the tab is closed, and jumps to the active one instead', () => {
		const [row] = build({
			sessions: [
				session({
					activeTabId: 'tab-b',
					aiTabs: [{ id: 'tab-b', name: 'Current', agentSessionId: 'b-1', logs: [] }] as never,
				}),
			],
			activeProcesses: [proc({ sessionId: 'session-1-ai-tab-gone' })],
		});
		expect(row).toMatchObject({ taskName: 'Closed tab', tabId: 'tab-b' });
		expect(row.agentSessionId).toBeUndefined();
	});

	it('names a terminal by the command it runs, or as a shell when idle', () => {
		const terminal = { sessionId: 'session-1-terminal-t1', command: '/bin/zsh', isTerminal: true };
		const [busy, idle] = build({
			sessions: [session()],
			activeProcesses: [
				proc({ ...terminal, childProcesses: [{ pid: 9, command: '/usr/bin/vim' }] }),
				proc(terminal),
			],
		});
		expect(busy).toMatchObject({ type: 'terminal', taskName: 'vim', providerLabel: 'zsh' });
		expect(idle.taskName).toBe('Shell');
	});

	it("carries the agent's mode fields onto its row, and no remote name", () => {
		const remote = { enabled: true, remoteId: 'ssh-1' };
		const [row] = build({
			sessions: [
				session({
					sessionSshRemoteConfig: remote,
					sshRemote: { id: 'ssh-1', name: 'prod', host: 'prod.example.com' } as never,
				}),
			],
			activeProcesses: [proc({})],
		});
		expect(row.hostMode).toBe('remote');
		expect(row.modeAgent).toEqual({
			id: 'session-1',
			liftedTo: undefined,
			sessionSshRemoteConfig: remote,
			sshConnectionFailed: undefined,
		});
		expect(JSON.stringify(row)).not.toContain('prod.example.com');
	});

	it('reads the mode of a row with no agent from its own process', () => {
		const [remote, local] = build({
			activeProcesses: [
				proc({ sessionId: 'cue-run-1', isCueRun: true, sshRemoteCommand: 'claude -p' }),
				proc({ sessionId: 'cue-run-2', isCueRun: true }),
			],
		});
		expect(remote).toMatchObject({ hostMode: 'remote' });
		expect(remote.modeAgent).toBeUndefined();
		expect(local.hostMode).toBe('local');
	});

	it('names group chat, wizard and Cue processes', () => {
		const rows = build({
			groupChats: [{ id: 'gc-1', name: 'Standup' } as GroupChat],
			activeProcesses: [
				proc({ sessionId: `group-chat-gc-1-moderator-${UUID}` }),
				proc({ sessionId: `group-chat-gc-1-participant-Bob-${UUID}` }),
				proc({ sessionId: 'inline-wizard-gen-1700000000000-abc' }),
				proc({
					sessionId: 'cue-run-1',
					isCueRun: true,
					cueRunId: '1',
					cueSessionName: 'My Agent',
					cueSubscriptionName: 'heartbeat-check',
				}),
			],
		});
		expect(rows.map((r) => [r.type, r.agentName, r.taskName, r.section.id])).toEqual([
			['moderator', 'Group chat', 'Standup', 'group-chats-section'],
			['participant', 'Bob', 'Standup', 'group-chats-section'],
			['wizard-gen', 'Wizard', 'Playbook Generation', 'wizard-section'],
			['cue', 'My Agent', 'heartbeat-check', 'cue-section'],
		]);
	});

	it('names both ends of a consult and targets the consult tab', () => {
		const [row] = build({
			sessions: [session({ id: 'source-1', name: 'Pedsidian' })],
			activeProcesses: [proc({ sessionId: 'cross-agent-req-1' })],
			crossAgentRequests: [
				{
					requestId: 'req-1',
					sourceSessionId: 'source-1',
					sourceTabId: 'tab-a',
					targetSessionId: 'target-1',
					targetTabId: 'consult-tab',
					targetAgentName: 'rc',
					startedAt: 1_700_000_000_000,
				},
			],
		});
		expect(row).toMatchObject({
			type: 'consult',
			agentName: 'rc',
			taskName: 'Asked by Pedsidian',
			// Jump target is the consult tab on the TARGET, not the source agent.
			sessionId: 'target-1',
			tabId: 'consult-tab',
		});
	});

	it('gives every process a row, even when its agent, chat or consult is gone', () => {
		const rows = build({
			activeProcesses: [
				proc({ sessionId: 'gone-ai-tab-a' }),
				proc({ sessionId: `group-chat-gone-moderator-${UUID}` }),
				proc({ sessionId: 'cross-agent-orphan' }),
			],
		});
		expect(rows.map((r) => [r.type, r.section.id])).toEqual([
			['other', 'other-section'],
			['moderator', 'group-chats-section'],
			['consult', 'consult-section'],
		]);
	});
});

describe('viewing rows', () => {
	const rows = build({
		sessions: [session({ groupId: 'group-1' }), session({ id: 'session-2', name: 'alpha' })],
		groups: [group()],
		activeProcesses: [
			proc({ sessionId: 'session-1-ai-a', cpuPercent: 5, memoryBytes: 100, startTime: 1000 }),
			proc({ sessionId: 'session-2-ai-b', toolType: 'codex', startTime: 3000 }),
			proc({ sessionId: 'session-1-ai-c', cpuPercent: 20, memoryBytes: 50, startTime: 2000 }),
		],
	});
	const ids = (list: typeof rows) => list.map((r) => r.process.sessionId.slice(-1)).join('');

	it('filters on every word, across columns', () => {
		expect(ids(filterProcessRows(rows, 'session claude'))).toBe('ac');
		expect(ids(filterProcessRows(rows, 'CODEX'))).toBe('b');
		expect(ids(filterProcessRows(rows, 'alpha claude'))).toBe('');
		expect(filterProcessRows(rows, '  ')).toBe(rows);
	});

	it('filters to the processes on a remote with "ssh"', () => {
		const mixed = [rows[0], { ...rows[1], hostMode: 'remote' as const }];
		expect(filterProcessRows(mixed, 'ssh')).toEqual([mixed[1]]);
	});

	it('lists the oldest first until there are CPU figures to sort by', () => {
		const unsampled = [rows[2], rows[1], rows[0]].map((r) => ({
			...r,
			process: { ...r.process, cpuPercent: undefined },
		}));
		expect(ids(sortProcessRows(unsampled, 'cpu', 'desc'))).toBe('acb');
	});

	it('sorts figures and keeps rows without one last in both directions', () => {
		expect(ids(sortProcessRows(rows, 'cpu', 'desc'))).toBe('cab');
		expect(ids(sortProcessRows(rows, 'cpu', 'asc'))).toBe('acb');
	});

	it('sorts uptime by age and names without regard to case', () => {
		expect(ids(sortProcessRows(rows, 'uptime', 'desc'))).toBe('acb');
		expect(ids(sortProcessRows(rows, 'agent', 'asc'))).toBe('bac');
	});

	it('groups in Left Bar order, with rows kept in their given order', () => {
		const bands = groupProcessRows(sortProcessRows(rows, 'cpu', 'desc'), 'group');
		expect(bands.map((b) => [b.label, ids(b.rows)])).toEqual([
			['My Group', 'ca'],
			['Ungrouped Agents', 'b'],
		]);
		expect(groupProcessRows(rows, 'provider').map((b) => b.label)).toEqual([
			'Claude Code',
			'Codex',
		]);
	});

	it('drops the rows of a folded band and keeps its heading', () => {
		expect(buildTableEntries(rows, 'none', new Set())).toHaveLength(3);
		const entries = buildTableEntries(rows, 'group', new Set(['group-group-1']));
		expect(entries.map((e) => e.kind)).toEqual(['band', 'band', 'row']);
		expect(entries[0]).toMatchObject({ isCollapsed: true });
	});

	it('totals the known figures and reports none when there are none', () => {
		expect(summarizeProcessRows(rows)).toEqual({
			count: 3,
			agentCount: 2,
			cpuPercent: 25,
			memoryBytes: 150,
			oldestStartTime: 1000,
			byType: [{ type: 'ai', count: 3 }],
		});
		expect(summarizeProcessRows([rows[1]]).cpuPercent).toBeUndefined();
	});
});
