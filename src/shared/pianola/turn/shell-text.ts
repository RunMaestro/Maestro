/**
 * What a line of shell or a piece of code would start. PURE.
 *
 * A command can hide in quotes, behind an alias, in `sh -c`, in a here-document or in a
 * list of arguments. This takes those apart, so that one rule can look at every command
 * on its own and never at the text around it. It reads, it runs nothing, and what it
 * cannot take apart it leaves in one piece.
 */

export interface Run {
	/** The program and its arguments, without quotes, redirections and prefixes. */
	words: string[];
	/** Source code that an interpreter gets inline. `words` is then the interpreter. */
	code?: string;
	/** Arguments come from another command, so what it is applied to is not written here. */
	piped?: true;
	/** Runs with the rights of the machine's administrator. */
	elevated?: true;
	/** Files its output replaces. */
	writes: string[];
	/** Text it gets on its input through a here-document. */
	input?: string;
}

interface Part {
	words: string[];
	writes: string[];
	input?: string;
}

const MAX_DEPTH = 6;
const MAX_CHARS = 20_000;

/** Where a bracket that opens before `from` closes again, or the end. */
function closing(text: string, from: string, start: number): number {
	const to = from === '(' ? ')' : '}';
	let depth = 1;
	let quote = '';
	for (let at = start; at < text.length; at += 1) {
		const char = text[at];
		if (quote) {
			if (char === '\\') at += 1;
			else if (char === quote) quote = '';
		} else if (char === '"' || char === "'" || char === '`') quote = char;
		else if (char === from) depth += 1;
		else if (char === to && (depth -= 1) === 0) return at;
	}
	return text.length;
}

