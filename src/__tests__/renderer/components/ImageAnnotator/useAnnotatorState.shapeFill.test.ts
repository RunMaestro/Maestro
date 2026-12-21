/**
 * Fill mode of the annotator's square and circle tools.
 *
 * The contract: squares and circles draw as a border by default. Pressing the
 * tool's key (or clicking its button) again while it is active toggles filled /
 * border, and also restyles the selected shape - the one just drawn is
 * selected, so a second press changes what the user is looking at.
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
	isFillableShapeTool,
	useAnnotatorState,
	type Shape,
	type ShapeKind,
} from '../../../../renderer/components/ImageAnnotator/useAnnotatorState';

const IMAGE = 'data:image/png;base64,IMAGE';

function renderAnnotator() {
	return renderHook(() => useAnnotatorState(IMAGE));
}

function drawShape(
	result: { current: ReturnType<typeof useAnnotatorState> },
	id: string,
	kind: ShapeKind
): void {
	const shape: Shape = {
		id,
		kind,
		x1: 10,
		y1: 10,
		x2: 60,
		y2: 60,
		style: { color: '#ff0000', size: 4, filled: result.current.shapeFilled },
	};
	act(() => result.current.beginShape(shape));
	act(() => result.current.commitCurrentShape());
}

describe('useAnnotatorState shape fill mode', () => {
	it('starts in border mode', () => {
		const { result } = renderAnnotator();
		expect(result.current.shapeFilled).toBe(false);
	});

	it('picks the tool on the first press without touching the fill mode', () => {
		const { result } = renderAnnotator();
		act(() => result.current.activateTool('rect'));
		expect(result.current.tool).toBe('rect');
		expect(result.current.shapeFilled).toBe(false);
	});

	it('toggles the fill mode when the active square or circle tool is pressed again', () => {
		const { result } = renderAnnotator();
		act(() => result.current.activateTool('ellipse'));
		act(() => result.current.activateTool('ellipse'));
		expect(result.current.tool).toBe('ellipse');
		expect(result.current.shapeFilled).toBe(true);
		act(() => result.current.activateTool('ellipse'));
		expect(result.current.shapeFilled).toBe(false);
	});

	it('keeps the fill mode across a switch between square and circle', () => {
		const { result } = renderAnnotator();
		act(() => result.current.activateTool('rect'));
		act(() => result.current.activateTool('rect'));
		act(() => result.current.activateTool('ellipse'));
		expect(result.current.tool).toBe('ellipse');
		expect(result.current.shapeFilled).toBe(true);
	});

	it('flips the selected shape along with the mode', () => {
		const { result } = renderAnnotator();
		act(() => result.current.activateTool('rect'));
		drawShape(result, 'box', 'rect');
		expect(result.current.selectedShapeId).toBe('box');
		expect(result.current.shapes[0].style.filled).toBe(false);

		act(() => result.current.activateTool('rect'));
		expect(result.current.shapes[0].style.filled).toBe(true);
		expect(result.current.shapeFilled).toBe(true);
		expect(result.current.selectedShapeId).toBe('box');

		act(() => result.current.activateTool('rect'));
		expect(result.current.shapes[0].style.filled).toBe(false);
		expect(result.current.shapeFilled).toBe(false);
	});

	it('does not toggle for tools without a fill mode', () => {
		const { result } = renderAnnotator();
		act(() => result.current.activateTool('arrow'));
		act(() => result.current.activateTool('arrow'));
		expect(result.current.tool).toBe('arrow');
		expect(result.current.shapeFilled).toBe(false);
	});

	it('only treats square and circle as fillable', () => {
		expect(isFillableShapeTool('rect')).toBe(true);
		expect(isFillableShapeTool('ellipse')).toBe(true);
		expect(isFillableShapeTool('arrow')).toBe(false);
		expect(isFillableShapeTool('pen')).toBe(false);
	});
});
