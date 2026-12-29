import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

const { storeMocks, loggerMock } = vi.hoisted(() => ({
	storeMocks: {
		getAgentRun: vi.fn(),
		getCampaign: vi.fn(),
		listAgentRuns: vi.fn(),
		listCampaigns: vi.fn(),
		readAgentRunEvents: vi.fn(),
		upsertAgentRun: vi.fn(),
		appendAgentRunEvent: vi.fn(),
		upsertCampaign: vi.fn(),
	},
	loggerMock: {
		info: vi.fn(),
		error: vi.fn(),
	},
}));

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

vi.mock('../../../../cli/services/agent-run-store', () => storeMocks);

vi.mock('../../../../main/utils/logger', () => ({
	logger: loggerMock,
}));

import { registerAgentRunHandlers } from '../../../../main/ipc/handlers/agent-run';

describe('AgentRun IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const registeredHandlers = ipc.handlers;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();
		registerAgentRunHandlers({
			getProcessManager: () => null,
			settingsStore: {} as never,
		});
	});

	it('registers run and campaign read/write handlers', () => {
		expect(ipcMain.handle).toHaveBeenCalledWith('agentRun:list', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('agentRun:record', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('agentRun:show', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('agentRun:events', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('agentRun:event', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('campaign:list', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('campaign:record', expect.any(Function));
		expect(ipcMain.handle).toHaveBeenCalledWith('campaign:show', expect.any(Function));
	});

	it('lists agent runs with sanitized default options', async () => {
		storeMocks.listAgentRuns.mockReturnValue([{ id: 'run-1' }]);
		const handler = registeredHandlers.get('agentRun:list');

		const result = await handler?.({}, undefined);

		expect(storeMocks.listAgentRuns).toHaveBeenCalledWith({});
		expect(result).toEqual({ success: true, runs: [{ id: 'run-1' }] });
	});

	it('maps renderer campaign filter to store campaignId option', async () => {
		storeMocks.listAgentRuns.mockReturnValue([{ id: 'run-1' }]);
		const handler = registeredHandlers.get('agentRun:list');

		const result = await handler?.({}, { status: 'running', campaign: 'campaign-1', limit: 5 });

		expect(storeMocks.listAgentRuns).toHaveBeenCalledWith({
			status: 'running',
			campaignId: 'campaign-1',
			limit: 5,
		});
		expect(result).toEqual({ success: true, runs: [{ id: 'run-1' }] });
	});

	it('records an agent run through strict store validation', async () => {
		storeMocks.upsertAgentRun.mockReturnValue({ id: 'run-1' });
		const handler = registeredHandlers.get('agentRun:record');

		const result = await handler?.({}, { id: 'run-1' });

		expect(storeMocks.upsertAgentRun).toHaveBeenCalledWith(
			{ id: 'run-1' },
			{ rejectPianolaManaged: true }
		);
		expect(result).toEqual({ success: true, run: { id: 'run-1' } });
	});

	it('rejects IPC tampering with Pianola-managed runs or reviewedCommit metadata', async () => {
		const recordHandler = registeredHandlers.get('agentRun:record');
		const eventHandler = registeredHandlers.get('agentRun:event');

		const r1 = await recordHandler?.({}, { id: 'pianola:plan-1:task-1' });
		expect(r1).toMatchObject({ success: false });
		expect(storeMocks.upsertAgentRun).not.toHaveBeenCalled();

		const r2 = await recordHandler?.(
			{},
			{ id: 'run-1', metadata: { reviewedCommit: 'a'.repeat(40) } }
		);
		expect(r2).toMatchObject({ success: false });
		expect(storeMocks.upsertAgentRun).not.toHaveBeenCalled();

		storeMocks.getAgentRun.mockReturnValueOnce({ id: 'uuid-1', source: 'pianola:plan-1' });
		const r3 = await eventHandler?.({}, { id: 'evt-1', runId: 'uuid-1', status: 'completed' });
		expect(r3).toMatchObject({ success: false });
		expect(storeMocks.appendAgentRunEvent).not.toHaveBeenCalled();
	});

	it('shows a run when it exists', async () => {
		storeMocks.getAgentRun.mockReturnValue({ id: 'run-1' });
		const handler = registeredHandlers.get('agentRun:show');

		const result = await handler?.({}, 'run-1');

		expect(storeMocks.getAgentRun).toHaveBeenCalledWith('run-1');
		expect(result).toEqual({ success: true, run: { id: 'run-1' } });
	});

	it('returns a not-found response for a missing run', async () => {
		storeMocks.getAgentRun.mockReturnValue(undefined);
		const handler = registeredHandlers.get('agentRun:show');

		const result = await handler?.({}, 'missing-run');

		expect(result).toEqual({ success: false, error: 'Run not found: missing-run' });
	});

	it('reads run events through the store', async () => {
		storeMocks.readAgentRunEvents.mockReturnValue([{ id: 'event-1' }]);
		const handler = registeredHandlers.get('agentRun:events');

		const result = await handler?.({}, 'run-1');

		expect(storeMocks.readAgentRunEvents).toHaveBeenCalledWith('run-1');
		expect(result).toEqual({ success: true, events: [{ id: 'event-1' }] });
	});

	it('appends an agent run event through strict store validation', async () => {
		storeMocks.appendAgentRunEvent.mockReturnValue({ id: 'event-1' });
		const handler = registeredHandlers.get('agentRun:event');

		const result = await handler?.({}, { id: 'event-1' });

		expect(storeMocks.appendAgentRunEvent).toHaveBeenCalledWith(
			{ id: 'event-1' },
			{ rejectPianolaManaged: true }
		);
		expect(result).toEqual({ success: true, event: { id: 'event-1' } });
	});

	it('lists campaigns with sanitized default options', async () => {
		storeMocks.listCampaigns.mockReturnValue([{ id: 'campaign-1' }]);
		const handler = registeredHandlers.get('campaign:list');

		const result = await handler?.({}, undefined);

		expect(storeMocks.listCampaigns).toHaveBeenCalledWith({});
		expect(result).toEqual({ success: true, campaigns: [{ id: 'campaign-1' }] });
	});

	it('records a campaign through strict store validation', async () => {
		storeMocks.upsertCampaign.mockReturnValue({ id: 'campaign-1' });
		const handler = registeredHandlers.get('campaign:record');

		const result = await handler?.({}, { id: 'campaign-1' });

		expect(storeMocks.upsertCampaign).toHaveBeenCalledWith({ id: 'campaign-1' });
		expect(result).toEqual({ success: true, campaign: { id: 'campaign-1' } });
	});

	it('shows a campaign when it exists', async () => {
		storeMocks.getCampaign.mockReturnValue({ id: 'campaign-1' });
		const handler = registeredHandlers.get('campaign:show');

		const result = await handler?.({}, 'campaign-1');

		expect(storeMocks.getCampaign).toHaveBeenCalledWith('campaign-1');
		expect(result).toEqual({ success: true, campaign: { id: 'campaign-1' } });
	});

	it('returns a not-found response for a missing campaign', async () => {
		storeMocks.getCampaign.mockReturnValue(undefined);
		const handler = registeredHandlers.get('campaign:show');

		const result = await handler?.({}, 'missing-campaign');

		expect(result).toEqual({ success: false, error: 'Campaign not found: missing-campaign' });
	});

	it('logs and returns store errors', async () => {
		storeMocks.listAgentRuns.mockImplementation(() => {
			throw new Error('read failed');
		});
		const handler = registeredHandlers.get('agentRun:list');

		const result = await handler?.({}, { status: 'running' });

		expect(loggerMock.error).toHaveBeenCalledWith(
			'Failed to list agent runs: read failed',
			'[IPC:AgentRun]'
		);
		expect(result).toEqual({ success: false, error: 'read failed' });
	});

	it('guards agentRun:resolveFinding with rejectPianolaManaged and blocks stamped reviewedCommit runs', async () => {
		const handler = registeredHandlers.get('agentRun:resolveFinding');
		storeMocks.getAgentRun.mockReturnValueOnce({
			id: 'run-normal',
			reviews: [{ severity: 'high', message: 'bug', status: 'open' }],
		});
		storeMocks.upsertAgentRun.mockReturnValueOnce({
			id: 'run-normal',
			reviews: [{ severity: 'high', message: 'bug', status: 'fixed' }],
		});
		const okRes = await handler?.({}, 'run-normal', 0, 'fixed');
		expect(okRes).toMatchObject({ success: true });
		expect(storeMocks.upsertAgentRun).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'run-normal' }),
			{ rejectPianolaManaged: true }
		);

		storeMocks.upsertAgentRun.mockClear();
		storeMocks.getAgentRun.mockReturnValueOnce({
			id: 'run-stamped',
			reviews: [{ severity: 'high', message: 'bug', status: 'open' }],
			metadata: { reviewedCommit: 'a'.repeat(40) },
		});
		const blockedRes = await handler?.({}, 'run-stamped', 0, 'fixed');
		expect(blockedRes).toMatchObject({ success: false });
		expect(storeMocks.upsertAgentRun).not.toHaveBeenCalled();
	});
});
