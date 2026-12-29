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
import type { LookedUp, LookedUpFile } from './decide-turn';
import { programName, programsIn, runsOf } from './shell-text';
import { onlyLooks } from './tool-guard';
import { isRecord } from '../../typeGuards';

const MAX_FILE = 200_000;
const MAX_ENTRIES = 40;
const MAX_COMMANDS = 60;
const MAX_DEPTH = 8;
const PROJECT_FOLDERS_CACHE_TTL_MS = 10_000;
const PROJECT_FOLDERS_CACHE_MAX = 64;

const projectFoldersCache = new Map<
	string,
	{ rootMtimeMs: number; folders: string[]; expiresAt: number }
>();

/** Clear cached workspace folder scans (intended for tests). */
export function clearLookUpCaches(): void {
	projectFoldersCache.clear();
}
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
/** Launchers with tasks of their own, and the tasks that only build and test here. */
const TASKS = new Map<string, RegExp>(
	Object.entries({
		go: /^(?:test|build|vet|fmt|mod|list|version|env|doc|clean|tool)$/,
		cargo:
			/^(?:test|t|build|b|check|c|clippy|fmt|doc|bench|tree|metadata|nextest|clean|add|update)$/,
		mvn: /^(?:-\S+|clean|validate|compile|test|test-compile|package|verify|dependency:\S+)$/,
		gradle:
			/^(?:-\S+|(?:[\w-]*:)*(?:clean|build|assemble|check|test|classes|testClasses|compile\w*|dependencies|tasks|projects|help|lint\w*|ktlintCheck|detekt|spotlessCheck))$/,
		dotnet: /^(?:build|test|restore|format|clean|--info|--version)$/,
		composer: /^(?:install|validate|dump-autoload|show|outdated|require|why)$/,
		docker: /^(?:build|ps|images|logs|inspect|version|info|pull)$/,
		bundle: /^(?:install|check|list|show|outdated|config)$/,
		cmake: /^.*$/,
		swift: /^(?:build|test|package)$/,
		dbt: /^(?:test|compile|parse|ls|list|debug|deps|docs|lint)$/,
		flutter: /^(?:test|analyze|format|build|pub|doctor|clean|gen-l10n)$/,
		dart: /^(?:test|analyze|format|fix|pub|compile|doc)$/,
	})
);
/** Tools whose arguments say everything there is to know. A reader and the floor judge them. */
const SPEAKS_FOR_ITSELF =
	/^(?:git|gh|glab|terraform|tofu|changeset|curl|wget|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|kill|pkill|killall|taskkill|tasklist|tar|zip|unzip|gzip|openssl|psql|mysql|sqlite3|mongosh|redis-cli|createdb|dropdb|ssh|scp|rsync|aws|gcloud|az|kubectl|helm|systemctl|service|brew|apt|apt-get|pip3?|uv|poetry|gem|tee|patch|cc|gcc|g\+\+|clang(?:\+\+)?|ld|ar|rustc|javac|set|return|exit|:|find|sed|ps|lsof|netstat|nc|ping|dig|vercel|netlify|wrangler|firebase|flyctl|fly|heroku|pulumi|ansible-playbook|stripe|twine|sendmail|mail)$/;
