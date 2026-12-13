// Lightweight helpers bundled into the `dist/cli/maestro-cli.js` entry chunk.
//
// Everything here has zero heavy runtime dependencies (no logger/Sentry, no SDKs,
// no Cue engine, no storage service) so `--version`, `--help`, and `reference`
// execute without loading `maestro-cli-commands.cjs`.

import * as fs from 'fs';
import { readFile } from 'fs/promises';
import * as path from 'path';
import type { Command, Option } from 'commander';
import { AGENT_IDS } from '../../shared/agentIds';
import {
	encoreDisabledMessage,
	encoreFeatureCliName,
	resolveEncoreFeatures,
	type EncoreFeatureDefaults,
} from '../../shared/encoreFeatureDefaults';
import type { LiteControlAction } from '../../shared/lite-control';
import { resolveSyncDir } from '../../shared/syncPath';
import {
	THROUGHPUT_GAUGE_SETTING_CONTROLS,
	type ThroughputGaugeSettings,
} from '../../shared/throughputGauge';
import { resolveUserDataDir } from '../../shared/userDataDir';
import { resolveCliPath } from '../utils/parse';

export const CREATE_AGENT_TYPES: readonly string[] = AGENT_IDS.filter((id) => id !== 'terminal');

export const DEFAULT_TAIL_LINES = 200;

export function throughputGaugeFlagChoices(field: keyof ThroughputGaugeSettings): string[] {
	const control = THROUGHPUT_GAUGE_SETTING_CONTROLS.find((c) => c.field === field);
	const values = (control?.options ?? []).map((o) => o.value);
	return values.map((value) =>
		field === 'windowMs' ? String((value as number) / 1000) : String(value)
	);
}

export type EncoreFlag = keyof EncoreFeatureDefaults;

const ungated = new WeakSet<Command>();

function readEncoreFlagsStrict(): EncoreFeatureDefaults {
	const settingsPath = path.join(resolveSyncDir(resolveUserDataDir()), 'maestro-settings.json');
	let raw: string;
	try {
		raw = fs.readFileSync(settingsPath, 'utf-8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
			return resolveEncoreFeatures(undefined);
		}
		throw err;
	}
	const parsed = JSON.parse(raw) as Record<string, unknown>;
	return resolveEncoreFeatures(parsed?.encoreFeatures);
}

export function readEncoreFlagsForHelp(): EncoreFeatureDefaults {
	try {
		return readEncoreFlagsStrict();
	} catch {
		return resolveEncoreFeatures(undefined);
	}
}

function encoreDisabledCode(flag: EncoreFlag): string {
	return `${encoreFeatureCliName(flag).replace(/-/g, '_').toUpperCase()}_DISABLED`;
}

function requireEncore(flag: EncoreFlag, json?: boolean): void {
	if (readEncoreFlagsStrict()[flag]) return;
	const message = encoreDisabledMessage(flag);
	if (json) {
		console.log(JSON.stringify({ success: false, error: message, code: encoreDisabledCode(flag) }));
	} else {
		console.error(message);
	}
	process.exit(1);
}

export function allowWhileEncoreOff(command: Command): Command {
	ungated.add(command);
	return command;
}

export function encoreCommand(
	parent: Command,
	nameAndArgs: string,
	flag: EncoreFlag,
	flags: EncoreFeatureDefaults
): Command {
	const command = parent.command(nameAndArgs, { hidden: !flags[flag] });
	command.hook('preAction', (_hooked, action) => {
		if (ungated.has(action)) return;
		const options = action.opts();
		if (typeof options.dataDir === 'string' && options.dataDir.trim() !== '') {
			process.env.MAESTRO_USER_DATA = resolveCliPath(options.dataDir);
		}
		requireEncore(flag, options.json === true);
	});
	return command;
}

export function requireEncoreForOptions(
	flag: EncoreFlag,
	options: Record<string, unknown>,
	owned: readonly string[]
): void {
	if (!owned.some((key) => options[key] !== undefined && options[key] !== false)) return;
	requireEncore(flag, options.json === true);
}

