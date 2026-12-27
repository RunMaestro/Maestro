import { describe, expect, it } from 'vitest';
import { modelPickerRows } from '../../../../renderer/hooks/agent/useAgentModelEffortOptions';

describe('modelPickerRows', () => {
	it.each([
		['an offered model', ['a', 'b'], 'b', ['', 'a', 'b']],
		['no model', ['a', 'b'], '', ['', 'a', 'b']],
		['a model the agent does not offer', ['a', 'b'], 'gone', ['', 'gone', 'a', 'b']],
		['a list that has not loaded', [], 'gone', ['']],
	])('lists the rows for %s', (_name, models, current, rows) => {
		expect(modelPickerRows(models, current)).toEqual(rows);
	});
});
