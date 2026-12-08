import { describe, it, expect } from 'vitest';
import {
	anchorRotatedXyChartLabels,
	withXyChartLabelRotation,
	xyChartLabelRotation,
} from '../../../renderer/utils/xyChartAxisLabels';

const SOURCE = `xychart-beta
    title "Trial hours"
    x-axis ["ScopeJudge", "EthiBench", "PACEbench"]
    bar [13.66, 7.79, 6.60]`;

/**
 * The bottom axis of a mermaid xychart render: one tick path and one label text
 * per category, in the groups and attribute shapes mermaid 11 emits.
 */
function xyChartSvg(
	labels: string[],
	{ spacing, rotation = 0, ticks = true }: { spacing: number; rotation?: number; ticks?: boolean }
): string {
	const xs = labels.map((_, i) => 100 + i * spacing);
	const tickPaths = ticks
		? `<g class="ticks">${xs.map((x) => `<path d="M ${x},402 L ${x},407"></path>`).join('')}</g>`
		: '';
	const texts = labels
		.map(
			(label, i) =>
				`<text x="0" y="0" font-size="14" dominant-baseline="text-before-edge" text-anchor="middle" transform="translate(${xs[i]}, 412) rotate(${rotation})">${label}</text>`
		)
		.join('');
	return `<svg viewBox="0 0 700 500" aria-roledescription="xychart"><g class="main"><g class="bottom-axis">${tickPaths}<g class="label">${texts}</g></g></g></svg>`;
}

function parseSvg(markup: string): SVGSVGElement {
	const doc = new DOMParser().parseFromString(markup, 'text/html');
	return doc.body.querySelector('svg') as unknown as SVGSVGElement;
}

describe('xyChartLabelRotation', () => {
	const names = ['ScopeJudge', 'EthiBench', 'PACEbench', 'SecBench', 'StealthBench'];

	it('angles labels at 45 degrees when neighbours overlap but a diagonal clears them', () => {
		// 40 units between ticks, ~84 units per label: a smear when level.
		expect(xyChartLabelRotation(SOURCE, xyChartSvg(names, { spacing: 40 }))).toBe(-45);
	});

	it('stands labels upright when even the diagonal is too tight', () => {
		// 20 * sin(45deg) = 14.1, under the 17.5 a 14px line needs.
		expect(xyChartLabelRotation(SOURCE, xyChartSvg(names, { spacing: 20 }))).toBe(-90);
	});

	it('leaves labels level when they already fit', () => {
		expect(
			xyChartLabelRotation(SOURCE, xyChartSvg(['jan', 'feb', 'mar'], { spacing: 100 }))
		).toBeNull();
	});

	it('respects a rotation the author chose', () => {
		const authored = `%%{init: {"xyChart": {"xAxis": {"labelRotation": 30}}}}%%\n${SOURCE}`;
		expect(xyChartLabelRotation(authored, xyChartSvg(names, { spacing: 40 }))).toBeNull();
	});

	it('ignores every other diagram type', () => {
		expect(
			xyChartLabelRotation('flowchart LR\n  A --> B', xyChartSvg(names, { spacing: 40 }))
		).toBeNull();
	});

	it('accepts the non-beta xychart keyword', () => {
		const source = SOURCE.replace('xychart-beta', 'xychart');
		expect(xyChartLabelRotation(source, xyChartSvg(names, { spacing: 40 }))).toBe(-45);
	});

	it('finds nothing to rotate on a horizontal chart (no bottom-axis labels)', () => {
		const svg = '<svg viewBox="0 0 700 500"><g class="left-axis"><g class="label"></g></g></svg>';
		expect(xyChartLabelRotation(SOURCE, svg)).toBeNull();
	});
});

describe('withXyChartLabelRotation', () => {
	it('puts the directive directly before the diagram type, after the author directive', () => {
		const authored = `%%{init: {"theme":"dark"}}%%\n${SOURCE}`;
		const result = withXyChartLabelRotation(authored, -45);

		const lines = result.split('\n');
		expect(lines[0]).toBe('%%{init: {"theme":"dark"}}%%');
		expect(lines[1]).toBe('%%{init: {"xyChart": {"xAxis": {"labelRotation": -45}}}}%%');
		expect(lines[2]).toBe('xychart-beta');
	});

	it('keeps front matter first', () => {
		const withFrontMatter = `---\ntitle: Hours\n---\n${SOURCE}`;
		const result = withXyChartLabelRotation(withFrontMatter, -90);

		expect(result.startsWith('---\ntitle: Hours\n---\n%%{init:')).toBe(true);
		expect(result).toContain('"labelRotation": -90');
	});

	it('returns a non-xychart source unchanged', () => {
		expect(withXyChartLabelRotation('pie\n  "a": 1', -45)).toBe('pie\n  "a": 1');
	});
});

describe('anchorRotatedXyChartLabels', () => {
	it("pins each rotated label's end to its own tick", () => {
		const svg = parseSvg(xyChartSvg(['ScopeJudge', 'XBOW'], { spacing: 40, rotation: -45 }));

		expect(anchorRotatedXyChartLabels(svg)).toBe(2);

		const texts = Array.from(svg.querySelectorAll('g.label text'));
		// Tick bottom 407 + 5 padding + 7 * cos(45deg) rise.
		const y = 407 + 5 + 7 * Math.abs(Math.cos((-45 * Math.PI) / 180));
		expect(texts[0].getAttribute('transform')).toBe(`translate(100, ${y}) rotate(-45)`);
		expect(texts[1].getAttribute('transform')).toBe(`translate(140, ${y}) rotate(-45)`);
		for (const text of texts) {
			expect(text.getAttribute('text-anchor')).toBe('end');
			expect(text.getAttribute('dominant-baseline')).toBe('middle');
		}
	});

	it('leaves level labels alone', () => {
		const svg = parseSvg(xyChartSvg(['jan', 'feb'], { spacing: 100 }));
		expect(anchorRotatedXyChartLabels(svg)).toBe(0);
		expect(svg.querySelector('g.label text')?.getAttribute('text-anchor')).toBe('middle');
	});

	it('leaves rotated labels alone when there are no ticks to pin them to', () => {
		const svg = parseSvg(xyChartSvg(['a', 'b'], { spacing: 40, rotation: -45, ticks: false }));
		expect(anchorRotatedXyChartLabels(svg)).toBe(0);
	});
});
