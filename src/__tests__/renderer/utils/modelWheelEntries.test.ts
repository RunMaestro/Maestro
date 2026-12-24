/**
 * Tests for renderer/utils/modelWheelEntries.ts: the model and effort console's
 * wheel lists the provider's models, then every source model, and keeps the two
 * kinds apart even when a provider model and a source spec share a name.
 */

import { describe, expect, it } from 'vitest';
import {
	buildModelWheelEntries,
	findModelWheelTypeahead,
	parseModelWheelEntryId,
	providerWheelEntryId,
	sourceWheelEntryId,
	typedModelTarget,
} from '../../../renderer/utils/modelWheelEntries';

const label = (model: string) => model || '(default)';

const OLLAMA = {
	label: 'Ollama',
	options: [
		{ value: 'ollama:glm-5.3:cloud', label: 'glm-5.3:cloud' },
		{ value: 'ollama:phi3:instruct', label: 'phi3:instruct' },
	],
};

describe('buildModelWheelEntries', () => {
	it('lists the provider models first, then each source model under its source', () => {
		const entries = buildModelWheelEntries(['', 'opus', 'haiku'], [OLLAMA], label);

		expect(entries.map((entry) => [entry.label, entry.sourceLabel])).toEqual([
			['(default)', undefined],
			['opus', undefined],
			['haiku', undefined],
			['glm-5.3:cloud', 'Ollama'],
			['phi3:instruct', 'Ollama'],
		]);
	});

	it('gives a provider model and a source spec of the same text different ids', () => {
		const entries = buildModelWheelEntries(
			['ollama:glm-5.3:cloud'],
			[{ label: 'Ollama', options: [{ value: 'ollama:glm-5.3:cloud', label: 'glm-5.3:cloud' }] }],
			label
		);

		expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
		expect(entries.map((entry) => parseModelWheelEntryId(entry.id))).toEqual([
			{ kind: 'model', model: 'ollama:glm-5.3:cloud' },
			{ kind: 'source', spec: 'ollama:glm-5.3:cloud' },
		]);
	});
});

describe('parseModelWheelEntryId', () => {
	it('round-trips the default row and a source spec', () => {
		expect(parseModelWheelEntryId(providerWheelEntryId(''))).toEqual({ kind: 'model', model: '' });
		expect(parseModelWheelEntryId(sourceWheelEntryId('lmstudio:qwen3'))).toEqual({
			kind: 'source',
			spec: 'lmstudio:qwen3',
		});
	});
});

describe('findModelWheelTypeahead', () => {
	const entries = buildModelWheelEntries(['', 'opus', 'opus[1m]', 'sonnet'], [OLLAMA], label);

	it('reaches the default row by typing d', () => {
		expect(findModelWheelTypeahead(entries, 'd', 1)).toBe(0);
	});

	it('walks every row that starts with a repeated letter', () => {
		expect(findModelWheelTypeahead(entries, 'o', 2)).toBe(2);
		expect(findModelWheelTypeahead(entries, 'o', 3)).toBe(1);
	});

	it("finds a source's models by the source's name", () => {
		expect(entries[findModelWheelTypeahead(entries, 'olla', 0)].label).toBe('glm-5.3:cloud');
	});

	it('prefers a row that starts with the query over one that only contains it', () => {
		expect(entries[findModelWheelTypeahead(entries, 'phi', 0)].label).toBe('phi3:instruct');
	});

	it('matches nothing for an empty query', () => {
		expect(findModelWheelTypeahead(entries, '', 0)).toBe(-1);
	});
});

// `entries` are what the filter left for the typed text, as the composer's menu passes them.
describe('typedModelTarget', () => {
	it('takes the source model when only a source lists a match', () => {
		const entries = buildModelWheelEntries([], [OLLAMA], label);
		expect(typedModelTarget('glm', entries)).toBe(sourceWheelEntryId('ollama:glm-5.3:cloud'));
	});

	it('prefers an exact provider id, then the only provider match', () => {
		expect(
			typedModelTarget('opus', buildModelWheelEntries(['opus', 'opus[1m]'], [OLLAMA], label))
		).toBe(providerWheelEntryId('opus'));
		expect(typedModelTarget('hai', buildModelWheelEntries(['haiku'], [OLLAMA], label))).toBe(
			providerWheelEntryId('haiku')
		);
	});

	it('keeps the text as a provider model id when nothing, or no single row, matches', () => {
		expect(typedModelTarget('claude-next', [])).toBe(providerWheelEntryId('claude-next'));
		expect(
			typedModelTarget('son', buildModelWheelEntries(['sonnet', 'sonnet[1m]'], [], label))
		).toBe(providerWheelEntryId('son'));
	});
});
