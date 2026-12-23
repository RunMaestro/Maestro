// Declarative Commander registration helpers and composable option mixins for
// `src/cli/index.ts`. Every helper preserves exact option flags, defaults,
// argument order, and help descriptions.

import { Option, type Command } from 'commander';

/** Commander option parser that collects repeatable string flags into an array. */
export function collect(value: string, previous: string[]): string[] {
	return [...previous, value];
}

export const DEFAULT_JSON_DESC = 'Output as JSON (for scripting)';
export const DEFAULT_DATA_DIR_DESC =
	'Maestro data directory to use (overrides MAESTRO_USER_DATA; must already exist)';
export const DEFAULT_RANGE_DESC =
	'Time range: day, week, month, quarter, year, all (default: week)';
export const DEFAULT_AGENT_DESC = 'Target agent by ID (defaults to active)';
export const SQLITE_ENABLE_EDITING_DESC =
	'Unlock editing for this one call (the tab\'s "Enable editing"); nothing is written without it';

export type OptionParser = (value: string, previous: any) => any;

export type OptionValue =
	| string
	| undefined
	| Option
	| readonly [description: string, defaultValue: string | boolean | string[]]
	| readonly [description: string, parser: OptionParser, defaultValue?: unknown];

/**
 * Declarative map of CLI option flags to descriptions/specs (insertion order preserved).
 * Key prefixes:
 * - `!`  -> `requiredOption`
 * - `+`  -> repeatable (`collect`, default `[]`)
 * - `!+` -> required + repeatable
 * If the value is a Commander `Option` instance, `cmd.addOption(value)` is used directly.
 */
export type OptionMap = Readonly<Record<string, OptionValue>>;

/** Attach `--json` with a standard (or custom) description. */
export function withJson(cmd: Command, description: string = DEFAULT_JSON_DESC): Command {
	return cmd.option('--json', description);
}

/** Attach `--data-dir <path>` with a standard (or custom) description. */
export function withDataDir(cmd: Command, description: string = DEFAULT_DATA_DIR_DESC): Command {
	return cmd.option('--data-dir <path>', description);
}

/** Attach `-r, --range <range>` for Usage Dashboard range-scoped verbs. */
export function withRangeOption(cmd: Command, description: string = DEFAULT_RANGE_DESC): Command {
	return cmd.option('-r, --range <range>', description);
}

/** Attach `-a, --agent <id>` (optional or required, with customizable flags/description). */
export function withAgentOption(
	cmd: Command,
	description: string = DEFAULT_AGENT_DESC,
	options?: { required?: boolean; flags?: string }
): Command {
	const flags = options?.flags ?? '-a, --agent <id>';
	return options?.required
		? cmd.requiredOption(flags, description)
		: cmd.option(flags, description);
}

/** Declarative `--background` + `--focus` option map pair. */
export const focusOpts = (
	backgroundDesc: string,
	focusDesc: string = backgroundDesc
): OptionMap => ({
	'--background': backgroundDesc,
	'--focus': focusDesc,
});

/** Declarative `-r, --range <range>` option map entry. */
export const rangeOpt = (description: string = DEFAULT_RANGE_DESC): OptionMap => ({
	'-r, --range <range>': description,
});

/** Declarative `-a, --agent <id>` option map entry. */
export const agentOpt = (
	description: string = DEFAULT_AGENT_DESC,
	options?: { required?: boolean; flags?: string }
): OptionMap => {
	const flags = options?.flags ?? '-a, --agent <id>';
	return { [options?.required ? `!${flags}` : flags]: description };
};

/** Declarative SQLite row-key options (`--rowid`, `--key`, `--key-number`). */
export const SQLITE_ROW_KEY_OPTS: OptionMap = {
	'--rowid <id>': "The row, by rowid (`sqlite rows --json` lists each row's rowid)",
	'+--key <column=value>':
		'The row, by primary key: one per key column, the value as TEXT (repeatable; for a table with no reachable rowid)',
	'+--key-number <column=value>': 'A primary-key value given as a number (repeatable)',
};

