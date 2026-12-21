/**
 * @file federation.test.ts
 * @description Tests for `maestro-cli federation peers|reconnect|agents|add|...`, the CLI half of
 * the desktop's Federation peer mirror. Each sends `federation_command` to the desktop and prints
 * its answer.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import {
	FEDERATION_AUTO_RUN_TIMEOUT_MS,
	FEDERATION_HEADLESS_MESSAGE,
	FEDERATION_RECONNECT_TIMEOUT_MS,
	federationAdd,
	federationAgents,
	federationAuto,
	federationAutoRun,
	federationConflicts,
	federationPeers,
	federationReconnect,
	federationResolve,
	federationStation,
	formatFederationPeers,
	formatHostedAgents,
	formatSettingsConflicts,
} from '../../../cli/commands/federation';
import { UnsupportedCommandError, withMaestroClient } from '../../../cli/services/maestro-client';
import type {
	FederationCommandResult,
	HostedAgentListing,
	HostedSettingsConflictSummary,
} from '../../../shared/federationCommands';
import type { MirrorPeerSummary } from '../../../shared/maestro-lib/client/peer-mirror';

const BUILDBOX: MirrorPeerSummary = {
	peerId: 'buildbox',
	remoteId: 'remote-1',
	name: 'buildbox',
	connection: 'connected',
	agentCount: 3,
};
const GPU: MirrorPeerSummary = {
	peerId: 'remote-2',
	remoteId: 'remote-2',
	name: 'gpu',
	connection: 'host-down',
	error: 'No host is running on gpu.\nStart it with: maestro-cli remote-host start gpu',
	agentCount: 1,
};

type Sent = { payload: Record<string, unknown>; responseType: string; timeoutMs?: number };

function mockDesktop(answer: FederationCommandResult | Error): Sent[] {
	const sent: Sent[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn(
				(payload: Record<string, unknown>, responseType: string, timeoutMs?: number) => {
					sent.push({ payload, responseType, ...(timeoutMs ? { timeoutMs } : {}) });
					return answer instanceof Error
						? Promise.reject(answer)
						: Promise.resolve({ type: 'federation_command_result', ...answer });
				}
			),
		} as never)
	);
	return sent;
}

describe('federation command', () => {
	const printed = () => spies.consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');
	const printedErrors = () =>
		spies.consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n');
	const lastJson = () => JSON.parse(String(spies.consoleSpy.mock.calls.at(-1)![0]));

	const spies = useCliProcessSpies({
		exitBehavior: (code) => {
			throw new Error(`__exit__${code}`);
		},
	});

	it('sends a station update by SSH remote ID and prints the resulting links', async () => {
		const stations = [
			{
				remoteId: 'remote-1',
				name: 'buildbox',
				collapsed: false,
				connection: 'connected' as const,
			},
		];
		const sent = mockDesktop({ success: true, stations });
		await federationStation({ action: 'link-station', remoteId: 'remote-1' }, { json: true });

		expect(sent).toEqual([
			{
				payload: { type: 'federation_command', action: 'link-station', remoteId: 'remote-1' },
				responseType: 'federation_command_result',
			},
		]);
		expect(lastJson()).toEqual(stations);
	});

	it('targets a station subgroup by its host group ID and reports the resulting state', async () => {
		const stations = [
			{
				remoteId: 'remote-1',
				name: 'buildbox',
				collapsed: false,
				connection: 'connected' as const,
				groups: [{ id: 'group-1', name: 'Research', collapsed: true, parentGroupId: 'group-2' }],
			},
		];
		const sent = mockDesktop({ success: true, stations });
		await federationStation(
			{ action: 'collapse-station', remoteId: 'remote-1', group: 'group-1' },
			{}
		);
		expect(sent).toEqual([
			{
				payload: {
					type: 'federation_command',
					action: 'collapse-station-group',
					remoteId: 'remote-1',
					group: 'group-1',
				},
				responseType: 'federation_command_result',
			},
		]);
		expect(printed()).toContain('Research (group-1)  collapsed  parent: group-2');
	});

	it.each(['collapse-station', 'expand-station'] as const)(
		'fails a subgroup %s on an older desktop without falling back to the root action',
		async (action) => {
			const wireAction = `${action}-group`;
			const sent = mockDesktop({
				success: false,
				error: `Unknown federation action: ${wireAction}`,
			});
			await expect(
				federationStation({ action, remoteId: 'remote-1', group: 'group-1' }, { json: true })
			).rejects.toThrow('__exit__1');
			expect(sent.map((call) => call.payload)).toEqual([
				{ type: 'federation_command', action: wireAction, remoteId: 'remote-1', group: 'group-1' },
			]);
			expect(lastJson()).toMatchObject({ success: false });
		}
	);

	it.each(['collapse-station', 'expand-station'] as const)(
		'keeps the existing %s wire action for station roots',
		async (action) => {
			const sent = mockDesktop({ success: true, stations: [] });
			await federationStation({ action, remoteId: 'remote-1' }, {});
			expect(sent.map((call) => call.payload)).toEqual([
				{ type: 'federation_command', action, remoteId: 'remote-1' },
			]);
		}
	);

	describe('federation peers', () => {
		it('sends a peers federation_command and prints each peer', async () => {
			const sent = mockDesktop({ success: true, peers: [BUILDBOX, GPU] });

			await federationPeers({});

			expect(sent).toEqual([
				{
					payload: { type: 'federation_command', action: 'peers' },
					responseType: 'federation_command_result',
				},
			]);
			expect(printed()).toContain('buildbox');
			expect(printed()).toContain('connected');
			expect(printed()).toContain('3 agents');
			expect(printed()).toContain('remote-2');
			expect(printed()).toContain('(gpu)');
			expect(printed()).toContain('1 agent');
			expect(printed()).toContain('  Start it with: maestro-cli remote-host start gpu');
		});

		it('prints the peers as JSON', async () => {
			mockDesktop({ success: true, peers: [BUILDBOX] });

			await federationPeers({ json: true });

			expect(lastJson()).toEqual({ success: true, peers: [BUILDBOX] });
		});

		it('says how to install a host when nothing is mirrored', async () => {
			mockDesktop({ success: true, peers: [] });

			await federationPeers({});

			expect(printed()).toContain('maestro-cli remote-host install <ssh-remote> --start');
		});

		it('exits 1 with the desktop refusal (Federation off)', async () => {
			mockDesktop({ success: false, error: 'Federation is turned off.' });

			await expect(federationPeers({})).rejects.toThrow('__exit__1');
			expect(printedErrors()).toContain('Federation is turned off.');
		});

		it('explains that a headless host mirrors no peers', async () => {
			mockDesktop(new UnsupportedCommandError('federation_command', 'headless'));

			await expect(federationPeers({ json: true })).rejects.toThrow('__exit__1');
			expect(lastJson()).toEqual({ success: false, error: FEDERATION_HEADLESS_MESSAGE });
		});
	});

	describe('federation reconnect', () => {
		it('sends the peer ref with the reconnect timeout and prints the peer', async () => {
			const sent = mockDesktop({ success: true, peer: BUILDBOX });

			await federationReconnect('BuildBox', {});

			expect(sent).toEqual([
				{
					payload: { type: 'federation_command', action: 'reconnect', peer: 'BuildBox' },
					responseType: 'federation_command_result',
					timeoutMs: FEDERATION_RECONNECT_TIMEOUT_MS,
				},
			]);
			expect(printed()).toContain('Reconnected buildbox');
			expect(printed()).toContain('3 agents');
		});

		it('prints the failed peer and exits 1', async () => {
			mockDesktop({ success: false, error: 'No host is running on gpu.', peer: GPU });

			await expect(federationReconnect('gpu', {})).rejects.toThrow('__exit__1');
			expect(printedErrors()).toContain('host-down');
			expect(printedErrors()).toContain('No host is running on gpu.');
		});

		it('prints the whole reply as JSON, and exits 1 on failure', async () => {
			mockDesktop({ success: true, peer: BUILDBOX });
			await federationReconnect('buildbox', { json: true });
			expect(lastJson()).toEqual({ success: true, peer: BUILDBOX });

			mockDesktop({ success: false, error: 'Not a mirrored peer: nope' });
			await expect(federationReconnect('nope', { json: true })).rejects.toThrow('__exit__1');
			expect(lastJson()).toEqual({ success: false, error: 'Not a mirrored peer: nope' });
		});
	});

	describe('formatFederationPeers', () => {
		it('adds the sync time when the peer has one', () => {
			expect(formatFederationPeers([{ ...BUILDBOX, lastSyncAt: Date.now() }])).toContain('synced');
			expect(formatFederationPeers([BUILDBOX])).not.toContain('synced');
		});
	});

	describe('federation auto', () => {
		const snapshot = {
			autoMove: true,
			running: false,
			lastPassAt: Date.now(),
			remotes: [
				{
					remoteId: 'r1',
					name: 'build-box',
					state: 'ready' as const,
					service: 'systemd user service: runs the host.',
					at: 1,
				},
			],
			agents: [
				{
					agentId: 'a1',
					agentName: 'Docs',
					remoteId: 'r1',
					state: 'blocked' as const,
					reason: 'Claude Code is not available.',
					fix: 'Install Claude Code.',
					at: 1,
				},
			],
		};

		it('prints each remote and agent with its fix, and exits 1 when something needs you', async () => {
			const sent = mockDesktop({ success: true, auto: snapshot });

			await federationAuto({});

			expect(sent[0].payload).toMatchObject({ type: 'federation_command', action: 'auto-status' });
			const text = printed();
			expect(text).toContain('build-box');
			expect(text).toContain('Service: systemd user service: runs the host.');
			expect(text).toContain('Docs');
			expect(text).toContain('To fix: Install Claude Code.');
			expect(process.exitCode).toBe(1);
			process.exitCode = undefined;
		});

		it('exits 1 for a running host that still needs a person', async () => {
			mockDesktop({
				success: true,
				auto: {
					...snapshot,
					agents: [],
					remotes: [
						{ ...snapshot.remotes[0], needsYou: true, fix: 'Run sudo loginctl enable-linger u.' },
					],
				},
			});

			await federationAuto({});

			expect(printed()).toContain('Run sudo loginctl enable-linger u.');
			expect(process.exitCode).toBe(1);
			process.exitCode = undefined;
		});

		it('runs a pass with a long timeout and prints the JSON', async () => {
			const sent = mockDesktop({ success: true, auto: { ...snapshot, agents: [] } });

			await federationAutoRun({ json: true });

			expect(sent[0]).toMatchObject({
				payload: { action: 'auto-run' },
				timeoutMs: FEDERATION_AUTO_RUN_TIMEOUT_MS,
			});
			expect(lastJson()).toMatchObject({ autoMove: true, agents: [] });
			expect(process.exitCode).toBeUndefined();
		});

		it('reports the agents that came home this launch, with what an offline one may miss', async () => {
			const comeHome = {
				startedAt: 1,
				finishedAt: 2,
				agents: [
					{ id: 'a1', name: 'Docs', from: 'box:h1', result: 'online' as const, notices: [] },
					{
						id: 'a2',
						name: 'Api',
						from: 'box:h2',
						result: 'offline' as const,
						missing: { peer: 'box', hostAgentId: 'h2', movedAt: 1 },
						notices: ['The host was not contacted. Its SSH remote is disabled.'],
					},
				],
			};
			mockDesktop({
				success: true,
				auto: { autoMove: false, running: false, remotes: [], agents: [], comeHome },
			});

			await federationAuto({});

			const text = printed();
			expect(text).toContain('Moved back from a host this launch: 2 agents moved back');
			expect(text).toContain('"Docs" is an SSH agent again, with its conversations from box.');
			expect(text).toMatch(/"Api" .*still on box, as agent h2\..*SSH remote is disabled/);
			expect(text).not.toContain('Nothing to do');
			// Back offline is told, not a failure: nothing needs a person.
			expect(process.exitCode).toBeUndefined();
		});

		it('exits 1 while an agent the job could not bring home is still on a host', async () => {
			mockDesktop({
				success: true,
				auto: {
					autoMove: false,
					running: false,
					remotes: [],
					agents: [],
					comeHome: {
						startedAt: 1,
						finishedAt: 2,
						agents: [
							{ id: 'a1', name: 'Docs', from: 'box:h1', result: 'failed', notices: ['refused'] },
						],
					},
				},
			});

			await federationAuto({});

			expect(printed()).toContain('"Docs" is still on box');
			expect(process.exitCode).toBe(1);
			process.exitCode = undefined;
		});
	});

	describe('federation conflicts', () => {
		const waiting: HostedSettingsConflictSummary = {
			agent: 'buildbox:a1',
			peerId: 'buildbox',
			agentId: 'a1',
			agentName: 'Docs',
			conflicts: [
				{
					id: 'nudgeMessage',
					label: 'Nudge message',
					local: 'mine',
					host: 'theirs',
					mergeable: true,
					firstSync: false,
				},
			],
		};

		it('lists the waiting fields with both values, and exits 1', async () => {
			const sent = mockDesktop({ success: true, conflicts: [waiting] });

			await federationConflicts({});

			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'conflicts' });
			expect(printed()).toContain('Docs  (buildbox:a1)');
			expect(printed()).toContain('nudgeMessage: Nudge message  [mergeable]');
			expect(printed()).toContain('host:  theirs');
			expect(printed()).toContain('local: mine');
			expect(process.exitCode).toBe(1);
			process.exitCode = undefined;
		});

		it('says every hosted agent matches when nothing waits', () => {
			expect(formatSettingsConflicts([])).toBe('Every hosted agent matches its host.');
		});

		it('settles one field with the side to take', async () => {
			const sent = mockDesktop({ success: true, conflicts: [{ ...waiting, conflicts: [] }] });

			await federationResolve('buildbox:a1', 'nudgeMessage', { take: 'host' });

			expect(sent[0].payload).toEqual({
				type: 'federation_command',
				action: 'resolve-conflict',
				agent: 'buildbox:a1',
				field: 'nudgeMessage',
				take: 'host',
			});
			expect(printed()).toContain('Every hosted agent matches its host.');
			expect(process.exitCode).toBeUndefined();
		});

		it('sends a merged value', async () => {
			const sent = mockDesktop({ success: true, conflicts: [] });

			await federationResolve('buildbox:a1', 'nudgeMessage', { value: 'both' });

			expect(sent[0].payload).toMatchObject({ take: 'value', value: 'both' });
		});

		it('refuses a resolve with no side before asking the desktop', async () => {
			const sent = mockDesktop({ success: true });

			await expect(federationResolve('buildbox:a1', 'nudgeMessage', {})).rejects.toThrow(
				'__exit__1'
			);
			expect(sent).toEqual([]);
		});
	});

	describe('federation agents', () => {
		const listings: HostedAgentListing[] = [
			{
				peerId: 'buildbox',
				peerName: 'buildbox',
				agentId: 'a1',
				ref: 'buildbox:a1',
				name: 'Docs',
				toolType: 'claude-code',
				addedAs: 'local-1',
			},
			{
				peerId: 'buildbox',
				peerName: 'buildbox',
				agentId: 'a2',
				ref: 'buildbox:a2',
				name: 'Scratch',
				toolType: 'codex',
				hostGroupName: 'Experiments',
			},
			{
				peerId: 'remote-2',
				peerName: 'gpu',
				agentId: 'g1',
				ref: 'remote-2:g1',
				name: 'Trainer',
				toolType: 'claude-code',
			},
		];

		it('lists each host agent per peer, marks the ones in the Left Bar, and says how to add', () => {
			const text = formatHostedAgents(listings);
			expect(text).toContain('buildbox');
			expect(text).toContain('Docs  buildbox:a1');
			expect(text).toMatch(/Docs {2}buildbox:a1 {2}.*in Left Bar/);
			expect(text).toMatch(/Scratch {2}buildbox:a2 {2}.*not added.*\[Experiments\]/);
			expect(text).toContain('(gpu)');
			expect(text).toContain('maestro-cli federation add <peer:agent>');
			expect(formatHostedAgents([])).toContain('maestro-cli federation peers');
		});

		it('filters by peer and to the agents not added, and prints JSON', async () => {
			const sent = mockDesktop({ success: true, hostedAgents: listings });

			await federationAgents({ json: true, peer: 'buildbox', notAdded: true });

			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'hosted-agents' });
			expect(lastJson()).toEqual({ success: true, agents: [listings[1]] });
		});
	});

	describe('federation add', () => {
		it('sends the agent with only the options given and prints the new row', async () => {
			const sent = mockDesktop({
				success: true,
				added: { id: 'local-9', name: 'Scratch', ref: 'buildbox:a2', groupId: 'g1' },
			});

			await federationAdd('buildbox:a2', { group: 'Work', background: true });

			expect(sent[0].payload).toEqual({
				type: 'federation_command',
				action: 'add-agent',
				agent: 'buildbox:a2',
				group: 'Work',
				background: true,
			});
			expect(printed()).toContain('Added "Scratch" (buildbox:a2) to the Left Bar');
			expect(printed()).toContain('local-9');
		});

		it('exits 1 with the desktop refusal', async () => {
			mockDesktop({ success: false, error: 'buildbox:a1 is in the Left Bar already, as "Docs".' });

			await expect(federationAdd('buildbox:a1', {})).rejects.toThrow('__exit__1');
			expect(printedErrors()).toContain('in the Left Bar already');
		});
	});
});
