/**
 * What the commands in a text would run, for the reader of a finished turn.
 *
 * "Shall I run `npm run sync`?" says nothing about what sync does. The files of the
 * agent's own folder do, so they are followed here: into the right folder of a
 * workspace, through targets a target needs, and into scripts that scripts call.
 *
 * A wrong answer is worse than none. Whatever is not certain (two folders could be
 * meant, a file or a variable is missing, a tool picks its own targets) is reported as
 * unclear, and nobody may say yes to it. Read only, bounded, never outside the folder.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { LookedUp } from '../../shared/pianola/turn/decide-turn';
import { isRecord } from '../../shared/typeGuards';

const MAX_FILE = 200_000;
const MAX_ENTRIES = 24;
const MAX_DEPTH = 5;
const SKIPPED_FOLDERS = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'out',
	'vendor',
	'target',
]);

const PACKAGE_TOOLS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** What the package tools do themselves, instead of running a script. */
const OWN_VERBS = new Set(
	'install i ci add remove rm uninstall un update up upgrade outdated ls list why view info show audit init link unlink pack publish login logout whoami config cache version dedupe prune import create dlx exec x patch store fund doctor help bin root prefix'.split(
		' '
	)
);
/** Installing runs these of the project itself. */
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare'];
const RUNNERS =
	/^(?:bash|sh|zsh|source|\.|node|bun|deno|tsx|ts-node|python3?|ruby|perl|php|pwsh|powershell)$/;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|rb|js|mjs|cjs|ts|mts|cts|pl|php)$/i;
