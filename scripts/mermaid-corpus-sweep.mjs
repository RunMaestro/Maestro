#!/usr/bin/env node
/**
 * Sweep every Mermaid diagram agents have written on THIS machine through
 * Maestro's repair layer and the real mermaid parser, and report what still
 * fails. This is how the cases in
 * `src/__tests__/renderer/utils/mermaidCorpus.test.ts` were found.
 *
 * Reads provider transcripts and Maestro history locally and prints a summary.
 * It writes nothing into the repo, and transcripts are private: reduce any
 * failure to a synthetic repro before it goes into the corpus test.
 *
 *   npm run mermaid:sweep                       # summary by diagram type and error
 *   npm run mermaid:sweep -- --verbose          # plus the head of each failing source
 *   npm run mermaid:sweep -- --out fails.json   # write every failure to a file
 *   npm run mermaid:sweep -- --root ~/somewhere # sweep other directories instead
 *
 * Needs ripgrep (`rg`) on PATH. Fences that swallowed the markdown after them
 * (an unterminated block, a transcript cut mid-diagram) show up as failures
 * too; they are extraction noise, not grammar traps.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const outIndex = args.indexOf('--out');
const outFile = outIndex === -1 ? null : path.resolve(args[outIndex + 1]);

function defaultRoots() {
	const home = os.homedir();
	const roots = [];
	for (const entry of fs.readdirSync(home)) {
		if (entry.startsWith('.claude')) roots.push(path.join(home, entry, 'projects'));
		if (entry.startsWith('.codex')) roots.push(path.join(home, entry, 'sessions'));
	}
	const appData =
		process.platform === 'darwin'
			? path.join(home, 'Library', 'Application Support')
			: process.platform === 'win32'
				? (process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'))
				: (process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'));
	roots.push(path.join(appData, 'maestro', 'history'));
	return roots.filter((root) => fs.existsSync(root));
}

const roots = [];
args.forEach((arg, i) => {
	if (arg === '--root') roots.push(path.resolve(args[i + 1].replace(/^~/, os.homedir())));
});
if (roots.length === 0) roots.push(...defaultRoots());
if (roots.length === 0) {
	console.error('No transcript directories found. Pass --root <dir>.');
	process.exit(1);
}

// A fence as it appears inside a JSON string, where a newline is the two
// characters `\n`: PCRE needs that backslash escaped, hence four here.
const FENCE_IN_JSON = '```mermaid\\\\n.*?\\\\n```';

function rg(rgArgs) {
	try {
		return execFileSync('rg', rgArgs, { encoding: 'utf8', maxBuffer: 1 << 30 });
	} catch (err) {
		if (err.status === 1) return ''; // no matches
		if (err.code === 'ENOENT') {
			console.error('ripgrep (rg) is required: https://github.com/BurntSushi/ripgrep');
			process.exit(1);
		}
		throw err;
	}
}

function harvest() {
	const raw = rg([
		'-oP',
		'--no-filename',
		'--no-line-number',
		'--no-messages',
		'-g',
		'*.jsonl',
		FENCE_IN_JSON,
		...roots,
	]);
	const unique = new Map();
	for (const line of raw.split('\n')) {
		if (!line) continue;
		let text = line.slice('```mermaid\\n'.length, -'\\n```'.length);
		try {
			text = JSON.parse(`"${text}"`);
			// Doubly-encoded content (a tool result holding JSON) needs a second pass.
			if (!text.includes('\n') && text.includes('\\n')) text = JSON.parse(`"${text}"`);
		} catch {
			continue;
		}
		text = text.trim();
		if (text.length > 10 && text.includes('\n')) unique.set(text, true);
	}
	return [...unique.keys()];
}

async function loadRepairLayer() {
	const outfile = path.join(os.tmpdir(), `maestro-mermaid-sweep-${process.pid}.mjs`);
	await build({
		entryPoints: [path.join(repo, 'src/shared/mermaidSource.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		logLevel: 'warning',
	});
	try {
		return await import(pathToFileURL(outfile).href);
	} finally {
		fs.rmSync(outfile, { force: true });
	}
}

/** What the parser choked on, without the line number, so like failures group together. */
function errorKind(message) {
	const got = /got '([^']+)'/.exec(message);
	if (got) return `unexpected ${got[1]}`;
	const line = message.split('\n').find((l) => /unrecognized|no diagram|cannot|not valid/i.test(l));
	return (line ?? message.split('\n')[0]).replace(/ on line \d+/, '').slice(0, 120);
}

function diagramType(source) {
	const lines = source.split('\n').map((l) => l.trim());
	let i = 0;
	if (lines[0] === '---') {
		i = 1;
		while (i < lines.length && lines[i] !== '---') i++;
		i++;
	}
	const first = lines.slice(i).find((l) => l && !l.startsWith('%%')) ?? '?';
	return first.split(/\s/)[0];
}

const dom = new JSDOM('<!doctype html><html><body></body></html>');
for (const key of [
	'window',
	'document',
	'navigator',
	'DOMParser',
	'Element',
	'HTMLElement',
	'SVGElement',
	'Node',
]) {
	try {
		globalThis[key] = dom.window[key] ?? dom.window;
	} catch {
		// Read-only global (navigator on newer Node): mermaid's parse does not need ours.
	}
}
const { default: mermaid } = await import('mermaid');
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
const { prepareMermaidSource } = await loadRepairLayer();

console.log(`Sweeping ${roots.length} director${roots.length === 1 ? 'y' : 'ies'}...`);
const corpus = harvest();
const failures = [];
for (const source of corpus) {
	try {
		await prepareMermaidSource(source, (text) => mermaid.parse(text));
	} catch (err) {
		const message = String(err?.message ?? err);
		failures.push({ type: diagramType(source), error: errorKind(message), source });
	}
}

console.log(
	`${corpus.length} unique diagrams, ${corpus.length - failures.length} parse, ${failures.length} fail.`
);
const groups = new Map();
for (const failure of failures) {
	const key = `${failure.type}: ${failure.error}`;
	groups.set(key, [...(groups.get(key) ?? []), failure]);
}
for (const [key, items] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
	console.log(`\n${items.length} x ${key}`);
	if (verbose) {
		for (const item of items)
			console.log(`    ${item.source.split('\n').slice(0, 6).join('\n    ')}\n    ...`);
	}
}
if (outFile) {
	fs.writeFileSync(outFile, JSON.stringify(failures, null, 2));
	console.log(`\nWrote ${failures.length} failures to ${outFile}`);
}
