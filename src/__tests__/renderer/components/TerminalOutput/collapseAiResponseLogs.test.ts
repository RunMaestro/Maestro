import { describe, expect, it } from 'vitest';
import { collapseAiResponseLogs } from '../../../../renderer/components/TerminalOutput/utils/collapseAiResponseLogs';
import type { LogEntry } from '../../../../renderer/types';

const entry = (id: string, source: LogEntry['source'], text: string): LogEntry => ({
	id,
	timestamp: 0,
	source,
	text,
});

describe('collapseAiResponseLogs: discrete system entries (#2306)', () => {
	it('keeps two system errors in one bubble apart instead of running them together', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'system', 'Error: Failed to spawn agent process - Not submitted.'),
			entry('b', 'system', 'Stop not sent: reconnecting to the host.'),
		]);
		expect(bubble.text).toBe(
			'Error: Failed to spawn agent process - Not submitted.\n\nStop not sent: reconnecting to the host.'
		);
	});

	it('separates a system banner from the reply that follows it', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'system', 'Adaptive Mode: switched'),
			entry('b', 'stdout', 'Here is the answer'),
		]);
		expect(bubble.text).toBe('Adaptive Mode: switched\n\nHere is the answer');
	});

	it('still joins streamed chunks exactly as they arrived', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'stdout', 'Hel'),
			entry('b', 'stdout', 'lo'),
			entry('c', 'stdout', ' world'),
		]);
		expect(bubble.text).toBe('Hello world');
	});

	it('adds no extra break after text that already ends a line', () => {
		const [bubble] = collapseAiResponseLogs([
			entry('a', 'stdout', 'Done.\n'),
			entry('b', 'system', 'Canceled by user'),
		]);
		expect(bubble.text).toBe('Done.\nCanceled by user');
	});
});