/** Declarative SQLite pagination options (`--offset`, `--limit`). */
export const sqlitePageOpts = (options?: {
	offsetDesc?: string;
	limitDesc?: string;
	defaultLimit?: string;
}): OptionMap => ({
	'--offset <n>': [options?.offsetDesc ?? 'Rows to skip', '0'],
	'--limit <n>': [
		options?.limitDesc ?? 'Rows to show (at most 1000)',
		options?.defaultLimit ?? '50',
	],
});

/** Apply every entry of an `OptionMap` to `cmd` in insertion order. */
export function applyOptions(cmd: Command, options: OptionMap): Command {
	for (const [rawKey, value] of Object.entries(options)) {
		if (value instanceof Option) {
			cmd.addOption(value);
			continue;
		}
		let key = rawKey;
		let required = false;
		let repeatable = false;
		if (key.startsWith('!')) {
			required = true;
			key = key.slice(1);
		}
		if (key.startsWith('+')) {
			repeatable = true;
			key = key.slice(1);
		}
		const add = required ? cmd.requiredOption.bind(cmd) : cmd.option.bind(cmd);
		if (repeatable) {
			add(key, typeof value === 'string' ? value : '', collect, []);
		} else if (Array.isArray(value)) {
			if (typeof value[1] === 'function') {
				if (value.length >= 3 && value[2] !== undefined) {
					add(key, value[0], value[1] as never, value[2] as never);
				} else {
					add(key, value[0], value[1] as never);
				}
			} else {
				add(key, value[0], value[1] as string | boolean | string[]);
			}
		} else {
			add(key, value as string | undefined);
		}
	}
	return cmd;
}

export type CommandAction = (...args: any[]) => void | Promise<void>;

export interface SubcommandExtras {
	commandOptions?: { isDefault?: boolean; hidden?: boolean };
	configure?: (cmd: Command) => void;
	/** Override group `--json` (`false` skips, `string` custom desc, `true` default desc). */
	json?: boolean | string;
	/** Override group `--data-dir` (`false` skips, `string` custom desc, `true` default desc). */
	dataDir?: boolean | string;
	wrap?: (cmd: Command) => Command;
}

export type SubcommandEntry =
	| readonly [description: string | undefined, action: CommandAction]
	| readonly [description: string | undefined, options: OptionMap, action: CommandAction]
	| readonly [
			description: string | undefined,
			options: OptionMap | undefined,
			action: CommandAction,
			extras: SubcommandExtras,
	  ];

export type SubcommandMap = Readonly<Record<string, SubcommandEntry>>;

export interface SubcommandGroupDefaults {
	/** Run before each subcommand's own `options`. */
	beforeOptions?: (cmd: Command) => void;
	/** Run after each subcommand's own `options` and `configure`, before `dataDir`/`json`. */
	afterOptions?: (cmd: Command) => void;
	/** Default `--json` flag for every subcommand unless overridden by `extras.json`. */
	json?: boolean | string;
	/** Default `--data-dir` flag for every subcommand unless overridden by `extras.dataDir`. */
	dataDir?: boolean | string;
	/** Order when both `json` and `dataDir` are applied automatically (default: `'data-dir-first'`). */
	trailingOrder?: 'data-dir-first' | 'json-first';
	/** Wrapper applied to every subcommand unless `extras.wrap` overrides it. */
	wrap?: (cmd: Command) => Command;
}

/**
 * Register a declarative map of subcommands on `parent`, sharing common
 * option mixins, wrappers, and trailing flags while keeping exact option order.
 */
