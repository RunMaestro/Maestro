/**
 * The rules behind the `autorun.completed` source box: how a trigger's sources
 * are written as text, and how the text is read back, without an edit losing a
 * source or widening one.
 */

import { describe, it, expect } from 'vitest';
import {
	autoRunSourceFields,
	autoRunSourceKey,
	autoRunSourceText,
	autoRunSourceWords,
	parseAgentList,
} from '../../../../renderer/components/CuePipelineEditor/panels/triggers/autoRunSource';
import type { CuePipelineSessionInfo } from '../../../../shared/cue-pipeline-types';

const agent = (id: string, name: string): CuePipelineSessionInfo => ({
	id,
	name,
	toolType: 'claude-code',
});

const SESSIONS = [
	agent('worker-id', 'Worker'),
	agent('other-id', 'Other'),
	// A name the box would split in two.
	agent('pair-id', 'Research, Docs'),
	// Two agents with one name.
	agent('twin-1', 'Twin'),
	agent('twin-2', 'Twin'),
	// An agent whose name is another agent's id.
	agent('shadow-id', 'worker-id'),
];

/** Write a config as text, read the text back, and store it: what one real edit round does. */
const roundTrip = (config: Parameters<typeof autoRunSourceWords>[0]) =>
	autoRunSourceFields(parseAgentList(autoRunSourceText(config, SESSIONS)), SESSIONS);

describe('parseAgentList', () => {
	it('splits on commas, trims, and drops blanks and repeats', () => {
		expect(parseAgentList(' Worker ,, Other,Worker, ')).toEqual(['Worker', 'Other']);
		expect(parseAgentList('  ')).toEqual([]);
	});
});

describe('autoRunSourceWords', () => {
	it('shows the names in source_session as they are', () => {
		expect(autoRunSourceWords({ source_session: ['Worker', 'Other'] }, SESSIONS)).toEqual([
			'Worker',
			'Other',
		]);
		expect(autoRunSourceText({ source_session: 'Worker' }, SESSIONS)).toBe('Worker');
	});

	it("shows an id-only source by its agent's name, and an unknown id as it is", () => {
		expect(autoRunSourceWords({ source_session_ids: ['worker-id', 'gone-id'] }, SESSIONS)).toEqual([
			'Worker',
			'gone-id',
		]);
	});

	it('shows the id when the name would not read back as that agent', () => {
		// A comma in the name, a name two agents share, a name that is another agent's id.
		expect(
			autoRunSourceWords({ source_session_ids: ['pair-id', 'twin-1', 'shadow-id'] }, SESSIONS)
		).toEqual(['pair-id', 'twin-1', 'shadow-id']);
	});

	it('shows an agent once when both fields name it', () => {
		expect(
			autoRunSourceWords(
				{ source_session: 'Worker', source_session_ids: ['worker-id', 'other-id'] },
				SESSIONS
			)
		).toEqual(['Worker', 'Other']);
	});

	it('keeps a name that matches no agent beside the agent its id still finds', () => {
		// The rename-proof form after a rename: the name is stale, the id is not.
		expect(
			autoRunSourceWords({ source_session: 'OldName', source_session_ids: ['worker-id'] }, SESSIONS)
		).toEqual(['OldName', 'Worker']);
	});

	it('works with no agent list at all', () => {
		expect(
			autoRunSourceWords({ source_session: 'Worker', source_session_ids: ['x'] }, undefined)
		).toEqual(['Worker', 'x']);
	});
});

describe('autoRunSourceFields', () => {
	it('stores an agent the text names with its id, so the trigger survives a rename', () => {
		expect(autoRunSourceFields(['Worker', 'Other'], SESSIONS)).toEqual({
			names: ['Worker', 'Other'],
			ids: ['worker-id', 'other-id'],
		});
	});

	it('keeps a word that names no agent as typed, with no id', () => {
		expect(autoRunSourceFields(['Worker', 'Not Here Yet'], SESSIONS)).toEqual({
			names: ['Worker', 'Not Here Yet'],
			ids: ['worker-id'],
		});
	});

	it('takes an id for the agent it is, and writes the name when the name is safe', () => {
		expect(autoRunSourceFields(['other-id'], SESSIONS)).toEqual({
			names: ['Other'],
			ids: ['other-id'],
		});
	});

	it('never stores a name that would match more agents than the one meant', () => {
		// By name, "Twin" is both twins and "worker-id" is the worker.
		expect(autoRunSourceFields(['twin-1', 'shadow-id', 'pair-id'], SESSIONS)).toEqual({
			names: ['twin-1', 'shadow-id', 'pair-id'],
			ids: ['twin-1', 'shadow-id', 'pair-id'],
		});
	});

	it('leaves a name two agents share as the name the user typed', () => {
		expect(autoRunSourceFields(['Twin'], SESSIONS)).toEqual({ names: ['Twin'], ids: [] });
	});
});

describe('a round through the box', () => {
	it.each([
		[{ source_session_ids: ['worker-id'] }, ['worker-id']],
		[
			{ source_session_ids: ['pair-id', 'twin-2', 'shadow-id'] },
			['pair-id', 'twin-2', 'shadow-id'],
		],
		[{ source_session: 'Research, Docs', source_session_ids: ['pair-id'] }, ['pair-id']],
		[{ source_session: 'Worker', source_session_ids: ['worker-id'] }, ['worker-id']],
		[{ source_session: 'OldName', source_session_ids: ['worker-id'] }, ['worker-id']],
	])('keeps every agent %j names by id', (config, ids) => {
		expect(roundTrip(config).ids).toEqual(ids);
	});

	it('does not turn a comma-named agent that is only named, with no id, into its halves', () => {
		// The name resolves to the agent, so the box shows (and stores) its id.
		expect(roundTrip({ source_session: 'Research, Docs' })).toEqual({
			names: ['pair-id'],
			ids: ['pair-id'],
		});
	});
});

describe('autoRunSourceKey', () => {
	const key = (text: string) => autoRunSourceKey(parseAgentList(text), SESSIONS);

	it('is the same for text that names the same sources', () => {
		expect(key('Worker, Other')).toBe(key(' Other ,Worker, '));
		// A name and the id of the same agent are one source.
		expect(key('Worker')).toBe(key('worker-id'));
	});

	it('differs when a source is added, removed, or is another agent', () => {
		expect(key('Worker')).not.toBe(key('Worker, Other'));
		expect(key('Worker')).not.toBe(key('Other'));
		expect(key('Worker')).not.toBe(key(''));
		// Twin by name is not either twin by id.
		expect(key('Twin')).not.toBe(key('twin-1'));
	});

	it('matches a config against the text the box shows for it', () => {
		const config = { source_session: 'OldName', source_session_ids: ['worker-id', 'pair-id'] };
		expect(key(autoRunSourceText(config, SESSIONS))).toBe(
			autoRunSourceKey(autoRunSourceWords(config, SESSIONS), SESSIONS)
		);
	});
});
