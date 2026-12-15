/**
 * The "caller run proof unavailable or rejected" outcome: the typed error,
 * its JSON code, stderr hint, and exit code through the shared CLI reporter.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';
import {
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CALLER_RUN_UNAVAILABLE_MESSAGE,
	CallerRunUnavailableError,
} from '../../../cli/services/caller-run-unavailable';
import {
	exitIfCallerRunUnavailable,
	exitIfMaestroNotRunning,
	failFromError,
} from '../../../cli/services/session-command';
import { ExitCode } from '../../../cli/exit-codes';

class ExitSignal extends Error {
	constructor(readonly code: number | undefined) {
		super(`exit ${code}`);
	}
}

describe('caller-run-unavailable reporter', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	beforeEach(() => {
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
			throw new ExitSignal(code as number | undefined);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('emits JSON code on stdout, hint on stderr, and exits 1 in JSON mode', () => {
		const error = new CallerRunUnavailableError();
		expect(() => exitIfCallerRunUnavailable(error, { json: true, indent: 2 })).toThrow(ExitSignal);
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({
			success: false,
			error: CALLER_RUN_UNAVAILABLE_MESSAGE,
			code: CALLER_RUN_UNAVAILABLE_CODE,
		});
		expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
	});

	it('prints error and hint on stderr and exits 1 in text mode', () => {
		const error = new CallerRunUnavailableError({ closeCode: 1008 });
		expect(() => exitIfCallerRunUnavailable(error, { json: false })).toThrow(ExitSignal);
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		expect(logSpy).not.toHaveBeenCalled();
		expect(errorSpy).toHaveBeenNthCalledWith(1, `Error: ${CALLER_RUN_UNAVAILABLE_MESSAGE}`);
		expect(errorSpy).toHaveBeenNthCalledWith(2, CALLER_RUN_UNAVAILABLE_HINT);
	});

	it('routes CallerRunUnavailableError through failFromError with code and hint', () => {
		expect(() => failFromError(new CallerRunUnavailableError({ closeCode: 1008 }), true)).toThrow(
			ExitSignal
		);
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({
			success: false,
			error: CALLER_RUN_UNAVAILABLE_MESSAGE,
			code: CALLER_RUN_UNAVAILABLE_CODE,
		});
		expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
	});

	it('does nothing for unrelated errors', () => {
		exitIfCallerRunUnavailable(new Error('something else'), { json: true });
		expect(exitSpy).not.toHaveBeenCalled();
		expect(logSpy).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it('honors jsonExtra, indent, and stderrJson when called via exitIfMaestroNotRunning', () => {
		expect(() =>
			exitIfMaestroNotRunning(new CallerRunUnavailableError({ closeCode: 1008 }), {
				json: true,
				jsonExtra: { type: 'error' },
				indent: 2,
				stderrJson: true,
			})
		).toThrow(ExitSignal);
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		expect(logSpy).not.toHaveBeenCalled();
		expect(JSON.parse(errorSpy.mock.calls[0][0])).toEqual({
			type: 'error',
			success: false,
			error: CALLER_RUN_UNAVAILABLE_MESSAGE,
			code: CALLER_RUN_UNAVAILABLE_CODE,
		});
		expect(errorSpy.mock.calls[1][0]).toBe(CALLER_RUN_UNAVAILABLE_HINT);
	});

	it('reports text mode and hint when called via exitIfMaestroNotRunning', () => {
		expect(() => exitIfMaestroNotRunning(new CallerRunUnavailableError(), { json: false })).toThrow(
			ExitSignal
		);
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
		expect(logSpy).not.toHaveBeenCalled();
		expect(errorSpy).toHaveBeenNthCalledWith(1, `Error: ${CALLER_RUN_UNAVAILABLE_MESSAGE}`);
		expect(errorSpy).toHaveBeenNthCalledWith(2, CALLER_RUN_UNAVAILABLE_HINT);
	});
});
