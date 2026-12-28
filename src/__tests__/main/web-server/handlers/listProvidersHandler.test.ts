/**
 * @file listProvidersHandler.test.ts
 * @description Tests for the list_providers WebSocket handler behind
 * `maestro-cli list providers`. It must run the detection the New Agent dialog
 * runs, and a `--recheck` must be that dialog's refresh, not a second copy.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/agents/provider-detection', () => ({
	detectProviders: vi.fn(),
	refreshProviders: vi.fn(),
}));

const settings = vi.hoisted(() => ({ encoreFeatures: undefined as unknown }));

vi.mock('../../../../main/stores/getters', () => ({
	getSshRemoteById: vi.fn(),
	getSettingsStore: () => ({ get: () => settings.encoreFeatures }),
}));

import { handleListProviders } from '../../../../main/web-server/handlers/messageHandlers/providers';
import { detectProviders, refreshProviders } from '../../../../main/agents/provider-detection';
import { getSshRemoteById } from '../../../../main/stores/getters';
import { PICKABLE_AGENT_IDS } from '../../../../shared/agentMetadata';

const detector = { detectAgents: vi.fn(), getCustomPaths: vi.fn(() => ({})) };

function makeCtx() {
	return {
		send: vi.fn(),
		sendError: vi.fn(),
		reportHandlerError: vi.fn(),
		callbacks: { getDebugPackageDeps: () => ({ getAgentDetector: () => detector }) },
	};
}

const client = { id: 'c1', connectedAt: 0, cli: true } as never;

const DETECTED = [
	{ id: 'terminal', name: 'Terminal', binaryName: 'bash', available: true, hidden: true },
	{
		id: 'claude-code',
		name: 'Claude Code',
		binaryName: 'claude',
		available: true,
		path: '/usr/local/bin/claude',
		snapshot: { status: 'ok', version: '2.1.0', lastProbedAt: 1 },
	},
	{ id: 'codex', name: 'Codex', binaryName: 'codex', available: false },
];

const CLAUDE_ROW = {
	id: 'claude-code',
	name: 'Claude Code',
	binaryName: 'claude',
	available: true,
	path: '/usr/local/bin/claude',
	customPath: null,
	status: 'ok',
	version: '2.1.0',
	error: null,
};

const CODEX_ROW = {
	id: 'codex',
	name: 'Codex',
	binaryName: 'codex',
	available: false,
	path: null,
	customPath: null,
	status: null,
	version: null,
	error: null,
};

describe('handleListProviders', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		detector.getCustomPaths.mockReturnValue({});
		settings.encoreFeatures = undefined;
	});

	it('runs the shared detection and replies with every listed provider', async () => {
		vi.mocked(detectProviders).mockResolvedValue(DETECTED);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers', requestId: 'r1' });

		const [deps, options] = vi.mocked(detectProviders).mock.calls[0];
		expect(options).toEqual({ sshRemoteId: undefined });
		// The detector and SSH lookup are the app's own, not a second copy.
		expect(deps.getAgentDetector()).toBe(detector);
		expect(deps.getSshRemote).toBe(getSshRemoteById);
		expect(refreshProviders).not.toHaveBeenCalled();
		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'list_providers_result',
			success: true,
			sshRemoteId: null,
			recheck: false,
			// The hidden internal terminal is not a provider anyone can pick.
			providers: [CLAUDE_ROW, CODEX_ROW],
			debugInfo: null,
			requestId: 'r1',
		});
	});

	it('rechecks one provider through the refresh New Agent runs, and returns why it is missing', async () => {
		const debugInfo = {
			agentId: 'codex',
			available: false,
			path: null,
			binaryName: 'codex',
			envPath: '/usr/bin:/bin',
			homeDir: '/home/dev',
			platform: 'linux',
			whichCommand: 'which',
			error: 'which codex failed (exit code 1): Binary not found in PATH',
		};
		vi.mocked(refreshProviders).mockResolvedValue({ agents: DETECTED, debugInfo });
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, {
			type: 'list_providers',
			agentId: 'codex',
			recheck: true,
		});

		expect(vi.mocked(refreshProviders).mock.calls[0][1]).toEqual({
			agentId: 'codex',
			sshRemoteId: undefined,
		});
		expect(detectProviders).not.toHaveBeenCalled();
		expect(ctx.send.mock.calls[0][1]).toMatchObject({
			success: true,
			recheck: true,
			providers: [CODEX_ROW],
			debugInfo,
		});
	});

	it('rechecks every provider when none is named', async () => {
		vi.mocked(refreshProviders).mockResolvedValue({ agents: DETECTED, debugInfo: null });
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers', recheck: true });

		expect(vi.mocked(refreshProviders).mock.calls[0][1]).toEqual({
			agentId: undefined,
			sshRemoteId: undefined,
		});
		expect(ctx.send.mock.calls[0][1].providers).toEqual([CLAUDE_ROW, CODEX_ROW]);
	});

	it('reports the Settings path even when detection fell back to PATH', async () => {
		// Settings points Codex at a file that is gone; detection found Codex on PATH.
		detector.getCustomPaths.mockReturnValue({ codex: '/opt/missing/codex' });
		vi.mocked(detectProviders).mockResolvedValue([
			{ id: 'codex', name: 'Codex', binaryName: 'codex', available: true, path: '/usr/bin/codex' },
		]);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers' });

		expect(ctx.send.mock.calls[0][1].providers).toEqual([
			{ ...CODEX_ROW, available: true, path: '/usr/bin/codex', customPath: '/opt/missing/codex' },
		]);
	});

	it('reports no path when Settings no longer holds one', async () => {
		// The path was cleared while detection ran; the detector still reports the old one.
		vi.mocked(detectProviders).mockResolvedValue([
			{
				id: 'codex',
				name: 'Codex',
				binaryName: 'codex',
				available: true,
				path: '/usr/bin/codex',
				customPath: '/opt/old/codex',
			},
		]);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers' });

		expect(ctx.send.mock.calls[0][1].providers).toEqual([
			{ ...CODEX_ROW, available: true, path: '/usr/bin/codex', customPath: null },
		]);
	});

	it("does not put this machine's Settings paths on a remote's rows", async () => {
		detector.getCustomPaths.mockReturnValue({ codex: '/opt/local/codex' });
		vi.mocked(getSshRemoteById).mockReturnValue({ id: 'remote-1' } as never);
		vi.mocked(detectProviders).mockResolvedValue(DETECTED);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, {
			type: 'list_providers',
			sshRemoteId: 'remote-1',
		});

		expect(ctx.send.mock.calls[0][1].providers).toEqual([CLAUDE_ROW, CODEX_ROW]);
	});

	it('detects on a configured SSH remote', async () => {
		vi.mocked(getSshRemoteById).mockReturnValue({ id: 'remote-1' } as never);
		vi.mocked(detectProviders).mockResolvedValue(DETECTED);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, {
			type: 'list_providers',
			sshRemoteId: ' remote-1 ',
		});

		expect(vi.mocked(detectProviders).mock.calls[0][1]).toEqual({ sshRemoteId: 'remote-1' });
		expect(ctx.send.mock.calls[0][1]).toMatchObject({ success: true, sshRemoteId: 'remote-1' });
	});

	it('refuses an SSH remote that is not configured instead of listing everything as missing', async () => {
		vi.mocked(getSshRemoteById).mockReturnValue(undefined);
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, {
			type: 'list_providers',
			sshRemoteId: 'nope',
			requestId: 'r2',
		});

		expect(detectProviders).not.toHaveBeenCalled();
		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'list_providers_result',
			success: false,
			error: 'No SSH remote with id "nope" (see maestro-cli list ssh-remotes).',
			requestId: 'r2',
		});
	});

	it.each(['nope', 'terminal'])('refuses "%s", which New Agent does not list', async (agentId) => {
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers', agentId });

		expect(detectProviders).not.toHaveBeenCalled();
		expect(refreshProviders).not.toHaveBeenCalled();
		const reply = ctx.send.mock.calls[0][1];
		expect(reply.success).toBe(false);
		// The list is the one New Agent offers, in its order.
		expect(reply.error).toBe(
			`Unknown provider "${agentId}". Providers: ${PICKABLE_AGENT_IDS.filter((id) => id !== 'acp').join(', ')}.`
		);
		expect(PICKABLE_AGENT_IDS).not.toContain('terminal');
	});

	it('does not know the ACP agent until its Encore Feature is on', async () => {
		const off = makeCtx();
		await handleListProviders(off as never, client, { type: 'list_providers', agentId: 'acp' });
		expect(detectProviders).not.toHaveBeenCalled();
		expect(off.send.mock.calls[0][1].error).toContain('Unknown provider "acp"');

		settings.encoreFeatures = { acpAgents: true };
		vi.mocked(detectProviders).mockResolvedValue([
			{ id: 'acp', name: 'ACP Agent', binaryName: '', available: false },
		]);
		const on = makeCtx();
		await handleListProviders(on as never, client, { type: 'list_providers', agentId: 'acp' });
		expect(on.send.mock.calls[0][1]).toMatchObject({ success: true, providers: [{ id: 'acp' }] });
	});

	it('reports a detection failure', async () => {
		vi.mocked(detectProviders).mockRejectedValue(new Error('Agent detector not initialized'));
		const ctx = makeCtx();

		await handleListProviders(ctx as never, client, { type: 'list_providers', requestId: 'r3' });

		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'list_providers_result',
			success: false,
			error: 'Agent detector not initialized',
			requestId: 'r3',
		});
	});
});
