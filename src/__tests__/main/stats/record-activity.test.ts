import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockDb = { isReady: vi.fn(() => true), incrementActivityCounter: vi.fn() };
vi.mock('../../../main/stats/singleton', () => ({ getStatsDB: () => mockDb }));

import { recordActivityCounter, setActivityCounterSink } from '../../../main/stats/record-activity';
import { wireActivityCounters } from '../../../main/stats/activity-counter-sink';

describe('recordActivityCounter', () => {
	afterEach(() => {
		setActivityCounterSink(null);
		vi.clearAllMocks();
	});

	it('does nothing until a sink is registered', () => {
		expect(() => recordActivityCounter('consults')).not.toThrow();
		expect(mockDb.incrementActivityCounter).not.toHaveBeenCalled();
	});

	it('never throws when the sink does', () => {
		setActivityCounterSink(() => {
			throw new Error('database is locked');
		});
		expect(() => recordActivityCounter('dispatches')).not.toThrow();
	});

	it('writes through the stats DB once wired', () => {
		wireActivityCounters({ get: () => undefined });
		recordActivityCounter('cueRuns');
		expect(mockDb.incrementActivityCounter).toHaveBeenCalledWith('cueRuns');
	});

	it('honors the stats collection switch and a DB that is not ready', () => {
		wireActivityCounters({ get: (key) => (key === 'statsCollectionEnabled' ? false : undefined) });
		recordActivityCounter('consults');
		wireActivityCounters({ get: () => undefined });
		mockDb.isReady.mockReturnValueOnce(false);
		recordActivityCounter('consults');
		expect(mockDb.incrementActivityCounter).not.toHaveBeenCalled();
	});
});
