/**
 * @file command-tree.test.ts
 * @description The CLI entry registers every command the generated reference documents.
 *
 * A verb can lose its registration in `src/cli/index.ts` while its module, its unit tests
 * and its docs all stay: the tests call the command functions directly, so they keep
 * passing while `maestro-cli <verb>` fails with "unknown command". That happened to
 * `maestro-cli host` when an rc merge dropped its block. This reads the live command tree
 * the way `maestro-cli reference --format json` does and checks it against
 * `docs/cli-reference.md`, which `npm run gen:cli-reference` generates from that tree.
 */

import * as fs from 'fs';
import * as path from 'path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

interface CommandInfo {
	path: string;
	options?: Array<{ flags: string; description: string }>;
	subcommands: CommandInfo[];
}

let registered: Set<string>;
let tree: CommandInfo[];

function collectPaths(nodes: CommandInfo[], out: Set<string>): void {
	for (const node of nodes) {
		out.add(node.path);
		collectPaths(node.subcommands, out);
	}
}

beforeAll(async () => {
	const argv = process.argv;
	const lines: string[] = [];
	const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(' '));
	});
	process.argv = ['node', 'maestro-cli', 'reference', '--format', 'json', '--all'];
	try {
		await import('../../cli/index');
	} finally {
		process.argv = argv;
		log.mockRestore();
	}
	tree = JSON.parse(lines.join('\n')) as CommandInfo[];
	registered = new Set();
	collectPaths(tree, registered);
}, 60_000);

describe('maestro-cli command tree', () => {
	it('registers host start, status and stop', () => {
		expect(registered).toContain('maestro-cli host');
		expect(registered).toContain('maestro-cli host start');
		expect(registered).toContain('maestro-cli host status');
		expect(registered).toContain('maestro-cli host stop');
	});

	// Agents run the commands the prompts give them as written, so every
	// `maestro-cli ...` in a prompt's code must name a registered command and only
	// options that command takes. Prose ("a maestro-cli install") is not checked.
	it('names only registered commands and options in the prompts', () => {
		const nodes = new Map<string, CommandInfo>();
		const index = (list: CommandInfo[]) => {
			for (const node of list) {
				nodes.set(node.path, node);
				index(node.subcommands);
			}
		};
		index(tree);
		const optionNames = (node: CommandInfo) =>
			new Set(
				(node.options ?? []).flatMap(({ flags }) =>
					flags.split(/[\s,]+/).filter((f) => /^-/.test(f))
				)
			);

		const promptsDir = path.join(__dirname, '../../prompts');
		const files = (fs.readdirSync(promptsDir, { recursive: true }) as string[]).filter((file) =>
			file.endsWith('.md')
		);
		expect(files.length).toBeGreaterThan(0);

		const problems: string[] = [];
		let checked = 0;
		for (const file of files) {
			const lines = fs.readFileSync(path.join(promptsDir, file), 'utf8').split(/\r?\n/);
			let inFence = false;
			lines.forEach((line, i) => {
				if (/^\s*```/.test(line)) {
					inFence = !inFence;
					return;
				}
				const code = inFence ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
				for (const span of code) {
					for (const [, rest] of span.matchAll(/maestro-cli ([a-z][^|]*)/g)) {
						checked++;
						const words = rest.trim().split(/\s+/);
						let command = 'maestro-cli';
						let used = 0;
						while (used < words.length && nodes.has(`${command} ${words[used]}`)) {
							command = `${command} ${words[used++]}`;
						}
						const where = `${file}:${i + 1}`;
						if (command === 'maestro-cli') {
							problems.push(`${where}: no command "maestro-cli ${words[0]}"`);
							continue;
						}
						const known = optionNames(nodes.get(command)!);
						for (const word of words.slice(used)) {
							const flag = word.replace(/^["'(]+|["',;:.)]+$/g, '').split('=')[0];
							if (/^--?[A-Za-z]/.test(flag) && !known.has(flag) && flag !== '--help') {
								problems.push(`${where}: "${command}" has no option ${flag}`);
							}
						}
					}
				}
			});
		}
		expect(checked).toBeGreaterThan(50);
		expect(problems).toEqual([]);
	});

	it('registers every command docs/cli-reference.md documents', () => {
		const reference = fs.readFileSync(
			path.join(__dirname, '../../../docs/cli-reference.md'),
			'utf8'
		);
		// Each command is a `## \`maestro-cli <path> <args>\`` heading; the args are
		// `<required>` / `[optional]` placeholders after the path. A Windows checkout
		// can end each line with \r.
		const documented = [...reference.matchAll(/^## `(maestro-cli[^`]*)`\r?$/gm)].map((match) =>
			match[1].replace(/\s+[<[].*$/, '').trim()
		);
		expect(documented.length).toBeGreaterThan(0);
		expect(documented.filter((command) => !registered.has(command))).toEqual([]);
	});
});
