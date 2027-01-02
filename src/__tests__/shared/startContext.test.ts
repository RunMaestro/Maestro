/**
 * What a session carried before any work, read from its own transcript. The
 * start size is the provider's count, so the traps are in what is NOT a start (a
 * fork), what repeats (one response, many lines), and what may be called unused.
 */

import { describe, expect, it } from 'vitest';
import {
	createStartContextFold,
	describeStartContextUnused,
	formatStartContext,
	largestStartContextItems,
	summarizeStartContext,
	type MeasuredStartContext,
	type StartContextSession,
} from '../../shared/startContext';
import {
	attachmentLine,
	freshSession,
	promptLine,
	requestLine,
	toolResultLine,
} from '../helpers/startContextTranscript';

const BOUNDS = { days: 7, omittedFiles: 0, unreadableFiles: 0 };

function parse(lines: string[], subagent: string[] = []) {
	const fold = createStartContextFold();
	lines.forEach(fold.line);
	subagent.forEach(fold.subagentLine);
	return fold.finish();
}

function session(lines: string[], subagent: string[] = []): StartContextSession {
	const result = parse(lines, subagent);
	if (result.state !== 'fresh') throw new Error(`expected a fresh session, got ${result.state}`);
	return result.session;
}

function report(sessions: StartContextSession[]): MeasuredStartContext {
	const result = summarizeStartContext(sessions, BOUNDS);
	if (result.state !== 'measured') throw new Error(result.reason);
	return result;
}

const chars = (from: StartContextSession, name: string) =>
	from.parts.find((part) => part.name === name)?.chars;

describe('createStartContextFold', () => {
	it('takes the start size from the first request and the parts from what came before it', () => {
		const read = session([
			...freshSession({ read: 2_000, input: 5 }),
			attachmentLine('instructions', { files: [{ path: '/late.md', content: 'x' }] }),
		]);
		expect(read.startTokens).toBe(12_005);
		expect(chars(read, '/work/CLAUDE.md')).toBe(4000);
		expect(chars(read, 'First message')).toBe('Fix the bug'.length);
		expect(chars(read, '/late.md')).toBeUndefined();
	});

	it('splits the Maestro prompt from the text that shares its section', () => {
		const read = session(freshSession());
		expect(chars(read, 'Maestro system prompt')).toBe('# Maestro System Context\n'.length + 800);
		expect(chars(read, 'Claude Code system prompt')).toBe(400 + 'lead\n'.length);
	});

	it('gives a skill its own lines when another name begins with it', () => {
		const read = session(freshSession());
		expect(chars(read, 'ship')).toBe('- ship: Ship it'.length);
		expect(chars(read, 'ship-local')).toBe('- ship-local: Ship here\n  and explain'.length);
	});

	it("joins a server's tool names with its instructions under one name", () => {
		const read = session(freshSession());
		expect(read.parts.filter((part) => part.category === 'mcp')).toEqual([
			{
				category: 'mcp',
				name: 'claude_ai_Docs',
				chars: 40 + 'mcp__claude_ai_Docs__read'.length,
			},
		]);
	});

	it('does not measure a fork or a continued conversation: its first request holds history', () => {
		const forked = promptLine('Earlier work', { forkedFrom: { sessionId: 's' } });
		const summary = promptLine('Summary', { isCompactSummary: true });
		expect(parse([forked, ...freshSession()]).state).toBe('continued');
		expect(parse([summary, ...freshSession()]).state).toBe('continued');
	});

	it('keeps a session that was compacted after it started', () => {
		const later = promptLine('Summary', { isCompactSummary: true });
		expect(parse([...freshSession(), later]).state).toBe('fresh');
	});

	it('finds no session where no request was made, and survives a torn line', () => {
		expect(parse([promptLine('Hello'), '{"type":"assis']).state).toBe('empty');
		expect(parse([requestLine({ id: 'x', input: 5, model: '<synthetic>' })]).state).toBe('empty');
	});

	it('prices a response once, with the counts of its last line', () => {
		const once = session([...freshSession({ output: 900 })]);
		const repeated = session([
			...freshSession({ output: 3 }),
			requestLine({ id: 'm1', written: 10_000, output: 900 }),
		]);
		expect(repeated.costUsd).toBeCloseTo(once.costUsd, 10);
	});

	it('charges the start again in every request, and never more than the request', () => {
		const read = session([
			...freshSession(),
			requestLine({ id: 'm2', read: 10_000, written: 500 }),
			requestLine({ id: 'm3', written: 10_500 }),
		]);
		const one = session(freshSession());
		expect(read.startCostUsd).toBeGreaterThan(one.startCostUsd * 2);
		expect(read.startCostUsd).toBeLessThan(read.costUsd);
	});

	it('measures characters a token only across requests that added nothing but tool text', () => {
		const grown = { id: 'm2', read: 10_000, written: 4_100 };
		const measured = session([
			...freshSession({ output: 100 }),
			toolResultLine('t'.repeat(10_000)),
			requestLine(grown),
		]);
		expect(measured.densities).toEqual([2.5]);
		for (const other of [
			attachmentLine('date', {}),
			promptLine('Also this'),
			toolResultLine([{ type: 'image' }]),
		]) {
			const mixed = [...freshSession(), toolResultLine('t'.repeat(10_000)), other];
			expect(session([...mixed, requestLine(grown)]).densities).toEqual([]);
		}
	});

	it('counts a call by the session, by a subagent, and a skill the person typed', () => {
		const read = session(
			[
				...freshSession({ calls: [{ name: 'Agent', input: { subagent_type: 'Explore' } }] }),
				promptLine('<command-name>/ship</command-name>'),
			],
			[requestLine({ id: 's1', input: 9, calls: [{ name: 'mcp__claude_ai_Docs__read' }] })]
		);
		expect(read.used).toEqual({
			skills: ['ship'],
			subagents: ['Explore'],
			mcp: ['claude_ai_Docs'],
		});
		expect(read.startTokens).toBe(10_000);
	});
});

