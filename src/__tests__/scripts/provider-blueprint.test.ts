/**
 * scripts/lib/provider-blueprint.mjs (part of `npm run docs:verify`) keeps
 * PROVIDER-SUPPORT.md complete. A feature that keeps its own provider table
 * skips a provider missing from it in silence, and the blueprint once missed 45
 * such files plus several capability fields. These tests pin what the guard
 * reports, and that the real repo passes: CI enforces the blueprint here.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
	AGENT_IDS_SOURCE,
	AUDIT_HEADING,
	CAPABILITIES_SOURCE,
	CAPABILITY_HEADING,
	NOT_A_TABLE_HEADING,
	PROVIDER_DOC,
	capabilityFields,
	providerIds,
	providerTableMatcher,
	verifyProviderBlueprint,
} from '../../../scripts/lib/provider-blueprint.mjs';

const REPO_ROOT = path.join(__dirname, '../../..');
const TABLE_FILE = 'src/shared/install.ts';
const INCIDENTAL_FILE = 'src/shared/keywords.ts';

const CAPABILITIES = [
	'export interface AgentCapabilities {',
	'\t/** Note: resumes a session. */',
	'\tsupportsResume: boolean;',
	'',
	"\timageResumeMode?: 'prompt-embed';",
	'}',
	'',
	'export interface Other {',
	'\tunrelated: boolean;',
	'}',
	'',
].join('\n');

const AGENT_IDS = "export const AGENT_IDS = ['terminal', 'claude-code', 'codex', 'pi', 'omp'];\n";

interface DocParts {
	capabilities?: string[];
	tables?: string[];
	notTables?: string[];
	prose?: string;
}

describe('provider-blueprint', () => {
	let sandbox: string;

	function plant(relative: string, content: string): void {
		const file = path.join(sandbox, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, content);
	}

	/** A blueprint that covers the whole fixture, apart from what a test overrides. */
	function plantDoc({
		capabilities = ['supportsResume', 'imageResumeMode'],
		// The id list itself holds four ids, so the scan finds it too.
		tables = [TABLE_FILE, AGENT_IDS_SOURCE],
		notTables = [INCIDENTAL_FILE],
		prose = '',
	}: DocParts = {}): void {
		plant(
			PROVIDER_DOC,
			[
				`${AUDIT_HEADING} (what CI does not check)`,
				'##### Identity',
				...tables.map((file) => `| Install | \`X\` in \`${file}\` | No install | Required |`),
				NOT_A_TABLE_HEADING,
				...notTables.map((file) => `- \`${file}\`: search keywords.`),
				'## Agent Capability Model',
				CAPABILITY_HEADING,
				...capabilities.map((field) => `| \`${field}\` | boolean | What it does |`),
				'## Notes',
				prose,
				'',
			].join('\n')
		);
	}

	beforeEach(() => {
		sandbox = mkdtempSync(path.join(tmpdir(), 'provider-blueprint-'));
		plant(CAPABILITIES_SOURCE, CAPABILITIES);
		plant(AGENT_IDS_SOURCE, AGENT_IDS);
		plant(TABLE_FILE, "export const X = { 'claude-code': 1, codex: 2, pi: 3 };\n");
		plant(INCIDENTAL_FILE, "export const K = ['claude-code', 'codex', 'pi', 'omp'];\n");
	});

	afterEach(() => {
		rmSync(sandbox, { recursive: true, force: true });
	});

	it('passes when every capability and every provider file is documented', () => {
		plantDoc();

		expect(verifyProviderBlueprint(sandbox)).toEqual({
			findings: [],
			capabilities: 2,
			providerTables: 3,
		});
	});

	it('names a capability with no row, even when prose mentions it', () => {
		plantDoc({
			capabilities: ['supportsResume'],
			prose: 'Set `imageResumeMode` when needed.',
		});

		const { findings } = verifyProviderBlueprint(sandbox);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain('capability "imageResumeMode"');
		expect(findings[0]).toContain(CAPABILITY_HEADING);
	});

	it('names a provider file in neither list, even when prose mentions it', () => {
		plantDoc({ tables: [AGENT_IDS_SOURCE], prose: `See \`${TABLE_FILE}\`.` });

		const { findings } = verifyProviderBlueprint(sandbox);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain(TABLE_FILE);
		expect(findings[0]).toContain(NOT_A_TABLE_HEADING);
	});

	it('ignores test files', () => {
		plantDoc();
		const table = "const X = { 'claude-code': 1, codex: 2, pi: 3 };\n";
		plant('src/__tests__/table.ts', table);
		plant('src/shared/table.test.ts', table);

		expect(verifyProviderBlueprint(sandbox).findings).toEqual([]);
	});

	it('reports a renamed section instead of passing without it', () => {
		plant(PROVIDER_DOC, '# Adding Agent Support\n');

		const text = verifyProviderBlueprint(sandbox).findings.join('\n');
		for (const heading of [AUDIT_HEADING, NOT_A_TABLE_HEADING, CAPABILITY_HEADING]) {
			expect(text).toContain(`"${heading}" heading not found`);
		}
	});

	it('refuses to pass when it cannot read its sources', () => {
		expect(() => capabilityFields('export type AgentCapabilities = {};')).toThrow(
			CAPABILITIES_SOURCE
		);
		expect(() => providerIds('export const IDS = [];')).toThrow(AGENT_IDS_SOURCE);
	});

	it('counts object keys and strings, not type annotations or longer names', () => {
		const matches = providerTableMatcher(['claude-code', 'codex', 'pi', 'omp']);

		expect(matches("{ 'claude-code': 1, codex: 2, pi: 3 }")).toBe(true);
		expect(matches("{ 'claude-code': 1, codex: 2 }")).toBe(false);
		expect(matches("['claude-code', 'codex', 'pi']")).toBe(false);
		expect(matches("['claude-code', 'codex', 'pi', 'omp']")).toBe(true);
		expect(matches('{ mycodex: 1, api: 2, comp: 3 }')).toBe(false);
	});

	it('passes on this repository', () => {
		expect(verifyProviderBlueprint(REPO_ROOT).findings).toEqual([]);
	});
});
