/**
 * @file open-visualization.test.ts
 * @description Tests for `maestro-cli open-visualization`: paths cross the
 * bridge absolute, the resolved agent picks the CODEX_HOME, `--no-open` only
 * writes, and a page that was written but not opened still exits non-zero.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import * as path from 'path';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));
vi.mock('../../../cli/utils/owning-agent', () => ({
	resolveTargetAgent: vi.fn(),
}));

import { openVisualization } from '../../../cli/commands/open-visualization';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { resolveTargetAgent } from '../../../cli/utils/owning-agent';
import { ExitCode } from '../../../cli/exit-codes';

function mockSend(result: Record<string, unknown>) {
	const captured: { payload?: Record<string, unknown>; responseType?: string } = {};
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>, rt: string) => {
				captured.payload = payload;
				captured.responseType = rt;
				return Promise.resolve(result);
			}),
		} as never)
	);
	return captured;
}

describe('open-visualization command', () => {
	let exitSpy: MockInstance;
	let logSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
		vi.mocked(resolveTargetAgent).mockReturnValue({
			agent: { id: 'agent-7', name: 'Bench Lab' },
			others: [],
		} as never);
	});

	it('sends an absolute path, the owning agent, and opens by default', async () => {
		const cap = mockSend({ ok: true, path: '/tmp/page.html', opened: true });
		await openVisualization('viz/chart.html', {});
		expect(cap.payload).toMatchObject({
			type: 'codex_visualization_open',
			path: path.resolve(process.cwd(), 'viz/chart.html'),
			sessionId: 'agent-7',
			open: true,
		});
		expect(cap.payload?.outputPath).toBeUndefined();
		expect(cap.responseType).toBe('codex_visualization_open_result');
		expect(exitSpy).not.toHaveBeenCalled();
	});

	it('passes --no-open and an absolute --output through', async () => {
		const cap = mockSend({ ok: true, path: '/tmp/out.html', opened: false });
		await openVisualization('/abs/chart.html', { open: false, output: 'out.html', json: true });
		expect(cap.payload).toMatchObject({
			open: false,
			outputPath: path.resolve(process.cwd(), 'out.html'),
		});
		expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
			success: true,
			path: '/tmp/out.html',
			opened: false,
		});
		expect(exitSpy).not.toHaveBeenCalled();
	});

	it('falls back to the default Codex home when no agent owns the path', async () => {
		vi.mocked(resolveTargetAgent).mockReturnValue({ error: 'not inside any agent' } as never);
		const cap = mockSend({ ok: true, path: '/tmp/page.html', opened: true });
		await openVisualization('/elsewhere/chart.html', {});
		expect(cap.payload?.sessionId).toBeUndefined();
	});

	it('refuses an --agent that does not exist', async () => {
		vi.mocked(resolveTargetAgent).mockReturnValue({ error: 'Agent not found: nope' } as never);
		mockSend({ ok: true, path: '/tmp/page.html', opened: true });
		await expect(openVisualization('/a/chart.html', { agent: 'nope' })).rejects.toThrow('__exit__');
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('exits non-zero when the app cannot build the page', async () => {
		mockSend({ ok: false, reason: 'no-runtime', message: 'no plugin' });
		await expect(openVisualization('/a/chart.html', {})).rejects.toThrow('__exit__');
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
	});

	it('reports the written page but exits non-zero when the browser did not open', async () => {
		mockSend({ ok: true, path: '/tmp/page.html', opened: false, openError: 'no handler' });
		await expect(openVisualization('/a/chart.html', { json: true })).rejects.toThrow('__exit__');
		expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
			success: false,
			path: '/tmp/page.html',
			opened: false,
			openError: 'no handler',
		});
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
	});
});
