import { describe, it, expect } from 'vitest';
import {
	copilotModelList,
	parseCopilotConfiguredModel,
} from '../../../main/agents/copilot-model-catalog';

describe('parseCopilotConfiguredModel', () => {
	it('reads the configured model, with or without a BOM', () => {
		expect(parseCopilotConfiguredModel('{"model":"gpt-6.2-sol"}')).toBe('gpt-6.2-sol');
		expect(parseCopilotConfiguredModel('﻿{"model":"gpt-6.2-sol"}')).toBe('gpt-6.2-sol');
	});

	it.each(['not json', '{}', 'null', '{"model":""}', '{"model":42}'])(
		'names no model for %s',
		(text) => {
			expect(parseCopilotConfiguredModel(text)).toBeNull();
		}
	);
});

describe('copilotModelList', () => {
	it('puts a configured model the catalogue lacks first', () => {
		expect(copilotModelList(['a', 'b'], 'custom')).toEqual(['custom', 'a', 'b']);
	});

	it('does not repeat a configured model the catalogue lists', () => {
		expect(copilotModelList(['a', 'b'], 'b')).toEqual(['a', 'b']);
	});

	it('falls back to the configured model when the catalogue is unavailable', () => {
		expect(copilotModelList(null, 'custom')).toEqual(['custom']);
		expect(copilotModelList(null, null)).toEqual([]);
	});

	it('does not mutate the catalogue it is handed', () => {
		const api = ['a'];
		copilotModelList(api, 'custom');
		expect(api).toEqual(['a']);
	});
});
