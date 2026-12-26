import { describe, expect, it } from 'vitest';
import { studioWaitingLabel } from '../../../renderer/utils/studioWaiting';
import type { LogEntry } from '../../../renderer/types';

const row = (
	source: LogEntry['source'],
	text: string,
	status?: 'running' | 'completed'
): LogEntry =>
	({
		id: `${source}-${text}-${status}`,
		timestamp: 0,
		source,
		text,
		...(status && { metadata: { toolState: { status } } }),
	}) as LogEntry;

describe('studioWaitingLabel', () => {
	it('names what the open call needs and, in a browser, the computer that can answer', () => {
		const logs = [
			row('user', 'Push it'),
			row('tool', 'Read', 'completed'),
			row('tool', 'Bash', 'running'),
		];
		expect(studioWaitingLabel(logs)).toBe('Waiting for permission to run a command');
		expect(studioWaitingLabel(logs, { computer: 'studio-pc' })).toBe(
			'Waiting for permission to run a command. Answer in the Maestro app on studio-pc'
		);
		expect(studioWaitingLabel(logs, 'main window')).toBe(
			'Waiting for permission to run a command. Answer in the main window'
		);
		expect(
			studioWaitingLabel([row('user', 'Ask'), row('tool', 'AskUserQuestion', 'running')])
		).toBe('Waiting for your answer to a question');
	});

	it('does not guess between open calls of different kinds, or from an earlier turn', () => {
		expect(
			studioWaitingLabel([
				row('user', 'Go'),
				row('tool', 'Bash', 'running'),
				row('tool', 'Edit', 'running'),
			])
		).toBe('Waiting for your answer');
		expect(studioWaitingLabel([row('tool', 'Bash', 'running'), row('user', 'Next')], {})).toBe(
			'Waiting for your answer. Answer in the Maestro app'
		);
	});
});
