import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
import mermaid from 'mermaid';
import {
	MermaidRenderer,
	clearMermaidRenderCache,
} from '../../../renderer/components/MermaidRenderer';
import { createMockTheme, mockTheme } from '../../helpers/mockTheme';
import { AA_CONTRAST, contrastRatio } from '../../../shared/colorContrast';
import type { ThemeColors } from '../../../shared/theme-types';
import { THEMES } from '../../../shared/themes';
import { useZoomViewerStore } from '../../../renderer/components/ZoomViewer/zoomViewerStore';

// Mermaid is a static default import in MermaidRenderer. We stub parse (always
// valid) and render (returns a caller-supplied SVG) so each test controls the
// exact SVG markup that flows through the sanitize + reparse path.
const renderMock = vi.fn();
vi.mock('mermaid', () => ({
	default: {
		initialize: vi.fn(),
		parse: vi.fn(async () => true),
		render: vi.fn((id: string, source: string) => renderMock(id, source)),
	},
}));

const initializeMock = vi.mocked(mermaid.initialize);

beforeEach(() => {
	renderMock.mockReset();
	initializeMock.mockClear();
	clearMermaidRenderCache();
});

/**
 * Render once with a uniquely-named theme and return the themeVariables handed
 * to `mermaid.initialize`. The component re-initializes only when the theme name
 * changes (module-level cache), so each caller needs its own name.
 */
async function captureThemeVariables(
	name: string,
	colors: Partial<ThemeColors>
): Promise<Record<string, string>> {
	renderMock.mockResolvedValue({
		svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g/></svg>',
	});
	const theme = createMockTheme({ name, colors });
	const { container } = render(<MermaidRenderer chart="erDiagram\nA {}" theme={theme} />);
	await waitFor(() => {
		expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
	});

	const calls = initializeMock.mock.calls;
	const config = calls[calls.length - 1]?.[0] as
		| { themeVariables?: Record<string, string> }
		| undefined;
	expect(config?.themeVariables).toBeDefined();
	return config!.themeVariables!;
}

