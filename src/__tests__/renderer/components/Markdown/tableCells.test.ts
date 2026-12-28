import { describe, it, expect } from 'vitest';
import type { Element } from 'hast';
import {
	isCompactTableCell,
	tableCellWhiteSpace,
	MAX_NOWRAP_TABLE_CELL_CHARS,
} from '../../../../renderer/components/Markdown/tableCells';

function cell(...children: Element['children']): Element {
	return { type: 'element', tagName: 'td', properties: {}, children };
}

const text = (value: string) => ({ type: 'text' as const, value });

describe('tableCells', () => {
	it('keeps a short hyphenated value like a date on one line', () => {
		expect(tableCellWhiteSpace(cell(text('12-14')))).toBe('nowrap');
		expect(tableCellWhiteSpace(cell(text('2026-12-21')))).toBe('nowrap');
	});

	it('counts text inside nested inline elements', () => {
		const strong: Element = {
			type: 'element',
			tagName: 'strong',
			properties: {},
			children: [text('In progress')],
		};
		expect(isCompactTableCell(cell(strong))).toBe(true);
	});

	it('lets prose cells wrap', () => {
		const prose = 'submit the representative ID and the business bank account.';
		expect(prose.length).toBeGreaterThan(MAX_NOWRAP_TABLE_CELL_CHARS);
		expect(tableCellWhiteSpace(cell(text(prose)))).toBe('normal');
	});

	it('treats a cell at the limit as compact and one past it as not', () => {
		expect(isCompactTableCell(cell(text('x'.repeat(MAX_NOWRAP_TABLE_CELL_CHARS))))).toBe(true);
		expect(isCompactTableCell(cell(text('x'.repeat(MAX_NOWRAP_TABLE_CELL_CHARS + 1))))).toBe(false);
	});

	it('leaves empty and missing cells wrapping normally', () => {
		expect(tableCellWhiteSpace(cell(text('   ')))).toBe('normal');
		expect(tableCellWhiteSpace(undefined)).toBe('normal');
	});
});
