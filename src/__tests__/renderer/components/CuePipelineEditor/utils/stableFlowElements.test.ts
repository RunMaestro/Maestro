import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { Node } from 'reactflow';
import {
	reuseUnchangedElements,
	useStableElements,
	withMeasuredSize,
} from '../../../../../renderer/components/CuePipelineEditor/utils/stableFlowElements';

const theme = { colors: { accent: '#fff' } };
const onConfigure = () => {};

/** A fresh object every call, the way the converters build them. */
function buildNode(id: string, overrides: Partial<Node> = {}, data: object = {}): Node {
	return {
		id,
		type: 'agent',
		position: { x: 10, y: 20 },
		data: {
			label: id,
			isRunning: false,
			pipelineColors: ['#a', '#b'],
			theme,
			onConfigure,
			...data,
		},
		style: { pointerEvents: 'none' },
		...overrides,
	};
}

describe('reuseUnchangedElements', () => {
	it('returns the previous array when a rebuild changed nothing', () => {
		const prev = [buildNode('a'), buildNode('b')];
		expect(reuseUnchangedElements(prev, [buildNode('a'), buildNode('b')])).toBe(prev);
	});

	it('replaces only the element whose data changed', () => {
		const prev = [buildNode('a'), buildNode('b')];
		const running = buildNode('b', {}, { isRunning: true });
		const result = reuseUnchangedElements(prev, [buildNode('a'), running]);
		expect(result).not.toBe(prev);
		expect(result[0]).toBe(prev[0]);
		expect(result[1]).toBe(running);
	});

	it.each([
		['position', buildNode('a', { position: { x: 11, y: 20 } })],
		['an added key', buildNode('a', { zIndex: 5 })],
		['array contents', buildNode('a', {}, { pipelineColors: ['#a', '#c'] })],
		['a callback', buildNode('a', {}, { onConfigure: () => {} })],
	])('treats a change to %s as a change', (_what, next) => {
		expect(reuseUnchangedElements([buildNode('a')], [next])[0]).toBe(next);
	});

	it('returns a new array when elements are added, removed or reordered', () => {
		const prev = [buildNode('a'), buildNode('b')];
		expect(reuseUnchangedElements(prev, [buildNode('a')])).toEqual([prev[0]]);
		expect(reuseUnchangedElements(prev, [...prev, buildNode('c')])).toHaveLength(3);
		const reordered = reuseUnchangedElements(prev, [buildNode('b'), buildNode('a')]);
		expect(reordered).not.toBe(prev);
		expect(reordered[0]).toBe(prev[1]);
	});
});

describe('useStableElements', () => {
	it('keeps the array identity across renders that rebuild equal elements', () => {
		const { result, rerender } = renderHook(({ nodes }) => useStableElements(nodes), {
			initialProps: { nodes: [buildNode('a')] },
		});
		const first = result.current;
		rerender({ nodes: [buildNode('a')] });
		expect(result.current).toBe(first);
		rerender({ nodes: [buildNode('a', {}, { isRunning: true })] });
		expect(result.current).not.toBe(first);
	});
});

describe('withMeasuredSize', () => {
	it('carries the measured size onto a rebuilt node', () => {
		const onScreen = buildNode('a', { width: 240, height: 80 });
		expect(withMeasuredSize(buildNode('a'), onScreen)).toMatchObject({ width: 240, height: 80 });
	});

	it('leaves a node alone when there is no measurement to carry', () => {
		const node = buildNode('a');
		expect(withMeasuredSize(node, undefined)).toBe(node);
		expect(withMeasuredSize(node, buildNode('a'))).toBe(node);
	});

	it('prefers the size a backdrop node declares over a stale measurement', () => {
		const onScreen = buildNode('g', { width: 300, height: 200 });
		const grown = buildNode('g', {}, { width: 900, height: 600 });
		expect(withMeasuredSize(grown, onScreen)).toMatchObject({ width: 900, height: 600 });
	});
});
