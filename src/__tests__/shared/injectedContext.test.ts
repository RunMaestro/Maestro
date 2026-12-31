/**
 * Injected context: a tab's conversation as plain text for another agent's prompt. These pin the
 * visibility policy (what is carried, what is counted as left out) and the token budget (oldest
 * entries go first, and the receiver is told).
 */

import { describe, expect, it } from 'vitest';

import {
	GROK_CONTEXT_PROVENANCE_ID,
	buildInjectedContext,
	describeOmissions,
	formatLogsForContextInjection,
	resolveInjectionBudget,
	MAX_CONTEXT_TOKENS_WARNING,
	type InjectableLogEntry,
	type InjectionTargetAgent,
} from '../../shared/injectedContext';

const entry = (
	id: string,
	source: InjectableLogEntry['source'],
	text: string,
	extra: Partial<InjectableLogEntry> = {}
): InjectableLogEntry => ({ id, source, text, ...extra });

const targetAgent = { toolType: 'claude-code' } as InjectionTargetAgent;

describe('formatLogsForContextInjection', () => {
	it('labels user, assistant and tool entries distinctly and keeps source order', () => {
		const result = formatLogsForContextInjection([
			entry('1', 'user', 'fix the build'),
			entry('2', 'ai', 'Looking now.'),
			entry('3', 'tool', 'Bash(ls)', {
				metadata: { toolState: { status: 'completed', output: 'a.ts' } },
			}),
		]);

		expect(result.text).toBe(
			[
				'User: fix the build',
				'Assistant: Looking now.',
				'Tool call, completed (historical; it does not run again): Bash(ls)\nResult: a.ts',
			].join('\n\n')
		);
		expect(result.includedEntries).toBe(3);
	});

	it('treats stdout as assistant output', () => {
		const result = formatLogsForContextInjection([entry('1', 'stdout', 'done')]);
		expect(result.text).toBe('Assistant: done');
	});

	it('omits reasoning by default and counts it', () => {
		const logs = [entry('1', 'thinking', 'hidden plan'), entry('2', 'ai', 'answer')];

		const hidden = formatLogsForContextInjection(logs);
		expect(hidden.text).toBe('Assistant: answer');
		expect(hidden.omittedThinking).toBe(1);

		const shown = formatLogsForContextInjection(logs, { includeThinking: true });
		expect(shown.text).toContain('Assistant reasoning (visible text): hidden plan');
		expect(shown.omittedThinking).toBe(0);
	});

	it('leaves Maestro notices, errors and stderr out of the conversation', () => {
		const result = formatLogsForContextInjection([
			entry('1', 'system', 'Session started'),
			entry('2', 'error', 'boom'),
			entry('3', 'stderr', 'warning on stderr'),
			entry('4', 'user', 'hello'),
		]);

		expect(result.text).toBe('User: hello');
		expect(result.omittedNotices).toBe(3);
	});

	it('keeps a Grok provenance disclosure even though system notices are dropped', () => {
		const result = formatLogsForContextInjection([
			entry('1', 'system', 'exported from Grok', { id: GROK_CONTEXT_PROVENANCE_ID }),
			entry('2', 'system', 'some other notice'),
		]);

		expect(result.text).toBe('Provenance: exported from Grok');
		expect(result.omittedNotices).toBe(1);
	});

	it('skips empty entries without counting them as omitted', () => {
		const result = formatLogsForContextInjection([
			entry('1', 'user', '   '),
			entry('2', 'ai', 'ok'),
		]);

		expect(result.text).toBe('Assistant: ok');
		expect(result.omittedNotices).toBe(0);
	});

	it('names attached images by count and never carries their bytes', () => {
		const result = formatLogsForContextInjection([
			entry('1', 'user', 'look at this', {
				images: ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'],
			}),
		]);

		expect(result.text).toContain('User: look at this');
		expect(result.text).toContain('[2 attached image(s) not carried over');
		expect(result.text).not.toContain('base64');
		expect(result.omittedImages).toBe(2);
	});

	it('truncates a long tool result and marks the truncation', () => {
		const output = 'x'.repeat(3000);
		const result = formatLogsForContextInjection([
			entry('1', 'tool', 'Read(file)', {
				metadata: { toolState: { status: 'completed', output } },
			}),
		]);

		expect(result.text).toContain('Result (truncated): ');
		expect(result.text).not.toContain('x'.repeat(2001));
	});

	it('is unbounded when maxTokens is 0 or absent', () => {
		const logs = Array.from({ length: 50 }, (_, i) =>
			entry(`${i}`, 'user', `message ${i} ${'y'.repeat(200)}`)
		);

		const unbounded = formatLogsForContextInjection(logs);
		expect(unbounded.omittedForBudget).toBe(0);
		expect(unbounded.includedEntries).toBe(50);
		expect(formatLogsForContextInjection(logs, { maxTokens: 0 }).omittedForBudget).toBe(0);
	});

	it('drops the oldest whole entries first when over budget, and says so', () => {
		const logs = [
			entry('1', 'user', `oldest ${'a'.repeat(400)}`),
			entry('2', 'user', `middle ${'b'.repeat(400)}`),
			entry('3', 'user', `newest ${'c'.repeat(400)}`),
		];

		const result = formatLogsForContextInjection(logs, { maxTokens: 250 });

		expect(result.text).toMatch(
			/^\[\d+ earlier entr(y|ies) omitted to fit the target's context budget\]/
		);
		expect(result.text).not.toContain('oldest');
		expect(result.text).toContain('newest');
		expect(result.omittedForBudget).toBeGreaterThan(0);
		expect(result.newestCut).toBe(false);
		expect(result.includedEntries).toBe(3 - result.omittedForBudget);
	});

	it('keeps the head of the newest entry when that entry alone exceeds the budget', () => {
		const logs = [
			entry('1', 'user', 'older words'),
			entry('2', 'user', `huge ${'z'.repeat(5000)}`),
		];

		const result = formatLogsForContextInjection(logs, { maxTokens: 100 });

		expect(result.newestCut).toBe(true);
		expect(result.text).toContain("[Entry truncated to fit the target's context budget]");
		expect(result.text).not.toContain('older words');
		expect(result.omittedForBudget).toBe(1);
	});
});

describe('resolveInjectionBudget', () => {
	it('falls back to the conservative bound with an unknown window when there is no target tab', () => {
		expect(resolveInjectionBudget(targetAgent, undefined)).toEqual({
			maxTokens: MAX_CONTEXT_TOKENS_WARNING,
			windowKnown: false,
		});
	});
});

describe('describeOmissions', () => {
	const known = { maxTokens: 1000, windowKnown: true };
	const unknown = { maxTokens: MAX_CONTEXT_TOKENS_WARNING, windowKnown: false };

	it('says nothing when nothing was left out', () => {
		expect(describeOmissions({ omittedForBudget: 0, omittedImages: 0 }, known)).toEqual([]);
	});

	it('names the window it fit when the window is known, and the bound when it is not', () => {
		expect(describeOmissions({ omittedForBudget: 2, omittedImages: 0 }, known)).toEqual([
			"Earlier entries were left out to fit this agent's context window.",
		]);
		expect(describeOmissions({ omittedForBudget: 2, omittedImages: 0 }, unknown)).toEqual([
			"Earlier entries were left out to fit a conservative bound; this agent's context window is unknown.",
		]);
	});

	it('reports omitted images on their own line', () => {
		expect(describeOmissions({ omittedForBudget: 0, omittedImages: 3 }, known)).toEqual([
			'3 image attachment(s) were not carried over.',
		]);
	});
});

describe('buildInjectedContext', () => {
	it('returns undefined when the logs hold no conversation', () => {
		expect(
			buildInjectedContext([entry('1', 'system', 'only a notice')], {
				header: 'HEADER',
				target: targetAgent,
				targetTab: undefined,
			})
		).toBeUndefined();
	});

	it('puts the header first and the transcript last, with the omission lines between', () => {
		const result = buildInjectedContext([entry('1', 'user', 'hi'), entry('2', 'ai', 'hello')], {
			header: 'HEADER',
			target: targetAgent,
			targetTab: undefined,
		});

		expect(result?.text).toBe('HEADER\n\nUser: hi\n\nAssistant: hello');
		expect(result?.includedEntries).toBe(2);
	});
});
