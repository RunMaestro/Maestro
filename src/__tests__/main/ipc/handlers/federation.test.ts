/**
 * Tests for the Federation peer mirror IPC (`federation:*`): what each channel answers while the
 * peer mirror is not running yet (no service), and the pass-throughs and argument checks while
 * it is on, including `federation:act`, the input path to a mirrored agent, and `federation:lift`,
 * Move to Host (FED-SSH-06).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getVersion: () => '1.0.0' },
	})
);
vi.mock('../../../../main/maestro-cli-manager', () => ({
	resolveBundledCliPathSync: () => null,
}));
const requestFromRenderer = vi.fn();
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: (...args: unknown[]) => requestFromRenderer(...args),
}));
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: unknown) => Boolean(win),
}));
// Moving a Claude agent asks its remote for maestro-p over ssh.
vi.mock('../../../../main/agents/probeRemoteMaestroP', () => ({
	ensureRemoteMaestroPProbed: vi.fn(async () => false),
}));
vi.mock('../../../../main/utils/agent-busy', () => ({
	isAgentBusy: () => false,
}));

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerFederationHandlers } from '../../../../main/ipc/handlers/federation';
import { configureImageStore } from '../../../../main/storage/session-image-store';
import {
	getAutoFederation,
	setAutoFederation,
	setPeerMirrorServiceForTests,
	type PeerMirrorService,
} from '../../../../main/federation';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../../shared/federationCommands';
import type { AgentRecord } from '../../../../shared/maestro-lib/store/records';
import { getHistoryManager } from '../../../../main/history-manager';
import type { HistoryEntry } from '../../../../shared/types';

const liftableAgent: AgentRecord = {
	id: 'agent-1',
	name: 'Docs',
	toolType: 'claude-code',
	cwd: '/home/me',
	state: 'idle',
	sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
	aiTabs: [{ id: 'tab-1', name: 'Main', agentSessionId: 'sess-1', logs: [] }],
};
const mainWindow = { webContents: {} };
/** What `readSessions` answers; a test may swap in moved agents. */
let sessions: AgentRecord[] = [liftableAgent];
let remotes: Array<Record<string, unknown>> = [];
let hostingOn = true;

const HOUR = 3_600_000;
const NOW = Date.now();
/** A mirrored agent's History as the host sends it, newest first. */
const peerHistory = [
	{
		id: 'h1',
		type: 'USER',
		timestamp: NOW - 1 * HOUR,
		summary: 'a',
		projectPath: '/p',
		hostname: 'laptop',
	},
	{ id: 'h2', type: 'AUTO', timestamp: NOW - 2 * HOUR, summary: 'b', projectPath: '/p' },
	{
		id: 'h3',
		type: 'USER',
		timestamp: NOW - 30 * HOUR,
		summary: 'c',
		projectPath: '/p',
		hostname: 'box.host',
	},
];

const ipc = createIpcMainHarness(ipcMain);
const handlers = ipc.handlers;
const call = (channel: string, ...args: unknown[]) => ipc.invoke(channel, ...args);

function fakeService() {
	const importAgent = vi.fn(async () => ({ ok: true, value: { agentId: 'host-1', queued: 0 } }));
	const updateAgent = vi.fn(async () => ({ ok: true, value: {} }));
	return {
		updateAgent,
		peers: vi.fn(() => [{ peerId: 'a', connection: 'connected', agentCount: 2 }]),
		snapshot: vi.fn(() => ({ peers: [{ peerId: 'a' }] })),
		transcript: vi.fn(async () => [{ id: 'e1' }]),
		history: vi.fn(async () => peerHistory),
		historyRemove: vi.fn(async () => true),
		historyUpdate: vi.fn(async () => true),
		reconnect: vi.fn(async (peerId: string) => ({ ok: true, peer: { peerId } })),
		act: vi.fn(async () => ({ ok: true, result: { kind: 'new-tab', tabId: 't9' } })),
		importAgent,
		hostClient: vi.fn(() => ({
			peer: 'build-box',
			client: {
				connection: { capabilities: async () => ({ ok: true, value: ['import-durable'] }) },
				agents: { import: importAgent, update: updateAgent, remove: vi.fn() },
			},
		})),
	};
}

const safeSend = vi.fn();

