import { describe, it, expect } from 'vitest';
import {
	agentCueState,
	agentRunNowPlan,
	cleanStderrForDisplay,
	pipelineHealthColors,
} from '../../../../renderer/components/CueModal/cueModalUtils';
import { AA_CONTRAST, contrastRatio } from '../../../../shared/colorContrast';
import type { CueSubscription } from '../../../../shared/cue/contracts';
import { THEMES } from '../../../../shared/themes';

describe('pipelineHealthColors', () => {
	it('keeps every health verdict readable on the badge and its detail row', () => {
		for (const { id, colors } of Object.values(THEMES)) {
			for (const [status, { fill, text }] of Object.entries(pipelineHealthColors(colors))) {
				const context = `${id} ${status}`;
				expect(contrastRatio(text, fill), `${context} badge`).toBeGreaterThanOrEqual(AA_CONTRAST);
				expect(contrastRatio(text, colors.bgActivity), `${context} detail`).toBeGreaterThanOrEqual(
					AA_CONTRAST
				);
			}
		}
	});
});

describe('cleanStderrForDisplay', () => {
	it('returns empty input unchanged', () => {
		expect(cleanStderrForDisplay('')).toBe('');
	});

	it('strips Codex "Reading additional input from stdin" line', () => {
		expect(cleanStderrForDisplay('Reading additional input from stdin...\n')).toBe('');
	});

	it('strips the diagnostic with or without trailing dots', () => {
		expect(cleanStderrForDisplay('Reading additional input from stdin\n')).toBe('');
		expect(cleanStderrForDisplay('Reading additional input from stdin.\n')).toBe('');
		expect(cleanStderrForDisplay('Reading additional input from stdin...\n')).toBe('');
	});

	it('is case-insensitive and tolerates leading/trailing whitespace', () => {
		expect(cleanStderrForDisplay('  reading Additional Input FROM stdin...   \n')).toBe('');
	});

	it('preserves real errors while dropping the benign diagnostic', () => {
		const input = 'Reading additional input from stdin...\nError: rate limited\n';
		const cleaned = cleanStderrForDisplay(input);
		expect(cleaned).toContain('Error: rate limited');
		expect(cleaned).not.toMatch(/reading additional input/i);
	});

	it('collapses to empty when only benign lines remain after filtering', () => {
		const input = 'Reading additional input from stdin...\n\n\n';
		expect(cleanStderrForDisplay(input)).toBe('');
	});

	it('leaves unrelated stderr content untouched', () => {
		const input = 'Error: model unavailable\nretry after 60s\n';
		expect(cleanStderrForDisplay(input)).toBe(input);
	});

	it('does not match lines that merely contain the phrase later on', () => {
		// Only line-prefix matches are stripped - a legitimate error that happens
		// to mention stdin somewhere inside the line must survive.
		const input = 'Error while reading additional input from stdin\n';
		expect(cleanStderrForDisplay(input)).toBe(input);
	});
});

describe('agentCueState', () => {
	const streak = {
		sessionId: 'a',
		sessionName: 'Alpha',
		subscriptionName: 'beat',
		consecutiveFailures: 3,
		firstFailedAt: '2026-06-10T10:00:00.000Z',
		lastFailedAt: '2026-06-10T11:00:00.000Z',
		lastStatus: 'failed' as const,
		alertThreshold: 3,
		failing: true,
	};

	it('is paused when the engine has not loaded the agent, even with failures', () => {
		expect(agentCueState({ enabled: false, subscriptionCount: 2 })).toBe('paused');
		expect(
			agentCueState({ enabled: false, subscriptionCount: 2, failingSubscriptions: [streak] })
		).toBe('paused');
	});

	it('is failing with a failure streak at its threshold', () => {
		expect(
			agentCueState({ enabled: true, subscriptionCount: 2, failingSubscriptions: [streak] })
		).toBe('failing');
	});

	it('is active with subscriptions and no failures', () => {
		expect(agentCueState({ enabled: true, subscriptionCount: 1 })).toBe('active');
		expect(agentCueState({ enabled: true, subscriptionCount: 1, failingSubscriptions: [] })).toBe(
			'active'
		);
	});

	it('is none when the agent runs nothing', () => {
		expect(agentCueState({ enabled: true, subscriptionCount: 0 })).toBe('none');
	});
});