describe('MermaidRenderer', () => {
	it('renders a diagram whose SVG uses xlink:href without an xmlns:xlink declaration', async () => {
		// This mirrors Mermaid's C4 output: an <image xlink:href> without the
		// xmlns:xlink namespace declared on the root <svg>. A strict
		// image/svg+xml reparse rejects this (blank diagram) - the regression
		// this test guards. The renderer must parse it leniently and mount it.
		renderMock.mockResolvedValue({
			svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" aria-roledescription="c4"><image xlink:href="sprite.png" x="0" y="0"/><g/></svg>',
		});

		const { container } = render(<MermaidRenderer chart="C4Context" theme={mockTheme} />);

		await waitFor(() => {
			expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
		});
		// The xlink:href element survives into the mounted DOM.
		expect(container.querySelector('.mermaid-container svg image')).not.toBeNull();
	});

	describe('@ in a label (mermaid edge-id lexer rule)', () => {
		// Mermaid lexes `[^\\s"]+@` as an edge id and jison takes the longest
		// match, so `-->|@maestro ...|` fails to parse. The renderer escapes `@`
		// to `#64;` first; mermaid decodes it back when it draws the label.
		const chart = 'flowchart LR\n  C -->|@maestro from user| E[send]';

		it('escapes @ before parsing and rendering', async () => {
			renderMock.mockResolvedValue({
				svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g/></svg>',
			});
			const parseSpy = vi.mocked(mermaid.parse);
			parseSpy.mockClear();

			const { container } = render(<MermaidRenderer chart={chart} theme={mockTheme} />);

			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			expect(parseSpy.mock.calls[0][0]).toContain('|#64;maestro from user|');
			expect(renderMock.mock.calls[0][1]).toContain('|#64;maestro from user|');
		});

		it('shows the author their own source when a diagram still fails', async () => {
			// The escape is invisible on the happy path; it must stay invisible on
			// the error path too, or the source view shows text nobody wrote.
			const parseSpy = vi.mocked(mermaid.parse);
			parseSpy.mockRejectedValueOnce(new Error('Parse error on line 2'));

			const { container } = render(<MermaidRenderer chart={chart} theme={mockTheme} />);

			await waitFor(() => {
				expect(container.textContent).toContain('Failed to render Mermaid diagram');
			});
			expect(container.textContent).toContain('|@maestro from user|');
			expect(container.textContent).not.toContain('#64;');
		});
	});

	describe('foreignObject labels (htmlLabels: true)', () => {
		// Mermaid renders flowchart labels as HTML inside <foreignObject>, so a
		// `<br/>` in `A[Visibility only.<br/>Observation]` is a real <br> element.
		// DOMPurify's defaults (SVG-only profile + foreignObject not being an HTML
		// integration point) used to delete that whole subtree and leave the bare
		// text, which collapsed the line break, re-wrapped the text at the
		// foreignObject width, and clipped whatever no longer fit the height
		// mermaid had measured. Diagram content was lost, not just restyled.
		const labelSvg = (inner: string) =>
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><g><foreignObject width="120" height="40">${inner}</foreignObject></g></svg>`;

		it('keeps the <br> and its wrapper markup in a node label', async () => {
			renderMock.mockResolvedValue({
				svg: labelSvg(
					'<div xmlns="http://www.w3.org/1999/xhtml" style="display: table-cell;" class="labelBkg"><span class="nodeLabel"><p>Visibility only.<br/>Observation, not control</p></span></div>'
				),
			});

			const { container } = render(
				<MermaidRenderer chart="flowchart LR\nA[x]" theme={mockTheme} />
			);

			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});

			const label = container.querySelector('.mermaid-container foreignObject');
			expect(label).not.toBeNull();
			expect(label?.querySelector('br')).not.toBeNull();
			expect(label?.querySelector('span.nodeLabel')).not.toBeNull();
			// The break must sit BETWEEN the two halves, not be dropped so the text
			// collapses into "Visibility only.Observation".
			expect(label?.innerHTML).toContain('Visibility only.<br>Observation, not control');
		});

		it('still strips scripts and event handlers from inside a foreignObject', async () => {
			renderMock.mockResolvedValue({
				svg: labelSvg(
					'<div xmlns="http://www.w3.org/1999/xhtml"><script>globalThis.pwned = 1;</script><img src="x" onerror="globalThis.pwned = 1"/><iframe src="javascript:1"></iframe><a href="javascript:1">z</a></div>'
				),
			});

			const { container } = render(
				<MermaidRenderer chart="flowchart LR\nA[x]" theme={mockTheme} />
			);

			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});

			const mounted = container.querySelector('.mermaid-container')!;
			expect(mounted.querySelector('script')).toBeNull();
			expect(mounted.querySelector('iframe')).toBeNull();
			expect(mounted.querySelector('[onerror]')).toBeNull();
			expect(mounted.querySelector('a[href]')).toBeNull();
		});
	});

	it('renders a standard flowchart SVG', async () => {
		renderMock.mockResolvedValue({
			svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><g><rect width="10" height="10"/></g></svg>',
		});

		const { container } = render(<MermaidRenderer chart="flowchart LR\nA-->B" theme={mockTheme} />);

		await waitFor(() => {
			expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
		});
	});

	describe('render cache', () => {
		const chart = 'flowchart LR\nA-->B';

		function svgFor(id: string) {
			return `<svg xmlns="http://www.w3.org/2000/svg" id="${id}" viewBox="0 0 10 10"><style>#${id} .node{fill:red}</style><g/></svg>`;
		}

		it('draws a remounted diagram from the cache, without running mermaid again', async () => {
			renderMock.mockImplementation(async (id: string) => ({ svg: svgFor(id) }));
			const first = render(<MermaidRenderer chart={chart} theme={mockTheme} />);
			await waitFor(() => {
				expect(first.container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			first.unmount();
			expect(renderMock).toHaveBeenCalledTimes(1);

			const second = render(<MermaidRenderer chart={chart} theme={mockTheme} />);
			// On the first paint, not after an async render.
			expect(second.container.querySelector('.mermaid-container svg')).not.toBeNull();
			expect(renderMock).toHaveBeenCalledTimes(1);
		});

		it('gives every cached copy its own diagram id, styles included', async () => {
			renderMock.mockImplementation(async (id: string) => ({ svg: svgFor(id) }));
			const first = render(<MermaidRenderer chart={chart} theme={mockTheme} />);
			await waitFor(() => {
				expect(first.container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			const second = render(<MermaidRenderer chart={chart} theme={mockTheme} />);

			const firstSvg = first.container.querySelector('.mermaid-container svg')!;
			const secondSvg = second.container.querySelector('.mermaid-container svg')!;
			expect(secondSvg.id).not.toBe(firstSvg.id);
			expect(secondSvg.querySelector('style')?.textContent).toContain(`#${secondSvg.id} `);
		});

		it('does not redraw for a new theme object with the same name', async () => {
			renderMock.mockImplementation(async (id: string) => ({ svg: svgFor(id) }));
			const { container, rerender } = render(<MermaidRenderer chart={chart} theme={mockTheme} />);
			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			rerender(<MermaidRenderer chart={chart} theme={{ ...mockTheme }} />);
			expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			expect(renderMock).toHaveBeenCalledTimes(1);
		});

		it('renders again when the source changes', async () => {
			renderMock.mockImplementation(async (id: string) => ({ svg: svgFor(id) }));
			const { container, rerender } = render(<MermaidRenderer chart={chart} theme={mockTheme} />);
			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			rerender(<MermaidRenderer chart={'flowchart LR\nA-->C'} theme={mockTheme} />);
			await waitFor(() => {
				expect(renderMock).toHaveBeenCalledTimes(2);
			});
		});
	});

	describe('xychart category labels', () => {
		const chart =
			'xychart-beta\n  x-axis ["ScopeJudge", "EthiBench", "PACEbench"]\n  bar [13, 7, 6]';

		function axisSvg(rotation: number): string {
			const xs = [100, 140, 180];
			const ticks = xs.map((x) => `<path d="M ${x},402 L ${x},407"></path>`).join('');
			const labels = ['ScopeJudge', 'EthiBench', 'PACEbench']
				.map(
					(label, i) =>
						`<text font-size="14" text-anchor="middle" transform="translate(${xs[i]}, 412) rotate(${rotation})">${label}</text>`
				)
				.join('');
			return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 500"><g class="bottom-axis"><g class="ticks">${ticks}</g><g class="label">${labels}</g></g></svg>`;
		}

		it('draws colliding labels again at an angle, pinned to their ticks', async () => {
			renderMock.mockImplementation(async (_id: string, source: string) => ({
				svg: axisSvg(source.includes('"labelRotation": -45') ? -45 : 0),
			}));

			const { container } = render(<MermaidRenderer chart={chart} theme={mockTheme} />);

			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			expect(renderMock).toHaveBeenCalledTimes(2);
			const label = container.querySelector('.mermaid-container g.label text');
			expect(label?.getAttribute('transform')).toMatch(/^translate\(100, [\d.]+\) rotate\(-45\)$/);
			expect(label?.getAttribute('text-anchor')).toBe('end');
		});

		it('renders once when the labels already fit', async () => {
			renderMock.mockResolvedValue({
				svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 500"><g class="bottom-axis"><g class="label"><text font-size="14" transform="translate(100, 412) rotate(0)">jan</text><text font-size="14" transform="translate(300, 412) rotate(0)">feb</text></g></g></svg>',
			});

			const { container } = render(
				<MermaidRenderer
					chart={'xychart-beta\n  x-axis [jan, feb]\n  bar [1, 2]'}
					theme={mockTheme}
				/>
			);

			await waitFor(() => {
				expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
			});
			expect(renderMock).toHaveBeenCalledTimes(1);
		});
	});

	describe('theme contrast', () => {
		it('keeps every mindmap section label readable on its own fill, in every theme', async () => {
			// Mermaid paints section `i` with cScale{i} and its label with
			// cScaleLabel{i}. Before this was fixed, cScaleLabel* was never set, so
			// every label fell back to the theme's textMain painted straight onto a
			// saturated fill: 80 of 80 theme/fill pairs failed AA, three at ratio
			// 1.00 where label and fill were literally the same color.
			for (const [themeId, theme] of Object.entries(THEMES)) {
				const vars = await captureThemeVariables(`cscale-${themeId}`, theme.colors);
				for (let i = 0; i < 12; i++) {
					const fill = vars[`cScale${i}`];
					const label = vars[`cScaleLabel${i}`];
					// Assert both are real hex BEFORE measuring. contrastRatio returns
					// its leave-it-alone 21 for anything hexToRgb cannot parse -
					// including undefined and mermaid's derived hsl() strings - so a
					// bare ratio assertion here would pass while measuring nothing.
					expect(fill, `${themeId} cScale${i} fill`).toMatch(/^#[0-9a-fA-F]{6}$/);
					expect(label, `${themeId} cScaleLabel${i}`).toMatch(/^#[0-9a-fA-F]{6}$/);
					expect(contrastRatio(label, fill), `${themeId} cScale${i}`).toBeGreaterThanOrEqual(
						AA_CONTRAST
					);
				}
			}
		});

		it('declares all twelve section fills as parseable hex', async () => {
			// This is what keeps the test above honest. Indices mermaid derives on
			// its own come back as hsl() strings; hexToRgb returns null for those
			// and contrastRatio then returns its leave-it-alone 21, so a contrast
			// assertion over them passes without measuring anything.
			const vars = await captureThemeVariables('cscale-hex', mockTheme.colors);
			for (let i = 0; i < 12; i++) {
				expect(vars[`cScale${i}`], `cScale${i}`).toMatch(/^#[0-9a-fA-F]{6}$/);
				expect(vars[`cScaleLabel${i}`], `cScaleLabel${i}`).toMatch(/^#[0-9a-fA-F]{6}$/);
			}
		});

		it('gives each git branch label a color measured against its own fill', async () => {
			const vars = await captureThemeVariables('git-labels', mockTheme.colors);
			for (let i = 0; i < 4; i++) {
				expect(
					contrastRatio(vars[`gitBranchLabel${i}`], vars[`git${i}`]),
					`gitBranchLabel${i}`
				).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		});

		it('pins ER attribute row fills so labels stay readable', async () => {
			// Regression: Mermaid's base theme derives rowOdd from
			// lighten(primaryColor, 75), which renders a near-white attribute row
			// on a dark theme while the label keeps the theme's light text color -
			// the row text was effectively invisible. Both stripes must now be
			// supplied by us and clear AA against the label color.
			const vars = await captureThemeVariables('contrast-dark', {
				bgMain: '#282a36',
				textMain: '#f8f8f2',
				accent: '#bd93f9',
			});

			expect(vars.rowOdd).toBeDefined();
			expect(vars.rowEven).toBeDefined();
			expect(contrastRatio(vars.nodeTextColor, vars.rowOdd)).toBeGreaterThanOrEqual(AA_CONTRAST);
			expect(contrastRatio(vars.nodeTextColor, vars.rowEven)).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('keeps node labels readable on every node fill', async () => {
			const vars = await captureThemeVariables('contrast-fills', {
				bgMain: '#282a36',
				textMain: '#f8f8f2',
				accent: '#bd93f9',
				success: '#50fa7b',
				warning: '#ffb86c',
			});

			for (const fill of [vars.primaryColor, vars.secondaryColor, vars.tertiaryColor]) {
				expect(contrastRatio(vars.nodeTextColor, fill)).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		});

		it('rescues a theme whose text color collides with its own node fills', async () => {
			// A low-contrast theme (text barely distinct from the tinted fill)
			// must not be passed through unchanged.
			const vars = await captureThemeVariables('contrast-collision', {
				bgMain: '#3a3a3a',
				textMain: '#454545',
				accent: '#4a4a4a',
				success: '#4a4a4a',
				warning: '#4a4a4a',
			});

			expect(vars.nodeTextColor).not.toBe('#454545');
			expect(contrastRatio(vars.nodeTextColor, vars.rowOdd)).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('uses a contrasting foreground for text painted on the accent', async () => {
			const vars = await captureThemeVariables('contrast-accent', {
				accent: '#bd93f9',
				accentForeground: '#bb91f7', // near-identical to the accent
			});

			expect(contrastRatio(vars.taskTextColor, '#bd93f9')).toBeGreaterThanOrEqual(AA_CONTRAST);
			expect(vars.sequenceNumberColor).toBe(vars.taskTextColor);
		});
	});
});

describe('MermaidRenderer expand to the pan/zoom viewer', () => {
	beforeEach(() => {
		act(() => useZoomViewerStore.getState().close());
		renderMock.mockResolvedValue({
			svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g/></svg>',
		});
	});

	it('opens the rendered SVG itself in the viewer', async () => {
		const { container, findByTestId } = render(
			<MermaidRenderer chart="flowchart LR\nA-->B" theme={mockTheme} />
		);
		fireEvent.click(await findByTestId('expand-to-viewer'));
		const request = useZoomViewerStore.getState().request;
		expect(request?.element).toBe(container.querySelector('.mermaid-container svg'));
		expect(request?.title).toBe('Diagram');
	});

	it('survives the SVG being re-injected (the button is outside the container)', async () => {
		const { container, findByTestId } = render(
			<MermaidRenderer chart="flowchart LR\nA-->B" theme={mockTheme} />
		);
		await findByTestId('expand-to-viewer');
		const mermaidContainer = container.querySelector('.mermaid-container')!;
		expect(mermaidContainer.querySelector('[data-testid="expand-to-viewer"]')).toBeNull();
	});

	it('omits the button when the host owns its own toolbar', async () => {
		const { container, queryByTestId } = render(
			<MermaidRenderer chart="flowchart LR\nA-->B" theme={mockTheme} expandable={false} />
		);
		await waitFor(() => {
			expect(container.querySelector('.mermaid-container svg')).not.toBeNull();
		});
		expect(queryByTestId('expand-to-viewer')).toBeNull();
	});
});
