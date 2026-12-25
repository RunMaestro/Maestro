/**
 * What a named script or command contains, for the reader of a finished turn.
 *
 * "Shall I run `npm run sync`?" says nothing about what sync does. The files of the
 * agent's own folder do, so they are read here: package scripts, make and just targets,
 * and script files, plus the files those name. Read only, bounded, and never outside
 * the folder.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isRecord } from '../../shared/typeGuards';

const MAX_FILE = 200_000;
const MAX_ENTRIES = 8;

const RUNNER = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/g;
const TARGET = /\b(?:make|just)\s+([\w:.-]+)/g;
const SCRIPT_FILE =
	/(?:^|[\s`"'(=])((?:\.{1,2}\/)?(?:[\w@.-]+\/)*[\w@.-]+\.(?:sh|bash|zsh|ps1|bat|cmd|py|rb|js|mjs|cjs|ts|mts|sql))\b/g;

const names = (text: string, pattern: RegExp): string[] => [
	...new Set([...text.matchAll(pattern)].map((match) => match[1])),
];

export async function lookUp(
	cwd: string,
	text: string
): Promise<{ name: string; content: string }[]> {
	const found = new Map<string, string>();
	const root = await fs.promises.realpath(cwd).catch(() => null);
	if (!root) return [];
	const read = async (file: string): Promise<string | null> => {
		try {
			// A link may point anywhere, so where it really is decides.
			const real = await fs.promises.realpath(path.resolve(root, file));
			const inside = path.relative(root, real);
			if (inside.startsWith('..') || path.isAbsolute(inside)) return null;
			const { size } = await fs.promises.stat(real);
			return size > MAX_FILE ? null : await fs.promises.readFile(real, 'utf8');
		} catch {
			return null;
		}
	};
	const manifest = await read('package.json');
	let scripts: Record<string, unknown> = {};
	try {
		const parsed: unknown = manifest && JSON.parse(manifest);
		if (isRecord(parsed) && isRecord(parsed.scripts)) scripts = parsed.scripts;
	} catch {
		// A broken manifest runs nothing. The reader is told what is not shown.
	}
	let recipes: string | null | undefined;
	/** Two rounds: what the turn names, and what that names in turn. */
	let wanted = text;
	for (let round = 0; round < 2; round += 1) {
		const next: string[] = [];
		const add = (name: string, content: string): void => {
			if (found.has(name) || found.size >= MAX_ENTRIES) return;
			found.set(name, content);
			next.push(content);
		};
		for (const name of names(wanted, RUNNER))
			for (const key of [`pre${name}`, name, `post${name}`])
				if (typeof scripts[key] === 'string') add(`package.json script "${key}"`, scripts[key]);
		for (const name of names(wanted, TARGET)) {
			recipes ??= (await read('Makefile')) ?? (await read('justfile')) ?? '';
			const lines = recipes.split('\n');
			const at = lines.findIndex(
				(line) => line.startsWith(name) && /^[\s:]/.test(line.slice(name.length))
			);
			if (at < 0) continue;
			const end = lines.findIndex((line, index) => index > at && /^\S/.test(line));
			add(`target "${name}"`, lines.slice(at, end < 0 ? undefined : end).join('\n'));
		}
		for (const file of names(wanted, SCRIPT_FILE)) {
			const content = await read(file);
			if (content !== null) add(file, content);
		}
		wanted = next.join('\n');
	}
	return [...found].map(([name, content]) => ({ name, content }));
}
