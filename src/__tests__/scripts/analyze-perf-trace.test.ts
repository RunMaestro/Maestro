/**
 * scripts/analyze-perf-trace.mjs turns a field trace into the hottest-JS table.
 * These tests pin which sampling-profiler time gets charged to a function.
 */
import { describe, expect, it } from 'vitest';
import { analyzeProfile } from '../../../scripts/analyze-perf-trace.mjs';

function profileOf(samples: number[], deltas: number[]) {
	const node = (id: number, functionName: string) => ({
		id,
		callFrame: { functionName, url: 'app.js', lineNumber: id },
	});
	return {
		pid: 1,
		tid: 1,
		nodes: new Map([
			[1, node(1, 'firstHit')],
			[2, node(2, 'reallyHot')],
		]),
		samples,
		deltas,
	};
}

describe('analyzeProfile', () => {
	it('does not charge the profiler startup in the first delta to the first sample', () => {
		const result = analyzeProfile(profileOf([1, 2, 1], [731_000, 90_000, 50_000]));

		expect(
			result.hotFunctions.map((f: { name: string; selfMs: number }) => [f.name, f.selfMs])
		).toEqual([
			['reallyHot', 90],
			['firstHit', 50],
		]);
		expect(result.sampledMs).toBe(140);
	});
});
