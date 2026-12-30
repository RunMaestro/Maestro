import { describe, expect, it, vi } from 'vitest';
import { decidePassEnd, type FinishedPass } from '../pass-end';

const lasting = { filename: 'tasks', resetOnCompletion: false };
const resetting = { filename: 'review', resetOnCompletion: true };

/** A looping run that did some work and has some left: it goes round again. */
const pass = (overrides: Partial<FinishedPass> = {}): FinishedPass => ({
	loopEnabled: true,
	maxLoops: null,
	passNumber: 1,
	stopRequested: false,
	workedOnTasks: true,
	documents: [lasting],
	resetOnlyLoop: 'repeat',
	countOpenTasks: async () => 1,
	...overrides,
});
const stopped = (cause: string, reason: string) => ({ again: false, cause, reason });

describe('decidePassEnd', () => {
	it('goes round again while a document that does not reset has open tasks', async () => {
		expect(await decidePassEnd(pass())).toEqual({ again: true });
		expect(await decidePassEnd(pass({ maxLoops: 3, passNumber: 2 }))).toEqual({ again: true });
	});

	it('stops after one pass without looping, whatever is left', async () => {
		expect(await decidePassEnd(pass({ loopEnabled: false }))).toEqual(
			stopped('single-pass', 'Looping disabled')
		);
	});

	it('stops at the loop limit', async () => {
		expect(await decidePassEnd(pass({ maxLoops: 3, passNumber: 3 }))).toEqual(
			stopped('max-loops', 'Reached max loop limit (3)')
		);
	});

	it('stops on request without reading a document', async () => {
		const countOpenTasks = vi.fn(async () => 1);
		expect(await decidePassEnd(pass({ stopRequested: true, countOpenTasks }))).toEqual(
			stopped('stop-requested', 'Stopped by user')
		);
		expect(countOpenTasks).not.toHaveBeenCalled();
	});

	it.each([
		['without looping', { loopEnabled: false }],
		['at the loop limit', { maxLoops: 1 }],
	])('reports the stop, not a finished run, %s', async (_name, overrides) => {
		expect(await decidePassEnd(pass({ ...overrides, stopRequested: true }))).toEqual(
			stopped('stop-requested', 'Stopped by user')
		);
	});

	it('is completed when only documents that reset have open tasks', async () => {
		const open: Record<string, number> = { tasks: 0, review: 4 };
		const end = await decidePassEnd(
			pass({
				documents: [resetting, lasting],
				countOpenTasks: async (filename) => open[filename],
			})
		);
		expect(end).toEqual(stopped('completed', 'All tasks completed'));
	});

	it('says the tasks are completed even when this pass had none left to work on', async () => {
		const end = await decidePassEnd(pass({ workedOnTasks: false, countOpenTasks: async () => 0 }));
		expect(end).toEqual(stopped('completed', 'All tasks completed'));
	});

	it('stops when a pass worked on nothing, although tasks are open', async () => {
		const reason = stopped('no-progress', 'No tasks processed this iteration');
		expect(await decidePassEnd(pass({ workedOnTasks: false }))).toEqual(reason);
		expect(await decidePassEnd(pass({ workedOnTasks: false, documents: [resetting] }))).toEqual(
			reason
		);
	});

	it('repeats a playbook of resetting documents only where the surface allows it', async () => {
		const documents = [resetting];
		expect(await decidePassEnd(pass({ documents }))).toEqual({ again: true });
		expect(await decidePassEnd(pass({ documents, resetOnlyLoop: 'single-pass' }))).toEqual(
			stopped('reset-only', 'All documents have reset-on-completion')
		);
	});
});