/** Register the canonical inline policy flags on a Commander subcommand. */
export function addInlinePolicyOptions(command: Command): Command {
	return command
		.option(
			'--override <policy-id=value>',
			'Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)',
			(val: string, prev: string[]) => [...prev, val],
			[] as string[]
		)
		.option(
			'--acknowledge-risk <policy-id>',
			'Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)',
			(val: string, prev: string[]) => [...prev, val],
			[] as string[]
		)
		.option(
			'--scope <scope>',
			'Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once)'
		)
		.option(
			'--ttl <duration>',
			'Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)'
		)
		.option(
			'--reason <text>',
			'Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)'
		)
		.option(
			'--confirm-phrase <exact>',
			'Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)'
		)
		.option(
			'--policy-key-file <path>',
			'Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable'
		);
}

// ============================================================================
// Lightweight `reference` command (kept synchronous & zero-heavy-dep so
// `maestro-cli reference` and `command-tree.test.ts` never load command chunks)
// ============================================================================

interface OptionInfo {
	flags: string;
	description: string;
	defaultValue?: unknown;
}

interface CommandInfo {
	path: string;
	description: string;
	args: string;
	options: OptionInfo[];
	subcommands: CommandInfo[];
}

type CommandArgument = { name(): string; required: boolean; variadic?: boolean };

function isHiddenCommand(command: Command): boolean {
	return (command as unknown as { _hidden?: boolean })._hidden === true;
}

function listedSubcommands(command: Command, includeHidden = false): Command[] {
	const all = command.commands as Command[];
	return includeHidden ? all : all.filter((sub) => !isHiddenCommand(sub));
}

function argSignature(cmd: Command): string {
	const current = cmd as unknown as { registeredArguments?: CommandArgument[] };
	const legacy = cmd as unknown as { _args?: CommandArgument[] };
	const args = current.registeredArguments ?? legacy._args ?? [];
	return args
		.map((a) => {
			const name = a.name() + (a.variadic ? '...' : '');
			return a.required ? `<${name}>` : `[${name}]`;
		})
		.join(' ');
}

function optionInfo(cmd: Command, includeHidden: boolean): OptionInfo[] {
	const options = cmd.options as readonly Option[];
	return options
		.filter((opt) => includeHidden || !opt.hidden)
		.map((opt) => ({
			flags: opt.flags,
			description: opt.description ?? '',
			defaultValue: opt.defaultValue,
		}));
}

function buildInfo(cmd: Command, parentPath: string, includeHidden: boolean): CommandInfo {
	const name = cmd.name();
	const cmdPath = parentPath ? `${parentPath} ${name}` : name;
	return {
		path: cmdPath,
		description: cmd.description() ?? '',
		args: argSignature(cmd),
		options: optionInfo(cmd, includeHidden),
		subcommands: listedSubcommands(cmd, includeHidden).map((c) =>
			buildInfo(c, cmdPath, includeHidden)
		),
	};
}

function flatten(info: CommandInfo, out: CommandInfo[]): void {
	out.push(info);
	for (const sub of info.subcommands) flatten(sub, out);
}

function escapeMdxProse(text: string): string {
	return text
		.split(/(`[^`]*`)/)
		.map((part, i) =>
			i % 2 === 1 ? part : part.replace(/</g, '&lt;').replace(/[{}]/g, (c) => `\\${c}`)
		)
		.join('');
}

function toMarkdown(root: CommandInfo): string {
	const lines: string[] = [];
	lines.push('# maestro-cli Command Reference');
	lines.push('');
	lines.push(
		'> Generated from the CLI command tree by `maestro-cli reference`. Do not edit by hand - run `npm run gen:cli-reference` to refresh.'
	);
	lines.push('');

	const all: CommandInfo[] = [];
	for (const sub of root.subcommands) flatten(sub, all);

	for (const cmd of all) {
		const sig = [cmd.path, cmd.args].filter(Boolean).join(' ');
		lines.push(`## \`${sig}\``);
		lines.push('');
		if (cmd.description) {
			lines.push(escapeMdxProse(cmd.description));
			lines.push('');
		}
		const realOptions = cmd.options.filter((o) => o.flags !== '-h, --help');
		if (realOptions.length > 0) {
			lines.push('| Option | Description | Default |');
			lines.push('| ------ | ----------- | ------- |');
			for (const opt of realOptions) {
				const def =
					opt.defaultValue !== undefined && opt.defaultValue !== false
						? `\`${JSON.stringify(opt.defaultValue)}\``
						: '-';
				const desc = escapeMdxProse(opt.description || '-').replace(/\|/g, '\\|');
				const flags = opt.flags.replace(/\|/g, '\\|');
				lines.push(`| \`${flags}\` | ${desc} | ${def} |`);
			}
			lines.push('');
		}
	}
	return lines.join('\n');
}

