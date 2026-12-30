/**
 * The story of a live Cue run: how an agent's statements and tool calls fold into chapters, and
 * what stays bounded on a run that lasts hours.
 */

import { describe, it, expect } from 'vitest';
import {
	createCueRunStoryRecorder,
	cueRunHeadline,
	MAX_STORY_CHAPTERS,
	MAX_STORY_STEPS,
	summarizeCueRunStory,
} from '../../../shared/cue/run-story';
import { describeToolIntent } from '../../../shared/toolActivityLabel';
import type { ParsedEvent } from '../../../shared/maestro-lib/parsers/agent-output-parser';

const says = (text: string, extra: Partial<ParsedEvent> = {}): ParsedEvent => ({
	type: 'text',
	isPartial: true,
	text,
	...extra,
});
const calls = (id: string, command = `run ${id}`): ParsedEvent => ({
	type: 'text',
	isPartial: true,
	text: '',
	toolUseBlocks: [{ name: 'Bash', id, input: { command } }],
});
const ends = (
	id: string,
	state: Record<string, unknown> = { status: 'completed' }
): ParsedEvent => ({
	type: 'tool_use',
	toolName: 'Bash',
	toolCallId: id,
	toolState: state,
});

function record(provider: string, events: ParsedEvent[]) {
	let clock = 1000;
	const recorder = createCueRunStoryRecorder(provider, () => clock);
	for (const event of events) {
		recorder.handleEvent(event);
		clock += 1000;
	}
	return recorder.story();
}

describe('createCueRunStoryRecorder', () => {
	it('opens a chapter per statement and folds the calls that follow under it', () => {
		const story = record('claude-code', [
			calls('a'),
			ends('a'),
			says('Fetching the packets.'),
			calls('b'),
			ends('b', { status: 'completed', exitCode: 1 }),
			says('Writing the reviews.'),
			calls('c'),
		]);

		expect(story.chapters.map((c) => [c.text, c.stepCount, c.failedCount])).toEqual([
			['', 1, 0],
			['Fetching the packets.', 1, 1],
			['Writing the reviews.', 1, 0],
		]);
		expect(story.chapters[1].steps[0]).toMatchObject({
			status: 'failed',
			startedAt: 4000,
			endedAt: 5000,
		});
		expect(story.chapters[2].steps[0]).toMatchObject({ status: 'running', code: 'run c' });
	});

	it('settles a call in the chapter it was made in, after the agent has moved on', () => {
		const story = record('claude-code', [says('One.'), calls('a'), says('Two.'), ends('a')]);

		expect(story.chapters[0].steps[0].status).toBe('completed');
		expect(story.chapters[1].stepCount).toBe(0);
	});

	it('leaves out reasoning and everything a subagent says or does', () => {
		const story = record('claude-code', [
			says('Main statement.'),
			says('private reasoning', { isReasoning: true }),
			says('Subagent prose.', { parentToolUseId: 'task-1' }),
			{ ...calls('nested'), parentToolUseId: 'task-1' },
		]);

		expect(story.chapters).toHaveLength(1);
		expect(story.chapters[0]).toMatchObject({ text: 'Main statement.', stepCount: 0 });
	});

	it('does not repeat the last statement when the final result carries the same words', () => {
		const story = record('claude-code', [says('All done.'), { type: 'result', text: 'All done.' }]);

		expect(story.chapters.map((c) => c.text)).toEqual(['All done.']);
	});

	it('joins token deltas into one statement', () => {
		const story = record('grok', [says('Check'), says('ing the '), says('build.')]);

		expect(story.chapters.map((c) => c.text)).toEqual(['Checking the build.']);
	});

	it('bounds what it keeps while the counts stay true', () => {
		const busy = record('claude-code', [
			says('Busy.'),
			...Array.from({ length: MAX_STORY_STEPS + 5 }, (_, i) => calls(`s${i}`)),
		]);
		expect(busy.chapters[0].steps).toHaveLength(MAX_STORY_STEPS);
		expect(busy.chapters[0].stepCount).toBe(MAX_STORY_STEPS + 5);
		expect(busy.chapters[0].steps[0].id).toBe('s5');

		const chatty = record(
			'claude-code',
			Array.from({ length: MAX_STORY_CHAPTERS + 3 }, (_, i) => [
				says(`Say ${i}`),
				calls(`c${i}`),
			]).flat()
		);
		expect(chatty.chapters).toHaveLength(MAX_STORY_CHAPTERS);
		expect(chatty.droppedChapters).toBe(3);
		expect(chatty.chapters[0].text).toBe('Say 3');
	});
});

describe('summarizeCueRunStory', () => {
	it('reports the latest statement and the call still running', () => {
		const story = record('claude-code', [
			says('Checking both hosts.'),
			calls('slow'),
			calls('quick'),
			ends('quick'),
		]);

		expect(summarizeCueRunStory(story)).toMatchObject({
			headline: 'Checking both hosts.',
			step: { id: 'slow', status: 'running' },
		});
	});

	it('has nothing to say about a run with no story', () => {
		expect(summarizeCueRunStory(null)).toEqual({ headline: null, step: null });
	});

	it('takes the first paragraph, as plain text', () => {
		expect(cueRunHeadline('## Reviews **written**\n\nBoth are normal.')).toBe('Reviews written');
	});
});

describe('describeToolIntent', () => {
	it("prefers the agent's own description of a command", () => {
		expect(
			describeToolIntent('Bash', { command: 'bin/fetch.sh', description: 'Fetch the packets' })
		).toEqual({ text: 'Fetch the packets', code: 'bin/fetch.sh' });
	});

	it('shows the script an MCP tool ran, not only the name of the tool', () => {
		expect(describeToolIntent('mcp__ctx__ctx_execute', { code: 'print(1)' })).toEqual({
			text: 'Ran',
			code: 'print(1)',
		});
	});

	it('drops the cd in front of a command, and keeps one that is the whole command', () => {
		expect(describeToolIntent('Bash', { command: 'cd "/a b/c" && npm test' }).code).toBe(
			'npm test'
		);
		expect(describeToolIntent('Bash', { command: 'cd /work' }).code).toBe('cd /work');
	});

	it('does not read the body of a write as the purpose of the call', () => {
		expect(
			describeToolIntent('mcp__linear__create_issue', { description: 'A long issue body' })
		).toEqual({ text: 'Called linear create issue' });
	});
});