describe('agentRunNowPlan', () => {
	function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
		return {
			name,
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 30,
			...extra,
		} as CueSubscription;
	}
	const graph = (subscriptions: CueSubscription[]) => ({ subscriptions });

	it('is null with no graph session, no enabled subscription, or Cue off', () => {
		expect(agentRunNowPlan(undefined, true)).toBeNull();
		expect(agentRunNowPlan(graph([]), true)).toBeNull();
		expect(agentRunNowPlan(graph([sub('off', { enabled: false })]), true)).toBeNull();
		expect(agentRunNowPlan(graph([sub('beat')]), false)).toBeNull();
	});

	it('fires one representative per pipeline and trigger config', () => {
		const plan = agentRunNowPlan(
			graph([
				sub('Nightly Digest', { pipeline_name: 'Nightly Digest' }),
				sub('Nightly Digest-cmd-1', { pipeline_name: 'Nightly Digest' }),
				sub('Nightly Digest-cmd-2', { pipeline_name: 'Nightly Digest' }),
			]),
			true
		);
		expect(plan).toEqual({
			subscriptionNames: ['Nightly Digest'],
			tooltip: 'Run all 3 subscription(s) now',
		});
	});

	it('keeps distinct trigger groups inside one pipeline', () => {
		const plan = agentRunNowPlan(
			graph([
				sub('beat', { pipeline_name: 'Inbox Sweep' }),
				sub('watch', { pipeline_name: 'Inbox Sweep', event: 'file.changed', watch: 'inbox/**' }),
				sub('beat-2', { pipeline_name: 'Inbox Sweep' }),
			]),
			true
		);
		expect(plan!.subscriptionNames).toEqual(['beat', 'watch']);
	});

	it('keeps the same trigger in different pipelines apart', () => {
		const plan = agentRunNowPlan(
			graph([
				sub('digest', { pipeline_name: 'Nightly Digest' }),
				sub('sweep', { pipeline_name: 'Inbox Sweep' }),
			]),
			true
		);
		expect(plan!.subscriptionNames).toEqual(['digest', 'sweep']);
	});

	it('fires every chained subscription, because the engine never groups those', () => {
		const chained = { pipeline_name: 'Release', event: 'agent.completed', source_session: 'Build' };
		const plan = agentRunNowPlan(
			graph([
				sub('notes', chained as Partial<CueSubscription>),
				sub('announce', chained as Partial<CueSubscription>),
			]),
			true
		);
		expect(plan!.subscriptionNames).toEqual(['notes', 'announce']);
	});

	it('fires subscriptions without a pipeline one by one', () => {
		const plan = agentRunNowPlan(graph([sub('one'), sub('two')]), true);
		expect(plan!.subscriptionNames).toEqual(['one', 'two']);
	});

	it('leaves disabled subscriptions out of the plan and the count', () => {
		const plan = agentRunNowPlan(
			graph([
				sub('off', { pipeline_name: 'Nightly Digest', enabled: false }),
				sub('on', { pipeline_name: 'Nightly Digest' }),
				sub('loose'),
			]),
			true
		);
		expect(plan).toEqual({
			subscriptionNames: ['on', 'loose'],
			tooltip: 'Run all 2 subscription(s) now',
		});
	});

	it('names a fan-out in the tooltip', () => {
		const plan = agentRunNowPlan(
			graph([sub('beat'), sub('fan', { fan_out: ['Alpha', 'Bravo', 'Charlie'] })]),
			true
		);
		expect(plan!.tooltip).toBe('Run fan now - fans out to 3 agents');
	});

	it('does not call a single-target fan_out a fan-out', () => {
		const plan = agentRunNowPlan(graph([sub('solo', { fan_out: ['Alpha'] })]), true);
		expect(plan!.tooltip).toBe('Run all 1 subscription(s) now');
	});

	it('ignores a disabled fan-out for the tooltip', () => {
		const plan = agentRunNowPlan(
			graph([sub('beat'), sub('fan', { enabled: false, fan_out: ['Alpha', 'Bravo'] })]),
			true
		);
		expect(plan!.tooltip).toBe('Run all 1 subscription(s) now');
	});
});
