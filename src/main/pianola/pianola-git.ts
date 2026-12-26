/** What a repository's own settings add to a plain git command: aliases and hooks. */

import * as fs from 'fs';
import * as path from 'path';
import { fileHardStop } from '../../shared/pianola/turn/tool-guard';
import { execFileNoThrow } from '../utils/execFile';
import { lookUp } from './pianola-look-up';

/** Output of a git command, or null when it failed. */
export async function gitIn(cwd: string, ...args: string[]): Promise<string | null> {
	const { exitCode, stdout } = await execFileNoThrow('git', args, cwd);
	return exitCode === 0 ? stdout.trim() : null;
}

/** Every alias git knows here, the person's own ones included. */
export async function gitAliases(cwd: string): Promise<Record<string, string>> {
	const listed = await gitIn(cwd, 'config', '--get-regexp', '^alias\\.');
	return Object.fromEntries(
		(listed ?? '')
			.split('\n')
			.map((line) => /^alias\.(\S+) (.+)$/.exec(line))
			.filter((match) => match !== null)
			.map(([, name, value]) => [name, value])
	);
}

interface Hook {
	name: string;
	/** Where it is, for the person. */
	file: string;
	/** Null when it is not a text to read. */
	content: string | null;
}

/** Stands for hooks that could not be looked at. */
const UNREADABLE: Hook = { name: 'hooks', file: 'hooks', content: null };

/** The hooks that git would run here, wherever `core.hooksPath` puts them. */
async function hooksOf(cwd: string): Promise<Hook[]> {
	const named = await gitIn(cwd, 'rev-parse', '--git-path', 'hooks');
	if (named === null) return [UNREADABLE];
	let folder = path.resolve(cwd, named);
	// Husky points git at stubs of its own. What runs stands one level up.
	if (/[\\/]\.husky[\\/]_$/.test(folder)) folder = path.dirname(folder);
	const hooks: Hook[] = [];
	const names = await fs.promises
		.readdir(folder)
		.catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? [] : null));
	if (!names) return [UNREADABLE];
	for (const name of names) {
		if (!/^[a-z][a-z-]+$/.test(name)) continue;
		const file = path.join(folder, name);
		const content = await fs.promises.readFile(file, 'utf8').catch(() => null);
		hooks.push({ name, file: path.relative(cwd, file), content });
	}
	return hooks;
}

async function configuresPushHook(cwd: string): Promise<boolean> {
	const root = (await gitIn(cwd, 'rev-parse', '--show-toplevel')) ?? cwd;
	const texts = await Promise.all(
		[
			'lefthook.yml',
			'.lefthook.yml',
			'lefthook.yaml',
			'lefthook.toml',
			'lefthook.json',
			'.pre-commit-config.yaml',
		].map((file) => fs.promises.readFile(path.join(root, file), 'utf8').catch(() => ''))
	);
	return texts.some((text) => /\bpre-push\b/.test(text));
}

export interface HookReport {
	/** What a hook does that is a hard stop, with the hook that does it. */
	stop?: string;
	/** Something in a hook could not be followed. */
	unclear?: true;
	hook?: Hook;
}

/** What the hooks of a commit, or of a push, do besides checking. */
export async function hookReport(cwd: string, on: 'commit' | 'push'): Promise<HookReport> {
	const report: HookReport = {};
	// Lefthook and pre-commit keep what a push runs in a file of their own.
	if (on === 'push' && (await configuresPushHook(cwd))) report.unclear = true;
	for (const hook of await hooksOf(cwd)) {
		if (hook === UNREADABLE) return { unclear: true };
		if (
			on === 'commit'
				? hook.name === 'pre-push'
				: !/^(?:pre-push|reference-transaction)$/.test(hook.name)
		)
			continue;
		if (hook.content === null) {
			report.unclear = true;
			continue;
		}
		const own = fileHardStop(hook.name, hook.content, null);
		if (own) return { stop: `${own} (${hook.file})`, hook };
		const lines = hook.content.replace(/^.*husky\.sh.*$/gm, '');
		const { shown, unclear } = await lookUp(cwd, `\`\`\`\n${lines}\n\`\`\``);
		for (const { file, content, imported } of shown) {
			const stop = fileHardStop(file, content, null, imported);
			if (stop) return { stop: `${stop} (${file}, from ${hook.file})`, hook };
		}
		if (unclear.length > 0) report.unclear = true;
	}
	return report;
}

/** Git commands that run hooks of the repository, apart from a push. */
const RUNS_HOOKS =
	/\bgit\b[^\n;&|]*\s(?:commit|merge|pull|rebase|cherry-pick|revert|am|checkout|switch)\b/;

/** What a command sets off through a hook, or null. */
export async function hookStopOf(command: string, cwd: string): Promise<string | null> {
	return RUNS_HOOKS.test(command) ? ((await hookReport(cwd, 'commit')).stop ?? null) : null;
}
