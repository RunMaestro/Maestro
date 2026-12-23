// Covers the profiling WebSocket handlers behind `maestro-cli profiling`: the
// time cap and target agent (`--max`, `--send-to`) reach the recording, a capped
// or targeted capture is left for the APP to finish, `status` reports the cap,
// time left, and target, and a CLI stop hands the bundle to the target through
// the web server's new-tab callback. The recording module itself is mocked.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
	app: { getPath: () => '/tmp' },
}));

vi.mock('fs/promises', () => ({
	default: {
		mkdir: vi.fn().mockResolvedValue(undefined),
		rm: vi.fn().mockResolvedValue(undefined),
	},
}));

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../../main/profiling', () => ({
	startProfiling: vi.fn(),
	stopProfiling: vi.fn(),
	getProfilingStatus: vi.fn(),
	finalizeCapture: vi.fn(),
	handOffProfileToAgent: vi.fn(),
}));

import * as profiling from '../../../../main/profiling';
import {
	handleProfilingStart,
	handleProfilingStatus,
	handleProfilingStop,
} from '../../../../main/web-server/handlers/messageHandlers/profiling';

const target = { agentId: 'agent-1', agentName: 'Maestro' };

function makeCtx(callbacks: Record<string, unknown> = {}) {
	const sent: Record<string, unknown>[] = [];
	const ctx = {
		callbacks,
		send: vi.fn((_client: unknown, data: Record<string, unknown>) => sent.push(data)),
	};
	return { ctx: ctx as any, sent, client: {} as any };
}

const activeStatus = {
	active: true,
	startedAt: 1,
	elapsedMs: 15_000,
	categories: ['toplevel'],
	bufferPercent: 0.2,
	peakBufferPercent: 0.2,
	bufferSizeKb: 1,
	autoStopRequested: false,
	autoStopReason: null,
	maxDurationMs: 60_000,
	remainingMs: 45_000,
	sendTo: target,
	unavailableReason: null,
};

describe('profiling WebSocket handlers', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(profiling.startProfiling).mockResolvedValue(activeStatus);
		vi.mocked(profiling.getProfilingStatus).mockReturnValue(activeStatus);
	});

	it('starts a plain CLI capture as CLI-owned, with no cap or target', async () => {
		const { ctx, client } = makeCtx();
		await handleProfilingStart(ctx, client, { type: 'profiling_start', requestId: 'r1' });

		expect(profiling.startProfiling).toHaveBeenCalledWith(undefined, 'cli', {
			maxDurationMs: null,
			sendTo: null,
		});
	});

	it('leaves a capped, targeted capture for the app to finish and echoes the options', async () => {
		const { ctx, sent, client } = makeCtx();
		await handleProfilingStart(ctx, client, {
			type: 'profiling_start',
			maxDurationMs: 60_000,
			sendTo: target,
			requestId: 'r2',
		});

		expect(profiling.startProfiling).toHaveBeenCalledWith(undefined, 'desktop', {
			maxDurationMs: 60_000,
			sendTo: target,
		});
		expect(sent[0]).toMatchObject({
			type: 'profiling_start_result',
			success: true,
			maxDurationMs: 60_000,
			sendTo: target,
			requestId: 'r2',
		});
	});

	it('reports the cap, time left, and target in status', () => {
		const { ctx, sent, client } = makeCtx();
		handleProfilingStatus(ctx, client, { type: 'profiling_status', requestId: 'r3' });

		expect(sent[0]).toMatchObject({
			type: 'profiling_status_result',
			maxDurationMs: 60_000,
			remainingMs: 45_000,
			sendTo: target,
			autoStopReason: null,
		});
	});

	it('passes a refused start and the reason captures are unavailable to the caller', async () => {
		const reason = 'Performance capture is unavailable until Maestro restarts';
		vi.mocked(profiling.startProfiling).mockRejectedValue(new Error(reason));
		vi.mocked(profiling.getProfilingStatus).mockReturnValue({
			...activeStatus,
			active: false,
			unavailableReason: reason,
		});
		const { ctx, sent, client } = makeCtx();
		await handleProfilingStart(ctx, client, { type: 'profiling_start', requestId: 'r4' });
		handleProfilingStatus(ctx, client, { type: 'profiling_status', requestId: 'r5' });

		expect(sent[0]).toMatchObject({ success: false, error: expect.stringContaining(reason) });
		expect(sent[1]).toMatchObject({ active: false, unavailableReason: reason });
	});

	it('hands a CLI-stopped bundle to the target through the new-tab callback', async () => {
		const newAITabWithPrompt = vi.fn().mockResolvedValue({ success: true });
		const { ctx, sent, client } = makeCtx({ newAITabWithPrompt });
		vi.mocked(profiling.stopProfiling).mockResolvedValue({
			durationMs: 20_000,
			categories: [],
			peakBufferPercent: 0.3,
			autoStopped: false,
			autoStopReason: null,
			bufferExhausted: false,
			sendTo: target,
		});
		vi.mocked(profiling.finalizeCapture).mockResolvedValue({
			path: '/out/p.zip',
			bundleSizeBytes: 10,
			traceSizeBytes: 20,
		});
		const handoff = { ...target, delivered: true };
		vi.mocked(profiling.handOffProfileToAgent).mockResolvedValue(handoff);

		await handleProfilingStop(ctx, client, {
			type: 'profiling_stop',
			outputPath: '/out/p.zip',
			requestId: 'r4',
		});

		expect(profiling.handOffProfileToAgent).toHaveBeenCalledWith(
			'/out/p.zip',
			target,
			newAITabWithPrompt
		);
		expect(sent[0]).toMatchObject({ success: true, path: '/out/p.zip', handoff });
	});

	it('says the hand-off failed, and keeps the file, when tabs cannot be opened', async () => {
		const { ctx, sent, client } = makeCtx();
		vi.mocked(profiling.stopProfiling).mockResolvedValue({
			durationMs: 20_000,
			categories: [],
			peakBufferPercent: 0.3,
			autoStopped: false,
			autoStopReason: null,
			bufferExhausted: false,
			sendTo: target,
		});
		vi.mocked(profiling.finalizeCapture).mockResolvedValue({
			path: '/out/p.zip',
			bundleSizeBytes: 10,
			traceSizeBytes: 20,
		});

		await handleProfilingStop(ctx, client, {
			type: 'profiling_stop',
			outputPath: '/out/p.zip',
			requestId: 'r5',
		});

		expect(profiling.handOffProfileToAgent).not.toHaveBeenCalled();
		expect(sent[0]).toMatchObject({
			success: true,
			path: '/out/p.zip',
			handoff: { ...target, delivered: false },
		});
	});
});
