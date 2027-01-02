/**
 * @file federation-paired.test.ts
 * @description Unit tests for zero-SSH paired station CLI verbs (`maestro-cli federation
 * paired|unpair|pair ...|providers|models`) and `maestro-cli create-agent --station`.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import {
	FEDERATION_HEADLESS_MESSAGE,
	FEDERATION_PAIR_TIMEOUT_MS,
	FEDERATION_REMOTE_QUERY_TIMEOUT_MS,
	federationModels,
	federationPairCancel,
	federationDevices,
	federationLinkAgents,
	federationLinks,
	federationNetworkAccess,
	federationPaired,
	federationPairImport,
	federationPairRequest,
	federationPairStart,
	federationPairStatus,
	federationPairStop,
	federationPairSubmit,
	federationProviders,
	federationUnpair,
	formatFederationProviders,
	formatPairedStations,
	formatPairState,
} from '../../../cli/commands/federation';
import { createAgent } from '../../../cli/commands/create-agent';
import { UnsupportedCommandError, withMaestroClient } from '../../../cli/services/maestro-client';
import { AGENT_CREATION_CLI_TIMEOUT_MS } from '../../../shared/agentConstants';
import type {
	FederationCommandResult,
	PairedStationConfig,
} from '../../../shared/federationCommands';
import type { DiscoveryPairingState } from '../../../shared/lite-discovery';

const PAIRED_STUDIO: PairedStationConfig = {
	stationId: 'paired:station-1',
	displayName: 'Mac Studio',
	instanceId: 'inst-studio-1',
	transport: {
		kind: 'tailscale',
		origin: 'http://100.64.0.10:4123',
		tailscaleNodeId: 'node-studio',
	},
	enabled: true,
	createdAt: 1_700_000_000_000,
};

const PAIR_STATE_DISCOVERING: DiscoveryPairingState = {
	discovery: {
		running: true,
		generation: 2,
		candidates: [
			{
				key: 'host:inst-studio-1',
				id: 'inst-studio-1',
				name: 'Mac Studio',
				endpoint: 'http://100.64.0.10:4123',
				source: 'tailscale',
				expiresAt: 1_700_000_060_000,
				availability: 'ready',
			},
		],
		errors: [],
		sources: {
			tailscale: { status: 'ready', message: '1 host found' },
		},
	},
	pairing: {
		phase: 'pin-issued',
		instanceId: 'inst-studio-1',
		hostKey: 'hk-123',
	},
};

type Sent = { payload: Record<string, unknown>; responseType: string; timeoutMs?: number };

function mockDesktop(answer: FederationCommandResult | Error): Sent[] {
	const sent: Sent[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn(
				(payload: Record<string, unknown>, responseType: string, timeoutMs?: number) => {
					sent.push({
						payload,
						responseType,
						...(timeoutMs !== undefined ? { timeoutMs } : {}),
					});
					return answer instanceof Error
						? Promise.reject(answer)
						: Promise.resolve({ type: 'federation_command_result', ...answer });
				}
			),
		} as never)
	);
	return sent;
}

describe('federation paired, pairing, providers, models, and create-agent --station', () => {
	const spies = useCliProcessSpies({
		exitBehavior: (code) => {
			throw new Error(`__exit__${code}`);
		},
	});
	const printed = () => spies.consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');
	const printedErrors = () =>
		spies.consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n');
	const lastJson = () => JSON.parse(String(spies.consoleSpy.mock.calls.at(-1)![0]));

	describe('federation paired & unpair', () => {
		it('lists paired stations in human-readable and JSON modes', async () => {
			const sent = mockDesktop({ success: true, pairedStations: [PAIRED_STUDIO] });
			await federationPaired({});

			expect(sent).toEqual([
				{
					payload: { type: 'federation_command', action: 'paired-list' },
					responseType: 'federation_command_result',
				},
			]);
			expect(printed()).toContain('Mac Studio');
			expect(printed()).toContain('paired:station-1');
			expect(printed()).toContain('tailscale');
			expect(printed()).toContain('http://100.64.0.10:4123');
			expect(printed()).toContain('enabled');

			await federationPaired({ json: true });
			expect(lastJson()).toEqual({ success: true, pairedStations: [PAIRED_STUDIO] });
		});

		it('prints guidance when no paired stations exist', () => {
			expect(formatPairedStations([])).toContain('maestro-cli federation pair start');
		});

		it('unpairs a station by station ID and reports removed status', async () => {
			const sent = mockDesktop({ success: true, removed: true });
			await federationUnpair('paired:station-1', {});

			expect(sent).toEqual([
				{
					payload: {
						type: 'federation_command',
						action: 'paired-remove',
						remoteId: 'paired:station-1',
					},
					responseType: 'federation_command_result',
				},
			]);
			expect(printed()).toContain('Unpaired station paired:station-1');

			mockDesktop({ success: true, removed: false });
			await federationUnpair('paired:missing', { json: true });
			expect(lastJson()).toEqual({
				success: true,
				stationId: 'paired:missing',
				removed: false,
			});
		});

		it('reports headless host error cleanly', async () => {
			mockDesktop(new UnsupportedCommandError('federation_command', 'headless'));
			await expect(federationPaired({ json: true })).rejects.toThrow('__exit__1');
			expect(lastJson()).toEqual({ success: false, error: FEDERATION_HEADLESS_MESSAGE });
		});
	});

	describe('federation pair subcommands', () => {
		it('formats discovery candidates, sources, and pairing phase cleanly', () => {
			const text = formatPairState(PAIR_STATE_DISCOVERING);
			expect(text).toContain('Discovery:');
			expect(text).toContain('generation 2');
			expect(text).toContain('tailscale: ready - 1 host found');
			expect(text).toContain('key=host:inst-studio-1');
			expect(text).toContain('pin-issued');
			expect(text).toContain('instance=inst-studio-1');
		});

		it('sends pair-status, pair-start, pair-stop, pair-import, pair-request, pair-submit, pair-cancel', async () => {
			let sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairStatus({ json: true });
			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'pair-status' });
			expect(lastJson()).toEqual({ success: true, pairState: PAIR_STATE_DISCOVERING });

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairStart({ tailscale: false, lan: true });
			expect(sent[0]).toEqual({
				payload: {
					type: 'federation_command',
					action: 'pair-start',
					tailscale: false,
					lan: true,
				},
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_PAIR_TIMEOUT_MS,
			});

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairStop({});
			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'pair-stop' });

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairImport('https://host.trycloudflare.com', {});
			expect(sent[0]).toEqual({
				payload: {
					type: 'federation_command',
					action: 'pair-import',
					invitation: 'https://host.trycloudflare.com',
				},
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_PAIR_TIMEOUT_MS,
			});

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairRequest('host:inst-studio-1', {
				generation: '2',
				name: 'Mac Studio',
			});
			expect(sent[0]).toEqual({
				payload: {
					type: 'federation_command',
					action: 'pair-request',
					key: 'host:inst-studio-1',
					generation: 2,
					name: 'Mac Studio',
				},
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_PAIR_TIMEOUT_MS,
			});

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairSubmit('654321', { json: true });
			expect(sent[0]).toEqual({
				payload: {
					type: 'federation_command',
					action: 'pair-submit',
					pin: '654321',
				},
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_PAIR_TIMEOUT_MS,
			});

			sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });
			await federationPairCancel({});
			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'pair-cancel' });
		});

		it('validates --generation and --name before sending pair-request', async () => {
			const sent = mockDesktop({ success: true, pairState: PAIR_STATE_DISCOVERING });

			await expect(
				federationPairRequest('host:inst-1', { generation: 'abc', name: 'Studio', json: true })
			).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('--generation');
			expect(sent).toEqual([]);

			await expect(
				federationPairRequest('host:inst-1', { generation: 1, name: '   ', json: true })
			).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('--name');
			expect(sent).toEqual([]);
		});
	});

	describe('federation providers & models', () => {
		it('lists remote providers in human and JSON modes', async () => {
			const providers = [
				{ id: 'claude-code', name: 'Claude Code', available: true, version: '2.1.0' },
				{
					id: 'codex',
					name: 'Codex',
					available: false,
					unavailableReason: 'Binary not found',
				},
			];
			const sent = mockDesktop({ success: true, providers });
			await federationProviders('Mac Studio', {});

			expect(sent[0]).toEqual({
				payload: { type: 'federation_command', action: 'providers', peer: 'Mac Studio' },
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_REMOTE_QUERY_TIMEOUT_MS,
			});
			expect(printed()).toContain('claude-code');
			expect(printed()).toContain('v2.1.0');
			expect(printed()).toContain('Binary not found');

			await federationProviders('Mac Studio', { json: true });
			expect(lastJson()).toEqual({ success: true, peer: 'Mac Studio', providers });
			expect(formatFederationProviders([])).toBe('No providers reported.');
		});

		it('lists remote models with optional --refresh', async () => {
			const models = ['claude-sonnet-4-5', 'claude-opus-4-1'];
			const sent = mockDesktop({ success: true, models });

			await federationModels('paired:station-1', 'claude-code', { refresh: true });
			expect(sent[0]).toEqual({
				payload: {
					type: 'federation_command',
					action: 'models',
					peer: 'paired:station-1',
					provider: 'claude-code',
					refresh: true,
				},
				responseType: 'federation_command_result',
				timeoutMs: FEDERATION_REMOTE_QUERY_TIMEOUT_MS,
			});
			expect(printed()).toContain('claude-sonnet-4-5');
			expect(printed()).toContain('claude-opus-4-1');

			await federationModels('paired:station-1', 'claude-code', { json: true });
			expect(lastJson()).toEqual({
				success: true,
				peer: 'paired:station-1',
				provider: 'claude-code',
				models,
			});
		});

		it('exits 1 when the desktop rejects providers or models', async () => {
			mockDesktop({ success: false, error: 'Peer "nope" is not connected.' });
			await expect(federationProviders('nope', {})).rejects.toThrow('__exit__1');
			expect(printedErrors()).toContain('not connected');
		});
	});

	describe('create-agent --station', () => {
		it('routes to federation_command create-agent with 60s+ timeout and prints created agent', async () => {
			const createdAgent = {
				id: 'remote-agent-42',
				name: 'Station Worker',
				toolType: 'claude-code',
				cwd: '/srv/project',
				aiTabs: [],
			};
			const sent = mockDesktop({ success: true, createdAgent });

			await createAgent('Station Worker', {
				cwd: '/srv/project',
				type: 'claude-code',
				station: 'paired:station-1',
				model: 'claude-sonnet-4-5',
				effort: 'high',
				env: ['API_MODE=staging'],
				json: true,
			});

			expect(sent).toEqual([
				{
					payload: {
						type: 'federation_command',
						action: 'create-agent',
						peer: 'paired:station-1',
						createInput: {
							name: 'Station Worker',
							provider: 'claude-code',
							cwd: '/srv/project',
							model: 'claude-sonnet-4-5',
							effort: 'high',
							env: { API_MODE: 'staging' },
						},
					},
					responseType: 'federation_command_result',
					timeoutMs: AGENT_CREATION_CLI_TIMEOUT_MS + 15_000,
				},
			]);
			expect(lastJson()).toEqual({
				success: true,
				station: 'paired:station-1',
				agentId: 'remote-agent-42',
				name: 'Station Worker',
				type: 'claude-code',
				cwd: '/srv/project',
				agent: createdAgent,
			});

			await createAgent('Station Worker', {
				cwd: '/srv/project',
				type: 'claude-code',
				station: 'Mac Studio',
			});
			expect(printed()).toContain(
				'Created agent "Station Worker" (claude-code) on station "Mac Studio"'
			);
			expect(printed()).toContain('ID: remote-agent-42');
		});

		it('rejects --station combined with --ssh-remote or --ssh-cwd before touching the bridge', async () => {
			const sent = mockDesktop({ success: true });

			await expect(
				createAgent('Bad', {
					cwd: '/srv/app',
					type: 'claude-code',
					station: 'paired:station-1',
					sshRemote: 'remote-1',
					json: true,
				})
			).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('--station cannot be combined');
			expect(sent).toEqual([]);

			await expect(
				createAgent('Bad', {
					cwd: '/srv/app',
					type: 'claude-code',
					station: 'paired:station-1',
					sshCwd: '/other',
					json: true,
				})
			).rejects.toThrow('__exit__1');
			expect(lastJson().error).toContain('--station cannot be combined');
			expect(sent).toEqual([]);
		});

		it('exits 1 when the remote station rejects agent creation', async () => {
			mockDesktop({ success: false, error: 'Directory /nope does not exist on remote host.' });
			await expect(
				createAgent('Bad Cwd', {
					cwd: '/nope',
					type: 'claude-code',
					station: 'paired:station-1',
					json: true,
				})
			).rejects.toThrow('__exit__1');
			expect(lastJson()).toEqual({
				success: false,
				error: 'Directory /nope does not exist on remote host.',
			});
		});
	});

	describe('federation devices & network-access', () => {
		const laptop = { id: 'laptop-id', name: 'Laptop', createdAt: 1, networkAccess: false };

		it('lists the computers paired with this one and their network access', async () => {
			mockDesktop({ success: true, devices: [laptop] });
			await federationDevices({});
			expect(printed()).toMatch(/Laptop.*laptop-id.*network access.*off/);
			await federationDevices({ json: true });
			expect(lastJson()).toEqual({ success: true, devices: [laptop] });
		});

		it('waits long enough for the owner to answer, and reports a refusal', async () => {
			const sent = mockDesktop({ success: true, devices: [{ ...laptop, networkAccess: true }] });
			await federationNetworkAccess('laptop-id', 'on', {});
			expect(sent[0]).toMatchObject({
				payload: { action: 'device-network-access', deviceId: 'laptop-id', allowed: true },
				timeoutMs: 130_000,
			});
			expect(printed()).toContain('Network access for Laptop is on');

			mockDesktop({ success: false, error: 'The owner of this computer chose to keep it off.' });
			await expect(federationNetworkAccess('laptop-id', 'on', {})).rejects.toThrow('__exit__1');
			expect(printedErrors()).toContain('keep it off');
		});
	});

	describe('federation links & link-agents', () => {
		const link = {
			id: 'paired:station-1',
			computer: 'Mac Studio',
			pairedAs: 'station' as const,
			allowed: true,
			status: 'on' as const,
			agents: [{ id: 'far-1', name: 'Builder', toolType: 'codex' }],
		};

		it('lists each linked computer with its state and the agents it shares', async () => {
			const sent = mockDesktop({ success: true, agentLinks: [link] });
			await federationLinks({});
			expect(sent[0].payload).toEqual({ type: 'federation_command', action: 'agent-links' });
			for (const word of ['Mac Studio', 'paired:station-1', 'far-1', 'Builder'])
				expect(printed()).toContain(word);
			await federationLinks({ json: true });
			expect(lastJson()).toEqual({ success: true, links: [link] });
		});

		it('sets this side, waits long enough for the owner, and says when the other side is off', async () => {
			const sent = mockDesktop({
				success: true,
				agentLinks: [{ ...link, status: 'waiting', agents: [] }],
			});
			await federationLinkAgents(link.id, 'on', {});
			expect(sent[0]).toMatchObject({
				payload: { action: 'agent-link-set', linkId: link.id, allowed: true },
				timeoutMs: 130_000,
			});
			expect(printed()).toContain('Agent link with Mac Studio: waiting');
			await expect(federationLinkAgents(link.id, 'yes', {})).rejects.toThrow('__exit__1');
			expect(sent).toHaveLength(1);
		});
	});
});