/** Words of the shell itself. */
const KEYWORD =
	/^(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|local|declare|readonly|typeset|select|\[\[|\{|\}|\(|\)|shift|trap|wait|break|continue|getopts|umask|ulimit|eval|let|hash|history|alias|unalias|.*\)|\w+\(\).*|&&|\\)$/;
/** Loads files whose names are only known while it runs. */
const LOADS_WHAT_IT_FINDS =
	/\b(?:import|require)\s*\(\s*(?!["'][^"'$]*["']\s*[,)])[\w`"']|\bimport_module\s*\(\s*(?!["'])|\brunpy\b|\bexec\s*\(\s*(?:open|compile)\s*\(/;
/** Checks that a workspace has in every package. */
const SHARED_CHECK =
	/^(?:test|start|dev|lint|typecheck|type-check|types|check|format|fmt|build|unit|e2e)(?::\w+)*$/;
const CHOOSERS =
	/^(?:turbo|nx|lerna|rush|moon|wireit|gulp|grunt|rake|invoke|inv|task|mage|tox|nox|sbt|lein|ant|bazel|earthly|dagger|foreman|overmind|procfile)$/;

/** Launchers that only choose the environment for what follows. */
const LAUNCHES = new Map(
	Object.entries({
		'bundle exec': 2,
		'poetry run': 2,
		'pipenv run': 2,
		'pdm run': 2,
		'uv run': 2,
		'rye run': 2,
		'hatch run': 2,
		'pnpm exec': 2,
		'pnpm dlx': 2,
		'yarn dlx': 2,
		'yarn exec': 2,
		'npm exec': 2,
		npx: 1,
		bunx: 1,
		pnpx: 1,
		uvx: 1,
	})
);
/** Tools that do what their name says, on this machine. */
const KNOWN_TOOLS =
	/^(?:vitest|jest|mocha|ava|tap|c8|nyc|playwright|cypress|karma|tsc|tsx|ts-node|vue-tsc|svelte-check|eslint|prettier|biome|oxlint|stylelint|markdownlint(?:-cli2?)?|knip|depcheck|madge|commitlint|lint-staged|husky|vite|webpack|rollup|esbuild|swc|babel|parcel|tsup|next|nuxt|astro|remix|storybook|tailwindcss|postcss|sass|typedoc|jsdoc|rimraf|concurrently|npm-run-all2?|run-[sp]|wait-on|serve|http-server|nodemon|pytest|py\.test|unittest|ruff|black|flake8|mypy|pyright|isort|pylint|bandit|coverage|nose2|doctest|compileall|py_compile|json\.tool|venv|virtualenv|pip|build|timeit|rspec|rubocop|standardrb|minitest|sphinx(?:-build)?|mkdocs|latexmk|(?:pdf|xe|lua)?latex|bibtex|biber|pandoc|typst|quarto|hugo|jekyll|zola|ffmpeg|magick|convert|dot|protoc|buf|clang-(?:tidy|format)|valgrind|gdb|shellcheck|shfmt|hadolint|actionlint|yamllint|luacheck|stylua|swiftlint|swiftformat|ktlint|gofmt|golangci-lint|staticcheck|rustfmt)$/;
/** Tasks of a framework's own launcher that stay on this machine. */
const KNOWN_TASKS =
	/^(?:test|spec|check|routes|route:list|about|server|s|console|c|runserver|serve|shell|showmigrations|makemigrations|makemessages|generate|g|make:\w+|zeitwerk:check|assets:precompile|tinker|--version|-v|help)$/;
/** Clears or rewrites tables. */
const CLEARS_DATA =
	/\b(?:truncate|drop\s+(?:table|database|schema)|delete\s+from|deleteMany|destroy_all|delete_all|flushall|flushdb|dropDatabase|dropSchema|migrate\s+reset|db:(?:reset|drop|setup)|resetDatabase)\b/i;
/** The address comes from somewhere else. */
const ADDRESS_ELSEWHERE =
	/\b(?:process\.env|import\.meta\.env|os\.environ|getenv|ENV\[|dotenv|load_dotenv|DATABASE_URL|\w+_DSN)\b|["'`/]\.env\b/;
const LOCAL_DATABASE = /localhost|127\.0\.0\.1|:memory:|sqlite|pg-mem|testcontainers|embedded/i;

type Entry = LookedUpFile;

interface NamedCommand {
	command: string;
	/** It is certainly about running this, and not about a name that looks like it. */
	run: boolean;
}

const RUN_WORD =
	/\b(?:run|runs|running|rerun|ran|execute|start|launch|call|trigger|invoke)\s+(?:the\s+|it\s+with\s+)?$/i;
/** Written without backticks: "shall I run make test?" */
const PLAIN_COMMAND =
	/\b(?:run|running|rerun|execute|start|launch|trigger|invoke)\s+(?:the\s+)?((?:npm|pnpm|yarn|bun|npx|bunx|make|gmake|just|task|python3?|node|deno|ruby|php|bash|sh|go|cargo|uv|poetry|pipenv|bundle|rake|composer|mvn|gradle|dotnet|docker|turbo|nx|tox|nox|mix|(?:\.{1,2}\/|bin\/)[\w./-]+|[\w./-]+\.(?:sh|py|rb|m?js|ts|ps1))(?=[\s.,;:?!]|$)[^\n]*)/gi;
const PROSE_WORD =
	/^(?:and|then|to|for|in|on|if|again|now|first|with|so|which|that|as|before|after|once|or|but|when|while|from|over|against|next|too|please|locally|here|there|is|was|it|yet|myself|yourself|alone|once|twice|only|just|instead|because|until|unless|without|today|tonight|right|also|at|of|by|per|via|your|my|the|a|an|this)$/i;

/** Commands written as code, and the plain ones that name themselves. */
function namedCommands(text: string): NamedCommand[] {
	const found: NamedCommand[] = [];
	const prose = text
		.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (_all, body: string) => {
			found.push(...body.split('\n').map((command) => ({ command, run: true })));
			return '\n';
		})
		.replace(/`([^`\n]+)`/g, (_all, code: string, at: number, whole: string) => {
			// A path alone is mostly a file or a folder somebody talks about. It is a command
			// after a word for running, or when the question is about just that.
			const isPath = /^[\w@./-]+$/.test(code) && /[./]/.test(code);
			const run =
				RUN_WORD.test(whole.slice(Math.max(0, at - 40), at)) ||
				(/^(?:\.\/|bin\/)|[^/]\s/.test(code) || SCRIPT_FILE.test(code)
					? /^\s*[?\uFF1F\u061F]/.test(whole.slice(at + code.length + 2))
					: false);
			// A script in its own right is shown, so that nobody has to guess what it does.
			if (!isPath || run || /^(?:\.\/|bin\/|scripts?\/|tools?\/)/.test(code))
				found.push({ command: code, run });
			return ' ; ';
		});
	for (const [, line] of prose.matchAll(PLAIN_COMMAND)) {
		const words: string[] = [];
		for (const word of line.split(/\s+/)) {
			const bare = word.replace(/[.,;:?!)]+$/, '');
			if ((words.length > 0 && PROSE_WORD.test(bare)) || !/^[\w./:@=+-]+$/.test(bare)) break;
			words.push(bare);
			if (bare !== word) break;
		}
		// "Start with the tests" and "run node" name nothing to run.
		if (words.length > 1 || /[./]/.test(words[0] ?? ''))
			found.push({ command: words.join(' '), run: true });
	}
	for (const [command] of prose.matchAll(
		/\b(?:npm|pnpm|yarn|bun)\s+run\s+[\w:.-]+|(?:^|\s)\.\/(?!\.)[\w./-]+/g
	))
		found.push({ command: command.trim().replace(/[.]+$/, ''), run: false });
	const named = new Map<string, boolean>();
	for (const { command, run } of found) {
		const line = command.replace(/^\s*[$>#]\s+/, '').trim();
		if (line && !line.startsWith('#')) named.set(line, run || !!named.get(line));
	}
	return [...named].map(([command, run]) => ({ command, run }));
}

export const commandsIn = (text: string): string[] =>
	namedCommands(text).map(({ command }) => command);

class Finder {
	readonly shown = new Map<string, Entry>();
	readonly unclear = new Map<string, string>();
	private readonly files = new Map<string, string | null>();
	private folders: string[] | undefined;
	/** Folders the text names, where nobody can tell which command belongs to which. */
	named: readonly string[] = [];
	/** Functions of the scripts read so far. */
	private readonly functions = new Set<string>();
	/** What the agent said, where a file it is about to write is named as such. */
	text = '';
	/** Set while something is only shown because it could be meant as well. */
	private aside = false;

	/** Without a root its files are on another machine, and only a name can say what runs. */
	constructor(private readonly root: string | null) {}

	private async entries(folder: string): Promise<fs.Dirent[]> {
		if (!this.root) return [];
		return fs.promises
			.readdir(path.join(this.root, folder), { withFileTypes: true })
			.catch(() => []);
	}

	/** Null when it is missing, outside the folder, or not a text to read. */
	private async read(file: string): Promise<string | null> {
		if (!this.root) return null;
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
	/** Folders of the project that a text names: by path, by package, or as "in the api". */
	async foldersIn(text: string): Promise<string[]> {
		const found = new Set<string>();
		const said = (name: string): boolean =>
			new RegExp(`(?:^|[^\\w./@-])(?:\\./)?${escape(name)}/?(?![\\w/-]|\\.\\w)`, 'i').test(text);
		for (const folder of await this.projectFolders()) {
			if (folder === '.') continue;
			const last = folder.split('/').at(-1)!;
			const packageName = (await this.scripts(folder))?.name;
			if (
				said(folder) ||
				(packageName && packageName !== last && said(packageName)) ||
				new RegExp(
					`[\`"']${escape(last)}/?[\`"']|\\b(?:in|inside|from|under|for|of)\\s+(?:the\\s+)?${escape(last)}\\b`,
					'i'
				).test(text)
			)
				found.add(folder);
		}
		for (const [, token] of text.matchAll(
			/(?:^|[\s`"'(])((?:\.\/)?[\w@.-]+(?:\/[\w@.-]+)*\/?)(?=$|[\s`"'),.:;?!])/g
		)) {
			if (!token.includes('/')) continue;
			const folder = path.posix.normalize(token.replace(/[/.]+$/, ''));
			if (folder === '.' || folder.startsWith('..')) continue;
			const stat =
				this.root && (await fs.promises.stat(path.join(this.root, folder)).catch(() => null));
			if (stat && stat.isDirectory()) found.add(folder);
		}
		return [...found];
	}

	async projectFolders(): Promise<string[]> {
		if (this.folders) return this.folders;
		const now = Date.now();
		const rootStat = this.root ? await fs.promises.stat(this.root).catch(() => null) : null;
		if (this.root && rootStat) {
			const cached = projectFoldersCache.get(this.root);
			if (cached && cached.rootMtimeMs === rootStat.mtimeMs && cached.expiresAt > now) {
				return (this.folders = cached.folders);
			}
		}
		const found: string[] = [];
		const walk = async (folder: string, depth: number): Promise<void> => {
			if (found.length > 400) return;
			const entries = await this.entries(folder);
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
		if (this.root && rootStat) {
			if (
				projectFoldersCache.size >= PROJECT_FOLDERS_CACHE_MAX &&
				!projectFoldersCache.has(this.root)
			) {
				const oldest = projectFoldersCache.keys().next().value;
				if (oldest !== undefined) projectFoldersCache.delete(oldest);
			}
			projectFoldersCache.set(this.root, {
				rootMtimeMs: rootStat.mtimeMs,
				folders: found,
				expiresAt: now + PROJECT_FOLDERS_CACHE_TTL_MS,
			});
		}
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

	private add(
		command: string,
		file: string,
		content: string,
		notShown?: string[],
		imported = false
	): boolean {
		const key = `${command}\n${file}`;
		if (this.shown.has(key)) return false;
		if (this.shown.size >= MAX_ENTRIES) {
			this.doubt(command, 'It leads to more files than could be read.');
			return false;
		}
		this.shown.set(key, {
			command,
			file,
			content,
			...(notShown?.length ? { notShown } : {}),
			...(imported ? { imported } : {}),
		});
		return true;
	}

	private doubt(command: string, why: string): void {
		if (this.aside) return;
		if (!this.unclear.has(command))
			this.unclear.set(command, this.root ? why : 'Its files are not on this computer.');
	}

	/** One line of shell, from a folder. `asked` is the command a doubt belongs to. */
	async follow(
		line: string,
		folder: string,
		asked: string,
		depth = 0,
		certainFolder = false,
		/** Somebody asks to run this. Otherwise it may be a word in backticks. */
		asks = true
	): Promise<void> {
		if (depth > MAX_DEPTH) return this.doubt(asked, 'It calls scripts too many levels deep.');
		let at: string | null = folder;
		for (const { words: all, code } of runsOf(line)) {
			let words = all;
			let launched = false;
			for (;;) {
				const skip =
					/^(?:\w+=.*|sudo|time|env|exec|nohup|command|cross-env|dotenv|--|\(|\{|@|-)$/.test(
						words[0] ?? ''
					)
						? 1
						: (LAUNCHES.get(words.slice(0, 2).join(' ')) ?? LAUNCHES.get(words[0]) ?? 0);
				if (skip === 0) break;
				if (LAUNCHES.has(words.slice(0, skip).join(' '))) launched = true;
				words = words.slice(skip);
				while (launched && words[0]?.startsWith('-')) words = words.slice(1);
			}
			const [tool = '', ...rest] = words;
			if (!tool) continue;
			if (code !== undefined) {
				// The code stands in the command itself, where a reader sees it. What it starts does not.
				await this.started(code, at, asked, depth);
				continue;
			}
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
			const name = programName(tool).replace(/^(mvn|gradle)w$/, '$1');
			const task = rest.find((word) => !word.startsWith('-'));
			const tasks = TASKS.get(name);
			if (PACKAGE_TOOLS.has(name))
				await this.packageTool(name, rest, at, asked, depth, certainFolder);
			else if (/^g?make$/.test(name)) await this.make(rest, at, asked, depth, certainFolder);
			else if (name === 'just') await this.just(rest, at, asked, depth, certainFolder);
			else if (/^(?:turbo|nx|lerna)$/.test(name)) await this.everywhere(rest, at, asked, depth);
			else if (name === 'go' && rest[0] === 'run') await this.goProgram(rest.slice(1), at, asked);
			else if (/^(?:rails|artisan|manage\.py|rake|flask|mix|console)$/.test(name))
				await this.frameworkTask(task, at, asked, depth);
			else if (CHOOSERS.test(name))
				this.doubt(asked, `${name} chooses what to run from files that were not read.`);
			else if (RUNNERS.test(name)) {
				const flag = rest.findIndex((word) =>
					/^-(?:e|c|p|m|r)$|^--(?:eval|print|require|import)$/.test(word)
				);
				if (rest[flag] === '-m') await this.pythonModule(rest[flag + 1] ?? '', at, asked, depth);
				else if (task && /(?:^|\/)(?:manage\.py|artisan|rails)$/.test(task))
					await this.frameworkTask(rest[rest.indexOf(task) + 1], at, asked, depth);
				else if (task) await this.script(task, at, asked, depth, certainFolder);
			} else if (name === 'docker-compose' || (name === 'docker' && task === 'compose')) {
				// Starting what the project describes is ordinary. A command inside of it is not known.
				const verb = rest.find((word) => word !== 'compose' && !word.startsWith('-')) ?? '';
				if (!/^(?:up|down|ps|logs|build|stop|start|restart|config|pull|images|top)$/.test(verb))
					this.doubt(asked, `What "${verb}" does in the containers was not read.`);
			} else if (tasks) {
				const unknown = rest.find((word) => !word.startsWith('-') && !tasks.test(word));
				// Only the first word names a task here. Gradle and Maven take several.
				const first = /^(?:mvn|gradle)$/.test(name) ? unknown : task && !tasks.test(task) && task;
				if (first) this.doubt(asked, `What the task "${first}" of ${name} does was not read.`);
			} else if (tool.includes('/') || SCRIPT_FILE.test(tool)) {
				if (!asks && depth === 0 && !(await this.isScript(path.posix.join(at, tool)))) continue;
				const before = this.aside;
				this.aside ||= !asks;
				await this.script(tool, at, asked, depth, certainFolder);
				this.aside = before;
			} else if (KNOWN_TOOLS.test(name)) await this.testSetup(name, at, asked, depth);
			else if (
				(asks || launched || depth > 0) &&
				!SPEAKS_FOR_ITSELF.test(name) &&
				!onlyLooks(words) &&
				!KEYWORD.test(tool) &&
				!this.functions.has(tool)
			)
				this.doubt(asked, `What "${name}" does was not read.`);
		}
	}

	/** What a piece of code starts, apart from what only stands in its comments. */
	private async started(
		code: string,
		folder: string | null,
		asked: string,
		depth: number
	): Promise<void> {
		const plain = code.replace(/\/\*[^]*?\*\/|(^|\s)(?:\/\/|#).*$/gm, '$1');
		for (const command of programsIn(plain))
			if (/^\s*(?:\w+=\S*\s+)*[\w.@/\\-]+(?:\s|$)/.test(command))
				await this.follow(command, folder ?? '.', asked, depth + 1, true);
	}

	/** A file that a shell would run, as opposed to a folder or a source file. */
	private async isScript(file: string): Promise<boolean> {
		const content = await this.read(path.posix.normalize(file));
		return content !== null && (SCRIPT_FILE.test(file) || content.startsWith('#!'));
	}

	/** What a test runner loads before the tests: that runs as well, whatever the tests do. */
	private async testSetup(
		tool: string,
		folder: string,
		asked: string,
		depth: number
	): Promise<void> {
		const python = /^(?:pytest|py\.test)$/.test(tool);
		if (!python && !/^(?:vitest|jest|mocha|playwright|cypress|ava)$/.test(tool)) return;
		if (python) {
			for (const file of ['conftest.py', 'tests/conftest.py', 'test/conftest.py'])
				if ((await this.read(path.posix.join(folder, file))) !== null)
					await this.script(file, folder, asked, depth + 1, true);
			return;
		}
		const names = (await this.entries(folder)).map(({ name }) => name);
		for (const name of names) {
			if (
				!/^(?:(?:vitest|vite|jest|playwright|cypress)\.(?:config|workspace)\..+|\.mocharc.*)$/.test(
					name
				)
			)
				continue;
			const config = (await this.read(path.posix.join(folder, name))) ?? '';
			for (const [, value] of config.matchAll(
				/\b(?:setupFiles\w*|globalSetup|globalTeardown|require|supportFile)["']?\s*:\s*(\[[^\]]*\]|["'`][^"'`]+["'`])/g
			))
				for (const [, file] of value.matchAll(/["'`]((?:<rootDir>\/|\.{0,2}\/)?[\w@./-]+)["'`]/g)) {
					const at = file.replace('<rootDir>/', './');
					// A name without a path is a package.
					if (/^\.|\//.test(at) || SCRIPT_FILE.test(at))
						await this.script(at, folder, asked, depth + 1, true);
				}
		}
	}

	/** One script in every package of the workspace: all of them are followed. */
	private async everyPackage(names: string[], asked: string, depth: number): Promise<void> {
		if (!this.root && names.every((name) => SHARED_CHECK.test(name))) return;
		const seen = new Set<string>();
		let found = false;
		for (const folder of await this.projectFolders()) {
			const scripts = (await this.scripts(folder))?.scripts ?? {};
			for (const name of names)
				for (const key of [`pre${name}`, name, `post${name}`]) {
					const value = scripts[key];
					if (typeof value !== 'string') continue;
					if (key === name) found = true;
					// The same words in the same tool say the same. A path in them does not.
					if (seen.has(value) && !/[./]/.test(value)) continue;
					seen.add(value);
					await this.packageScript(key, value, folder, asked, depth);
				}
		}
		if (!found) this.doubt(asked, `No package has a script "${names[0] ?? ''}".`);
	}

	/** `turbo run x`, `nx run-many -t x`, `lerna run x`: a script in the packages, by its name. */
	private async everywhere(
		args: string[],
		folder: string,
		asked: string,
		depth: number
	): Promise<void> {
		const target = args.findIndex((word) => /^(?:-t|--targets?)$/.test(word));
		const plain = (target < 0 ? args : args.slice(target + 1)).filter(
			(word) => !word.startsWith('-') && !/^(?:run|run-many|affected|exec)$/.test(word)
		);
		const wanted = plain.flatMap((word) => word.split(',')).map((word) => word.split(':').at(-1)!);
		if (wanted.length === 0) return this.doubt(asked, 'It does not say which task.');
		const config = await this.read(path.posix.join(folder, 'turbo.json'));
		const names = new Set(wanted);
		if (config)
			for (const name of names) {
				const task = new RegExp(`"${escape(name)}"\\s*:\\s*\\{([^{}]*)`).exec(config)?.[1] ?? '';
				for (const [, needed] of (/"dependsOn"\s*:\s*\[([^\]]*)/.exec(task)?.[1] ?? '').matchAll(
					/"\^?(?:[\w-]+#)?([\w:-]+)"/g
				))
					names.add(needed);
			}
		await this.everyPackage([...names], asked, depth);
	}

	/** A program in Go is all files of its folder. */
	private async goProgram(args: string[], folder: string, asked: string): Promise<void> {
		const wanted = args.find((word) => !word.startsWith('-')) ?? '.';
		if (/\.go$/.test(wanted)) return this.script(wanted, folder, asked, MAX_DEPTH - 1, true);
		const at = path.posix.normalize(path.posix.join(folder, wanted));
		const names = (await this.entries(at)).map(({ name }) => name);
		const files = names.filter((name) => /\.go$/.test(name) && !/_test\.go$/.test(name));
		if (files.length === 0 || files.length > 8)
			return this.doubt(asked, `The program in ${at} could not be read.`);
		for (const name of files)
			await this.script(path.posix.join(at, name), '.', asked, MAX_DEPTH - 1, true);
	}

	private async pythonModule(
		module: string,
		folder: string,
		asked: string,
		depth: number
	): Promise<void> {
		if (!module || KNOWN_TOOLS.test(module)) return;
		const file = module.replace(/\./g, '/');
		for (const name of [
			`${file}.py`,
			`${file}/__main__.py`,
			`src/${file}.py`,
			`src/${file}/__main__.py`,
		])
			if ((await this.read(path.posix.join(folder, name))) !== null)
				return this.script(name, folder, asked, depth, true);
		this.doubt(asked, `The module "${module}" was not found.`);
	}

	/** `bin/rails x`, `manage.py x`: the launcher says nothing, the task does. */
	private async frameworkTask(
		task: string | undefined,
		folder: string,
		asked: string,
		depth: number
	): Promise<void> {
		if (!task || KNOWN_TASKS.test(task)) return;
		const wanted = `/management/commands/${task}.py`;
		const walk = async (at: string, levels: number): Promise<string | null> => {
			if ((await this.read(at + wanted)) !== null) return at + wanted;
			if (levels === 0) return null;
			const entries = await this.entries(at);
			for (const entry of entries)
				if (
					entry.isDirectory() &&
					!SKIPPED_FOLDERS.has(entry.name) &&
					!entry.name.startsWith('.')
				) {
					const found = await walk(path.posix.join(at, entry.name), levels - 1);
					if (found) return found;
				}
			return null;
		};
		const found = await walk(folder, 3);
		if (found) return this.script(found, '.', asked, depth, true);
		this.doubt(asked, `What the task "${task}" does was not found.`);
	}

	/** Whether another folder that the text names could be meant just as well. */
	private async meansAnother(
		asked: string,
		at: string,
		has: (folder: string) => Promise<boolean>
	): Promise<boolean> {
		for (const folder of this.named)
			if (folder !== at && (await has(folder))) {
				this.doubt(
					asked,
					`It could be the one in ${at === '.' ? 'the main folder' : at} or in ${folder}.`
				);
				return true;
			}
		return false;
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
		let all = false;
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
				if (flag !== '--if-present' && flag !== '--stream') all = true;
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
		// The tools look for the nearest manifest upwards, and so does this.
		while (
			at !== '.' &&
			!at.startsWith('..') &&
			(await this.read(path.posix.join(at, 'package.json'))) === null
		)
			at = path.posix.dirname(at);
		const manifest = await this.scripts(at);
		const runs = verb === 'run' || verb === 'run-script' ? more[0] : undefined;
		const script =
			runs ??
			(/^(?:test|t|tst|start|stop|restart)$/.test(verb)
				? verb.replace(/^t(?:st)?$/, 'test')
				: undefined);
		const bare = !script && !OWN_VERBS.has(verb) && tool !== 'npm' ? verb : undefined;
		const name = script ?? bare;
		if (!this.root && name) {
			if (!SHARED_CHECK.test(name) && !KNOWN_TOOLS.test(name)) this.doubt(asked, '');
			return;
		}
		if (all && name) return this.everyPackage([name], asked, depth);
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
			else if (bare) await this.follow([bare, ...more].join(' '), at, asked, depth + 1, true);
			return;
		}
		if (!sure && depth === 0) {
			const check = SHARED_CHECK.test(name);
			if (
				!check &&
				(await this.meansAnother(
					asked,
					at,
					async (folder) => typeof (await this.scripts(folder))?.scripts[name] === 'string'
				))
			)
				return;
			// A check that two named folders have could be either, so both are followed.
			if (check)
				for (const folder of this.named)
					if (folder !== at) {
						const value = (await this.scripts(folder))?.scripts[name];
						if (typeof value === 'string')
							await this.packageScript(name, value, folder, asked, depth);
					}
			const others = [];
			for (const other of await this.projectFolders())
				if (other !== at && typeof (await this.scripts(other))?.scripts[name] === 'string')
					others.push(other);
			// Checks are run from the root all the time. The others are shown too.
			if (check) {
				this.aside = true;
				for (const other of others.slice(0, 6))
					await this.packageScript(
						name,
						String((await this.scripts(other))!.scripts[name]),
						other,
						asked,
						depth
					);
				this.aside = false;
			} else if (others.length > 0)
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
		if (
			!sure &&
			depth === 0 &&
			(await this.meansAnother(
				asked,
				at,
				async (folder) =>
					(await this.firstOf(folder, ['GNUmakefile', 'makefile', 'Makefile'])) !== null
			))
		)
			return;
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

	private async just(
		args: string[],
		folder: string,
		asked: string,
		depth: number,
		sure: boolean
	): Promise<void> {
		const targets = args.filter((word) => !word.startsWith('-') && !word.includes('='));
		if (args.some((word) => /^(?:-f|--justfile|-d|--working-directory)/.test(word)))
			return this.doubt(asked, 'It names a justfile of its own.');
		const names = ['justfile', 'Justfile', '.justfile'];
		if (
			!sure &&
			depth === 0 &&
			(await this.meansAnother(
				asked,
				folder,
				async (other) => (await this.firstOf(other, names)) !== null
			))
		)
			return;
		const name = await this.firstOf(folder, names);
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
		const present = (await this.entries(folder)).map(({ name }) => name);
		return wanted.find((name) => present.includes(name)) ?? null;
	}

	private async script(
		file: string,
		folder: string,
		asked: string,
		depth: number,
		sure = false,
		imported = false
	): Promise<void> {
		if (/[$*~]|^\/|^[A-Za-z]:/.test(file))
			return this.doubt(asked, `Where "${file}" is could not be found for certain.`);
		if (
			!sure &&
			depth === 0 &&
			(await this.meansAnother(
				asked,
				folder,
				async (other) => (await this.read(path.posix.join(other, file))) !== null
			))
		)
			return;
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
		if (content === null) {
			// What this very command built a moment ago holds what was read before it.
			const makes = new RegExp(
				`(?:-o|--out(?:file|put)?)[ =]+(?:\\./)?${escape(from)}(?:\\s|$)`,
				'm'
			);
			const built = [...this.shown.values()].some(
				(entry) =>
					entry.command === asked &&
					(entry.file.endsWith(`target "${from}"`) || makes.test(entry.content))
			);

			const planned = new RegExp(
				`\\b(?:writ|creat|add|new|put)\\w*\\b[^.\\n]{0,80}${escape(file.replace(/^\.\//, ''))}`,
				'i'
			).test(this.text);
			if (built || (planned && depth === 0)) return;
			return this.doubt(asked, `"${from}" is missing, or not a text that can be read.`);
		}
		const here = path.posix.dirname(name);
		const modules = [
			...content.matchAll(
				/(?:\bfrom\s+|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g
			),
		].map(([, module]) => module);
		if (/\.py$/.test(name))
			for (const [, relative, absolute] of content.matchAll(
				/^\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+))/gm
			)) {
				const module = (relative ?? absolute).replace(/^\.+/, '').replace(/\./g, '/');
				for (const at of [here, '.'])
					if (module && (await this.read(path.posix.join(at, `${module}.py`))) !== null) {
						modules.push(`./${path.posix.relative(here, path.posix.join(at, `${module}.py`))}`);
						break;
					}
			}
		for (const [, first, second] of content.matchAll(
			/^\s*(?:function\s+([\w-]+)|([\w-]+)\s*\(\))/gm
		))
			this.functions.add(first ?? second);
		const named = [...content.matchAll(LOCAL_FILE)]
			.map(([, word]) => word)
			.filter((word) => !modules.includes(word));
		const notShown = [...new Set(named)].slice(0, 12);
		if (!this.add(asked, name, content, notShown, imported)) return;
		if (
			CLEARS_DATA.test(content) &&
			ADDRESS_ELSEWHERE.test(content) &&
			!LOCAL_DATABASE.test(content)
		)
			this.doubt(asked, `${name} clears a database, and which one is set somewhere else.`);
		if (LOADS_WHAT_IT_FINDS.test(content) && !imported)
			this.doubt(asked, `${name} loads files that it only finds while it runs.`);
		if (depth >= MAX_DEPTH) return this.doubt(asked, 'It calls scripts too many levels deep.');
		for (const module of new Set(modules))
			await this.script(module, here, asked, depth + 1, true, true);
		if (
			/\.(?:sh|bash|zsh)$|^#!.*\b(?:ba|z)?sh\b/m.test(name) ||
			/^#!.*\b(?:ba|z)?sh\b/.test(content)
		)
			for (const line of content.replace(/\\\n/g, ' ').split('\n'))
				if (!/^\s*#/.test(line)) await this.follow(line, folder, asked, depth + 1, true);
		// A script in another language starts others through a shell of its own.
		const before = this.aside;
		// What an imported file can start is shown, and leaves no doubt of its own.
		this.aside ||= imported;
		await this.started(content, folder, asked, depth);
		this.aside = before;
	}
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Follow every command a text names. `folder` is where the agent works. */
export async function lookUp(
	folder: string | null,
	text: string,
	/** The text is a command that runs right there, so no other folder can be meant. */
	certain = false
): Promise<LookedUp> {
	const found = namedCommands(text);
	const commands = found.slice(0, MAX_COMMANDS);
	const root = folder && (await fs.promises.realpath(folder).catch(() => null));
	const finder = new Finder(root || null);
	finder.text = text;
	const named = await finder.foldersIn(text);
	const all = await finder.projectFolders();
	const projects = named.filter((folder) => all.includes(folder));
	for (const { command, run } of commands) {
		// "`npm test` in `packages/api`": the folder in the same sentence is the one, when it
		// is the only one named anywhere. Every other folder leaves a doubt.
		const sentence = text.split(/(?<=[.!?])\s+|\n+/).find((part) => part.includes(command)) ?? '';
		const [only, another] = projects;
		const meant =
			!!only &&
			!another &&
			new RegExp(
				`\\b(?:in|inside|from|under|within)\\s+(?:the\\s+)?[\`"']?(?:\\./)?(?:\\S*/)?${escape(only.split('/').at(-1)!)}\\b`,
				'i'
			).test(sentence);
		finder.named = meant || certain ? [] : named;
		await finder.follow(command, meant ? only : '.', command, 0, meant || certain, run);
	}
	return {
		shown: [...finder.shown.values()],
		unclear: [
			...[...finder.unclear].map(([command, why]) => ({ command, why })),
			...found
				.slice(MAX_COMMANDS)
				.map(({ command }) => ({ command, why: 'There are too many to follow them all.' })),
		],
	};
}

/**
 * The commands of a finished turn. "Shall I do the second part?" names none itself, so what
 * the agent said right before is looked at then.
 */
export const lookUpTurn = (
	folder: string | null,
	reply: string,
	earlier: readonly string[]
): Promise<LookedUp> =>
	lookUp(folder, commandsIn(reply).length > 0 ? reply : [earlier.at(-1) ?? '', reply].join('\n'));
