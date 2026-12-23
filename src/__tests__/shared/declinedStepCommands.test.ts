import { describe, expect, it } from 'vitest';
import {
	normalizeDeclinedStepCommandResult,
	parseDeclinedStepCommandRequest,
} from '../../shared/declinedStepCommands';

const BASE = { action: 'ask', sessionId: 'a1', tabId: 't1' };

describe('parseDeclinedStepCommandRequest', () => {
	it('keeps the known fields and drops the rest', () => {
		expect(parseDeclinedStepCommandRequest({ ...BASE, stepId: 's1', message: 'mine' })).toEqual({
			ok: true,
			request: { ...BASE, stepId: 's1' },
		});
	});

	it.each([
		['an action it does not know', { ...BASE, action: 'send' }],
		['no agent', { ...BASE, sessionId: '' }],
		['no tab', { ...BASE, tabId: 7 }],
		['a blank step id', { ...BASE, stepId: '' }],
	])('refuses %s', (_name, raw) => {
		expect(parseDeclinedStepCommandRequest(raw)).toMatchObject({ ok: false });
	});
});

describe('normalizeDeclinedStepCommandResult', () => {
	it('reads anything but a clear success as a failure', () => {
		expect(normalizeDeclinedStepCommandResult(null)).toMatchObject({ success: false });
		expect(normalizeDeclinedStepCommandResult({ success: 'yes' })).toMatchObject({
			success: false,
		});
		expect(normalizeDeclinedStepCommandResult({ success: true, steps: [] })).toEqual({
			success: true,
			steps: [],
		});
	});
});