describe('summarizeStartContext', () => {
	const many = (lines: string[], times = 5) => Array.from({ length: times }, () => session(lines));

	it('calls nothing unused until there are enough sessions', () => {
		expect(report(many(freshSession(), 4)).unused).toBeNull();
		const enough = report(many(freshSession()));
		expect(enough.unused?.map((entry) => [entry.kind, entry.unused.length])).toEqual([
			['skills', 2],
			['mcp', 1],
		]);
	});

	it('clears an item that one session used, under a plugin prefix as well', () => {
		const lines = [
			attachmentLine('skill_listing', { content: '- kit:ship: Ship it', names: ['kit:ship'] }),
			requestLine({ id: 'm1', input: 100 }),
		];
		const used = session([
			...lines,
			requestLine({ id: 'm2', input: 1, calls: [{ name: 'Skill', input: { skill: 'ship' } }] }),
		]);
		expect(report([...many(lines, 4), used]).unused).toEqual([]);
	});

	it('averages the unused over every session, and does not judge what few sessions carried', () => {
		const bare = session([requestLine({ id: 'm1', input: 100 })]);
		const rare = session([
			attachmentLine('skill_listing', { content: '- rare: x', names: ['rare'] }),
			requestLine({ id: 'm1', input: 100 }),
		]);
		const half = report([...many(freshSession()), ...Array(4).fill(bare), rare]);
		const skills = half.unused?.find((entry) => entry.kind === 'skills');
		expect(skills?.offered).toBe(2);
		expect(skills?.unusedTokens).toBeLessThan(
			skills!.unused.reduce((sum, item) => sum + item.tokens, 0)
		);
	});

	it('sizes the parts by the measured density, and reports the rest as not itemised', () => {
		const measured = report(
			many([
				...freshSession(),
				toolResultLine('t'.repeat(10_000)),
				requestLine({ id: 'm2', read: 10_000, written: 5_000 }),
			])
		);
		expect(measured.charsPerToken).toBe(2);
		expect(measured.charsPerTokenMeasured).toBe(true);
		expect(largestStartContextItems(measured, 1)[0]).toMatchObject({
			name: '/work/CLAUDE.md',
			tokens: 2000,
		});
		const itemised = measured.categories.reduce((sum, entry) => sum + entry.tokens, 0);
		expect(measured.unexplainedTokens).toBe(10_000 - itemised);
	});

	it('falls back to the usual estimate, and says so', () => {
		const text = formatStartContext(report(many(freshSession()))).join('\n');
		expect(text).toContain('4.0 characters a token, the usual estimate');
	});

	it('names the folder and the unread files when there is nothing to measure', () => {
		const empty = summarizeStartContext([], { ...BOUNDS, unreadableFiles: 2 });
		expect(formatStartContext(empty).join('\n')).toMatch(/last 7 days\. 2 could not be read/);
	});

	it('counts the names it does not spell out', () => {
		const names = Array.from({ length: 10 }, (_, index) => `skill-${index}`);
		const content = names.map((name) => `- ${name}: x`).join('\n');
		const lines = [
			attachmentLine('skill_listing', { content, names }),
			requestLine({ id: 'm1', input: 100 }),
		];
		expect(describeStartContextUnused(report(many(lines)))[0]).toMatch(
			/^10 of 10 skills, .* and 2 more\.$/
		);
	});
});
