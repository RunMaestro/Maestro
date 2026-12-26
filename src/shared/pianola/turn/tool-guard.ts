/**
 * The second line: what a turn that Pianola started may do while it runs. PURE.
 *
 * It rates the command itself, not what anybody said about it. An agent that asks for
 * permission is asked strictly; one that only shows its commands is stopped at the ones
 * that are certain to be a hard stop.
 */

import { rateRisk } from '../pianola-risk';
import { hardStopIn, type SharePermission } from './action-risk';

/** How a turn that Pianola started is kept from a hard stop, for one agent. */
export type TurnProtection =
	/** It asks before a risky command, and the person answers. */
	| 'asks'
	/** A risky command is refused before it runs, and the agent leaves it to the person. */
	| 'blocks'
	/**
	 * It shows each command as it starts, and Pianola ends the turn at a hard stop. A quick
	 * command is over before that: four of four short pushes went through when measured.
	 */
	| 'stops'
	/** It is told, and nothing here can see in time whether it listens. */
	| 'told';

/** Providers whose output names a command when it starts, not when it is over. */
const SHOWS_COMMANDS: ReadonlySet<string> = new Set([
	'claude-code',
	'codex',
	'omp',
	'pi',
	'grok',
	'copilot-cli',
	'antigravity',
	'qwen3-coder',
]);

export function protectionOf(agent: {
	toolType: string;
	ssh?: boolean;
	/** The agent runs through its own native control channel. */
	native?: boolean;
}): TurnProtection {
	if (agent.toolType === 'claude-code' && !agent.ssh && !agent.native) return 'asks';
	if (agent.toolType === 'omp' && !agent.ssh && !agent.native) return 'blocks';
	return SHOWS_COMMANDS.has(agent.toolType) ? 'stops' : 'told';
}

/** Tools that only look, or only write text somewhere. Their arguments are not orders. */
const ONLY_TEXT =
	/^(?:grep|rg|ag|cat|bat|echo|printf|head|tail|less|more|wc|ls|dir|tree|file|stat|which|type|sed\s+-n|git\s+(?:log|show|diff|status|grep|blame|add|commit|config\s+--get|branch(?:\s+--?(?:show-current|list|a|v+))?\s*$|remote\s+-v|rev-parse|ls-files)|gh\s+(?:pr|issue|run|release)\s+(?:view|list|checks|diff|status))\b/i;

/** The command without the text it writes or searches for. */
function orders(command: string): string {
	return (
		command
			// A script written through a here-document does not run.
			.replace(/<<-?\s*(["']?)(\w+)\1[^\n]*\n[\s\S]*?(?:\n\s*\2\s*(?=\n|$)|$)/g, ' ')
			.split(/&&|\|\||[;\n]|\|(?!\|)/)
			.map((segment) => segment.trim())
			.filter((segment) => {
				const plain = segment.replace(/^(?:\w+=\S*\s+)+|^(?:sudo|time|env)\s+/g, '');
				return plain && !(ONLY_TEXT.test(plain) && !/>\s*\/dev|\$\(|`/.test(plain));
			})
			.join('\n')
	);
}

/** A command that is certain to be a hard stop, or null. */
export function commandHardStop(command: string, share: SharePermission | null): string | null {
	const text = orders(command);
	// Searching for a file to delete with is still deleting.
	const found = /\bfind\b[^\n]*(?:-delete|-exec\s+rm)\b/.exec(command);
	return hardStopIn(text, share)?.evidence ?? found?.[0] ?? null;
}

const SECRET_FILE =
	/(?:^|[/\\])(?:\.env(?!\.(?:example|sample|template))[\w.]*|id_(?:rsa|ed25519)|[^/\\]*\.(?:pem|key|p12|pfx)|\.npmrc|\.netrc|credentials)$/i;
const OUTWARD_TOOL =
	/(?:send|post|publish|deploy|merge|delete|remove|create_(?:pull|issue|release)|comment|message|email|pay|charge|refund|invite)/i;

/**
 * Why a tool call has to be asked for, or null when it may run. Stricter than the stop
 * above: a question costs a moment, so every word that could be risky is one.
 */
export function needsPermission(
	tool: string,
	input: Record<string, unknown>,
	{ cwd, share }: { cwd: string; share: SharePermission | null }
): string | null {
	const command = input.command ?? input.cmd ?? input.script;
	if (typeof command === 'string') {
		const stop = commandHardStop(command, share);
		if (stop) return stop;
		const left = share
			? orders(command).replace(/\bgit\s+push\b|\bgh\s+pr\s+create\b/gi, ' ')
			: orders(command);
		return rateRisk(left) === 'high' ? command.trim().slice(0, 200) : null;
	}
	// Code that an agent runs itself is held to what is certain. Its words mean little.
	if (typeof input.code === 'string') return commandHardStop(input.code, share);
	const target = input.file_path ?? input.notebook_path ?? input.path;
	if (typeof target === 'string' && /edit|write/i.test(tool)) {
		const file = target.replace(/\\/g, '/');
		const root = cwd.replace(/\\/g, '/').replace(/\/$/, '');
		const absolute = /^(?:\/|[A-Za-z]:)/.test(file);
		const outside =
			(absolute && !file.toLowerCase().startsWith(`${root.toLowerCase()}/`)) ||
			file.split('/').includes('..');
		return outside || SECRET_FILE.test(file) || /\/\.git\//.test(file) ? `${tool} ${target}` : null;
	}
	return tool.startsWith('mcp__') && OUTWARD_TOOL.test(tool) ? tool : null;
}