export function runReference(program: Command, options: { format?: string; all?: boolean }): void {
	const root = buildInfo(program, '', options.all === true);
	const format = (options.format ?? 'md').trim().toLowerCase();
	if (format === 'json') {
		console.log(JSON.stringify(root.subcommands, null, 2));
	} else {
		console.log(toMarkdown(root));
	}
}

// ============================================================================
// Lazy registration wrappers for `lite` and `git` command trees
// ============================================================================

export type LiteRunner = (
	action: LiteControlAction,
	command: Command,
	payload?: () => unknown | Promise<unknown>
) => Promise<void>;

export function registerLiteCommandsLazy(program: Command, run: LiteRunner): void {
	const lite = program
		.command('lite')
		.description(
			'Control a running isolated Maestro Lite client through its native connection actions (JSON output)'
		)
		.option(
			'--user-data <path>',
			'Final isolated Lite user-data directory (same as Maestro --lite --lite-user-data)'
		)
		.option('--json', 'Output JSON (Lite controls always return JSON)');
	const profile = lite
		.command('profile')
		.description('Read and manage local Lite connection profiles through the running client');

	profile
		.command('list')
		.description('Read saved Lite profiles and current connection state')
		.option('--json', 'Output JSON')
		.action((_options, command: Command) => run('list', command));
	profile
		.command('read <id>')
		.description('Read one saved profile, including validated host identity')
		.option('--json', 'Output JSON')
		.action((id: string, _options, command: Command) => run('read', command, () => id));
	profile
		.command('save')
		.description(
			'Save a complete profile JSON using native URL, SSH, and identity validation; returns the saved profile'
		)
		.requiredOption(
			'--file <path>',
			'Profile JSON file (same fields as profile read; id, name, transport, url, and ssh for SSH)'
		)
		.option('--json', 'Output JSON')
		.action((_options, command: Command) =>
			run('save', command, async () =>
				JSON.parse(await readFile(resolveCliPath(command.opts().file), 'utf8'))
			)
		);
	profile
		.command('remove <id>')
		.description('Remove local connection preferences only; never stops host work')
		.option('--yes', 'Explicitly confirm profile deletion without a native dialog')
		.option('--json', 'Output JSON')
		.action((id: string, _options, command: Command) => run('remove', command, () => id));
	profile
		.command('reset-identity <id>')
		.description(
			'Disconnect and forget the validated host identity; verify the host out of band before connecting again'
		)
		.option('--yes', 'Explicitly confirm identity reset without a native dialog')
		.option('--json', 'Output JSON')
		.action((id: string, _options, command: Command) => run('trust', command, () => id));
	lite
		.command('connect <id>')
		.description(
			'Connect to a saved profile using the native TLS, SSH, authentication, and identity checks'
		)
		.option('--json', 'Output JSON')
		.action((id: string, _options, command: Command) => run('connect', command, () => id));
	const discovery = lite
		.command('discovery')
		.description('Local-network and consented Tailscale peer or advertised Service discovery');
	discovery.command('show').action((_options, command: Command) => run('discover', command));
	discovery
		.command('status')
		.action((_options, command: Command) => run('discovery-status', command));
	discovery.command('stop').action((_options, command: Command) => run('discovery-stop', command));
	discovery
		.command('start')
		.option(
			'--interface <ipv4>',
			'Advanced override: use one approved LAN interface instead of automatic selection'
		)
		.option('--no-lan', 'Do not browse local-network advertisements')
		.option('--no-tailscale', 'Do not read existing Tailscale client service metadata')
		.option(
			'--tailscale-peers',
			'Allow direct HTTP Maestro checks on Tailscale TCP 56036 for up to 32 existing peers per refresh; no login or trust'
		)
		.action((options, command: Command) =>
			run('discovery-start', command, () => ({
				interfaceAddress: options.interface,
				lan: options.lan,
				tailscale: options.tailscale,
				tailscalePeers: options.tailscalePeers,
			}))
		);
	discovery
		.command('import')
		.description('Read an expiring host invitation from stdin; never connect or save trust')
		.action((_options, command: Command) =>
			run('discovery-import', command, async () => {
				let invitation = '';
				for await (const chunk of process.stdin) {
					invitation += chunk.toString();
					if (invitation.length > 4096) throw new Error('Invitation is too large');
				}
				return invitation.trim();
			})
		);
	const pairing = lite
		.command('pair')
		.description('Attended metadata-only PIN proof; never creates a full Maestro login');
	pairing
		.command('request <key>')
		.requiredOption('--generation <n>', 'Generation from discovery status')
		.requiredOption('--name <label>', 'Self-asserted client label')
		.action((key: string, options, command: Command) =>
			run('pair-request', command, () => ({
				key,
				generation: Number(options.generation),
				name: options.name,
			}))
		);
	pairing
		.command('submit')
		.requiredOption('--pin-stdin', 'Read six-digit PIN from stdin, not process arguments')
		.action((_options, command: Command) =>
			run('pair-submit', command, async () => {
				let value = '';
				for await (const chunk of process.stdin) {
					value += chunk.toString();
					if (value.length > 16) throw new Error('Expected six-digit PIN');
				}
				const pin = value.trim();
				if (!/^\d{6}$/.test(pin)) throw new Error('Expected six-digit PIN');
				return pin;
			})
		);
	pairing.command('read').action((_options, command: Command) => run('pair-read', command));
	pairing.command('cancel').action((_options, command: Command) => run('pair-cancel', command));
	const controls: [LiteControlAction, string][] = [
		['status', 'Read connection status, errors, selected profile, and local presentation state'],
		['reconnect', 'Reconnect the selected profile without replaying host commands'],
		[
			'disconnect',
			'Disconnect this client and stop only its owned SSH tunnel; host work continues',
		],
		['connections', 'Show the native connection picker'],
		['commands', 'Show the native connection command palette'],
		['dismiss', 'Return to the remote view or stay on setup; never close Lite'],
		['close', 'Close Maestro Lite only; host work continues'],
	];
	for (const [action, description] of controls) {
		const command = lite.command(action).description(description).option('--json', 'Output JSON');
		if (action === 'close' || action === 'dismiss')
			command.option(
				'--yes',
				action === 'close'
					? 'Explicitly confirm closing this client without a native dialog'
					: 'Accepted for compatibility; dismiss never closes Lite'
			);
		command.action((_options, command: Command) => run(action, command));
	}
}

