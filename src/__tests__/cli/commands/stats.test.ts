/** Regression coverage for stats-tokens accounting at the CLI output boundary. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { TokenUsageAggregate } from '../../../shared/tokenUsage';
import type { UsageCost } from '../../../shared/types';
import { emptyTokenSpeedSummary } from '../../../shared/tokenSpeed';
import { providerProfileKey } from '../../../shared/providerProfiles';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/session-command', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/session-command')>()),
	exitIfMaestroNotRunning: vi.fn(),
}));

import * as path from 'path';
import {
	formatLifetimeUsage,
	statsLifetime,
	statsProjectTokens,
	statsTokens,
} from '../../../cli/commands/stats';
import type { GlobalAgentStats } from '../../../shared/types';
import { toLocalYmd } from '../../../shared/localDay';
import { REMOTE_TOKEN_USAGE_TIMEOUT_MS } from '../../../shared/projectTokenUsage';
import { withMaestroClient } from '../../../cli/services/maestro-client';

describe('stats-tokens accounting', () => {
	let data: TokenUsageAggregate;
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;
	const sendCommand = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit');
		});
		data = {
			totals: {
				inputTokens: 10,
				outputTokens: 5,
				cacheReadTokens: 3,
				cacheCreationTokens: 2,
				costUsd: 99,
				costEstimated: true,
				sessionCount: 1,
			},
			byAgent: [],
			byModel: [],
			byProject: [],
			byAccount: [],
			timeline: [],
			series: {
				byDay: {},
				byHour: {},
				byAgentByDay: {},
				bySessionByDay: {},
				bySource: { user: 0, auto: 0 },
			},
			speed: emptyTokenSpeedSummary(),
			coverageByAgent: { grok: 'partial' },
			generatedAtMs: 1_700_000_000_000,
		};
		sendCommand.mockReset().mockImplementation(async () => ({ type: 'token_usage', data }));
		// Same inert bridge pattern as throughput-gauge.test.ts; no desktop or native reads.
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
	});

	afterEach(() => vi.restoreAllMocks());

	it.each<{ name: string; cost: UsageCost; label: string }>([
		{ name: 'unknown', cost: { status: 'unknown' }, label: 'Unknown' },
		{ name: 'amountless partial', cost: { status: 'partial' }, label: 'Unknown (partial)' },
		{
			name: 'partial ticks',
			cost: { status: 'partial', costUsdTicks: '12500000000' },
			label: '$1.25 (partial)',
		},
		{
			name: 'partial zero',
			cost: { status: 'partial', costUsdTicks: '0' },
			label: '$0.00 (partial)',
		},
		{ name: 'exact zero', cost: { status: 'exact', costUsdTicks: '0' }, label: '$0.00' },
		{
			name: 'ticks before stale decimal',
			cost: { status: 'exact', costUsdTicks: '12500000000', costUsd: 99 },
			label: '$1.25',
		},
		...(['complete', 'partial', 'unknown'] as const).map((completeness) => ({
			name: `${completeness} estimate`,
			cost: {
				status: 'estimated' as const,
				costUsd: 1.25,
				model: 'fixture-model',
				pricingRevision: 'fixture',
				completeness,
			},
			label: completeness === 'complete' ? '~$1.25' : '~$1.25 (partial)',
		})),
	])(
		'preserves $name in text and JSON despite conflicting legacy projections',
		async ({ cost, label }) => {
			data.totals.accounting = { completeness: 'partial', cost };
			data.totals.costEstimated = cost.status !== 'estimated';
			const rawModel = 'xai/grok-4-fast-non-reasoning:2026-10';
			const account = providerProfileKey('grok', 'fixture-account');
			data.byAgent = [{ ...data.totals, key: 'grok', label: 'Grok CLI' }];
			data.byModel = [{ ...data.totals, key: JSON.stringify(['grok', rawModel]), label: rawModel }];
			data.byAccount = [{ ...data.totals, key: account, label: 'work' }];
			await statsTokens({});
			// Waits past the desktop's longest wait on a remote's host, not the 10 s default.
			expect(sendCommand).toHaveBeenCalledWith(
				{ type: 'get_token_usage', range: 'week', force: false },
				'token_usage',
				REMOTE_TOKEN_USAGE_TIMEOUT_MS + 30_000
			);
			const text = logSpy.mock.calls[0][0] as string;
			expect(text).toContain(`  API-equivalent cost: ${label}\n`);
			for (const identity of [
				'Grok CLI [grok]',
				`${rawModel} [${JSON.stringify(['grok', rawModel])}]`,
				`work [${account}]`,
			]) {
				expect(text).toContain(
					`  ${identity}: ${label}\n    10 in / 5 out / 3 cache read / 2 cache creation; 1 sessions`
				);
			}
			expect(text).toContain('Overall:         Unknown (no timed calls)');
			expect(text).not.toContain('99.00');
			await statsTokens({ range: 'all', refresh: true, json: true });
			expect(sendCommand).toHaveBeenLastCalledWith(
				{ type: 'get_token_usage', range: 'all', force: true },
				'token_usage',
				REMOTE_TOKEN_USAGE_TIMEOUT_MS + 30_000
			);
			expect(JSON.parse(logSpy.mock.calls[1][0] as string)).toEqual({ range: 'all', ...data });
			expect(errorSpy).not.toHaveBeenCalled();
			expect(exitSpy).not.toHaveBeenCalled();
		}
	);

	it('keeps mixed providers, colliding account labels and partial model detail separate from lifetime totals', async () => {
		const unknown = {
			...data.totals,
			costUsd: 0,
			costEstimated: false,
			accounting: { completeness: 'unknown' as const, cost: { status: 'unknown' as const } },
		};
		const partial = {
			...data.totals,
			costUsd: 1.25,
			costEstimated: false,
			accounting: {
				completeness: 'partial' as const,
				cost: { status: 'partial' as const, costUsdTicks: '12500000000' },
			},
		};
		const legacy = { ...data.totals, costUsd: 2, costEstimated: false };
		const rawModels = ['grok-4-fast', 'grok-4-fast-non-reasoning'];
		data.totals = {
			...partial,
			inputTokens: 80,
			sessionCount: 3,
			accounting: {
				completeness: 'partial',
				cost: { status: 'partial', costUsdTicks: '32500000000' },
			},
		};
		data.byAgent = [
			{ ...partial, key: 'grok', label: 'Grok CLI' },
			{ ...legacy, key: 'claude-code', label: 'Claude Code' },
		];
		data.byAccount = [partial, unknown].map((totals, i) => ({
			...totals,
			key: providerProfileKey('grok', `fixture-${i}`),
			label: 'work',
		}));
		data.byModel = [partial, unknown].map((totals, i) => ({
			...totals,
			key: JSON.stringify(['grok', rawModels[i]]),
			label: rawModels[i],
		}));
		data.timeline = [{ ...data.totals, startMs: data.generatedAtMs }];
		data.coverageByAgent['claude-code'] = 'full';
		const before = JSON.stringify(data);
		await statsTokens({});
		const text = logSpy.mock.calls[0][0] as string;
		expect(text).toContain('API-equivalent cost: $3.25 (partial)\n');
		expect(text).toContain('Tokens:          80 in / 5 out / 3 cache read / 2 cache creation');
		expect(text).toContain('Sessions:        3\n');
		expect(text).toContain('Claude Code [claude-code]: $2.00\n');
		expect(text).toContain('Grok CLI [grok]: $1.25 (partial)\n');
		for (const [i, amount] of ['$1.25 (partial)', 'Unknown'].entries()) {
			expect(text).toContain(`work [${providerProfileKey('grok', `fixture-${i}`)}]: ${amount}\n`);
			expect(text).toContain(
				`${rawModels[i]} [${JSON.stringify(['grok', rawModels[i]])}]: ${amount}\n`
			);
		}
		await statsTokens({ json: true });
		expect(JSON.parse(logSpy.mock.calls[1][0] as string)).toEqual({ range: 'week', ...data });
		expect(JSON.stringify(data)).toBe(before);
	});

	it('preserves exact tick strings beyond safe integers in JSON', async () => {
		data.totals.accounting = {
			completeness: 'complete',
			cost: { status: 'exact', costUsdTicks: '9223372036854775807' },
		};
		await statsTokens({ json: true });
		expect(JSON.parse(logSpy.mock.calls[0][0] as string).totals.accounting.cost.costUsdTicks).toBe(
			'9223372036854775807'
		);
	});

	it.each([false, true])(
		'retains legacy cost without canonical accounting (estimated=%s)',
		async (costEstimated) => {
			data.totals.costUsd = 2;
			data.totals.costEstimated = costEstimated;
			await statsTokens({});
			expect(logSpy.mock.calls[0][0]).toContain(
				`API-equivalent cost: ${costEstimated ? '~' : ''}$2.00\n`
			);
		}
	);

	it('reports absent usage as unknown even when numeric compatibility fields are zero', async () => {
		data.totals = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheCreationTokens: 0,
			costUsd: 0,
			costEstimated: false,
			sessionCount: 0,
			accounting: { completeness: 'unknown', cost: { status: 'unknown' } },
		};
		await statsTokens({});
		const text = logSpy.mock.calls[0][0] as string;
		expect(text).toContain('API-equivalent cost: Unknown\n');
		expect(text).toContain('Sessions:        0\n');
		expect(text).toContain('Unknown (no timed calls)');
		expect(text).not.toMatch(/\$0\.00|By account:|By model:/);
		await statsTokens({ json: true });
		expect(JSON.parse(logSpy.mock.calls[1][0] as string)).toEqual({ range: 'week', ...data });
	});

	it.each([false, true])(
		'does not print a successful zero-spend summary when the bridge fails (json=%s)',
		async (json) => {
			sendCommand.mockRejectedValue(new Error('Usage unavailable'));
			await expect(statsTokens({ json })).rejects.toThrow('process.exit');
			expect(exitSpy).toHaveBeenCalledWith(1);
			if (json) {
				// failCommand writes a --json failure to stdout, and nothing else is printed.
				expect(logSpy).toHaveBeenCalledTimes(1);
				expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({
					success: false,
					error: 'Usage unavailable',
				});
			} else {
				expect(logSpy).not.toHaveBeenCalled();
				expect(errorSpy.mock.calls[0][0]).toContain('Usage unavailable');
			}
		}
	);
});

describe('stats-project-tokens (the host op behind remote and hosted agents)', () => {
	const sendCommand = vi.fn();
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	const record = {
		sessionId: 's1',
		agentType: 'claude-code',
		projectPath: '/srv/app',
		accountKey: 'default',
		timestampMs: 5,
		byModel: [],
		inputTokens: 1500,
		outputTokens: 500,
		cacheReadTokens: 0,
		cacheCreationTokens: 0,
		costUsd: 1.25,
		costEstimated: true,
		coverage: 'full',
	};
	/** The host's answer: every asked project read, the first holding `record`. */
	const answerAll = async (message: { projects: Array<{ projectPath: string }> }) => ({
		type: 'project_token_usage_result',
		success: true,
		projects: message.projects.map((project, i) => ({
			status: 'read',
			breakdowns: i === 0 ? [{ ...record, projectPath: project.projectPath }] : [],
		})),
	});

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('process.exit');
		});
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
	});

	afterEach(() => vi.restoreAllMocks());

	it("sends get_project_token_usage to this machine's host and prints what it answers", async () => {
		sendCommand.mockImplementation(answerAll);
		await statsProjectTokens({ provider: 'claude-code', project: ['/srv/app'] });
		expect(sendCommand).toHaveBeenCalledWith(
			{
				type: 'get_project_token_usage',
				projects: [{ provider: 'claude-code', projectPath: path.resolve('/srv/app') }],
			},
			'project_token_usage_result',
			REMOTE_TOKEN_USAGE_TIMEOUT_MS
		);
		const out = logSpy.mock.calls[0][0] as string;
		expect(out).toContain('Conversations:   1');
		expect(out).toContain('1.5K in');
		expect(out).toContain('~$1.25');
		expect(out).not.toContain('Not counted');
	});

	it('prints the cost as Unknown when a counted conversation has an unknown cost', async () => {
		sendCommand.mockResolvedValue({
			type: 'project_token_usage_result',
			success: true,
			projects: [
				{
					status: 'read',
					breakdowns: [
						{
							...record,
							projectPath: path.resolve('/srv/app'),
							costEstimated: false,
							costUsd: 0,
							lifetime: { source: 'none', completeness: 'complete', cost: { status: 'unknown' } },
						},
					],
				},
			],
		});
		await statsProjectTokens({ provider: 'claude-code', project: ['/srv/app'] });
		expect(logSpy.mock.calls[0][0]).toContain('API-equivalent cost: Unknown');
	});

	it('resolves a relative project path from where the command runs', async () => {
		sendCommand.mockImplementation(answerAll);
		await statsProjectTokens({ provider: 'codex', project: ['./app'] });
		expect(sendCommand.mock.calls[0][0].projects).toEqual([
			{ provider: 'codex', projectPath: path.resolve('./app') },
		]);
	});

	it('asks in chunks a host accepts and merges them', async () => {
		sendCommand.mockImplementation(answerAll);
		const project = Array.from({ length: 70 }, (_, i) => `/p/${i}`);
		await statsProjectTokens({ provider: 'claude-code', project, json: true });
		expect(sendCommand.mock.calls.map(([message]) => message.projects.length)).toEqual([64, 6]);
		const out = JSON.parse(logSpy.mock.calls[0][0] as string);
		expect(out.projects).toHaveLength(70);
		expect(out.projects.filter((p: { breakdowns: unknown[] }) => p.breakdowns.length)).toHaveLength(
			2
		);
	});

	it('keeps in JSON how many conversations a read project left out', async () => {
		sendCommand.mockResolvedValue({
			type: 'project_token_usage_result',
			success: true,
			projects: [{ status: 'read', skipped: 2, breakdowns: [] }],
		});
		await statsProjectTokens({ provider: 'codex', project: ['/x'], json: true });
		const out = JSON.parse(logSpy.mock.calls[0][0] as string);
		expect(out.projects[0]).toMatchObject({ status: 'read', skippedFiles: 2 });
	});

	it('says which project was not counted in full', async () => {
		sendCommand.mockResolvedValue({
			type: 'project_token_usage_result',
			success: true,
			projects: [{ status: 'failed', breakdowns: [] }],
		});
		await statsProjectTokens({ provider: 'codex', project: ['/x'] });
		expect(logSpy.mock.calls[0][0]).toContain(
			`Not counted in full: ${path.resolve('/x')} (this host could not read it)`
		);
	});

	it("fails with the host's error, never a zero summary", async () => {
		sendCommand.mockResolvedValue({
			type: 'project_token_usage_result',
			success: false,
			error: 'Failed to read token usage: disk gone',
		});
		await expect(
			statsProjectTokens({ provider: 'codex', project: ['/x'], json: true })
		).rejects.toThrow('process.exit');
		// The one failure shape (failCommand): an error and no summary, never a zero one.
		expect(logSpy).toHaveBeenCalledTimes(1);
		expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toEqual({
			success: false,
			error: 'Failed to read token usage: disk gone',
		});
	});
});

