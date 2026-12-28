/**
 * Every first-party plugin has a row in `Plans/maestro-lib-feature-audit.md`, which records where
 * its logic lives and whether that belongs in `maestro-lib`. Without this check a plugin can ship
 * with nobody having decided.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_PLUGIN_DEFINITIONS } from '../../../shared/plugins/first-party';

const AUDIT = 'Plans/maestro-lib-feature-audit.md';
const REPO_ROOT = path.join(__dirname, '../../../..');

/** The first cell of every table row in the audit. */
function auditedFeatures(): string[] {
	return readFileSync(path.join(REPO_ROOT, AUDIT), 'utf8')
		.split(/\r?\n/)
		.flatMap((line) => line.match(/^\| ([^|]+?) +\|/)?.[1] ?? []);
}

describe('maestro-lib feature audit', () => {
	it('has a row for every first-party plugin', () => {
		const features = auditedFeatures();
		const missing = FIRST_PARTY_PLUGIN_DEFINITIONS.map((plugin) => plugin.name).filter(
			(name) => !features.some((feature) => feature.startsWith(name))
		);
		expect(missing, `add a row that starts with the plugin's name to ${AUDIT}`).toEqual([]);
	});
});
