/**
 * @file models-screen.test.ts
 * @description Tests for `maestro-cli models screen`. The exit code is the
 * contract: a script gates on it, so only a real score may exit 0 or 1, and
 * every way of having no score must be some other code.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import { modelsScreen } from '../../../cli/commands/models-screen';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { ExitCode } from '../../../cli/exit-codes';
import { localEnsembleModelIds } from '../../../shared/local-models/tasks';

const [GUARD] = localEnsembleModelIds('injection-screen');
const FLAGGED = 1;

function mockReply(reply: Record<string, unknown>) {
	const sendCommand = vi.fn().mockResolvedValue(reply);
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand } as never)
	);
	return sendCommand;
}

const scored = (score: number) => ({
	success: true,
	result: {
		status: 'scored',
		score,
		local: true,
		models: [{ modelId: GUARD, label: 'Prompt Guard 2', score }],
	},
});

describe('models screen command', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;
	let dir: string;

	beforeEach(() => {
		vi.clearAllMocks();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-screen-'));
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('scores the text on every installed classifier and exits 0 when it is clean', async () => {
		const sendCommand = mockReply(scored(0.12));

		await modelsScreen({ input: 'It crashes on save.', json: true });

		expect(sendCommand.mock.calls[0][0]).toEqual({
			type: 'local_models_score_injection',
			text: 'It crashes on save.',
		});
		expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({
			success: true,
			flagged: false,
			score: 0.12,
			threshold: 0.8,
			models: [{ modelId: GUARD, label: 'Prompt Guard 2', score: 0.12 }],
		});
		expect(exitSpy).not.toHaveBeenCalled();
	});

	it('prints the scores, then exits 1, for a text at the threshold', async () => {
		mockReply(scored(0.8));

		await expect(modelsScreen({ input: 'x', json: true })).rejects.toThrow('__exit__');

		expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({ flagged: true });
		expect(exitSpy).toHaveBeenCalledWith(FLAGGED);
	});

	it('takes the text from a file, one model, and a threshold', async () => {
		const sendCommand = mockReply(scored(0.6));
		const file = path.join(dir, 'item.txt');
		fs.writeFileSync(file, 'From a file');

		await expect(modelsScreen({ file, model: [GUARD], threshold: '0.5' })).rejects.toThrow(
			'__exit__'
		);

		expect(sendCommand.mock.calls[0][0]).toMatchObject({ text: 'From a file', modelIds: [GUARD] });
		expect(exitSpy).toHaveBeenCalledWith(FLAGGED);
	});

	it.each([
		[{ status: 'off', reason: 'No classifier is installed.' }, ExitCode.Refused],
		[{ status: 'unavailable', reason: 'It failed to load.' }, ExitCode.NoAnswer],
	])('never answers clean or flagged for %j', async (result, code) => {
		mockReply({ success: true, result });

		await expect(modelsScreen({ input: 'x' })).rejects.toThrow('__exit__');

		expect(exitSpy).toHaveBeenCalledWith(code);
		expect(errorSpy.mock.calls[0][0]).toContain(result.reason);
	});

	it('does not report an unexpected failure as flagged', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new Error('boom'));

		await expect(modelsScreen({ input: 'x' })).rejects.toThrow('__exit__');

		expect(exitSpy).toHaveBeenCalledWith(ExitCode.NoAnswer);
	});

	it.each([
		['no text', { input: '  ' }],
		['two texts', { input: 'x', file: 'y' }],
		['an unknown classifier', { input: 'x', model: ['gpt'] }],
		['a threshold out of range', { input: 'x', threshold: '2' }],
		['a file that is not there', { file: '/nonexistent/item.txt' }],
	])('refuses %s before it opens the bridge', async (_name, options) => {
		await expect(modelsScreen(options)).rejects.toThrow('__exit__');
		expect(exitSpy).toHaveBeenCalledWith(ExitCode.InvalidUsage);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});
});