describe('stats-lifetime (About Maestro: Global Statistics)', () => {
	const firstUsedMs = new Date(2025, 10, 22, 20, 37).getTime();
	const data: GlobalAgentStats = {
		totalSessions: 3,
		totalMessages: 9,
		totalInputTokens: 1000,
		totalOutputTokens: 200,
		totalCacheReadTokens: 50,
		totalCacheCreationTokens: 5,
		totalCostUsd: 12.5,
		hasCostData: true,
		totalSizeBytes: 1,
		isComplete: true,
		byProvider: {
			'claude-code': {
				sessions: 2,
				messages: 8,
				inputTokens: 900,
				outputTokens: 150,
				costUsd: 10,
				hasCostData: true,
			},
			codex: {
				sessions: 1,
				messages: 1,
				inputTokens: 100,
				outputTokens: 50,
				costUsd: 2.5,
				hasCostData: true,
			},
		},
		bySource: { local: { sessions: 2, costUsd: 10 }, remote: { sessions: 1, costUsd: 2.5 } },
		firstUsedMs,
		uncounted: { notCounted: ['Build box'], lastKnown: [], pending: [] },
	};
	const sendCommand = vi.fn();
	let logSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		sendCommand.mockReset().mockResolvedValue({ type: 'lifetime_usage', data });
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
	});

	afterEach(() => vi.restoreAllMocks());

	it('asks the desktop for the lifetime totals and prints the first-use day as JSON', async () => {
		await statsLifetime({ json: true });

		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'get_lifetime_usage' },
			'lifetime_usage',
			expect.any(Number)
		);
		const printed = JSON.parse(String(logSpy.mock.calls[0][0]));
		expect(printed.totalCostUsd).toBe(12.5);
		expect(printed.firstUsed).toBe(toLocalYmd(firstUsedMs));
		expect(printed.bySource.remote).toEqual({ sessions: 1, costUsd: 2.5 });
		expect(printed.uncounted.notCounted).toEqual(['Build box']);
	});

	it('names the first-use day, each provider and source, and the agents not counted', () => {
		const text = formatLifetimeUsage(data);
		expect(text).toContain(`Using Maestro since ${toLocalYmd(firstUsedMs)}`);
		expect(text).toContain('API-equivalent cost: $12.50');
		expect(text).toContain('Codex: $2.50');
		expect(text).toContain('Other computers: $2.50; 1 sessions');
		expect(text).toContain('Not counted (their computer did not answer): Build box');
		expect(text).not.toContain('Still scanning');
	});

	it('prints a total with a cost adjustment folded in, and no adjustment line', () => {
		const text = formatLifetimeUsage({ ...data, totalCostUsd: 335_612.4 });
		expect(text).toContain('API-equivalent cost: $335,612.40');
		expect(text).not.toMatch(/adjustment/i);
		expect(text).not.toContain('$50,000.00');
	});
});
