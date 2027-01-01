import { describe, expect, it, vi } from 'vitest';
import { drawLink } from '../../../../renderer/components/DocumentGraph/mindMapCanvas';
import { graphEdgeGeometry } from '../../../../renderer/utils/graphEdgeGeometry';

describe('drawLink', () => {
	it.each([
		[false, false],
		[true, false],
		[true, true],
	])('draws shared routing with arrows=%s and reciprocal lanes=%s', (directed, reverse) => {
		const context = {
			beginPath: vi.fn(),
			moveTo: vi.fn(),
			lineTo: vi.fn(),
			bezierCurveTo: vi.fn(),
			quadraticCurveTo: vi.fn(),
			stroke: vi.fn(),
			setLineDash: vi.fn(),
			closePath: vi.fn(),
			fill: vi.fn(),
		};
		const geometry = directed
			? graphEdgeGeometry(
					{ centerX: 0, centerY: 0, halfWidth: 10, halfHeight: 10 },
					{ centerX: 100, centerY: 60, halfWidth: 10, halfHeight: 10 },
					reverse
				)
			: undefined;
		drawLink(
			context as unknown as CanvasRenderingContext2D,
			geometry?.start.x ?? 0,
			geometry?.start.y ?? 0,
			geometry?.end.x ?? 100,
			geometry?.end.y ?? 60,
			'#9146FF',
			1.5,
			true,
			directed,
			geometry
		);
		expect(context.setLineDash).toHaveBeenCalledWith([6, 4]);
		expect(context.setLineDash).toHaveBeenLastCalledWith([]);
		expect(context.stroke).toHaveBeenCalledOnce();
		expect(context.fill).toHaveBeenCalledTimes(directed ? 1 : 0);
		if (directed) expect(context.moveTo).toHaveBeenLastCalledWith(geometry!.end.x, geometry!.end.y);
		if (reverse)
			expect(context.quadraticCurveTo).toHaveBeenCalledWith(
				geometry!.control!.x,
				geometry!.control!.y,
				geometry!.end.x,
				geometry!.end.y
			);
	});

	// A link at 4x unit (zoomed out to 25%) is four times the canvas size, which
	// is the same size on screen.
	it('scales the line, the dash and a wide arrowhead by the unit', () => {
		const draw = (lineWidth: number, unit?: number) => {
			const context = {
				lineWidth: 0,
				beginPath: vi.fn(),
				moveTo: vi.fn(),
				lineTo: vi.fn<(x: number, y: number) => void>(),
				stroke: vi.fn(),
				setLineDash: vi.fn(),
				closePath: vi.fn(),
				fill: vi.fn(),
			};
			drawLink(
				context as unknown as CanvasRenderingContext2D,
				0,
				0,
				100,
				0,
				'#9146FF',
				lineWidth,
				true,
				true,
				undefined,
				unit
			);
			const [headX] = context.lineTo.mock.lastCall!;
			return { context, head: 100 - headX };
		};
		const plain = draw(8);
		const scaled = draw(8, 4);

		expect(scaled.context.lineWidth).toBe(32);
		expect(scaled.context.setLineDash).toHaveBeenCalledWith([24, 16]);
		expect(scaled.head).toBeCloseTo(plain.head * 4);
		// A thin line's head shrinks with the graph instead, but stays past the line.
		const thin = draw(0.75, 4);
		expect(thin.head).toBeLessThan(draw(0.75).head * 4);
		expect(thin.head).toBeGreaterThan(thin.context.lineWidth);
	});
});
