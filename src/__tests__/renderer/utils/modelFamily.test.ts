/**
 * Tests for model family labelling.
 *
 * Grouping is a display aid over an untyped list of model ids, so the cases
 * that matter are: vendor prefixes map to the right label, provider-qualified
 * ids ("github-copilot/claude-...") are read from their last segment, unknown
 * ids fall to "Other" instead of being dropped, and a single-family list stays
 * ungrouped so a lone header never appears.
 */

import { describe, it, expect } from 'vitest';
import {
	formatModelDisplayName,
	getModelFamily,
	groupModelsByFamily,
	splitModelDisplayParts,
	studioModelName,
	studioResolvedModelName,
	studioResolvedModelParts,
} from '../../../renderer/utils/modelFamily';

describe('getModelFamily', () => {
	it('maps vendor prefixes to family labels', () => {
		expect(getModelFamily('claude-sonnet-4.5')).toBe('Claude');
		expect(getModelFamily('gpt-5')).toBe('OpenAI');
		expect(getModelFamily('o3-mini')).toBe('OpenAI');
		expect(getModelFamily('gemini-2.5-pro')).toBe('Gemini');
		expect(getModelFamily('grok-4.5')).toBe('Grok');
	});

	it('reads the vendor from the last segment of a provider-qualified id', () => {
		expect(getModelFamily('github-copilot/claude-sonnet-4.5')).toBe('Claude');
		expect(getModelFamily('openrouter/google/gemini-2.5-flash')).toBe('Gemini');
	});

	it("recognizes Claude Code's bare aliases as Claude", () => {
		// Claude Code lists 'opus' and 'sonnet[1m]' alongside dated ids. They are
		// Anthropic models however they are spelled, and the Model & Effort console
		// names the vendor of whichever row the wheel is on - so a miss here reads
		// as an unlabelled caption sitting over a Claude model.
		expect(getModelFamily('opus')).toBe('Claude');
		expect(getModelFamily('sonnet')).toBe('Claude');
		expect(getModelFamily('haiku')).toBe('Claude');
		expect(getModelFamily('fable')).toBe('Claude');
		expect(getModelFamily('opus[1m]')).toBe('Claude');
	});

	it('does not claim ids that merely begin with those letters', () => {
		expect(getModelFamily('opusgpt')).toBe('Other');
		expect(getModelFamily('sonnetron-9')).toBe('Other');
	});

	it('falls back to Other rather than dropping an unknown id', () => {
		expect(getModelFamily('some-unreleased-thing')).toBe('Other');
	});
});

describe('groupModelsByFamily', () => {
	it('returns one unlabelled group when every model shares a family', () => {
		const groups = groupModelsByFamily(['claude-opus-4', 'claude-sonnet-4.5']);
		expect(groups).toEqual([{ family: null, models: ['claude-opus-4', 'claude-sonnet-4.5'] }]);
	});

	it('groups a mixed catalog by vendor with Other last', () => {
		const groups = groupModelsByFamily([
			'gpt-5',
			'mystery-model',
			'claude-sonnet-4.5',
			'gemini-2.5-pro',
			'gpt-5-mini',
		]);

		expect(groups.map((g) => g.family)).toEqual(['Claude', 'OpenAI', 'Gemini', 'Other']);
		expect(groups.find((g) => g.family === 'OpenAI')?.models).toEqual(['gpt-5', 'gpt-5-mini']);
		expect(groups.find((g) => g.family === 'Other')?.models).toEqual(['mystery-model']);
	});

	it('preserves the incoming order inside each group', () => {
		const groups = groupModelsByFamily(['claude-b', 'gpt-5', 'claude-a']);
		expect(groups.find((g) => g.family === 'Claude')?.models).toEqual(['claude-b', 'claude-a']);
	});
});

describe('formatModelDisplayName', () => {
	it.each([
		['claude-opus-4-5-20251101', 'Opus 4.5'],
		['claude-sonnet-4-5', 'Sonnet 4.5'],
		['claude-haiku-4.5', 'Haiku 4.5'],
		['claude-opus-4-20250514', 'Opus 4'],
		['claude-opus-4', 'Opus 4'],
		['gpt-5.1-codex', 'gpt-5.1-codex'],
		['my-private-model', 'my-private-model'],
		['claude-opus-4-5-preview', 'claude-opus-4-5-preview'],
		['', ''],
	])('formats %s as %s', (id, expected) => {
		expect(formatModelDisplayName(id)).toBe(expected);
	});
});

describe('provider-preserving Studio model helpers', () => {
	it('preserves provider prefixes for OMP, OpenCode, Copilot, and OpenRouter models', () => {
		expect(splitModelDisplayParts('openai-codex/gpt-5.3-codex')).toEqual({
			provider: 'openai-codex',
			model: 'gpt-5.3-codex',
		});
		expect(splitModelDisplayParts('anthropic/claude-opus-4-6')).toEqual({
			provider: 'anthropic',
			model: 'Opus 4.6',
		});
		expect(splitModelDisplayParts('openrouter/anthropic/claude-opus-4-6')).toEqual({
			provider: 'openrouter/anthropic',
			model: 'Opus 4.6',
		});
		expect(splitModelDisplayParts('claude-opus-4-5-20251101')).toEqual({
			provider: null,
			model: 'Opus 4.5',
		});
	});

	it('formats studioModelName and studioResolvedModelName with provider intact', () => {
		expect(studioModelName('openai-codex/gpt-5.3-codex')).toBe('openai-codex / gpt-5.3-codex');
		expect(studioModelName('github-copilot/claude-opus-4-6')).toBe('github-copilot / Opus 4.6');
		expect(studioModelName('anthropic/claude-opus-4-6')).toBe('anthropic / Opus 4.6');
		expect(studioModelName('opus[1m]')).toBe('Opus (1M context)');
		expect(studioResolvedModelName('opus', 'anthropic/claude-opus-4-6')).toBe(
			'anthropic / Opus 4.6'
		);
		expect(studioResolvedModelParts('opus', 'anthropic/claude-opus-4-6')).toEqual({
			provider: 'anthropic',
			model: 'Opus 4.6',
		});
	});
});
