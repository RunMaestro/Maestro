/**
 * Tests for leaderboard IPC handlers
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

// Mock electron
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// Mock the stats reads the submit handler takes its delegation split and
// conductor activity from
const mockGetDelegationTotals = vi.fn();
const mockGetAgentActivityWeeks = vi.fn();
const mockGetDelegationByDay = vi.fn();
vi.mock('../../../../main/stats/usage-dashboard-reads', () => ({
	getDelegationTotals: (...args: unknown[]) => mockGetDelegationTotals(...args),
	getAgentActivityWeeks: (...args: unknown[]) => mockGetAgentActivityWeeks(...args),
	getDelegationByDay: (...args: unknown[]) => mockGetDelegationByDay(...args),
}));
const mockStatsDb = {
	getTokenTotalsByAgentType: vi.fn(),
	getActivityCounts: vi.fn(),
};
vi.mock('../../../../main/stats/singleton', () => ({
	getStatsDB: () => mockStatsDb,
}));
const mockReadTokenHourPeaks = vi.fn();
vi.mock('../../../../main/stats/token-hour-peaks', () => ({
	readTokenHourPeaks: (...args: unknown[]) => mockReadTokenHourPeaks(...args),
}));
const mockReadTranscriptTokenTotals = vi.fn();
vi.mock('../../../../main/stats/transcript-token-totals', () => ({
	readTranscriptTokenTotals: (...args: unknown[]) => mockReadTranscriptTokenTotals(...args),
}));

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

import { registerLeaderboardHandlers } from '../../../../main/ipc/handlers/leaderboard';
import { DEFAULT_FETCH_TIMEOUT_MS } from '../../../../main/utils/fetchWithTimeout';

describe('Leaderboard IPC Handlers', () => {
	const mockApp = {
		getVersion: vi.fn().mockReturnValue('1.0.0'),
	};

	const mockSettingsStore = {
		get: vi.fn(),
		set: vi.fn(),
	};

	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;

	beforeEach(() => {
		vi.clearAllMocks();
		ipc.clear();

		registerLeaderboardHandlers({
			app: mockApp as any,
			settingsStore: mockSettingsStore as any,
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('handler registration', () => {
		it('should register all leaderboard handlers', () => {
			expect(handlers.has('leaderboard:getInstallationId')).toBe(true);
			expect(handlers.has('leaderboard:submit')).toBe(true);
			expect(handlers.has('leaderboard:pollAuthStatus')).toBe(true);
			expect(handlers.has('leaderboard:resendConfirmation')).toBe(true);
			expect(handlers.has('leaderboard:get')).toBe(true);
			expect(handlers.has('leaderboard:getLongestRuns')).toBe(true);
			expect(handlers.has('leaderboard:sync')).toBe(true);
			expect(handlers.has('leaderboard:getStanding')).toBe(true);
		});
	});

	describe('leaderboard:getInstallationId', () => {
		it('should return installation ID from store', async () => {
			mockSettingsStore.get.mockReturnValue('test-installation-id');

			const handler = handlers.get('leaderboard:getInstallationId')!;
			const result = await handler({});

			expect(result).toBe('test-installation-id');
			expect(mockSettingsStore.get).toHaveBeenCalledWith('installationId');
		});

		it('should return null if no installation ID exists', async () => {
			mockSettingsStore.get.mockReturnValue(undefined);

			const handler = handlers.get('leaderboard:getInstallationId')!;
			const result = await handler({});

			expect(result).toBeNull();
		});
	});

	describe('leaderboard:submit', () => {
		const mockSubmitData = {
			email: 'test@example.com',
			displayName: 'Test User',
			badgeLevel: 1,
			badgeName: 'Bronze',
			cumulativeTimeMs: 10000,
			totalRuns: 5,
		};

		it('should submit leaderboard entry successfully', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve({
						success: true,
						message: 'Submission received',
						ranking: {
							cumulative: { rank: 10, total: 100, previousRank: 11, improved: true },
							longestRun: null,
						},
					}),
			});

			const handler = handlers.get('leaderboard:submit')!;
			const result = await handler({}, mockSubmitData);

			expect(result.success).toBe(true);
			expect(result.message).toBe('Submission received');
			expect(result.ranking).toBeDefined();
			expect(mockFetch).toHaveBeenCalledWith(
				'https://runmaestro.ai/api/m4estr0/submit',
				expect.objectContaining({
					method: 'POST',
					headers: expect.objectContaining({
						'Content-Type': 'application/json',
					}),
				})
			);
		});

		it('should handle 401 auth required response', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 401,
				json: () =>
					Promise.resolve({
						message: 'Authentication required',
						error: 'Auth token required',
					}),
			});

			const handler = handlers.get('leaderboard:submit')!;
			const result = await handler({}, mockSubmitData);

			expect(result.success).toBe(false);
			expect(result.authTokenRequired).toBe(true);
		});

		it('should handle server errors', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 500,
				json: () =>
					Promise.resolve({
						message: 'Server error',
					}),
			});

			const handler = handlers.get('leaderboard:submit')!;
			const result = await handler({}, mockSubmitData);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Server error');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:submit')!;
			const result = await handler({}, mockSubmitData);

			expect(result.success).toBe(false);
			expect(result.message).toBe('Failed to connect to leaderboard server');
			expect(result.error).toBe('Network error');
		});

		it('should auto-inject installation ID if not provided', async () => {
			mockSettingsStore.get.mockReturnValue('auto-injected-id');
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ success: true, message: 'OK' }),
			});

			const handler = handlers.get('leaderboard:submit')!;
			await handler({}, mockSubmitData);

			const fetchCall = mockFetch.mock.calls[0];
			const body = JSON.parse(fetchCall[1].body);
			expect(body.installId).toBe('auto-injected-id');
		});

		it('never sends a cost, so the lifetime cost adjustment stays off the leaderboard', async () => {
			mockSettingsStore.get.mockImplementation((key: string) =>
				key === 'lifetimeCostAdjustmentUsd' ? 50_000 : undefined
			);
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ success: true, message: 'OK' }),
			});

			const handler = handlers.get('leaderboard:submit')!;
			await handler({}, mockSubmitData);

			const body = String(mockFetch.mock.calls[0][1].body);
			expect(body).not.toMatch(/cost/i);
			expect(body).not.toContain('50000');
		});

		describe('delegation time', () => {
			const delegationTotals = {
				interactive: { count: 10, durationMs: 300_000 },
				autoRun: { count: 2, durationMs: 600_000 },
				autoDrive: { count: 0, durationMs: 0, tokens: 0 },
				cue: { count: 4, durationMs: 20_000 },
			};

			afterEach(() => {
				// clearAllMocks keeps implementations; do not leak these into later suites.
				mockGetDelegationTotals.mockReset();
				mockSettingsStore.get.mockReset();
			});

			const submitAndReadBody = async (data: Record<string, unknown> = mockSubmitData) => {
				mockFetch.mockResolvedValue({
					ok: true,
					json: () => Promise.resolve({ success: true, message: 'OK' }),
				});
				const handler = handlers.get('leaderboard:submit')!;
				const result = await handler({}, data);
				return { result, body: JSON.parse(mockFetch.mock.calls[0][1].body) };
			};

			it('sends lifetime interactive and delegated time with the lifetime Cue accumulator', async () => {
				mockGetDelegationTotals.mockReturnValue(delegationTotals);
				mockSettingsStore.get.mockImplementation((key: string) =>
					key === 'autoRunStats' ? { cueTimeMs: 100_000 } : 'install-1'
				);

				const { body } = await submitAndReadBody();

				expect(mockGetDelegationTotals).toHaveBeenCalledWith('all');
				expect(body.interactiveTimeMs).toBe(300_000);
				expect(body.delegatedTimeMs).toBe(700_000);
				expect(body.installId).toBe('install-1');
			});

			it('omits both fields when nothing is tracked', async () => {
				mockGetDelegationTotals.mockReturnValue({
					interactive: { count: 0, durationMs: 0 },
					autoRun: { count: 0, durationMs: 0 },
					autoDrive: { count: 0, durationMs: 0, tokens: 0 },
					cue: { count: 0, durationMs: 0 },
				});

				const { body } = await submitAndReadBody();

				expect(body).not.toHaveProperty('interactiveTimeMs');
				expect(body).not.toHaveProperty('delegatedTimeMs');
			});

			it('still submits, without the fields, when the stats read throws', async () => {
				mockGetDelegationTotals.mockImplementation(() => {
					throw new Error('stats DB not initialized');
				});

				const { result, body } = await submitAndReadBody();

				expect(result.success).toBe(true);
				expect(body).not.toHaveProperty('interactiveTimeMs');
				expect(body).not.toHaveProperty('delegatedTimeMs');
				expect(body.email).toBe('test@example.com');
			});

			it('never forwards a caller value without its partner', async () => {
				mockGetDelegationTotals.mockImplementation(() => {
					throw new Error('stats DB not initialized');
				});

				const { body } = await submitAndReadBody({ ...mockSubmitData, interactiveTimeMs: 5 });

				expect(body).not.toHaveProperty('interactiveTimeMs');
				expect(body).not.toHaveProperty('delegatedTimeMs');
			});
		});

		describe('conductor activity', () => {
			const tokenRows = [
				{
					agentType: 'claude-code',
					inputTokens: 1_000,
					outputTokens: 500,
					cacheReadTokens: 20_000,
					cacheCreationTokens: 3_000,
					costUsd: 1.25,
					pricedTurns: 12,
				},
				{
					agentType: 'codex',
					inputTokens: 400,
					outputTokens: 100,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: 0.05,
					pricedTurns: 3,
				},
			];
			const weeks = [
				{ week: '2026-W50', busyMs: 3_600_000, agentBusyMs: 7_200_000, peakConcurrentAgents: 3 },
				{ week: '2026-W51', busyMs: 1_800_000, agentBusyMs: 1_800_000, peakConcurrentAgents: 1 },
			];
			const counts = { consults: 4, dispatches: 2, groupChatRounds: 7, cueRuns: 31 };
			const delegationDay = {
				date: '2026-12-16',
				interactive: { count: 9, durationMs: 9_000 },
				autoRun: { count: 2, durationMs: 50_000 },
				autoDrive: { count: 0, durationMs: 0 },
				cue: { count: 3, durationMs: 10_000 },
			};

			afterEach(() => {
				mockStatsDb.getTokenTotalsByAgentType.mockReset();
				mockStatsDb.getActivityCounts.mockReset();
				mockGetAgentActivityWeeks.mockReset();
				mockReadTokenHourPeaks.mockReset();
				mockReadTranscriptTokenTotals.mockReset();
				mockGetDelegationByDay.mockReset();
				mockSettingsStore.get.mockReset();
			});

			const submitAndReadBody = async (data: Record<string, unknown> = mockSubmitData) => {
				mockFetch.mockResolvedValue({
					ok: true,
					json: () => Promise.resolve({ success: true, message: 'OK' }),
				});
				const handler = handlers.get('leaderboard:submit')!;
				const result = await handler({}, data);
				return { result, body: JSON.parse(mockFetch.mock.calls[0][1].body) };
			};

			it('sends lifetime tokens, the last eight ISO weeks and the delegation counts', async () => {
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue(tokenRows);
				mockReadTranscriptTokenTotals.mockReturnValue(tokenRows);
				mockGetAgentActivityWeeks.mockReturnValue(weeks);
				mockStatsDb.getActivityCounts.mockReturnValue(counts);

				const { body } = await submitAndReadBody();

				expect(body.tokenUsage).toEqual({
					accountingVersion: 3,
					inputTokens: 1_400,
					outputTokens: 600,
					cacheReadTokens: 20_000,
					cacheCreationTokens: 3_000,
					costUsd: 1.3,
					pricedTurns: 15,
					byProvider: [
						{
							agentType: 'claude-code',
							inputTokens: 1_000,
							outputTokens: 500,
							cacheReadTokens: 20_000,
							cacheCreationTokens: 3_000,
							costUsd: 1.25,
						},
						{
							agentType: 'codex',
							inputTokens: 400,
							outputTokens: 100,
							cacheReadTokens: 0,
							cacheCreationTokens: 0,
							costUsd: 0.05,
						},
					],
				});
				expect(mockGetAgentActivityWeeks).toHaveBeenCalledWith(8, expect.any(Number));
				expect(body.activityWeeks).toEqual(weeks);
				expect(body.delegationCounts).toEqual(counts);
			});

			it('sends no tokens before the first transcript count, and the rest still goes', async () => {
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue(tokenRows);
				mockReadTranscriptTokenTotals.mockReturnValue(null);
				mockStatsDb.getActivityCounts.mockReturnValue(counts);

				const { body } = await submitAndReadBody();

				expect(body).not.toHaveProperty('tokenUsage');
				expect(body.delegationCounts).toEqual(counts);
			});

			it('sends the all-time peaks from the stats DB and the stored high-water marks', async () => {
				mockReadTokenHourPeaks.mockReturnValue({
					maxOutputTokensPerHour: 400,
					maxTokensPerHour: 2_500,
				});
				mockGetDelegationByDay.mockReturnValue([delegationDay]);
				mockSettingsStore.get.mockImplementation((key: string) =>
					key === 'usageStats' ? { maxSimultaneousAutoRuns: 4, maxQueueDepth: 12 } : undefined
				);

				const { body } = await submitAndReadBody();

				expect(mockGetDelegationByDay).toHaveBeenCalledWith('all');
				expect(body.peaks).toEqual({
					maxOutputTokensPerHour: 400,
					maxTokensPerHour: 2_500,
					maxDelegatedMsPerDay: 60_000,
					maxDelegationsPerDay: 5,
					maxAgents: 0,
					maxDefinedAgents: 0,
					maxSimultaneousAutoRuns: 4,
					maxSimultaneousQueries: 0,
					maxQueueDepth: 12,
				});
			});

			it('reads the activity weeks once for an hour of submissions', async () => {
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					mockStatsDb.getTokenTotalsByAgentType.mockReturnValue(tokenRows);
					mockGetAgentActivityWeeks.mockReturnValue(weeks);
					mockStatsDb.getActivityCounts.mockReturnValue(counts);

					await submitAndReadBody();
					await submitAndReadBody();
					expect(mockGetAgentActivityWeeks).toHaveBeenCalledTimes(1);
					expect(JSON.parse(mockFetch.mock.calls[1][1].body).activityWeeks).toEqual(weeks);

					vi.setSystemTime(Date.now() + 61 * 60_000);
					await submitAndReadBody();
					expect(mockGetAgentActivityWeeks).toHaveBeenCalledTimes(2);
				} finally {
					vi.useRealTimers();
				}
			});

			it('reads the activity weeks again after a failed read', async () => {
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue([]);
				mockStatsDb.getActivityCounts.mockReturnValue(counts);
				mockGetAgentActivityWeeks.mockImplementationOnce(() => {
					throw new Error('stats DB not initialized');
				});
				mockGetAgentActivityWeeks.mockReturnValue(weeks);

				await submitAndReadBody();
				await submitAndReadBody();
				expect(JSON.parse(mockFetch.mock.calls[1][1].body).activityWeeks).toEqual(weeks);
			});

			it('omits a group that holds nothing and keeps the rest', async () => {
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue([]);
				mockReadTranscriptTokenTotals.mockReturnValue([]);
				mockGetAgentActivityWeeks.mockReturnValue([]);
				mockStatsDb.getActivityCounts.mockReturnValue(counts);
				mockReadTokenHourPeaks.mockReturnValue({ maxOutputTokensPerHour: 0, maxTokensPerHour: 0 });
				mockGetDelegationByDay.mockReturnValue([]);

				const { body } = await submitAndReadBody();

				expect(body).not.toHaveProperty('peaks');
				expect(body).not.toHaveProperty('tokenUsage');
				expect(body).not.toHaveProperty('activityWeeks');
				expect(body.delegationCounts).toEqual(counts);
			});

			it('sends activity weeks in the shape the site accepts', async () => {
				const WEEK = 7 * 24 * 60 * 60 * 1000;
				const HOUR = 60 * 60 * 1000;
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue([]);
				mockStatsDb.getActivityCounts.mockReturnValue(counts);
				mockGetAgentActivityWeeks.mockReturnValue([
					// The autumn DST week runs 169 h; the site caps a week at 168 h.
					{
						week: '2026-W44',
						busyMs: WEEK + HOUR,
						agentBusyMs: WEEK + HOUR,
						peakConcurrentAgents: 1,
					},
					{ week: '2026-W45', busyMs: 0.4, agentBusyMs: 0.4, peakConcurrentAgents: 1 },
				]);

				const { body } = await submitAndReadBody();

				expect(body.activityWeeks).toEqual([
					{ week: '2026-W44', busyMs: WEEK, agentBusyMs: WEEK, peakConcurrentAgents: 1 },
				]);
			});

			it('still submits when every activity read throws', async () => {
				const fail = () => {
					throw new Error('stats DB not initialized');
				};
				mockStatsDb.getTokenTotalsByAgentType.mockImplementation(fail);
				mockReadTranscriptTokenTotals.mockImplementation(fail);
				mockGetAgentActivityWeeks.mockImplementation(fail);
				mockStatsDb.getActivityCounts.mockImplementation(fail);
				mockReadTokenHourPeaks.mockImplementation(fail);
				mockGetDelegationByDay.mockImplementation(fail);

				const { result, body } = await submitAndReadBody();

				expect(result.success).toBe(true);
				expect(body).not.toHaveProperty('tokenUsage');
				expect(body).not.toHaveProperty('activityWeeks');
				expect(body).not.toHaveProperty('delegationCounts');
				expect(body).not.toHaveProperty('peaks');
				expect(body.email).toBe('test@example.com');
			});

			it('never forwards caller-supplied activity', async () => {
				mockStatsDb.getTokenTotalsByAgentType.mockReturnValue([]);
				mockGetAgentActivityWeeks.mockReturnValue([]);
				mockStatsDb.getActivityCounts.mockImplementation(() => {
					throw new Error('stats DB not initialized');
				});

				const { body } = await submitAndReadBody({
					...mockSubmitData,
					tokenUsage: { inputTokens: 1 },
					activityWeeks: [{ week: '2026-W01', busyMs: 1 }],
					delegationCounts: { consults: 999 },
					peaks: { maxTokensPerHour: 999 },
				});

				expect(body).not.toHaveProperty('tokenUsage');
				expect(body).not.toHaveProperty('activityWeeks');
				expect(body).not.toHaveProperty('delegationCounts');
				expect(body).not.toHaveProperty('peaks');
			});

			it('reads the per-day delegation peaks once for an hour of submissions', async () => {
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					mockReadTokenHourPeaks.mockReturnValue({
						maxOutputTokensPerHour: 1,
						maxTokensPerHour: 2,
					});
					mockGetDelegationByDay.mockReturnValue([delegationDay]);

					await submitAndReadBody();
					mockReadTokenHourPeaks.mockReturnValue({
						maxOutputTokensPerHour: 3,
						maxTokensPerHour: 4,
					});
					await submitAndReadBody();
					expect(mockGetDelegationByDay).toHaveBeenCalledTimes(1);
					// Only the day peaks are held; the other peaks stay current.
					expect(JSON.parse(mockFetch.mock.calls[1][1].body).peaks).toMatchObject({
						maxTokensPerHour: 4,
						maxDelegatedMsPerDay: 60_000,
						maxDelegationsPerDay: 5,
					});

					vi.setSystemTime(Date.now() + 61 * 60_000);
					await submitAndReadBody();
					expect(mockGetDelegationByDay).toHaveBeenCalledTimes(2);
				} finally {
					vi.useRealTimers();
				}
			});

			it('reads the per-day delegation peaks again after a failed read', async () => {
				mockReadTokenHourPeaks.mockReturnValue({ maxOutputTokensPerHour: 1, maxTokensPerHour: 2 });
				mockGetDelegationByDay.mockImplementationOnce(() => {
					throw new Error('stats DB not initialized');
				});
				mockGetDelegationByDay.mockReturnValue([delegationDay]);

				const { result, body } = await submitAndReadBody();
				expect(result.success).toBe(true);
				expect(body).not.toHaveProperty('peaks');

				await submitAndReadBody();
				expect(JSON.parse(mockFetch.mock.calls[1][1].body).peaks.maxDelegationsPerDay).toBe(5);
			});
		});
	});

	describe('leaderboard:pollAuthStatus', () => {
		it('should return confirmed status with auth token', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve({
						status: 'confirmed',
						authToken: 'new-auth-token',
					}),
			});

			const handler = handlers.get('leaderboard:pollAuthStatus')!;
			const result = await handler({}, 'client-token');

			expect(result.status).toBe('confirmed');
			expect(result.authToken).toBe('new-auth-token');
		});

		it('should return pending status', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve({
						status: 'pending',
					}),
			});

			const handler = handlers.get('leaderboard:pollAuthStatus')!;
			const result = await handler({}, 'client-token');

			expect(result.status).toBe('pending');
		});

		it('should handle server errors', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 500,
				json: () =>
					Promise.resolve({
						message: 'Server error',
					}),
			});

			const handler = handlers.get('leaderboard:pollAuthStatus')!;
			const result = await handler({}, 'client-token');

			expect(result.status).toBe('error');
			expect(result.error).toContain('Server error');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:pollAuthStatus')!;
			const result = await handler({}, 'client-token');

			expect(result.status).toBe('error');
			expect(result.error).toBe('Network error');
		});
	});

	describe('leaderboard:resendConfirmation', () => {
		it('should successfully resend confirmation', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve({
						success: true,
						message: 'Email sent',
					}),
			});

			const handler = handlers.get('leaderboard:resendConfirmation')!;
			const result = await handler({}, { email: 'test@example.com', clientToken: 'token' });

			expect(result.success).toBe(true);
			expect(result.message).toBe('Email sent');
		});

		it('should handle failure', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 400,
				json: () =>
					Promise.resolve({
						success: false,
						error: 'Invalid email',
					}),
			});

			const handler = handlers.get('leaderboard:resendConfirmation')!;
			const result = await handler({}, { email: 'test@example.com', clientToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.error).toBe('Invalid email');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:resendConfirmation')!;
			const result = await handler({}, { email: 'test@example.com', clientToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.error).toBe('Network error');
		});
	});

	describe('leaderboard:get', () => {
		it('should fetch leaderboard entries', async () => {
			const mockEntries = [
				{ rank: 1, displayName: 'User 1', badgeLevel: 5, cumulativeTimeMs: 100000 },
				{ rank: 2, displayName: 'User 2', badgeLevel: 4, cumulativeTimeMs: 90000 },
			];

			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ entries: mockEntries }),
			});

			const handler = handlers.get('leaderboard:get')!;
			const result = await handler({}, { limit: 10 });

			expect(result.success).toBe(true);
			expect(result.entries).toEqual(mockEntries);
			expect(mockFetch).toHaveBeenCalledWith(
				'https://runmaestro.ai/api/leaderboard?limit=10',
				expect.any(Object)
			);
		});

		it('should use default limit of 50', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ entries: [] }),
			});

			const handler = handlers.get('leaderboard:get')!;
			await handler({});

			expect(mockFetch).toHaveBeenCalledWith(
				'https://runmaestro.ai/api/leaderboard?limit=50',
				expect.any(Object)
			);
		});

		it('should handle server errors', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 500,
			});

			const handler = handlers.get('leaderboard:get')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toContain('Server error');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:get')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toBe('Network error');
		});
	});

	describe('leaderboard:getLongestRuns', () => {
		it('should fetch longest runs leaderboard', async () => {
			const mockEntries = [
				{ rank: 1, displayName: 'User 1', longestRunMs: 50000, runDate: '2024-01-01' },
			];

			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ entries: mockEntries }),
			});

			const handler = handlers.get('leaderboard:getLongestRuns')!;
			const result = await handler({}, { limit: 10 });

			expect(result.success).toBe(true);
			expect(result.entries).toEqual(mockEntries);
			expect(mockFetch).toHaveBeenCalledWith(
				'https://runmaestro.ai/api/longest-runs?limit=10',
				expect.any(Object)
			);
		});

		it('should use default limit of 50', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ entries: [] }),
			});

			const handler = handlers.get('leaderboard:getLongestRuns')!;
			await handler({});

			expect(mockFetch).toHaveBeenCalledWith(
				'https://runmaestro.ai/api/longest-runs?limit=50',
				expect.any(Object)
			);
		});

		it('should handle server errors', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 500,
			});

			const handler = handlers.get('leaderboard:getLongestRuns')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toContain('Server error');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:getLongestRuns')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toBe('Network error');
		});
	});

	describe('leaderboard:sync', () => {
		it('should sync user stats successfully', async () => {
			const mockData = {
				displayName: 'Test User',
				badgeLevel: 3,
				badgeName: 'Gold',
				cumulativeTimeMs: 50000,
				totalRuns: 25,
				longestRunMs: 5000,
				longestRunDate: '2024-01-01',
				keyboardLevel: 2,
				coveragePercent: 75,
				ranking: {
					cumulative: { rank: 5, total: 100 },
					longestRun: { rank: 10, total: 100 },
				},
			};

			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve({ success: true, found: true, data: mockData }),
			});

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'token' });

			expect(result.success).toBe(true);
			expect(result.found).toBe(true);
			expect(result.data).toEqual(mockData);
		});

		it('should handle user not found', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve({
						success: true,
						found: false,
						message: 'No existing registration',
					}),
			});

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'token' });

			expect(result.success).toBe(true);
			expect(result.found).toBe(false);
		});

		it('should handle invalid token (401)', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 401,
				json: () =>
					Promise.resolve({
						error: 'Invalid token',
					}),
			});

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'bad-token' });

			expect(result.success).toBe(false);
			expect(result.errorCode).toBe('INVALID_TOKEN');
		});

		it('should handle email not confirmed (403)', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 403,
				json: () =>
					Promise.resolve({
						error: 'Email not confirmed',
					}),
			});

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.errorCode).toBe('EMAIL_NOT_CONFIRMED');
		});

		it('should handle missing fields (400)', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 400,
				json: () =>
					Promise.resolve({
						error: 'Missing email',
					}),
			});

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: '', authToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.errorCode).toBe('MISSING_FIELDS');
		});

		it('should handle network errors', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.found).toBe(false);
			expect(result.error).toBe('Network error');
		});

		it('should handle timeout errors', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:sync')!;
			const result = await handler({}, { email: 'test@example.com', authToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.found).toBe(false);
			expect(result.error).toBe('Request timed out');
		});
	});

	describe('timeout handling in handlers', () => {
		/** The server sends a status, but the body of its response never arrives. */
		async function callWithStalledBody(channel: string, ok: boolean, data = {}) {
			vi.useFakeTimers();
			try {
				mockFetch.mockResolvedValue({ ok, json: () => new Promise(() => {}) });
				const pending = handlers.get(channel)!(
					{},
					{ email: 'test@example.com', authToken: 'token', ...data }
				);
				await vi.advanceTimersByTimeAsync(DEFAULT_FETCH_TIMEOUT_MS);
				return await pending;
			} finally {
				vi.useRealTimers();
			}
		}

		it.each(['leaderboard:submit', 'leaderboard:sync'])(
			'gives up in %s when the response body never arrives',
			async (channel) => {
				expect((await callWithStalledBody(channel, true)).success).toBe(false);
			}
		);

		// Called failed, a delta the server took would be queued and added a second time.
		it.each([true, false])(
			'goes by the status (ok: %s) of a delta whose response body never arrives',
			async (ok) => {
				const result = await callWithStalledBody('leaderboard:submit', ok, { deltaMs: 60_000 });

				expect(result.success).toBe(ok);
			}
		);

		it('should handle timeout in leaderboard:submit', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:submit')!;
			const result = await handler(
				{},
				{
					email: 'test@example.com',
					displayName: 'Test',
					badgeLevel: 1,
					badgeName: 'Bronze',
					cumulativeTimeMs: 1000,
					totalRuns: 1,
				}
			);

			expect(result.success).toBe(false);
			expect(result.message).toBe('Request timed out');
			expect(result.error).toContain('timed out');
		});

		it('should handle timeout in leaderboard:pollAuthStatus', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:pollAuthStatus')!;
			const result = await handler({}, 'client-token');

			expect(result.status).toBe('error');
			expect(result.error).toBe('Request timed out');
		});

		it('should handle timeout in leaderboard:resendConfirmation', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:resendConfirmation')!;
			const result = await handler({}, { email: 'test@example.com', clientToken: 'token' });

			expect(result.success).toBe(false);
			expect(result.error).toBe('Request timed out');
		});

		it('should handle timeout in leaderboard:get', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:get')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toBe('Request timed out');
		});

		it('should handle timeout in leaderboard:getLongestRuns', async () => {
			const abortError = new Error('Aborted');
			abortError.name = 'AbortError';
			mockFetch.mockRejectedValue(abortError);

			const handler = handlers.get('leaderboard:getLongestRuns')!;
			const result = await handler({});

			expect(result.success).toBe(false);
			expect(result.error).toBe('Request timed out');
		});
	});

	describe('leaderboard:getStanding', () => {
		it('reads the stored registration and sends nothing until it is finished', async () => {
			mockSettingsStore.get.mockReturnValueOnce({
				email: 'test@example.com',
				authToken: 'token',
				emailConfirmed: false,
			});

			const handler = handlers.get('leaderboard:getStanding')!;
			const result = await handler({});

			expect(mockSettingsStore.get).toHaveBeenCalledWith('leaderboardRegistration');
			expect(result).toMatchObject({ success: false, reason: 'not-registered' });
			expect(mockFetch).not.toHaveBeenCalled();
		});
	});
});
