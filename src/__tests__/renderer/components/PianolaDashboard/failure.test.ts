import { describe, expect, it } from 'vitest';
import { describeFailure } from '../../../../renderer/components/PianolaDashboard/failure';

describe('describeFailure', () => {
	it.each([
		'EISDIR: illegal operation on a directory, read',
		"EPERM: operation not permitted, open 'C:\\\\data\\\\rules.json.lock'",
		'Unexpected token } in JSON at position 4',
		'Timed out waiting for Pianola rules lock',
		'SupervisedTargetNotFound',
	])('keeps the raw text out of the sentence and in the details: %s', (raw) => {
		const { message, detail } = describeFailure('The rules could not be loaded', raw);
		expect(message).toMatch(/^The rules could not be loaded\. [A-Z]/);
		expect(message).not.toContain(raw);
		expect(detail).toBe(raw);
	});

	it('passes on a reason that was written for people', () => {
		expect(describeFailure('Not saved', 'That web account no longer exists')).toEqual({
			message: 'Not saved. That web account no longer exists.',
		});
	});
});