describe('federation IPC handlers', () => {
	beforeEach(() => {
		safeSend.mockReset();
		ipc.clear();
		setPeerMirrorServiceForTests(null);
		requestFromRenderer.mockReset();
		sessions = [liftableAgent];
		remotes = [{ id: 'remote-1', name: 'build-box', enabled: true, federation: true }];
		hostingOn = true;
		registerFederationHandlers({
			readSessions: () => sessions,
			readSshRemotes: () => remotes,
			readAgentConfigs: () => ({}),
			getMainWindow: () => mainWindow as never,
			getProcessManager: () => null,
			readAutoMove: () => true,
			hosting: { isOn: () => hostingOn, watch: () => () => undefined },
			safeSend,
		});
	});

	it('registers all federation channels', () => {
		expect([...handlers.keys()].sort()).toEqual([
			'federation:act',
			'federation:autoRun',
			'federation:autoStatus',
			'federation:comeHome',
			'federation:createAgent',
			'federation:historyDelete',
			'federation:historyGraph',
			'federation:historyOffset',
			'federation:historyPage',
			'federation:historyUpdate',
			'federation:hostStatus',
			'federation:lastComeHomeReport',
			'federation:lift',
			'federation:linkStation',
			'federation:listModels',
			'federation:listPairedStations',
			'federation:listProviders',
			'federation:migrateStations',
			'federation:pairCancel',
			'federation:pairImport',
			'federation:pairRequest',
			'federation:pairStart',
			'federation:pairStatus',
			'federation:pairStop',
			'federation:pairSubmit',
			'federation:peers',
			'federation:reconnect',
			'federation:removePairedStation',
			'federation:setupHost',
			'federation:snapshot',
			'federation:stations',
			'federation:status',
			'federation:stopHost',
			'federation:transcript',
			'federation:turnCancel',
			'federation:turnStart',
			'federation:turnWait',
			'federation:unlift',
			'federation:unlinkStation',
		]);
	});

	it('answers the automatic Federation snapshot, and runs a pass on request', async () => {
		const status = (await call('federation:autoStatus')) as {
			autoMove: boolean;
			remotes: unknown[];
		};
		expect(status).toMatchObject({ autoMove: true, running: false });
		const ran = (await call('federation:autoRun')) as { lastPassAt?: number };
		expect(typeof ran.lastPassAt).toBe('number');
	});

	describe('federation:comeHome (hosting off)', () => {
		beforeEach(() => {
			hostingOn = false;
		});

		it('with no moved agent, reports nothing and asks the window nothing', async () => {
			const report = (await call('federation:comeHome')) as { agents: unknown[] };
			expect(report.agents).toEqual([]);
			expect(requestFromRenderer).not.toHaveBeenCalled();
		});

		it('pushes each report to every window, and answers the last one to a window opened later (#2195)', async () => {
			expect(await call('federation:lastComeHomeReport')).toBeNull();
			const report = await call('federation:comeHome');
			expect(safeSend).toHaveBeenCalledWith('federation:comeHomeReport', report);
			expect(await call('federation:lastComeHomeReport')).toBe(report);
		});

		it('brings an agent on an opted-out remote home offline, without dialing, and names why', async () => {
			remotes = [{ id: 'remote-1', name: 'build-box', enabled: true, federation: false }];
			sessions = [
				{ ...liftableAgent, liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 } },
			] as AgentRecord[];
			requestFromRenderer.mockImplementation(async () => {
				sessions = [liftableAgent];
				return { success: true };
			});
			const first = call('federation:comeHome');
			// Single flight: a second call joins the run in flight.
			const second = call('federation:comeHome');
			const [report, joined] = (await Promise.all([first, second])) as Array<{
				agents: Array<{ result: string; notices: string[] }>;
			}>;
			expect(joined).toBe(report);
			expect(report.agents).toHaveLength(1);
			expect(report.agents[0].result).toBe('offline');
			expect(report.agents[0].notices.join(' ')).toContain('opted out of Federation');
			expect(requestFromRenderer).toHaveBeenCalledTimes(1);
			expect(requestFromRenderer.mock.calls[0][2]).toMatchObject({
				args: ['agent-1', { returnedFromHost: { tabs: [] } }],
			});
		});
	});

	it('with hosted agents off, builds no coordinator and answers the idle snapshot', async () => {
		handlers.clear();
		setAutoFederation(null);
		registerFederationHandlers({
			readSessions: () => [liftableAgent],
			readSshRemotes: () => [],
			readAgentConfigs: () => ({}),
			getMainWindow: () => mainWindow as never,
			getProcessManager: () => null,
			readAutoMove: () => false,
			hosting: { isOn: () => false, watch: () => () => undefined },
		});
		expect(getAutoFederation()).toBeNull();
		const idle = { autoMove: false, running: false, remotes: [], agents: [] };
		expect(await call('federation:autoStatus')).toEqual(idle);
		expect(await call('federation:autoRun')).toEqual(idle);
	});

	describe('while the peer mirror is not running', () => {
		it('answers disabled and empty, and refuses the calls that need a peer', async () => {
			const off = FEDERATION_NOT_RUNNING_MESSAGE;
			expect(await call('federation:status')).toEqual({ enabled: false });
			expect(await call('federation:peers')).toEqual([]);
			expect(await call('federation:snapshot')).toEqual({ peers: [] });
			await expect(call('federation:transcript', 'a', 'x', 't1')).rejects.toThrow(off);
			expect(await call('federation:reconnect', 'a')).toEqual({ ok: false, error: off });
			expect(await call('federation:act', 'a', 'x', { kind: 'new-tab' })).toEqual({
				ok: false,
				error: off,
			});
			expect(await call('federation:lift', 'agent-1', { dryRun: true })).toEqual({
				ok: false,
				code: 'FEDERATION_NOT_RUNNING',
				error: off,
			});
			expect(await call('federation:setupHost', 'remote-1', {})).toEqual({
				ok: false,
				code: 'FEDERATION_NOT_RUNNING',
				error: off,
			});
			await expect(call('federation:historyPage', 'a', 'x', {})).rejects.toThrow(off);
			await expect(call('federation:historyGraph', 'a', 'x', 24, null)).rejects.toThrow(off);
			await expect(call('federation:historyOffset', 'a', 'x', NOW, null)).rejects.toThrow(off);
			await expect(call('federation:historyDelete', 'a', 'x', 'h1')).rejects.toThrow(off);
			await expect(
				call('federation:historyUpdate', 'a', 'x', 'h1', { validated: true })
			).rejects.toThrow(off);
		});

		it('still serves Stop Host and Remove Host: they need no peer mirror', async () => {
			// An unknown remote answers before any ssh call; it is not refused for the missing mirror.
			expect(await call('federation:stopHost', 'no-such-remote', { uninstall: true })).toEqual({
				ok: false,
				code: 'REMOTE_NOT_FOUND',
				error: 'SSH remote not found',
			});
		});

		it('still serves the host check: it reads only and needs no peer mirror', async () => {
			expect(await call('federation:hostStatus', 'no-such-remote')).toEqual({
				ok: false,
				code: 'REMOTE_NOT_FOUND',
				error: 'SSH remote not found',
			});
		});
	});

	describe('while it is on', () => {
		let service: ReturnType<typeof fakeService>;

		beforeEach(() => {
			service = fakeService();
			setPeerMirrorServiceForTests(service as unknown as PeerMirrorService);
		});

		it('passes the reads through to the one service', async () => {
			expect(await call('federation:status')).toEqual({ enabled: true });
			expect(await call('federation:peers')).toEqual(service.peers());
			expect(await call('federation:snapshot')).toEqual({ peers: [{ peerId: 'a' }] });
			expect(await call('federation:transcript', 'a', 'x', 't1', { tail: 50 })).toEqual([
				{ id: 'e1' },
			]);
			expect(service.transcript).toHaveBeenCalledWith('a', 'x', 't1', { tail: 50 });
			expect(await call('federation:transcript', 'a', 'x', 't1')).toHaveLength(1);
			expect(service.transcript).toHaveBeenLastCalledWith('a', 'x', 't1', {});
		});

		it('forwards a reconnect and answers with its result', async () => {
			expect(await call('federation:reconnect', 'a')).toEqual({ ok: true, peer: { peerId: 'a' } });
			expect(service.reconnect).toHaveBeenCalledWith('a');
		});

		it('forwards a parsed action and answers with its result', async () => {
			expect(await call('federation:act', 'a', 'x', { kind: 'new-tab' })).toEqual({
				ok: true,
				result: { kind: 'new-tab', tabId: 't9' },
			});
			expect(service.act).toHaveBeenCalledWith('a', 'x', { kind: 'new-tab' });
			await call('federation:act', 'a', 'x', {
				kind: 'rename-tab',
				tabId: 't1',
				name: '  Plan  ',
				extra: 'dropped',
			});
			expect(service.act).toHaveBeenLastCalledWith('a', 'x', {
				kind: 'rename-tab',
				tabId: 't1',
				name: 'Plan',
			});
		});

		it('sends a stored image ref as the data URL a local spawn would read', async () => {
			// A staged image the store relocated (after a restart) is a ref into this machine's
			// store. The host cannot read it, so it leaves as bytes; a ref whose file is gone is
			// dropped, as the local spawn drops it.
			const dir = mkdtempSync(join(tmpdir(), 'fed-act-images-'));
			configureImageStore(dir);
			const sha = 'a'.repeat(64);
			mkdirSync(join(dir, 'session-images'), { recursive: true });
			writeFileSync(join(dir, 'session-images', `${sha}.png`), Buffer.from('png-bytes'));
			const fresh = 'data:image/png;base64,ZnJlc2g=';
			await call('federation:act', 'a', 'x', {
				kind: 'send',
				tabId: 't1',
				text: 'look',
				images: [
					fresh,
					`maestro-image://store/${sha}.png`,
					`maestro-image://store/${'b'.repeat(64)}.png`,
				],
			});
			expect(service.act).toHaveBeenLastCalledWith('a', 'x', {
				kind: 'send',
				tabId: 't1',
				text: 'look',
				images: [fresh, `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`],
			});
			// A queued card's Edit keeps its images the same way.
			await call('federation:act', 'a', 'x', {
				kind: 'edit-queued',
				itemId: 'q1',
				edit: { text: 'look', images: [`maestro-image://store/${sha}.png`] },
			});
			expect(service.act).toHaveBeenLastCalledWith('a', 'x', {
				kind: 'edit-queued',
				itemId: 'q1',
				edit: {
					text: 'look',
					images: [`data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`],
				},
			});
			rmSync(dir, { recursive: true, force: true });
		});

		it('refuses a bad action before the service is touched', async () => {
			await expect(call('federation:act', 'a', 'x', { kind: 'delete-agent' })).rejects.toThrow(
				/Unknown action/
			);
			await expect(
				call('federation:act', 'a', 'x', { kind: 'send', tabId: 't1', text: ' ' })
			).rejects.toThrow(/nothing to send/);
			await expect(
				call('federation:act', 'a', 'x', { kind: 'star-tab', tabId: 't1' })
			).rejects.toThrow(/starred/);
			await expect(call('federation:act', '', 'x', { kind: 'new-tab' })).rejects.toThrow(/peer id/);
			expect(service.act).not.toHaveBeenCalled();
		});

		it('answers a Move to Host dry run with the plan, over the held client', async () => {
			const answer = (await call('federation:lift', 'agent-1', { dryRun: true })) as {
				ok: boolean;
				planText?: string;
			};
			expect(answer.ok).toBe(true);
			expect(answer.planText).toMatch(/^Would lift "Docs"/);
			expect(service.hostClient).toHaveBeenCalledWith('remote-1');
			expect(service.importAgent).not.toHaveBeenCalled();
			expect(requestFromRenderer).not.toHaveBeenCalled();
		});

		it('lifts, then asks the main window to set the pointer', async () => {
			requestFromRenderer.mockResolvedValue({ success: true });
			const answer = await call('federation:lift', 'agent-1', { withEnv: 'yes' });
			expect(answer).toMatchObject({ ok: true, result: { target: 'build-box:host-1' } });
			expect(service.importAgent).toHaveBeenCalledTimes(1);
			// The host must run the token source this agent used over SSH, not its own default.
			expect(service.updateAgent).toHaveBeenCalledExactlyOnceWith(
				'host-1',
				expect.objectContaining({ enableMaestroP: false, maestroPMode: 'dynamic' })
			);
			expect(requestFromRenderer).toHaveBeenCalledWith(
				mainWindow,
				'remote:updateSessionConfig',
				expect.objectContaining({
					args: [
						'agent-1',
						expect.objectContaining({ liftedTo: expect.objectContaining({ agentId: 'host-1' }) }),
					],
				})
			);
		});

		it('refuses a lift without an agent id', async () => {
			await expect(call('federation:lift', '')).rejects.toThrow(/agent id/);
		});

		describe('history', () => {
			it('deletes and validates an entry through the service', async () => {
				expect(await call('federation:historyDelete', 'a', 'x', 'h1')).toBe(true);
				expect(service.historyRemove).toHaveBeenCalledWith('a', 'x', 'h1');
				expect(await call('federation:historyUpdate', 'a', 'x', 'h1', { validated: false })).toBe(
					true
				);
				expect(service.historyUpdate).toHaveBeenCalledWith('a', 'x', 'h1', { validated: false });
			});

			it('refuses an edit with no entry id or no boolean validated', async () => {
				await expect(call('federation:historyDelete', 'a', 'x', '')).rejects.toThrow(/entry id/);
				await expect(
					call('federation:historyUpdate', 'a', 'x', 'h1', { summary: 'rewritten' })
				).rejects.toThrow(/validated/);
				expect(service.historyUpdate).not.toHaveBeenCalled();
			});

			describe('of an agent with History here from before the move', () => {
				const manager = getHistoryManager();
				const local = (id: string, hoursAgo: number, extra: Partial<HistoryEntry> = {}) =>
					({
						id,
						type: 'USER',
						timestamp: NOW - hoursAgo * HOUR,
						summary: id,
						projectPath: '/p',
						sessionId: 'agent-1',
						...extra,
					}) as HistoryEntry;
				type Page = { entries: HistoryEntry[]; total: number; hasMore: boolean };

				beforeEach(() => {
					// The pointer names the exact remote, as every move since writes it.
					sessions = [
						{
							...liftableAgent,
							liftedTo: { peer: 'old-label', agentId: 'x', at: 1, hostRemoteId: 'remote-1' },
						} as AgentRecord,
					];
					service.peers.mockReturnValue([
						{ peerId: 'a', remoteId: 'remote-1', connection: 'connected', agentCount: 1 },
					] as never);
					service.history.mockResolvedValue([
						{ ...peerHistory[0], sessionId: 'x' },
						{ ...peerHistory[2], sessionId: 'someone-else' },
					] as never);
					vi.spyOn(manager, 'getEntries').mockImplementation(async (id) =>
						id === 'agent-1'
							? [
									local('before-1', 3),
									// Also in the project's shared History the host serves: the copy here is edited here.
									local('h3', 30, { validated: true }),
									local('before-2', 40),
								]
							: []
					);
				});
				afterEach(() => vi.restoreAllMocks());

				it('pages, graphs, and jumps over both as one list, each entry once', async () => {
					for (const peer of ['a', { remoteId: 'remote-1' }]) {
						const page = (await call('federation:historyPage', peer, 'x', {
							pagination: { offset: 1, limit: 2 },
						})) as Page;
						expect(page.entries.map((entry) => entry.id)).toEqual(['before-1', 'h3']);
						expect(page).toMatchObject({ total: 4, hasMore: true });
						expect(page.entries[1].validated).toBe(true);
						// The panel opens a conversation of the host agent, where the tab is now.
						expect(page.entries.map((entry) => entry.sessionId)).toEqual(['x', 'x']);
					}
					expect(await call('federation:historyGraph', 'a', 'x', 12, null)).toMatchObject({
						totalCount: 4,
					});
					expect(await call('federation:historyOffset', 'a', 'x', NOW - 35 * HOUR, null)).toBe(3);
				});

				it('edits an entry on both sides, and answers true when either has it', async () => {
					const remove = vi.spyOn(manager, 'deleteEntry').mockResolvedValue(true);
					const update = vi.spyOn(manager, 'updateEntry').mockResolvedValue(false);
					service.historyRemove.mockResolvedValue(false);
					expect(await call('federation:historyDelete', 'a', 'x', 'before-1')).toBe(true);
					expect(remove).toHaveBeenCalledWith('agent-1', 'before-1');
					expect(await call('federation:historyUpdate', 'a', 'x', 'h1', { validated: true })).toBe(
						true
					);
					expect(update).toHaveBeenCalledWith('agent-1', 'h1', { validated: true });
				});
			});

			it('pages the service History newest first, after the lookback and the filters', async () => {
				const all = (await call('federation:historyPage', 'a', 'x')) as {
					entries: Array<{ id: string }>;
					total: number;
				};
				expect(service.history).toHaveBeenCalledWith('a', 'x');
				expect(all.entries.map((e) => e.id)).toEqual(['h1', 'h2', 'h3']);
				expect(all.total).toBe(3);

				const recent = (await call('federation:historyPage', 'a', 'x', {
					lookbackHours: 24,
					types: ['USER', 'NOT_A_TYPE'],
				})) as { entries: Array<{ id: string }> };
				expect(recent.entries.map((e) => e.id)).toEqual(['h1']);

				const local = (await call('federation:historyPage', 'a', 'x', {
					hostKey: '__local__',
				})) as { entries: Array<{ id: string }> };
				expect(local.entries.map((e) => e.id)).toEqual(['h2']);

				const page = (await call('federation:historyPage', 'a', 'x', {
					pagination: { offset: 1, limit: 1 },
				})) as { entries: Array<{ id: string }>; hasMore: boolean };
				expect(page.entries.map((e) => e.id)).toEqual(['h2']);
				expect(page.hasMore).toBe(true);
			});

			it('ignores a malformed query rather than refusing it', async () => {
				const loose = (await call('federation:historyPage', 'a', 'x', {
					lookbackHours: -5,
					types: 'USER',
					hostKey: '',
					pagination: { offset: -1, limit: 1.5 },
				})) as { entries: Array<{ id: string }> };
				expect(loose.entries.map((e) => e.id)).toEqual(['h1', 'h2', 'h3']);
				const none = (await call('federation:historyPage', 'a', 'x', 'garbage')) as {
					entries: unknown[];
				};
				expect(none.entries).toHaveLength(3);
			});

			it('graphs the History with the requested buckets and lookback', async () => {
				const graph = (await call('federation:historyGraph', 'a', 'x', 12, 24)) as {
					bucketCount: number;
					totalCount: number;
					userCount: number;
					autoCount: number;
					cueCount: number;
					cached: boolean;
					hostCounts: Record<string, number>;
				};
				expect(graph.bucketCount).toBe(12);
				expect(graph.totalCount).toBe(2);
				expect(graph).toMatchObject({ userCount: 1, autoCount: 1, cueCount: 0, cached: false });
				expect(graph.hostCounts).toEqual({ laptop: 1, __local__: 1 });
				const whole = (await call('federation:historyGraph', 'a', 'x', 'many', 'all')) as {
					bucketCount: number;
					totalCount: number;
				};
				expect(whole).toMatchObject({ bucketCount: 24, totalCount: 3 });
			});

			it('answers the offset a graph bar jumps to, on the list lookback and types', async () => {
				expect(await call('federation:historyOffset', 'a', 'x', NOW - 90 * 60_000, null)).toBe(1);
				expect(
					await call('federation:historyOffset', 'a', 'x', NOW - 90 * 60_000, null, ['USER'])
				).toBe(1);
				expect(await call('federation:historyOffset', 'a', 'x', NOW - 90 * 60_000, 24)).toBe(1);
				// Older than everything the lookback keeps: the last offset.
				expect(await call('federation:historyOffset', 'a', 'x', NOW - 40 * HOUR, 24)).toBe(1);
			});

			it('refuses a bad id or timestamp before the service is touched', async () => {
				await expect(call('federation:historyPage', '', 'x')).rejects.toThrow(/peer id/);
				await expect(call('federation:historyGraph', 'a', 7, 24, null)).rejects.toThrow(/agent id/);
				await expect(call('federation:historyOffset', 'a', 'x', 'now', null)).rejects.toThrow(
					/timestamp must be a number/
				);
				await expect(call('federation:historyOffset', 'a', 'x', Number.NaN, null)).rejects.toThrow(
					/timestamp must be a number/
				);
				expect(service.history).not.toHaveBeenCalled();
			});
		});

		it('refuses a missing id or a bad tail before the service is touched', async () => {
			await expect(call('federation:transcript', '', 'x', 't1')).rejects.toThrow(/peer id/);
			await expect(call('federation:transcript', 'a', 7, 't1')).rejects.toThrow(/agent id/);
			await expect(call('federation:transcript', 'a', 'x', undefined)).rejects.toThrow(/tab id/);
			await expect(call('federation:transcript', 'a', 'x', 't1', { tail: -1 })).rejects.toThrow(
				/whole number/
			);
			await expect(call('federation:transcript', 'a', 'x', 't1', { tail: 1.5 })).rejects.toThrow(
				/whole number/
			);
			await expect(call('federation:reconnect', '  ')).rejects.toThrow(/peer id/);
			expect(service.transcript).not.toHaveBeenCalled();
			expect(service.reconnect).not.toHaveBeenCalled();
		});
	});
});
