/**
 * @file screen-status.test.ts
 * @description The words every surface uses for the screen in force. A warning
 * about a check that is switched off, or silence about events that run with no
 * check, are the two ways this can mislead.
 */

import { describe, it, expect } from 'vitest';
import {
	describeCueScreenGap,
	isSusFactorFailOpen,
	summarizeCueScreen,
	type CueScreenStatus,
} from '../../../shared/cue/screen-status';

function status(
	state: CueScreenStatus['injection']['state'],
	susFactor: Partial<CueScreenStatus['susFactor']> = {}
): CueScreenStatus {
	return {
		injection: { state, detail: 'Runs on Prompt Guard 2.' },
		susFactor: { enabledAgents: 0, required: false, failMode: 'open', ...susFactor },
	};
}

describe('isSusFactorFailOpen', () => {
	it('is silent while SusFactor is off, whatever its fail mode is', () => {
		expect(isSusFactorFailOpen(status('ready'))).toBe(false);
		expect(isSusFactorFailOpen(null)).toBe(false);
	});

	it('warns when SusFactor is on for an agent, or required, and fails open', () => {
		expect(isSusFactorFailOpen(status('ready', { enabledAgents: 1 }))).toBe(true);
		expect(isSusFactorFailOpen(status('ready', { required: true }))).toBe(true);
		expect(isSusFactorFailOpen(status('ready', { enabledAgents: 1, failMode: 'closed' }))).toBe(
			false
		);
	});
});

describe('describeCueScreenGap', () => {
	it('says an outside event is held, unless nobody asked and nothing is installed', () => {
		expect(describeCueScreenGap('auto', 'off', true)).toMatch(/nothing is screened/);
		expect(describeCueScreenGap('auto', 'unavailable', true)).toMatch(/held for you/);
		expect(describeCueScreenGap('on', 'off', true)).toMatch(/held for you/);
	});

	it('keeps a prompt on a local event apart from a command', () => {
		expect(describeCueScreenGap('on', 'off', false)).toMatch(/a prompt starts unscreened/);
		expect(describeCueScreenGap('auto', 'unavailable', false)).toMatch(/a command .* is held/);
	});
});

describe('summarizeCueScreen', () => {
	it('warns only when outside events run with no screen', () => {
		expect(summarizeCueScreen(status('ready'))).toMatchObject({ value: 'Screened', tone: 'ok' });
		expect(summarizeCueScreen(status('unavailable'))).toMatchObject({
			value: 'Held for you',
			tone: 'ok',
		});
		expect(summarizeCueScreen(status('off'))).toMatchObject({
			value: 'Not screened',
			tone: 'warning',
		});
	});

	it('names SusFactor only while it is in force', () => {
		expect(summarizeCueScreen(status('ready')).note).not.toContain('SusFactor');
		expect(summarizeCueScreen(status('ready', { enabledAgents: 2 })).note).toContain('SusFactor');
	});
});
