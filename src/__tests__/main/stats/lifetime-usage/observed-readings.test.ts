/**
 * A dashboard reading as it lands in the lifetime ledger. Copilot's carries
 * `freshInput`, which tells it from one saved before cache reads and writes were
 * taken out of the input.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electron.userData } }));
vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
	recordObservedBreakdowns,
	resetLifetimeUsageForTests,
} from '../../../../main/stats/lifetime-usage/lifetime-usage-service';
import { loadGlobalStatsCache } from '../../../../main/utils/statsCache';
import { DEFAULT_ACCOUNT_KEY, type SessionTokenBreakdown } from '../../../../shared/tokenUsage';

function breakdown(agentType: string): SessionTokenBreakdown {
	return {
		sessionId: `${agentType}-session`,
		agentType,
		projectPath: '/srv/app',
		accountKey: DEFAULT_ACCOUNT_KEY,
		timestampMs: 1_000,
		byModel: [],
		inputTokens: 10_000,
		outputTokens: 500,
		cacheReadTokens: 90_000,
		cacheCreationTokens: 20_000,
		costUsd: 0.05,
		costEstimated: true,
		coverage: 'full',
	};
}

beforeEach(async () => {
	electron.userData = await fs.mkdtemp(path.join(os.tmpdir(), 'lifetime-observed-'));
	resetLifetimeUsageForTests();
});

afterEach(async () => {
	resetLifetimeUsageForTests();
	await fs.rm(electron.userData, { recursive: true, force: true });
});

describe('recordObservedBreakdowns', () => {
	it('marks only a Copilot reading as holding fresh input', async () => {
		await recordObservedBreakdowns(
			[breakdown('copilot-cli'), breakdown('codex'), breakdown('claude-code')],
			'remote',
			['box', 'box', 'box']
		);

		const saved = Object.values((await loadGlobalStatsCache())?.observed ?? {});
		expect(
			Object.fromEntries(saved.map(({ provider, freshInput }) => [provider, freshInput]))
		).toEqual({ 'copilot-cli': true, codex: undefined, 'claude-code': undefined });
	});
});