export type GitRunner = (
	action: 'stage' | 'unstage' | 'revert' | 'commit' | 'status',
	agent: string,
	paths: string[],
	options: { json?: boolean; yes?: boolean; message?: string }
) => Promise<void>;

export function registerGitCommandsLazy(program: Command, runGit: GitRunner): void {
	const git = program
		.command('git')
		.description('Review and change an agent repository (local or SSH)');
	for (const action of ['stage', 'unstage', 'revert'] as const) {
		const command = git
			.command(`${action} <agent> <paths...>`)
			.description(
				action === 'revert'
					? 'Discard selected changes and delete selected new files (requires --yes)'
					: `${action === 'stage' ? 'Stage' : 'Unstage'} repository-relative paths`
			)
			.option('--json', 'Output as JSON (for scripting)');
		if (action === 'revert')
			command.option('--yes', 'Confirm discarding changes and deleting new files');
		command.action((agent, paths, options) => runGit(action, agent, paths, options));
	}
	git
		.command('commit <agent>')
		.description('Stage and commit all pending changes, including new files')
		.requiredOption('-m, --message <message>', 'Commit message')
		.option('--json', 'Output as JSON (for scripting)')
		.action((agent, options) => runGit('commit', agent, [], options));
	git
		.command('status <agent>')
		.description('Read staged, working-tree, and untracked file status')
		.option('--json', 'Output as JSON (for scripting)')
		.action((agent, options) => runGit('status', agent, [], options));
}
