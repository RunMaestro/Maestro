import { describe, it, expect } from 'vitest';
import {
	hermesModelList,
	parseDroidModelList,
	parsePiModelList,
	qwenModelList,
} from '../../../main/agents/cli-model-catalogs';

describe('parsePiModelList', () => {
	const table = [
		'provider   model                       context  max-out  thinking  images',
		'anthropic  claude-opus-5-5             1M       128K     yes       yes   ',
		'openai     gpt-6.1-sol                 400K     128K     yes       yes   ',
		'openai     gpt-6.1-sol                 400K     128K     yes       yes   ',
	].join('\n');

	it('reads each row as provider/model, once', () => {
		expect(parsePiModelList(table)).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.1-sol']);
	});

	it('ignores anything before the heading (both streams are passed in)', () => {
		expect(parsePiModelList(`Warning: something on stdout\n${table}`)).toHaveLength(2);
	});

	it('is empty when no provider is signed in', () => {
		expect(
			parsePiModelList('No models available. Use /login to log into a provider via OAuth.')
		).toEqual([]);
	});
});

describe('parseDroidModelList', () => {
	const help = [
		'Usage: droid exec [options] [prompt]',
		'  -m, --model <id>            Model ID to use (default: claude-opus-5-5)',
		'',
		'Available Models:',
		'  auto                         Auto Model',
		'  claude-opus-5-5              Opus 5.5 (default)',
		'  claude-opus-4-8-fast         Opus 4.8 Fast Mode [Deprecated]',
		'  glm-5.3                      GLM-5.3',
		'',
		'Custom Models:',
		'  custom:My-Local-Qwen-0       My Local Qwen',
		'',
		'Model details:',
		'  - Opus 5.5: supports reasoning: Yes; supported: [low, medium, high]',
	].join('\n');

	it('lists the built-in and custom models, without deprecated rows', () => {
		expect(parseDroidModelList(help)).toEqual([
			'claude-opus-5-5',
			'glm-5.3',
			'custom:My-Local-Qwen-0',
		]);
	});

	it("drops Droid's `auto`, which Maestro reserves for its own Auto choice", () => {
		expect(parseDroidModelList(help)).not.toContain('auto');
	});

	it('reads nothing from option lines outside the model sections', () => {
		expect(parseDroidModelList(help)).not.toContain('-m,');
	});

	it('is empty when the help has no model section', () => {
		expect(parseDroidModelList('Usage: droid exec [options]')).toEqual([]);
	});
});

describe('qwenModelList', () => {
	it('puts the configured model first, then the main-picker provider models', () => {
		const settings = JSON.stringify({
			model: { name: 'gpt-6.1' },
			security: { auth: { selectedType: 'openai' } },
			modelProviders: {
				openai: [
					{ id: 'qwen3-coder-plus' },
					{ id: 'gpt-6.1' },
					{ id: 'tiny', fastOnly: true },
					{ id: 'ears', voiceOnly: true },
					{ id: 'eyes', visionOnly: true },
					{ id: 'paint', imageOnly: true },
				],
				gemini: [{ id: 'gemini-3.8-flash' }],
				broken: 'not-a-list',
			},
		});
		expect(qwenModelList(settings)).toEqual(['gpt-6.1', 'qwen3-coder-plus', 'gemini-3.8-flash']);
	});

	it('offers coder-model under Qwen OAuth, and when no auth is chosen yet', () => {
		expect(
			qwenModelList(JSON.stringify({ security: { auth: { selectedType: 'qwen-oauth' } } }))
		).toEqual(['coder-model']);
		expect(qwenModelList(null)).toEqual(['coder-model']);
	});

	it('reads a BOM and survives a malformed file', () => {
		expect(qwenModelList('﻿{"model":{"name":"x"}}')).toEqual(['x', 'coder-model']);
		expect(qwenModelList('{ // comment\n }')).toEqual(['coder-model']);
	});
});

describe('hermesModelList', () => {
	const config = 'model:\n  default: anthropic/claude-opus-5.5\n  provider: OpenRouter\n';
	const cache = JSON.stringify({
		openrouter: { fp: 'abc', at: 1, models: ['openai/gpt-6.1', 'anthropic/claude-opus-5.5'] },
		nous: { models: ['other-provider-model'] },
	});

	it("lists the default model, then the configured provider's cached models only", () => {
		expect(hermesModelList(config, cache)).toEqual(['anthropic/claude-opus-5.5', 'openai/gpt-6.1']);
	});

	it('accepts a bare string model and offers just that', () => {
		expect(hermesModelList('model: hermes-4\n', cache)).toEqual(['hermes-4']);
	});

	it('is empty with no config, and ignores a malformed cache', () => {
		expect(hermesModelList(null, cache)).toEqual([]);
		expect(hermesModelList(config, '{not json')).toEqual(['anthropic/claude-opus-5.5']);
	});
});