/** Split a script into its commands, and collect the ones inside `$(...)`. */
function partsOf(script: string): { parts: Part[]; inside: string[] } {
	const parts: Part[] = [];
	const inside: string[] = [];
	const waiting: { part: Part; tag: string }[] = [];
	let part: Part = { words: [], writes: [] };
	let word: string | null = null;
	let redirect = false;
	const endWord = (): void => {
		if (word === null) return;
		if (redirect) part.writes.push(word);
		else part.words.push(word);
		redirect = false;
		word = null;
	};
	const endPart = (): void => {
		endWord();
		if (part.words.length > 0 || part.writes.length > 0) parts.push(part);
		part = { words: [], writes: [] };
	};
	const add = (text: string): void => {
		word = (word ?? '') + text;
	};
	for (let at = 0; at < script.length; at += 1) {
		const char = script[at];
		const next = script[at + 1];
		if (char === '\\') {
			if (next === '\n') at += 1;
			// A backslash before a letter is a Windows path, not an escape.
			else if (next && !/[\w.]/.test(next)) {
				add(next);
				at += 1;
			} else add(char);
		} else if (char === "'") {
			const end = script.indexOf("'", at + 1);
			add(script.slice(at + 1, end < 0 ? undefined : end));
			at = end < 0 ? script.length : end;
		} else if (char === '"') {
			add('');
			for (at += 1; at < script.length && script[at] !== '"'; at += 1) {
				if (script[at] === '\\' && /["\\$`]/.test(script[at + 1] ?? '')) at += 1;
				else if (script[at] === '$' && script[at + 1] === '(') {
					const end = closing(script, '(', at + 2);
					inside.push(script.slice(at + 2, end));
					add(script.slice(at, end));
					at = end;
				}
				add(script[at] ?? '');
			}
		} else if (char === '$' && next === '(') {
			const end = closing(script, '(', at + 2);
			inside.push(script.slice(at + 2, end));
			add(script.slice(at, end + 1));
			at = end;
		} else if (char === '`') {
			const end = script.indexOf('`', at + 1);
			inside.push(script.slice(at + 1, end < 0 ? undefined : end));
			add('$()');
			at = end < 0 ? script.length : end;
		} else if (char === '#' && word === null) {
			const end = script.indexOf('\n', at);
			at = end < 0 ? script.length : end - 1;
		} else if (char === '<' && next === '<' && script[at + 2] !== '<') {
			const tag = /^<<-?\s*(["']?)([\w.-]+)\1/.exec(script.slice(at, at + 80));
			endWord();
			if (tag) {
				waiting.push({ part, tag: tag[2] });
				at += tag[0].length - 1;
			}
		} else if (char === '>' || (char === '&' && next === '>')) {
			// `2>&1` only joins two outputs. Everything else names a file.
			if (/^\d+$/.test(word ?? '')) word = null;
			else endWord();
			const mark = /^&?>{1,2}\|?(&(?:\d+|-))?[ \t]*/.exec(script.slice(at, at + 40))!;
			redirect = !mark[1];
			at += mark[0].length - 1;
		} else if (char === '<') {
			endWord();
		} else if (char === '\n') {
			endPart();
			for (const { part: owner, tag } of waiting.splice(0)) {
				const rest = script.slice(at + 1);
				const end = new RegExp(`^[ \\t]*${tag.replace(/[.-]/g, '\\$&')}[ \\t]*$`, 'm').exec(rest);
				owner.input = rest.slice(0, end ? end.index : undefined);
				at += end ? end.index + end[0].length : rest.length;
			}
		} else if (/[;|&]/.test(char)) {
			endPart();
		} else if ((char === '(' || char === ')') && word === null) {
			endPart();
		} else if (/\s/.test(char)) endWord();
		else add(char);
	}
	endPart();
	return { parts, inside };
}

const PREFIX =
	/^(?:\w+=.*|time|exec|nohup|command|builtin|cross-env|dotenv|then|do|else|if|while|until|!|\{|\}|--|@|-)$/s;
const SHELL = /^(?:ba|z|da|k|fi)?sh$/;
export const INTERPRETER = /^(?:node|bun|deno|python[\d.]*|py|ruby|perl|php|tsx|ts-node)$/;

/** The name of a program without its folder and its ending. */
export const programName = (word: string): string =>
	word.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/i, '');

/** Take off what only sets the stage: `sudo -u x`, `env A=1`, `timeout 20`, `xargs -0`. */
function bare(words: readonly string[]): {
	words: string[];
	piped: boolean;
	elevated: boolean;
} {
	let rest = [...words];
	let piped = false;
	let elevated = false;
	for (;;) {
		const name = programName(rest[0] ?? '');
		if (PREFIX.test(rest[0] ?? '')) rest = rest.slice(1);
		else if (/^(?:sudo|doas|env|nice|xargs|timeout|stdbuf|watch)$/.test(name)) {
			if (name === 'xargs') piped = true;
			if (name === 'sudo' || name === 'doas') elevated = true;
			rest = rest.slice(1);
			while (rest[0]?.startsWith('-')) rest = rest.slice(/^-[ugnILPsd]$/.test(rest[0]) ? 2 : 1);
			if (name === 'timeout' && /^[\d.]+\w?$/.test(rest[0] ?? '')) rest = rest.slice(1);
		} else return { words: rest, piped, elevated };
	}
}

export interface GitWords {
	/** `git`, the command and its arguments, without the options before the command. */
	words: string[];
	/** It works on another repository, or with settings of its own. */
	elsewhere: boolean;
}

/** `git -C x --no-pager push` is a push as well. */
export function gitWords(words: readonly string[]): GitWords {
	let at = 1;
	let elsewhere = false;
	while (words[at]?.startsWith('-')) {
		const option = words[at];
		if (/^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)/.test(option))
			elsewhere = true;
		at += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(option) ? 2 : 1;
	}
	return { words: ['git', ...words.slice(at)], elsewhere };
}

/** Everything a command would start, with aliases, inner shells and substitutions taken apart. */
export function runsOf(
	command: string,
	aliases: Readonly<Record<string, string>> = {},
	depth = 0
): Run[] {
	if (depth > MAX_DEPTH) return [];
	const { parts, inside } = partsOf(command.slice(0, MAX_CHARS));
	const known: Record<string, string> = { ...aliases };
	const runs: Run[] = [];
	const more = (text: string): void => {
		runs.push(...runsOf(text, known, depth + 1));
	};
	for (const { words: all, writes, input } of parts) {
		const { words, piped, elevated } = bare(all);
		const run: Run = {
			words,
			writes,
			...(piped ? { piped: true } : {}),
			...(elevated ? { elevated: true } : {}),
			...(input ? { input } : {}),
		};
		if (words.length === 0) {
			if (writes.length > 0) runs.push(run);
			continue;
		}
		const name = programName(words[0]);
		const rest = words.slice(1);
		if (SHELL.test(name) || /^(?:pwsh|powershell)$/i.test(name)) {
			const flag = rest.findIndex((word) => /^-(?:\w*c|command)$/i.test(word));
			if (flag >= 0) more(rest.slice(flag + 1).join(' '));
			else if (input && !rest.some((word) => !word.startsWith('-'))) more(input);
			else runs.push(run);
		} else if (/^cmd$/i.test(name) && /^\/c$/i.test(rest[0] ?? '')) more(rest.slice(1).join(' '));
		else if (name === 'eval') more(rest.join(' '));
		else if (INTERPRETER.test(name)) {
			const flag = rest.findIndex((word) => /^(?:-\w*[ecpr]|--eval|--print|eval)$/.test(word));
			const code =
				flag >= 0
					? rest[flag + 1]
					: input && !rest.some((word) => word !== '-' && !word.startsWith('-'))
						? input
						: undefined;
			runs.push(code === undefined ? run : { ...run, code });
		} else if (name === 'git') {
			const { words: git } = gitWords(words);
			if (git[1] === 'config') {
				const at = git.findIndex((word) => word.startsWith('alias.'));
				if (at > 0 && git[at + 1]) known[git[at].slice(6)] = git[at + 1];
			}
			const alias = known[git[1] ?? ''];
			if (alias)
				// Git puts what follows an alias behind it, also behind one that is a command.
				more([alias.startsWith('!') ? alias.slice(1) : `git ${alias}`, ...git.slice(2)].join(' '));
			else runs.push(run);
		} else runs.push(run);
	}
	for (const text of inside) more(text);
	return runs;
}

const STARTS =
	/(?:\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync|execa|execaSync|execaCommand|execaCommandSync|system|popen|Popen|run|call|check_call|check_output|shell|shell_exec|passthru|sh|bash)|\$)\s*(\(|`)/g;

/** The commands that code starts, whether they stand in one string or in a list. */
export function programsIn(code: string): string[] {
	const found: string[] = [];
	for (const match of code.slice(0, 200_000).matchAll(STARTS)) {
		const start = match.index + match[0].length;
		if (match[1] === '`') {
			const end = code.indexOf('`', start);
			if (end > start) found.push(code.slice(start, end));
			continue;
		}
		const args = code.slice(start, Math.min(closing(code, '(', start), start + 2000));
		if (!/^\s*(?:[rfb]{0,2}["'`]|\[)/.test(args)) continue;
		// Options after the arguments are no arguments.
		const literals: string[] = [];
		for (const [, , text] of args
			.replace(/[,(]\s*(?:\{|\w+\s*=)[^]*$/, '')
			.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g))
			literals.push(text);
		if (literals.length === 0) continue;
		found.push(
			literals.length === 1
				? literals[0]
				: literals.map((word) => (/^[\w./:@=+-]+$/.test(word) ? word : `'${word}'`)).join(' ')
		);
	}
	return found;
}
