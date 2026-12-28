import { describe, it, expect } from 'vitest';
import { describeAppUptime } from '../../shared/appUptime';
import { formatTimestamp } from '../../shared/formatters';

const HOUR = 60 * 60 * 1000;

describe('describeAppUptime', () => {
	const now = new Date(2026, 11, 17, 15, 30).getTime();

	it('describes the two largest units since the start', () => {
		const startedAt = now - (6 * 24 + 7) * HOUR - 12 * 60 * 1000;
		const uptime = describeAppUptime(startedAt, now);
		expect(uptime.duration).toBe('6d 7h');
		expect(uptime.uptimeMs).toBe(now - startedAt);
	});

	it('reports the local start time', () => {
		const startedAt = now - 2 * HOUR;
		expect(describeAppUptime(startedAt, now).since).toBe(formatTimestamp(startedAt, 'datetime'));
	});

	it('never goes negative when the clock moved back past the start', () => {
		const uptime = describeAppUptime(now + 5000, now);
		expect(uptime.uptimeMs).toBe(0);
		expect(uptime.duration).toBe('0s');
	});
});
