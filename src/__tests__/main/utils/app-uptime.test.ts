import { describe, it, expect, vi, afterEach } from 'vitest';

describe('getAppStartedAt', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.resetModules();
	});

	it('derives the start from process uptime and keeps the first answer', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
		vi.spyOn(process, 'uptime').mockReturnValue(250);
		const { getAppStartedAt } = await import('../../../main/utils/app-uptime');

		expect(getAppStartedAt()).toBe(750_000);

		// Later calls must not drift with the clock or with uptime rounding.
		vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
		vi.spyOn(process, 'uptime').mockReturnValue(1250.4);
		expect(getAppStartedAt()).toBe(750_000);
	});
});
