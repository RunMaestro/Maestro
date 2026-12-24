/**
 * @file timeout-report.test.ts
 * @description Tests for src/maestro-p/timeout-report.ts stderr reports.
 *
 * An idle timeout (exit 3) used to write nothing to stderr, so a turn parked on
 * a permission prompt or a modal left no evidence behind (issue #1579). Every
 * timeout path now dumps the screen tail through `formatScreenTailReport`.
 */

import { describe, it, expect } from 'vitest';

import {
	formatScreenTailReport,
	idleTimeoutMessage,
	readyTimeoutMessage,
	startupDialogBlockedMessage,
} from '../../maestro-p/timeout-report';

describe('formatScreenTailReport', () => {
	it('writes the message, then the screen tail under the shared header', () => {
		const report = formatScreenTailReport(
			'something stalled.',
			'Do you want to proceed?\n❯ 1. Yes'
		);
		expect(report).toBe(
			'maestro-p: something stalled.\n' +
				'maestro-p: last screen at timeout (ANSI-stripped tail):\n' +
				'Do you want to proceed?\n❯ 1. Yes\n'
		);
	});

	it('still ends with a newline when the screen is empty', () => {
		expect(formatScreenTailReport('x', '').endsWith('tail):\n\n')).toBe(true);
	});
});

describe('idleTimeoutMessage', () => {
	it('reports the observed silence and the --max-wait budget', () => {
		const message = idleTimeoutMessage(961_400, 900);
		expect(message).toContain('no transcript output for 961s');
		expect(message).toContain('--max-wait 900s');
		expect(message).toContain('Failing with timeout.');
	});
});

describe('readyTimeoutMessage', () => {
	it('names the boot budget, says nothing reached the model, and the error code', () => {
		const message = readyTimeoutMessage(30);
		expect(message).toContain('within 30s (--ready-timeout)');
		expect(message).toContain('Nothing was sent to the model.');
		expect(message).toContain('Failing with ready_timeout.');
	});
});

describe('startupDialogBlockedMessage', () => {
	it('quotes the highlighted option, says nothing reached the model, and the error code', () => {
		const message = startupDialogBlockedMessage('No, exit');
		expect(message).toContain('its highlighted option is "No, exit"');
		expect(message).toContain('Nothing was sent to the model.');
		expect(message).toContain('Failing with startup_dialog_blocked.');
	});

	it('says the prompt was not submitted when the dialog took the keyboard later', () => {
		const message = startupDialogBlockedMessage(null);
		expect(message).toContain('a dialog maestro-p does not know before the turn started');
		expect(message).toContain('The prompt was not submitted.');
		expect(message).toContain('Failing with startup_dialog_blocked.');
	});
});
