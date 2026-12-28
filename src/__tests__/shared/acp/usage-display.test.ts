import { afterEach, describe, expect, it } from 'vitest';
import { NOT_REPORTED, orNotReported, reportedUsage } from '../../../shared/acp/usage-display';
import {
	acpSnapshotKey,
	deriveAcpCapabilities,
	setAcpRecordSource,
	type AcpObservedSession,
} from '../../../shared/acp/capabilities';
import type { UsageStats } from '../../../shared/types';

const agent = { toolType: 'acp', customPath: 'my-agent' };
const usage = (overrides: Partial<UsageStats> = {}): UsageStats => ({
	inputTokens: 0,
	outputTokens: 0,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	totalCostUsd: 0,
	contextWindow: 0,
	...overrides,
});

/** What this agent showed in its last session, as the capability snapshot stores it. */
function observed(session: AcpObservedSession) {
	const key = acpSnapshotKey(agent);
	setAcpRecordSource((wanted) =>
		wanted === key
			? { negotiated: deriveAcpCapabilities({}, session), observed: session }
			: undefined
	);
}

describe('reportedUsage', () => {
	afterEach(() => setAcpRecordSource(undefined));

	it.each([undefined, null, usage()])('is nothing for an ACP agent with usage %o', (stats) => {
		expect(reportedUsage(agent, stats)).toEqual({ tokens: false, cost: false, context: false });
	});

	it('takes each figure on its own', () => {
		expect(reportedUsage(agent, usage({ cacheReadInputTokens: 5 }))).toEqual({
			tokens: true,
			cost: false,
			context: false,
		});
		expect(reportedUsage(agent, usage({ totalCostUsd: 0.01 }))).toEqual({
			tokens: false,
			cost: true,
			context: false,
		});
		expect(reportedUsage(agent, usage({ contextWindow: 1000 }))).toEqual({
			tokens: false,
			cost: false,
			context: true,
		});
	});

	it('believes a cost of zero only from an agent that reports its cost', () => {
		observed({ usage: true });
		expect(reportedUsage(agent, usage()).cost).toBe(false);
		observed({ usage: true, cost: true });
		expect(reportedUsage(agent, usage()).cost).toBe(true);
		expect(reportedUsage({ ...agent, customPath: 'another' }, usage()).cost).toBe(false);
	});

	it('answers yes for every other provider, so their displays do not change', () => {
		const all = { tokens: true, cost: true, context: true };
		expect(reportedUsage('codex', usage())).toEqual(all);
		expect(reportedUsage({ toolType: 'claude-code' }, undefined)).toEqual(all);
		expect(reportedUsage(undefined, undefined)).toEqual(all);
	});
});

it('shows the words in place of a figure that was not given', () => {
	expect(orNotReported(true, '0')).toBe('0');
	expect(orNotReported(false, '0')).toBe(NOT_REPORTED);
});
