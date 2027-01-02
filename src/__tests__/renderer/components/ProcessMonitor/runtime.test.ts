import { describe, expect, it } from 'vitest';
import { formatRuntime } from '../../../../renderer/components/ProcessMonitor/runtime';

describe('formatRuntime', () => {
	const now = Date.parse('2026-01-01T00:00:00Z');

	it('formats sub-minute elapsed time as seconds', () => {
		expect(formatRuntime(now - 45_000, now)).toBe('45s');
	});

	it('formats minutes plus seconds', () => {
		expect(formatRuntime(now - (3 * 60_000 + 12_000), now)).toBe('3m 12s');
	});

	it('formats hours plus minutes', () => {
		expect(formatRuntime(now - (2 * 3_600_000 + 7 * 60_000), now)).toBe('2h 7m');
	});

	it('formats days plus hours', () => {
		expect(formatRuntime(now - (3 * 86_400_000 + 5 * 3_600_000), now)).toBe('3d 5h');
	});

	it('renders 0s for a startTime equal to now', () => {
		expect(formatRuntime(now, now)).toBe('0s');
	});
});
