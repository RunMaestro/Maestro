/**
 * The dispatcher's fan-out rule, shared with the fleet view and the Pipeline
 * List badges: id first, then name or id.
 */

import { describe, expect, it } from 'vitest';
import { fanOutTargetIds, resolveFanOutTargets } from '../../../shared/cue/fan-out-targets';

const AGENTS = [
	{ id: 'a', name: 'Alpha' },
	{ id: 'b', name: 'Bravo' },
];

describe('resolveFanOutTargets', () => {
	it('prefers the id, so a renamed agent still resolves', () => {
		const [target] = resolveFanOutTargets({ fan_out: ['Old Name'], fan_out_ids: ['b'] }, AGENTS);
		expect(target).toEqual({ index: 0, name: 'Old Name', agent: AGENTS[1] });
	});

	it('falls back to the name when the saved id no longer exists', () => {
		const [target] = resolveFanOutTargets({ fan_out: ['Bravo'], fan_out_ids: ['deleted'] }, AGENTS);
		expect(target.agent?.id).toBe('b');
	});

	it('matches a bare id written in fan_out (legacy YAML)', () => {
		expect(resolveFanOutTargets({ fan_out: ['a'] }, AGENTS)[0].agent?.id).toBe('a');
	});

	it('leaves an unknown target unresolved and keeps its index', () => {
		const targets = resolveFanOutTargets({ fan_out: ['Alpha', 'Nobody'] }, AGENTS);
		expect(targets.map((t) => [t.index, t.name, t.agent?.id])).toEqual([
			[0, 'Alpha', 'a'],
			[1, 'Nobody', undefined],
		]);
	});

	it('is empty without a fan-out', () => {
		expect(resolveFanOutTargets({}, AGENTS)).toEqual([]);
	});
});

describe('fanOutTargetIds', () => {
	it('drops unresolved targets and duplicates', () => {
		expect(fanOutTargetIds({ fan_out: ['Bravo', 'b', 'Nobody', 'Alpha'] }, AGENTS)).toEqual([
			'b',
			'a',
		]);
	});
});
