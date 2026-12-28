import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// The drift guard for PROVIDER-SUPPORT.md, the blueprint for adding a provider.
// Run by `npm run docs:verify` (scripts/verify-docs-paths.mjs).
//
// Many features keep their own table of providers. A provider missing from one
// is skipped in silence, so the blueprint has to name every table. It once
// missed 45 of them, plus several capability fields, because nothing checked.

export const PROVIDER_DOC = 'PROVIDER-SUPPORT.md';
export const CAPABILITIES_SOURCE = 'src/shared/types.ts';
export const AGENT_IDS_SOURCE = 'src/shared/agentIds.ts';
export const CAPABILITY_HEADING = '### Capability Reference';
export const AUDIT_HEADING = '#### Feature Coverage Audit';
export const NOT_A_TABLE_HEADING = '##### Not a Provider Table';

/** A file is a likely provider table at this many ids as object keys... */
export const MIN_KEY_IDS = 3;
/** ...or at this many ids as string literals. */
export const MIN_STRING_IDS = 4;

/** Field names of the `AgentCapabilities` interface. Throws when it is gone. */
export function capabilityFields(source) {
	const body = source.match(/^export interface AgentCapabilities \{\r?\n([\s\S]*?)^\}/m)?.[1];
	// One tab deep is a field of the interface itself; Prettier keeps it so.
	const fields = [...(body ?? '').matchAll(/^\t(\w+)\??:/gm)].map((m) => m[1]);
	if (fields.length === 0) {
		throw new Error(`cannot read the fields of AgentCapabilities in ${CAPABILITIES_SOURCE}`);
	}
	return fields;
}

/** Every provider id except the internal `terminal`. Throws when it is gone. */
export function providerIds(source) {
	const list = source.match(/AGENT_IDS = \[([^\]]*)\]/)?.[1] ?? '';
	const ids = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).filter((id) => id !== 'terminal');
	if (ids.length === 0) throw new Error(`cannot read AGENT_IDS in ${AGENT_IDS_SOURCE}`);
	return ids;
}

/** A test for "this file names enough providers to be a provider table". */
export function providerTableMatcher(ids) {
	const patterns = ids.map((id) => ({
		key: new RegExp(`(^|[{,\\s])(['"]?)${id}\\2\\s*:(?!:)`, 'm'),
		string: new RegExp(`(['"\`])${id}\\1`),
	}));
	return (text) =>
		patterns.filter(({ key }) => key.test(text)).length >= MIN_KEY_IDS ||
		patterns.filter(({ string }) => string.test(text)).length >= MIN_STRING_IDS;
}

/** Production TypeScript files under `dir`, as `/`-separated paths from `root`. */
function sourceFiles(root, dir) {
	return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const name = `${dir}/${entry.name}`;
		if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(root, name);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [name] : [];
	});
}

/** The lines from `heading` to the next heading of the same or a higher level. */
function sectionLines(lines, heading) {
	const start = lines.findIndex((line) => line.startsWith(heading));
	if (start === -1) return null;
	const level = heading.indexOf(' ');
	const end = lines.findIndex(
		(line, i) => i > start && (line.match(/^(#+) /)?.[1].length ?? Infinity) <= level
	);
	return lines.slice(start, end === -1 ? undefined : end);
}

/** Everything in backticks on `lines`. */
function codeSpans(lines) {
	return new Set(lines.flatMap((line) => [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1])));
}

/**
 * Check PROVIDER-SUPPORT.md under `root`. A mention in prose does not count: a
 * capability needs its own row, and a file needs a table row or a line in the
 * "Not a Provider Table" list, because those are what carry the explanation.
 */
export function verifyProviderBlueprint(root) {
	const read = (file) => readFileSync(path.join(root, file), 'utf8');
	const doc = read(PROVIDER_DOC).split(/\r?\n/);
	const findings = [];
	const section = (heading) => {
		const lines = sectionLines(doc, heading);
		if (!lines) findings.push(`PROVIDER: "${heading}" heading not found in ${PROVIDER_DOC}`);
		return lines ?? [];
	};
	const isRow = (line) => line.startsWith('|');

	const fields = capabilityFields(read(CAPABILITIES_SOURCE));
	const documentedFields = new Set(
		section(CAPABILITY_HEADING).map((line) => line.match(/^\|\s*`(\w+)`\s*\|/)?.[1])
	);
	for (const field of fields) {
		if (documentedFields.has(field)) continue;
		findings.push(
			`PROVIDER: capability "${field}" (${CAPABILITIES_SOURCE}) has no row under ` +
				`"${CAPABILITY_HEADING}" in ${PROVIDER_DOC}. Add one: its type, what it turns on, ` +
				`which file reads it, and what breaks when it is wrong.`
		);
	}

	const documentedFiles = codeSpans([
		...section(AUDIT_HEADING).filter(isRow),
		...section(NOT_A_TABLE_HEADING).filter((line) => line.startsWith('- ')),
	]);
	const isProviderTable = providerTableMatcher(providerIds(read(AGENT_IDS_SOURCE)));
	const tables = sourceFiles(root, 'src').filter((file) => isProviderTable(read(file)));
	for (const file of tables) {
		if (documentedFiles.has(file)) continue;
		findings.push(
			`PROVIDER: ${file} names several providers and is not in ${PROVIDER_DOC}. If a new ` +
				`provider owes it an entry, add a row to a table under "${AUDIT_HEADING}". If not, ` +
				`add a line with the reason under "${NOT_A_TABLE_HEADING}".`
		);
	}

	return { findings, capabilities: fields.length, providerTables: tables.length };
}
