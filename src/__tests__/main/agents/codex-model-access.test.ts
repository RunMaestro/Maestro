import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	readCodexAccountAccess,
	readCodexModelAccess,
} from '../../../main/agents/codex-model-access';

describe('readCodexModelAccess', () => {
	let codexHome: string;

	beforeEach(() => {
		codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
	});

	afterEach(() => {
		fs.rmSync(codexHome, { recursive: true, force: true });
	});

	it("reads the account's own cache under the given CODEX_HOME", () => {
		fs.writeFileSync(
			path.join(codexHome, 'models_cache.json'),
			JSON.stringify({
				models: [
					{
						slug: 'gpt-6-sol',
						visibility: 'list',
						available_access_programs: {
							cyber: ['standard', 'daybreak_blue'],
							daybreak_availability: 'available',
						},
					},
				],
			})
		);
		expect(readCodexModelAccess(codexHome)).toEqual([
			{
				slug: 'gpt-6-sol',
				hidden: false,
				cyberPrograms: ['standard', 'daybreak_blue'],
				daybreakAvailability: 'available',
			},
		]);
	});

	it('tolerates a UTF-8 BOM', () => {
		fs.writeFileSync(
			path.join(codexHome, 'models_cache.json'),
			'﻿' + JSON.stringify({ models: [{ slug: 'gpt-6-luna' }] })
		);
		expect(readCodexModelAccess(codexHome)?.map((m) => m.slug)).toEqual(['gpt-6-luna']);
	});

	it('returns null (unknown) when the cache is missing', () => {
		expect(readCodexModelAccess(codexHome)).toBeNull();
	});

	it('returns null (unknown) for a torn or foreign file', () => {
		fs.writeFileSync(path.join(codexHome, 'models_cache.json'), '{"models": [');
		expect(readCodexModelAccess(codexHome)).toBeNull();
		fs.writeFileSync(path.join(codexHome, 'models_cache.json'), '{"etag": "x"}');
		expect(readCodexModelAccess(codexHome)).toBeNull();
	});

	it('adds the config.toml defaults that decide an unset agent', () => {
		fs.writeFileSync(
			path.join(codexHome, 'config.toml'),
			'model = "gpt-6-sol"\ndaybreak = true\n\n[profiles.x]\ndaybreak = false\n'
		);
		expect(readCodexAccountAccess(codexHome)).toEqual({
			models: null,
			daybreakDefault: true,
			defaultModel: 'gpt-6-sol',
			defaultEffort: null,
		});
	});

	it('reads no config as Daybreak off and no default model', () => {
		expect(readCodexAccountAccess(codexHome)).toEqual({
			models: null,
			daybreakDefault: false,
			defaultModel: null,
			defaultEffort: null,
		});
	});
});
