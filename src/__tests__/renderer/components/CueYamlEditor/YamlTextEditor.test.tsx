/**
 * Tests for YamlTextEditor's line-number gutter (#2604).
 *
 * jsdom has no layout engine, so the computed styles a browser would report are
 * supplied here: a fractional row height, and a `scale()` in progress around the
 * editor, which skews `getBoundingClientRect()` but not the computed height.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { YamlTextEditor } from '../../../../renderer/components/CueYamlEditor/YamlTextEditor';
import { createMockTheme } from '../../../helpers/mockTheme';

const ROW_HEIGHT = 20.25;

function mockLayout() {
	const original = window.getComputedStyle.bind(window);
	vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
		const overrides: Record<string, string> =
			element instanceof HTMLTextAreaElement
				? {
						paddingTop: '11.25px',
						fontSize: '13.125px',
						lineHeight: `${ROW_HEIGHT}px`,
						fontFamily: 'monospace',
					}
				: { height: `${ROW_HEIGHT}px` };
		return new Proxy(original(element, pseudo), {
			get: (target, prop) => overrides[prop as string] ?? Reflect.get(target, prop),
		});
	});
	vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(Math.round(ROW_HEIGHT));
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
		new DOMRect(0, 0, 100, ROW_HEIGHT * 0.95)
	);
}

function renderEditor() {
	render(
		<YamlTextEditor
			theme={createMockTheme()}
			yamlContent={'subscriptions:\n  - name: a\n'}
			onYamlChange={vi.fn()}
			isValid
			validationErrors={[]}
		/>
	);
	return screen.getByTestId('line-numbers');
}

describe('YamlTextEditor line numbers', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('takes the text metrics on open, before any edit', () => {
		mockLayout();
		expect(renderEditor()).toHaveStyle({
			paddingTop: '11.25px',
			fontSize: '13.125px',
			lineHeight: '20.25px',
			fontFamily: 'monospace',
		});
	});

	it('keeps fractional row heights so the numbers do not drift down a long file', () => {
		mockLayout();
		const rows = Array.from(renderEditor().firstElementChild!.children) as HTMLElement[];
		expect(rows.map((row) => row.style.height)).toEqual(['20.25px', '20.25px', '20.25px']);
	});
});
