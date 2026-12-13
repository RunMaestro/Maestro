// Declarative Commander registration helpers and composable option mixins for
// `src/cli/index.ts`. Every helper preserves exact option flags, defaults,
// argument order, and help descriptions.

import type { Command } from 'commander';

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

/** Attach `--json` with a standard (or custom) description. */
export function withJson(cmd: Command, description: string = DEFAULT_JSON_DESC): Command {
	return cmd.option('--json', description);
}

/** Attach `--data-dir <path>` with a standard (or custom) description. */
export function withDataDir(cmd: Command, description: string = DEFAULT_DATA_DIR_DESC): Command {
	return cmd.option('--data-dir <path>', description);
}

/**
 * Attach `--background` and `--focus`. When `focusDesc` is omitted, both flags
 * share `backgroundDesc` (the pattern for already-quiet verbs).
 */
export function withFocusFlags(
	cmd: Command,
	backgroundDesc: string,
	focusDesc: string = backgroundDesc
): Command {
	return cmd.option('--background', backgroundDesc).option('--focus', focusDesc);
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

/** Attach the SQLite row-key flags (`--rowid`, `--key`, `--key-number`). */
export function withSqliteRowKeyOptions(cmd: Command): Command {
	return cmd
		.option('--rowid <id>', "The row, by rowid (`sqlite rows --json` lists each row's rowid)")
		.option(
			'--key <column=value>',
			'The row, by primary key: one per key column, the value as TEXT (repeatable; for a table with no reachable rowid)',
			collect,
			[]
		)
		.option(
			'--key-number <column=value>',
			'A primary-key value given as a number (repeatable)',
			collect,
			[]
		);
}

/** Attach SQLite pagination flags (`--offset`, `--limit`). */
export function withSqlitePageOptions(
	cmd: Command,
	options?: { offsetDesc?: string; limitDesc?: string; defaultLimit?: string }
): Command {
	return cmd
		.option('--offset <n>', options?.offsetDesc ?? 'Rows to skip', '0')
		.option(
			'--limit <n>',
			options?.limitDesc ?? 'Rows to show (at most 1000)',
			options?.defaultLimit ?? '50'
		);
}

export type CommandOptionSpec =
	| [flags: string, description?: string]
	| [flags: string, description: string, defaultValue: string | boolean | string[]]
	| {
			flags: string;
			description?: string;
			required?: boolean;
			repeatable?: boolean;
			defaultValue?: string | boolean | string[];
			parser?: (value: string, previous: unknown) => unknown;
	  };

function applyOptionSpec(cmd: Command, spec: CommandOptionSpec): void {
	if (Array.isArray(spec)) {
		if (spec.length === 3) {
			cmd.option(spec[0], spec[1], spec[2]);
		} else {
			cmd.option(spec[0], spec[1]);
		}
		return;
	}
	if (spec.required) {
		if (spec.repeatable) {
			cmd.requiredOption(spec.flags, spec.description ?? '', collect, []);
		} else if (spec.parser) {
			cmd.requiredOption(
				spec.flags,
				spec.description ?? '',
				spec.parser as never,
				spec.defaultValue as never
			);
		} else if (spec.defaultValue !== undefined) {
			cmd.requiredOption(spec.flags, spec.description ?? '', spec.defaultValue);
		} else {
			cmd.requiredOption(spec.flags, spec.description ?? '');
		}
		return;
	}
	if (spec.repeatable) {
		cmd.option(spec.flags, spec.description ?? '', collect, []);
	} else if (spec.parser) {
		if (spec.defaultValue !== undefined) {
			cmd.option(
				spec.flags,
				spec.description ?? '',
				spec.parser as never,
				spec.defaultValue as never
			);
		} else {
			cmd.option(spec.flags, spec.description ?? '', spec.parser as never);
		}
	} else if (spec.defaultValue !== undefined) {
		cmd.option(spec.flags, spec.description, spec.defaultValue);
	} else {
		cmd.option(spec.flags, spec.description);
	}
}

export interface SubcommandSpec {
	name: string;
	description?: string;
	commandOptions?: { isDefault?: boolean; hidden?: boolean };
	options?: readonly CommandOptionSpec[];
	configure?: (cmd: Command) => void;
	/**
	 * Override the group's trailing `--json` option:
	 * - `false` skips the group's default `--json`
	 * - `string` supplies a custom `--json` description
	 * - `true` adds the default `--json` description
	 */
	json?: boolean | string;
	/**
	 * Override the group's `--data-dir` option:
	 * - `false` skips the group's default `--data-dir`
	 * - `string` supplies a custom `--data-dir` description
	 * - `true` adds the default `--data-dir` description
	 */
	dataDir?: boolean | string;
	wrap?: (cmd: Command) => Command;
	action: (...args: any[]) => void | Promise<void>;
}

export interface SubcommandGroupDefaults {
	/** Run before each subcommand's own `options`. */
	beforeOptions?: (cmd: Command) => void;
	/** Run after each subcommand's own `options` and `configure`, before `dataDir`/`json`. */
	afterOptions?: (cmd: Command) => void;
	/** Default `--json` flag for every subcommand unless overridden by `spec.json`. */
	json?: boolean | string;
	/** Default `--data-dir` flag for every subcommand unless overridden by `spec.dataDir`. */
	dataDir?: boolean | string;
	/** Order when both `json` and `dataDir` are applied automatically (default: `'data-dir-first'`). */
	trailingOrder?: 'data-dir-first' | 'json-first';
	/** Wrapper applied to every subcommand unless `spec.wrap` overrides it. */
	wrap?: (cmd: Command) => Command;
}

/**
 * Register a declarative list of subcommands on `parent`, sharing common
 * option mixins, wrappers, and trailing flags while keeping exact option order.
 */
export function registerSubcommands(
	parent: Command,
	specs: readonly SubcommandSpec[],
	defaults: SubcommandGroupDefaults = {}
): void {
	for (const spec of specs) {
		const cmd = spec.commandOptions
			? parent.command(spec.name, spec.commandOptions)
			: parent.command(spec.name);
		if (spec.description) cmd.description(spec.description);
		defaults.beforeOptions?.(cmd);
		for (const opt of spec.options ?? []) {
			applyOptionSpec(cmd, opt);
		}
		spec.configure?.(cmd);
		defaults.afterOptions?.(cmd);

		const jsonSetting = spec.json !== undefined ? spec.json : defaults.json;
		const dataDirSetting = spec.dataDir !== undefined ? spec.dataDir : defaults.dataDir;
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

		const wrapper = spec.wrap ?? defaults.wrap;
		const target = wrapper ? wrapper(cmd) : cmd;
		target.action(spec.action);
	}
}

export interface ReviewCommandSpec {
	name: string;
	description: string;
	/** Description of `-a, --agent <id>` for `list`/`add`/`edit`/`remove`/`clear`. */
	agentDesc: string;
	/** Whether each subcommand takes a leading `<file>` argument (`file-review` vs `diff-review`). */
	fileScoped: boolean;
	descriptions: {
		list: string;
		add: string;
		clear: string;
		send: string;
	};
	handlers: {
		list: (...args: any[]) => void | Promise<void>;
		add: (...args: any[]) => void | Promise<void>;
		edit: (...args: any[]) => void | Promise<void>;
		remove: (...args: any[]) => void | Promise<void>;
		clear: (...args: any[]) => void | Promise<void>;
		send: (...args: any[]) => void | Promise<void>;
	};
}

/**
 * Register a `diff-review` or `file-review` command tree. Both expose the same
 * six verbs (`list`, `add`, `edit`, `remove`, `clear`, `send`), with identical
 * focus/JSON flags and `--compose` semantics.
 */
export function registerReviewCommands(parent: Command, spec: ReviewCommandSpec): Command {
	const group = parent.command(spec.name).description(spec.description);
	const p = spec.fileScoped ? ' <file>' : '';

	registerSubcommands(group, [
		{
			name: `list${p}`,
			description: spec.descriptions.list,
			configure: (cmd) => {
				withAgentOption(cmd, spec.agentDesc, { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: listing comments changes nothing on screen');
			},
			json: 'Output as JSON',
			action: spec.handlers.list,
		},
		{
			name: spec.fileScoped ? 'add <file> <lines> <comment>' : 'add <path> <lines> <comment>',
			description: spec.descriptions.add,
			configure: (cmd) => {
				withAgentOption(cmd, spec.agentDesc, { required: true });
				if (!spec.fileScoped) {
					cmd.option(
						'--side <side>',
						'Which version the line numbers are in: new (default) or old',
						'new'
					);
				}
				withFocusFlags(cmd, 'Accepted and ignored: adding a comment raises no notice');
			},
			json: 'Output the new comment as JSON',
			action: spec.handlers.add,
		},
		{
			name: `edit${p} <comment-id> <comment>`,
			description:
				'Reword a pending comment, keeping its id and lines (accepts a unique id prefix)',
			configure: (cmd) => {
				withAgentOption(cmd, spec.agentDesc, { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: editing a comment raises no notice');
			},
			json: 'Output the updated comment as JSON',
			action: spec.handlers.edit,
		},
		{
			name: `remove${p} <comment-id>`,
			description: 'Drop one pending comment (accepts a unique id prefix)',
			configure: (cmd) => {
				withAgentOption(cmd, spec.agentDesc, { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: removing a comment raises no notice');
			},
			json: 'Output the removed comment as JSON',
			action: spec.handlers.remove,
		},
		{
			name: `clear${p}`,
			description: spec.descriptions.clear,
			configure: (cmd) => {
				withAgentOption(cmd, spec.agentDesc, { required: true });
				withFocusFlags(cmd, 'Accepted and ignored: discarding raises no notice');
			},
			json: 'Output as JSON',
			action: spec.handlers.clear,
		},
		{
			name: `send${p}`,
			description: spec.descriptions.send,
			configure: (cmd) => {
				withAgentOption(cmd, 'Agent to send the review to', { required: true });
				cmd.option('--compose', "Put the review in the agent's message box instead of sending it");
				withFocusFlags(
					cmd,
					'Deliver without switching the view (the default)',
					'Take the user to the agent, as the Send Review button does'
				);
			},
			json: 'Output what was sent, what was left behind, and the prompt as JSON',
			action: spec.handlers.send,
		},
	]);

	return group;
}
