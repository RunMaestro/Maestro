import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CallerRunUnavailableError,
} from '../../../cli/services/caller-run-unavailable';

const sendCommandMock = vi.fn();
const connectMock = vi.fn();
const disconnectMock = vi.fn();

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../cli/services/maestro-client')>();
	class FakeMaestroClient {
		isOpen = true;
		connect = connectMock;
		disconnect = disconnectMock;
		sendCommand = sendCommandMock;
	}
	return { ...actual, MaestroClient: FakeMaestroClient };
});

vi.mock('../../../cli/services/storage', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/storage')>()),
	getConfigDirectory: () => '/tmp/maestro-test-config',
	readSettings: () => ({ encoreFeatures: { pianola: true } }),
	readSettingValue: () => undefined,
}));

vi.mock('../../../cli/services/pianola-store', () => ({
	readPianolaSupervisorTargets: () => [
		{
			id: '11111111-1111-1111-1111-111111111111',
			kind: 'watch-scope',
			enabled: true,
			managerAgentId: 'manager-1',
			selection: {
				mode: 'agents-and-groups',
				agentIds: ['agent-1'],
				groupIds: [],
				excludedAgentIds: [],
			},
		},
	],
	readPianolaScopeCheckpoint: () => undefined,
	writePianolaScopeCheckpoint: vi.fn(),
	readPianolaDecisions: () => [],
	readPianolaRules: () => [],
	appendPianolaDecision: vi.fn(),
	getPianolaProfile: () => ({ enabled: true }),
}));

vi.mock('../../../cli/commands/pianola-scope-files', () => ({
	PianolaScopeFiles: class {
		refresh = vi.fn();
		dispose = vi.fn();
		ownWrite = (_path: string, fn: () => unknown) => fn();
	},
}));

vi.mock('../../../cli/commands/pianola', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/commands/pianola')>()),
	ensurePianolaEnabled: vi.fn(),
	pianolaEnabledNow: () => true,
}));

class ExitSignal extends Error {
	constructor(readonly code: number | undefined) {
		super(`exit ${code}`);
	}
}

describe('pianolaWatchScope CallerRunUnavailable handling', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		connectMock.mockResolvedValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('exits 1 with single-line JSON, stderr hint, and no retry when snapshot read rejects with CallerRunUnavailableError', async () => {
		const { pianolaWatchScope } = await import('../../../cli/commands/pianola-scope-watch');
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
			throw new ExitSignal(code as number | undefined);
		});
		sendCommandMock.mockRejectedValue(new CallerRunUnavailableError({ closeCode: 1008 }));

		await expect(
			pianolaWatchScope('11111111-1111-1111-1111-111111111111', { json: true })
		).rejects.toBeInstanceOf(ExitSignal);

		expect(sendCommandMock).toHaveBeenCalledTimes(1);
		expect(exitSpy).toHaveBeenCalledWith(1);
		const stdoutLine = String(logSpy.mock.calls[0][0]);
		expect(stdoutLine).not.toContain('\n');
		expect(JSON.parse(stdoutLine)).toEqual({
			success: false,
			error: 'CallerRunUnavailable',
			code: CALLER_RUN_UNAVAILABLE_CODE,
		});
		expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
	});

	it('exits 1 with single-line JSON and stderr hint when initial client.connect() rejects with CallerRunUnavailableError', async () => {
		const { pianolaWatchScope } = await import('../../../cli/commands/pianola-scope-watch');
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
			throw new ExitSignal(code as number | undefined);
		});
		connectMock.mockRejectedValue(new CallerRunUnavailableError());

		await expect(
			pianolaWatchScope('11111111-1111-1111-1111-111111111111', { json: true })
		).rejects.toBeInstanceOf(ExitSignal);

		expect(connectMock).toHaveBeenCalledTimes(1);
		expect(sendCommandMock).not.toHaveBeenCalled();
		expect(exitSpy).toHaveBeenCalledWith(1);
		const stdoutLine = String(logSpy.mock.calls[0][0]);
		expect(stdoutLine).not.toContain('\n');
		expect(JSON.parse(stdoutLine)).toEqual({
			success: false,
			error: 'CallerRunUnavailable',
			code: CALLER_RUN_UNAVAILABLE_CODE,
		});
		expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
	});
});