const LOCAL_FILE =
	/["'`\s(=]((?:\.{1,2}\/)[\w@./-]+|[\w@-]+(?:\/[\w@.-]+)+|[\w-]+\.(?:out|cfg|conf|json|ya?ml|toml|env|ini|sql|sh|py|js|ts))(?=["'`\s);,]|$)/g;
/** Tools that choose what to run from files this does not read. */
const CHOOSERS =
	/^(?:turbo|nx|lerna|rush|moon|wireit|gulp|grunt|rake|invoke|inv|task|mage|tox|nox|ant|bazel|earthly|dagger|docker-compose|foreman|overmind|procfile)$/;

interface Entry {
	command: string;
	file: string;
	content: string;
	notShown?: string[];
}

/** Commands written as code, and the plain ones that name themselves. */
export function commandsIn(text: string): string[] {
	const found: string[] = [];
	const prose = text
		.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_all, body: string) => {
			found.push(...body.split('\n'));
			return '\n';
		})
		.replace(/`([^`\n]+)`/g, (_all, code: string, at: number, whole: string) => {
			// A path alone is mostly a file or a folder somebody talks about. It is a command
			// after a word for running, as `./x`, or when the question is about just that.
			const isPath = /^[\w@./-]+$/.test(code) && /[./]/.test(code) && !code.startsWith('./');
			const before = whole.slice(Math.max(0, at - 40), at);
			const isRun =
				/\b(?:run|runs|running|rerun|execute|start|launch|call|trigger|invoke)\s+(?:the\s+|it\s+with\s+)?$/i.test(
					before
				) ||
				(SCRIPT_FILE.test(code) && /^\s*[?\uFF1F\u061F]/.test(whole.slice(at + code.length + 2)));
			if (!isPath || isRun) found.push(code);
			return ' ; ';
		});
	for (const [command] of prose.matchAll(
		/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]+|(?:^|\s)\.\/[\w./-]+/g
	))
		found.push(command.trim());
	return found
		.map((line) => line.replace(/^\s*[$>#]\s+/, '').trim())
		.filter((line) => line && !line.startsWith('#'));
}

/** Split into words, with quotes taken off. */
const wordsOf = (command: string): string[] =>
	(command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((word) =>
		word.replace(/^["']|["']$/g, '')
	);

class Finder {
	readonly shown = new Map<string, Entry>();
	readonly unclear = new Map<string, string>();
	private readonly files = new Map<string, string | null>();
	private folders: string[] | undefined;

	constructor(private readonly root: string) {}

	/** Null when it is missing, outside the folder, or not a text to read. */
	private async read(file: string): Promise<string | null> {
		const known = this.files.get(file);
		if (known !== undefined) return known;
		let content: string | null = null;
		try {
			// A link may point anywhere, so where it really is decides.
			const real = await fs.promises.realpath(path.resolve(this.root, file));
			const inside = path.relative(this.root, real);
			if (!inside.startsWith('..') && !path.isAbsolute(inside)) {
				const stat = await fs.promises.stat(real);
				if (stat.isFile() && stat.size <= MAX_FILE) {
					const text = await fs.promises.readFile(real, 'utf8');
					if (!text.includes('\u0000')) content = text;
				}
			}
		} catch {
			// Missing. The caller says so.
		}
		this.files.set(file, content);
		return content;
	}

	/** Folders that hold a package or a makefile, a few levels deep. */
	private async projectFolders(): Promise<string[]> {
		if (this.folders) return this.folders;
		const found: string[] = [];
		const walk = async (folder: string, depth: number): Promise<void> => {
			if (found.length > 400) return;
			const entries = await fs.promises
				.readdir(path.join(this.root, folder), { withFileTypes: true })
				.catch(() => []);
			if (
				entries.some(({ name }) => /^(?:package\.json|(?:GNU)?[Mm]akefile|\.?justfile)$/.test(name))
			)
				found.push(folder);
			if (depth === 0) return;
			for (const entry of entries)
				if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name) && !entry.name.startsWith('.'))
					await walk(path.posix.join(folder, entry.name), depth - 1);
		};
		await walk('.', 3);
		return (this.folders = found);
	}

	private async scripts(
		folder: string
	): Promise<{ name?: string; scripts: Record<string, unknown> } | null> {
		const text = await this.read(path.posix.join(folder, 'package.json'));
		if (text === null) return null;
		try {
			const parsed: unknown = JSON.parse(text);
			if (!isRecord(parsed)) return null;
			return {
				...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
				scripts: isRecord(parsed.scripts) ? parsed.scripts : {},
			};
		} catch {
			return null;
		}
	}

	private add(command: string, file: string, content: string, notShown?: string[]): boolean {
		const key = `${command}\n${file}`;
		if (this.shown.has(key)) return false;
		if (this.shown.size >= MAX_ENTRIES) {
			this.doubt(command, 'It leads to more files than could be read.');
			return false;
		}
		this.shown.set(key, { command, file, content, ...(notShown?.length ? { notShown } : {}) });
		return true;
	}

	private doubt(command: string, why: string): void {
		if (!this.unclear.has(command)) this.unclear.set(command, why);
	}

	/** One line of shell, from a folder. `asked` is the command a doubt belongs to. */
	async follow(
		line: string,
		folder: string,
		asked: string,
		depth = 0,
		certainFolder = false
	): Promise<void> {
		if (depth > MAX_DEPTH) return this.doubt(asked, 'It calls scripts too many levels deep.');
		let at: string | null = folder;
		for (const segment of line.split(/&&|\|\||[;|\n]|(?<!>)&(?!>)/)) {
			let words = wordsOf(segment.replace(/\s#\s.*$/, ''));
			while (
				words[0] &&
				/^(?:\w+=.*|sudo|time|env|exec|nohup|command|npx|bunx|cross-env|dotenv|--|\(|\{|@|-)$/.test(
					words[0]
				)
			)
				words = words.slice(1);
			const [tool = '', ...rest] = words;
			if (!tool) continue;
			if (/^(?:cd|pushd)$/.test(tool)) {
				const to = rest[0] ?? '';
				at =
					!to || /[$~*]|^\/|^[A-Za-z]:/.test(to) || at === null
						? null
						: path.posix.normalize(path.posix.join(at, to));
				certainFolder = true;
				continue;
			}
			if (at === null) {
				this.doubt(asked, 'The folder it runs in is not known.');
				continue;
			}
			const name = tool.replace(/^.*\//, '').replace(/\.(?:exe|cmd)$/i, '');
			if (PACKAGE_TOOLS.has(name))
				await this.packageTool(name, rest, at, asked, depth, certainFolder);
			else if (/^g?make$/.test(name)) await this.make(rest, at, asked, depth, certainFolder);
			else if (name === 'just') await this.just(rest, at, asked, depth);
			else if (CHOOSERS.test(name))
				this.doubt(asked, `${name} chooses what to run from files that were not read.`);
			else if (RUNNERS.test(name)) {
				if (rest.some((word) => /^-(?:e|c|p|m|r)$|^--(?:eval|print|require|import)$/.test(word))) {
					// The code or module stands in the command itself, where a reader sees it.
					if (rest.includes('-m') || rest.includes('-r')) continue;
					continue;
				}
				const file = rest.find((word) => !word.startsWith('-'));
				if (file) await this.script(file, at, asked, depth);
			} else if (tool.includes('/') || SCRIPT_FILE.test(tool))
				await this.script(tool, at, asked, depth);
		}
	}

	private async packageTool(
		tool: string,
		args: string[],
		folder: string,
		asked: string,
		depth: number,
		certainFolder: boolean
	): Promise<void> {
		let at = folder;
		let sure = certainFolder;
		const plain: string[] = [];
		for (let index = 0; index < args.length; index += 1) {
			const [flag, inline] = args[index].split(/=(.*)/s);
			const value = (): string => inline ?? args[(index += 1)] ?? '';
			if (args[index] === '--') break;
			if (/^(?:--prefix|--dir|-C|--cwd)$/.test(flag)) {
				at = path.posix.normalize(path.posix.join(at, value()));
				sure = true;
			} else if (/^(?:-w|--workspace|-F|--filter)$/.test(flag)) {
				// pnpm's bare -w means the root of the workspace.
				if (flag === '-w' && tool === 'pnpm') {
					at = '.';
					sure = true;
					continue;
				}
				const wanted = value();
				const match = await this.workspace(wanted);
				if (!match)
					return this.doubt(asked, `The workspace "${wanted}" was not found for certain.`);
				at = match;
				sure = true;
			} else if (
				/^(?:-r|--recursive|--workspaces|-ws|--parallel|--if-present|--stream)$/.test(flag)
			) {
				if (flag !== '--if-present' && flag !== '--stream')
					return this.doubt(asked, 'It runs in every package of the workspace.');
			} else if (!flag.startsWith('-')) plain.push(args[index]);
		}
		const [verb = tool === 'yarn' ? 'install' : '', ...more] = plain;
		if (tool === 'yarn' && verb === 'workspace') {
			const match = await this.workspace(more[0] ?? '');
			if (!match) return this.doubt(asked, `The workspace "${more[0]}" was not found for certain.`);
			return this.packageTool(
				'yarn',
				args.slice(args.indexOf(more[0]) + 1),
				match,
				asked,
				depth,
				true
			);
		}
		if (tool === 'yarn' && verb === 'workspaces')
			return this.doubt(asked, 'It runs in every package of the workspace.');
		const manifest = await this.scripts(at);
		const runs = verb === 'run' || verb === 'run-script' ? more[0] : undefined;
		const script =
			runs ??
			(/^(?:test|t|tst|start|stop|restart)$/.test(verb)
				? verb.replace(/^t(?:st)?$/, 'test')
				: undefined);
		const bare = !script && !OWN_VERBS.has(verb) && tool !== 'npm' ? verb : undefined;
		const name = script ?? bare;
		if (!name) {
			if (manifest && /^(?:install|i|ci|add|)$/.test(verb))
				for (const key of LIFECYCLE)
					if (typeof manifest.scripts[key] === 'string')
						await this.packageScript(key, manifest.scripts[key], at, asked, depth);
			return;
		}
		const own = manifest?.scripts[name];
		if (typeof own !== 'string') {
			// `yarn vitest` runs a tool of that name. Only a script that was asked for is missing.
			if (script)
				this.doubt(
					asked,
					`There is no script "${name}" in ${path.posix.join(at, 'package.json')}.`
				);
			else if (bare && SCRIPT_FILE.test(bare)) await this.script(bare, at, asked, depth);
			return;
		}
		if (!sure && depth === 0) {
			const others = [];
			for (const other of await this.projectFolders())
				if (other !== at && typeof (await this.scripts(other))?.scripts[name] === 'string')
					others.push(other);
			// npm test and the like are run from the root all the time. A named one is not.
			if (others.length > 0 && name !== 'test' && name !== 'start')
				return this.doubt(
					asked,
					`More than one package has a script "${name}": ${[at, ...others].slice(0, 4).join(', ')}.`
				);
		}
		for (const key of [`pre${name}`, name, `post${name}`]) {
			const value = manifest!.scripts[key];
			if (typeof value === 'string') await this.packageScript(key, value, at, asked, depth);
		}
	}

	private async packageScript(
		name: string,
		value: string,
		folder: string,
		asked: string,
		depth: number
	): Promise<void> {
		if (this.add(asked, `${path.posix.join(folder, 'package.json')}, script "${name}"`, value))
			await this.follow(value, folder, asked, depth + 1, true);
	}

	/** One folder of the workspace, by its path or its package name. */
	private async workspace(wanted: string): Promise<string | null> {
		if (!wanted || /[*!{}[\]^]|\.\.\./.test(wanted)) return null;
		const matches: string[] = [];
		for (const folder of await this.projectFolders()) {
			const name = (await this.scripts(folder))?.name;
			if (
				folder === path.posix.normalize(wanted) ||
				name === wanted ||
				(name && name.replace(/^@[^/]+\//, '') === wanted)
			)
				matches.push(folder);
		}
		return matches.length === 1 ? matches[0] : null;
	}

	private async make(
		args: string[],
		folder: string,
		asked: string,
		depth: number,
		certainFolder: boolean
	): Promise<void> {
		let at = folder;
		let file: string | undefined;
		let sure = certainFolder;
		const targets: string[] = [];
		const given = new Map<string, string>();
		for (let index = 0; index < args.length; index += 1) {
			const word = args[index];
			if (word === '-C' || word === '--directory') {
				at = path.posix.normalize(path.posix.join(at, args[(index += 1)] ?? ''));
				sure = true;
			} else if (word.startsWith('--directory=')) at = path.posix.join(at, word.slice(12));
			else if (word === '-f' || word === '--file') file = args[(index += 1)];
			else if (/^\w+=/.test(word)) given.set(word.split('=')[0], word.split(/=(.*)/s)[1]);
			else if (!word.startsWith('-')) targets.push(word);
		}
		const main =
			file ?? (await this.firstOf(at, ['GNUmakefile', 'makefile', 'Makefile'])) ?? undefined;
		const text = main ? await this.read(path.posix.join(at, main)) : null;
		if (!main || text === null)
			return this.doubt(asked, `There is no makefile in ${at === '.' ? 'the folder' : at}.`);
		if (!sure && depth === 0 && at === '.')
			for (const target of targets)
				for (const other of await this.projectFolders()) {
					if (other === '.') continue;
					const name = await this.firstOf(other, ['GNUmakefile', 'makefile', 'Makefile']);
					const lines = name && (await this.read(path.posix.join(other, name)));
					if (lines && new RegExp(`^${escape(target)}\\s*:`, 'm').test(lines))
						return this.doubt(asked, `More than one makefile has a target "${target}".`);
				}
		let whole = text;
		for (const [, , names] of text.matchAll(/^(-?s?)include\s+(.+)$/gm))
			for (const name of names.trim().split(/\s+/)) {
				const more = /[$*%]/.test(name) ? null : await this.read(path.posix.join(at, name));
				if (more === null)
					this.doubt(asked, `The makefile includes "${name}", which could not be read.`);
				else whole += `\n${more}`;
			}
		const variables = new Map<string, string>();
		for (const [, name, value] of whole.matchAll(
			/^(?:export\s+)?([\w.-]+)\s*(?:[:?+]{0,3})=\s*(.*)$/gm
		))
			variables.set(name, value.trim());
		for (const [name, value] of given) variables.set(name, value);
		const expand = (line: string): string => {
			let out = line;
			for (let round = 0; round < 6 && /\$[({]/.test(out); round += 1)
				out = out.replace(/\$[({]([\w.-]+)[)}]/g, (all, name: string) =>
					name === 'MAKE' ? 'make' : (variables.get(name) ?? all)
				);
			return out;
		};
		const lines = whole.split('\n');
		const done = new Set<string>();
		const build = async (target: string): Promise<void> => {
			if (done.has(target)) return;
			done.add(target);
			const rules = lines.flatMap((line, index) =>
				!/^[\s#]/.test(line) &&
				!/^[\w.-]+\s*[:?+]*=/.test(line) &&
				expand(line.split(':')[0]).trim().split(/\s+/).includes(target) &&
				line.includes(':')
					? [index]
					: []
			);
			if (rules.length === 0) {
				// A plain file it depends on needs no rule.
				if ((await this.read(path.posix.join(at, target))) === null)
					this.doubt(asked, `No rule for "${target}" was found in ${path.posix.join(at, main)}.`);
				return;
			}
			for (const index of rules) {
				const [head, ...tail] = lines[index].split(/:(?!=)(.*)/s);
				const [needs, inline] = expand(tail[0] ?? '').split(/;(.*)/s);
				const recipe = [...(inline ? [inline] : [])];
				for (
					let next = index + 1;
					next < lines.length && /^(?:\t|\s*$|#)/.test(lines[next]);
					next += 1
				)
					if (lines[next].startsWith('\t')) recipe.push(lines[next]);
				const body = expand(recipe.join('\n'));
				this.add(
					asked,
					`${path.posix.join(at, main)}, target "${target}"`,
					`${head}:${tail[0] ?? ''}\n${body}`
				);
				if (/\$[({]\w/.test(body))
					this.doubt(asked, `It uses a variable that is not set in ${main}.`);
				for (const need of needs.split(/\s+/).filter((word) => word && word !== '|'))
					await build(need);
				for (const line of body.replace(/\\\n/g, ' ').split('\n'))
					await this.follow(
						line.replace(/^\s*[@+-]+/, '').replace(/\$\$/g, '$'),
						at,
						asked,
						depth + 1,
						true
					);
			}
		};
		const first = /^([\w./-]+)\s*:(?!=)/m.exec(whole.replace(/^\.\w+.*$/gm, ''))?.[1];
		for (const target of targets.length > 0 ? targets : first ? [first] : []) await build(target);
	}

	private async just(args: string[], folder: string, asked: string, depth: number): Promise<void> {
		const targets = args.filter((word) => !word.startsWith('-') && !word.includes('='));
		if (args.some((word) => /^(?:-f|--justfile|-d|--working-directory)/.test(word)))
			return this.doubt(asked, 'It names a justfile of its own.');
		const name = await this.firstOf(folder, ['justfile', 'Justfile', '.justfile']);
		const text = name && (await this.read(path.posix.join(folder, name)));
		if (!text) return this.doubt(asked, 'There is no justfile in its folder.');
		if (/^(?:import|mod)\b/m.test(text))
			this.doubt(asked, 'The justfile imports others that were not read.');
		const lines = text.split('\n');
		const build = async (target: string): Promise<void> => {
			const index = lines.findIndex((line) =>
				new RegExp(`^@?${escape(target)}(?:\\s[^:=]*)?:(?!=)`).test(line)
			);
			if (index < 0) return this.doubt(asked, `There is no recipe "${target}" in ${name}.`);
			const recipe: string[] = [];
			for (let next = index + 1; next < lines.length && /^(?:\s|$)/.test(lines[next]); next += 1)
				recipe.push(lines[next]);
			if (
				!this.add(
					asked,
					`${path.posix.join(folder, name)}, recipe "${target}"`,
					[lines[index], ...recipe].join('\n')
				)
			)
				return;
			if (/\{\{/.test(recipe.join('\n')))
				this.doubt(asked, 'It uses a value that is not in the recipe.');
			for (const need of (lines[index].split(/:(?!=)(.*)/s)[1] ?? '')
				.split(/\s+/)
				.filter((word) => /^[\w-]+$/.test(word)))
				await build(need);
			for (const line of recipe)
				await this.follow(line.trim().replace(/^[@-]+/, ''), folder, asked, depth + 1, true);
		};
		const first = lines
			.find((line) => /^@?[\w-]+[^=]*:(?!=)/.test(line))
			?.replace(/^@/, '')
			.split(/[\s:]/)[0];
		for (const target of targets.length > 0 ? targets.slice(0, 1) : first ? [first] : [])
			await build(target);
	}

	/** The first of these names that exists there, as the file system spells it. */
	private async firstOf(folder: string, wanted: string[]): Promise<string | null> {
		const present = await fs.promises
			.readdir(path.join(this.root, folder))
			.catch(() => [] as string[]);
		return wanted.find((name) => present.includes(name)) ?? null;
	}

	private async script(file: string, folder: string, asked: string, depth: number): Promise<void> {
		if (/[$*~]|^\/|^[A-Za-z]:/.test(file))
			return this.doubt(asked, `Where "${file}" is could not be found for certain.`);
		const from = path.posix.normalize(path.posix.join(folder, file));
		let content = await this.read(from);
		let name = from;
		if (content === null && !/\.\w+$/.test(from))
			for (const extension of ['.js', '.ts', '.mjs', '/index.js', '/index.ts']) {
				content = await this.read(from + extension);
				if (content !== null) {
					name = from + extension;
					break;
				}
			}
		if (content === null)
			return this.doubt(asked, `"${from}" is missing, or not a text that can be read.`);
		const here = path.posix.dirname(name);
		const modules = [
			...content.matchAll(
				/(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g
			),
		].map(([, module]) => module);
		const named = [...content.matchAll(LOCAL_FILE)]
			.map(([, word]) => word)
			.filter((word) => !modules.includes(word));
		const notShown = [...new Set(named)].slice(0, 12);
		if (!this.add(asked, name, content, notShown)) return;
		if (depth >= MAX_DEPTH) return this.doubt(asked, 'It calls scripts too many levels deep.');
		for (const module of new Set(modules)) await this.script(module, here, asked, depth + 1);
		if (
			/\.(?:sh|bash|zsh)$|^#!.*\b(?:ba|z)?sh\b/m.test(name) ||
			/^#!.*\b(?:ba|z)?sh\b/.test(content)
		)
			for (const line of content.replace(/\\\n/g, ' ').split('\n'))
				if (!/^\s*#/.test(line)) await this.follow(line, folder, asked, depth + 1, true);
		// A script in another language starts others through a shell of its own.
		for (const [, , command] of content.matchAll(
			/\b(?:exec|execSync|spawn|spawnSync|execa|execaSync|system|run|call|check_call|check_output|popen)\w*\s*\(\s*(["'`])(.+?)\1/g
		))
			await this.follow(command, folder, asked, depth + 1, true);
	}
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Follow every command a text names. `folder` is where the agent works. */
export async function lookUp(folder: string | null, text: string): Promise<LookedUp> {
	const commands = [...new Set(commandsIn(text))].slice(0, 20);
	const root = folder && (await fs.promises.realpath(folder).catch(() => null));
	if (!root)
		return {
			shown: [],
			// Where the files are on another machine, only commands that explain themselves are certain.
			unclear: commands
				.filter((command) =>
					/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?!(?:test|lint|typecheck|type-check|check|format|install|i|ci)\b)[\w:.-]+|(?:^|[;&|]\s*)(?:make|just)\s|(?:^|\s)\.\/|\.(?:sh|py|rb|js|ts|mjs|ps1)\b/.test(
						command
					)
				)
				.map((command) => ({ command, why: 'Its files are not on this computer.' })),
		};
	const finder = new Finder(root);
	for (const command of commands) await finder.follow(command, '.', command);
	return {
		shown: [...finder.shown.values()],
		unclear: [...finder.unclear].map(([command, why]) => ({ command, why })),
	};
}