export function registerSubcommands(
	parent: Command,
	entries: SubcommandMap,
	defaults: SubcommandGroupDefaults = {}
): Command {
	for (const [name, entry] of Object.entries(entries)) {
		const description = entry[0];
		const hasOptions = entry.length >= 3;
		const options = hasOptions ? (entry[1] as OptionMap | undefined) : undefined;
		const action = (hasOptions ? entry[2] : entry[1]) as CommandAction;
		const extras: SubcommandExtras = entry.length === 4 ? entry[3] : {};

		const cmd = extras.commandOptions
			? parent.command(name, extras.commandOptions)
			: parent.command(name);
		if (description) cmd.description(description);
		defaults.beforeOptions?.(cmd);
		if (options) applyOptions(cmd, options);
		extras.configure?.(cmd);
		defaults.afterOptions?.(cmd);

		const jsonSetting = extras.json !== undefined ? extras.json : defaults.json;
		const dataDirSetting = extras.dataDir !== undefined ? extras.dataDir : defaults.dataDir;
		const addJson = () => {
			if (jsonSetting) withJson(cmd, typeof jsonSetting === 'string' ? jsonSetting : undefined);
		};
		const addDataDir = () => {
			if (dataDirSetting) {
				withDataDir(cmd, typeof dataDirSetting === 'string' ? dataDirSetting : undefined);
			}
		};
		if (defaults.trailingOrder === 'json-first') {
			addJson();
			addDataDir();
		} else {
			addDataDir();
			addJson();
		}

		const wrapper = extras.wrap ?? defaults.wrap;
		(wrapper ? wrapper(cmd) : cmd).action(action);
	}
	return parent;
}

/** Create a subcommand group on `parent`, register `entries`, and return the group `Command`. */
export function registerGroup(
	parent: Command,
	name: string,
	description: string,
	entries: SubcommandMap,
	defaults: SubcommandGroupDefaults = {}
): Command {
	return registerSubcommands(parent.command(name).description(description), entries, defaults);
}

export interface ReviewCommandSpec {
	name: string;
	description: string;
	agentDesc: string;
	fileScoped: boolean;
	descriptions: { list: string; add: string; clear: string; send: string };
	handlers: {
		list: CommandAction;
		add: CommandAction;
		edit: CommandAction;
		remove: CommandAction;
		clear: CommandAction;
		send: CommandAction;
	};
}

/** Register a `diff-review` or `file-review` command tree (identical 6-verb surface). */
export function registerReviewCommands(parent: Command, spec: ReviewCommandSpec): Command {
	const p = spec.fileScoped ? ' <file>' : '';
	const agent = agentOpt(spec.agentDesc, { required: true });
	return registerGroup(parent, spec.name, spec.description, {
		[`list${p}`]: [
			spec.descriptions.list,
			{
				...agent,
				...focusOpts('Accepted and ignored: listing comments changes nothing on screen'),
			},
			spec.handlers.list,
			{ json: 'Output as JSON' },
		],
		[spec.fileScoped ? 'add <file> <lines> <comment>' : 'add <path> <lines> <comment>']: [
			spec.descriptions.add,
			{
				...agent,
				...(spec.fileScoped
					? {}
					: {
							'--side <side>': [
								'Which version the line numbers are in: new (default) or old',
								'new',
							],
						}),
				...focusOpts('Accepted and ignored: adding a comment raises no notice'),
			},
			spec.handlers.add,
			{ json: 'Output the new comment as JSON' },
		],
		[`edit${p} <comment-id> <comment>`]: [
			'Reword a pending comment, keeping its id and lines (accepts a unique id prefix)',
			{ ...agent, ...focusOpts('Accepted and ignored: editing a comment raises no notice') },
			spec.handlers.edit,
			{ json: 'Output the updated comment as JSON' },
		],
		[`remove${p} <comment-id>`]: [
			'Drop one pending comment (accepts a unique id prefix)',
			{ ...agent, ...focusOpts('Accepted and ignored: removing a comment raises no notice') },
			spec.handlers.remove,
			{ json: 'Output the removed comment as JSON' },
		],
		[`clear${p}`]: [
			spec.descriptions.clear,
			{ ...agent, ...focusOpts('Accepted and ignored: discarding raises no notice') },
			spec.handlers.clear,
			{ json: 'Output as JSON' },
		],
		[`send${p}`]: [
			spec.descriptions.send,
			{
				...agentOpt('Agent to send the review to', { required: true }),
				'--compose': "Put the review in the agent's message box instead of sending it",
				...(spec.fileScoped
					? {
							'--tab <tab-id>':
								'AI tab that takes the review, by id or unique prefix (default: a new tab)',
						}
					: {}),
				...focusOpts(
					'Deliver without switching the view (the default)',
					'Take the user to the agent, as the Send Review button does'
				),
			},
			spec.handlers.send,
			{ json: 'Output what was sent, what was left behind, and the prompt as JSON' },
		],
	});
}
