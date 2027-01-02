/**
 * The flag grammar of `maestro-cli s1`'s asking verbs, with no handler code.
 *
 * `src/cli/index.ts` must stay off the command runtime's import graph (see
 * `src/__tests__/cli/plain-node-imports.test.ts`), so it registers these verbs
 * with lazy handlers. Only `import type` reaches the handler modules here.
 */

import type { Command } from 'commander';

import { ExitCode, exitWith } from '../exit-status';
import type * as SystemOneAsk from './system-one-ask';
import type * as SystemOneGuide from './system-one-guide';
import type * as SystemOneSpend from './system-one-spend';

/** What each verb runs. */
export interface SystemOneVerbHandlers {
	yes: typeof SystemOneAsk.systemOneYes;
	pick: typeof SystemOneAsk.systemOnePick;
	rate: typeof SystemOneAsk.systemOneRate;
	ask: typeof SystemOneAsk.systemOneAsk;
	rank: typeof SystemOneAsk.systemOneRank;
	batch: typeof SystemOneAsk.systemOneBatch;
	usage: typeof SystemOneSpend.systemOneUsage;
	cost: typeof SystemOneSpend.systemOneCost;
	guide: typeof SystemOneGuide.systemOneGuide;
	examples: typeof SystemOneGuide.systemOneExamples;
}

/** Longest candidate text printed on a row, unless `--width` says otherwise. */
export const RANK_ROW_WIDTH = 110;

type AskOptions = Parameters<SystemOneVerbHandlers['ask']>[0];
type BatchOptions = Parameters<SystemOneVerbHandlers['batch']>[0];

/** The command line as it was typed: the question flags are read from it in order. */
function commandLine(command: Command): readonly string[] {
	let root = command;
	while (root.parent) root = root.parent;
	return (root as Command & { rawArgs?: string[] }).rawArgs ?? process.argv;
}

/** Collect a repeatable flag into a list. */
function collect(value: string, previous: string[]): string[] {
	return [...previous, value];
}

/** The state flags, as every verb that judges one state takes them. */
function withStateFlags(command: Command): Command {
	return command
		.option('-s, --state <text>', 'The text to judge; @path reads a file; - reads standard input')
		.option('--state-file <path>', 'A file to judge (.json is parsed, anything else is text)')
		.option('--state-json <json>', 'The state as inline JSON')
		.option(
			'--field <key=value>',
			'Build an object state, one field per flag; the value may be @path or JSON; with --state the text becomes the field "text"',
			collect,
			[]
		);
}

/** The question flags of `ask` and `batch`. */
function withQuestionFlags(command: Command): Command {
	return command
		.option(
			'--noul <args...>',
			'A yes or no question: ID INSTRUCTIONS [true=...] [false=...] (repeatable)'
		)
		.option(
			'--choice <args...>',
			'Pick one option: ID INSTRUCTIONS OPTION[=description] OPTION[=description] ... (repeatable)'
		)
		.option(
			'--score <args...>',
			'Rate on a rubric: ID INSTRUCTIONS LEVEL LEVEL ... low to high, 2 to 10 levels (repeatable)'
		)
		.option('--questions-file <path>', 'A JSON file of id to question')
		.option('--questions-json <json>', 'Inline JSON of id to question');
}

/**
 * What every asking verb takes. A command line the option parser refuses (a
 * missing question, an unknown flag) exits as a usage error, never with the 1
 * the parser uses by default: `yes` keeps 1 for "no".
 */
function withCommonFlags(command: Command): Command {
	return command
		.exitOverride((error) =>
			exitWith(error.exitCode === 0 ? ExitCode.Success : ExitCode.InvalidUsage)
		)
		.option('--no-cache', 'Ask the engine even when the answer cache holds this request')
		.option(
			'--timeout <seconds>',
			'How long to wait for the desktop app (default: what the request can take)'
		)
		.option('--json', 'Output as JSON (for scripting)');
}

const IN_APP = '(requires the desktop app)';

/**
 * Add the verbs an agent asks System One with to `maestro-cli s1`, and the
 * guide that teaches them (`guide`, `examples`), wired to `handlers`. The flag
 * grammar lives here, apart from the handlers, so the CLI entry registers every
 * verb without loading them: it passes lazy handlers, and
 * `registerSystemOneAgentCommands()` in `system-one-ask.ts` passes the real ones.
 */
export function registerSystemOneVerbs(systemOne: Command, handlers: SystemOneVerbHandlers): void {
	withCommonFlags(
		withStateFlags(
			systemOne
				.command('yes <question>')
				.description(
					`Ask one yes or no question about a state: prints P(yes) and yes, no or uncertain; exits 0 for yes and 1 for no, so it works in a shell if ${IN_APP}`
				)
				.option('--true <text>', 'What a yes means, when the boundary is subtle')
				.option('--false <text>', 'What a no means')
				.option('--threshold <p>', 'P(yes) at or above this is yes (default 0.5)')
				.option(
					'--band <low_high...>',
					'LOW HIGH: under LOW is no, HIGH and over is yes, between them is uncertain'
				)
		)
	).action(handlers.yes);

	withCommonFlags(
		withStateFlags(
			systemOne
				.command('pick <question> <options...>')
				.description(
					`Pick one option, each as NAME or NAME=description: prints the option, the probability of each, and confidence; exits 1 under --min-confidence ${IN_APP}`
				)
				.option('--min-confidence <p>', 'Exit 1 when confidence is under this (default 0)')
		)
	).action(handlers.pick);

	withCommonFlags(
		withStateFlags(
			systemOne
				.command('rate <question> <levels...>')
				.description(
					`Rate a state on a rubric of 2 to 10 levels, low to high, each describing a situation: prints the position and confidence; exits 1 under --min-confidence ${IN_APP}`
				)
				.option('--min-confidence <p>', 'Exit 1 when confidence is under this (default 0)')
		)
	).action(handlers.rate);

	withCommonFlags(
		withQuestionFlags(
			withStateFlags(
				systemOne
					.command('ask')
					.description(
						`Ask several questions about one state in one request, in any mix of --noul, --choice and --score; or pass a whole request as JSON ${IN_APP}`
					)
					.option(
						'-f, --request <file>',
						'A whole request as JSON, { "state": ..., "questions": { ... } }; - reads standard input'
					)
			)
		)
	).action((options: AskOptions, command: Command) => handlers.ask(options, commandLine(command)));

	withCommonFlags(
		systemOne
			.command('rank [candidates...]')
			.description(
				`Rank or filter many candidates against a query, one question per candidate; the last line says whether every candidate was judged, and an unjudged one is unknown ${IN_APP}`
			)
			.requiredOption('--query <query>', 'What is looked for: text, JSON, or @path')
			.option(
				'--candidates-file <path>',
				'One candidate per line (keyed by line number), or a .json list or .jsonl rows'
			)
			.option(
				'--id-key <field>',
				'The field of a JSON candidate that names it in the results (default id; else its place in the list)'
			)
			.option(
				'--instructions <text>',
				'The question, naming the item `candidate` and the query `query` (default: is it relevant)'
			)
			.option('--true <text>', 'What a yes means (not with --levels)')
			.option('--false <text>', 'What a no means (not with --levels)')
			.option('--levels <levels...>', 'Grade on a rubric, low to high, instead of yes or no')
			.option('--context <context>', 'Shared background for every judgment: text, JSON, or @path')
			.option('--top <n>', 'Keep the best N')
			.option('--min <p>', 'Keep results at or above this, 0 to 1')
			.option(
				'--width <n>',
				`Cut a candidate shown on a row at this length (default ${RANK_ROW_WIDTH})`
			)
			.option('--echo', 'With --json, include each candidate in its result')
	).action(handlers.rank);

	withCommonFlags(
		withQuestionFlags(
			systemOne
				.command('batch')
				.description(
					`Ask the same questions of every row of a file, one request per row: prints JSONL, one answer row per input row and a last row that says whether the run finished ${IN_APP}`
				)
				.requiredOption(
					'-i, --input <file>',
					'JSONL (a row is the state) or text lines; - reads standard input'
				)
				.option('--state-key <field>', 'The field of each JSON row that is the state')
				.option('--id-key <field>', 'The field of each JSON row echoed back as id (default id)')
				.option('--text-lines', 'Read every line as text, even one that is JSON')
				.option('--echo', 'Include the state in each output row')
				.option('-o, --out <file>', 'Write the JSONL here and print only the summary')
		)
	).action((options: BatchOptions, command: Command) =>
		handlers.batch(options, commandLine(command))
	);

	systemOne
		.command('usage')
		.description(
			`What agents' own System One requests came to, per agent: requests, cached requests, tokens, cost and latency, with today's spend against the budget ${IN_APP}`
		)
		.option('--agent <id>', 'Only this agent (an id or the start of one)')
		.option('--since <time>', 'Start: 30m, 2h, 1d, 1w, ISO-8601, or epoch (default: 30 days)')
		.option('--json', 'Output as JSON (for scripting)')
		.action(handlers.usage);

	withStateFlags(
		systemOne
			.command('cost [state]')
			.description(
				`Estimate a request or a job before it is run: its tokens against the request limit, its requests and its price. Nothing is sent to an engine ${IN_APP}`
			)
			.option('--questions <n>', 'Questions asked of each state (default 1)')
			.option(
				'--question-chars <n>',
				'Average characters of one question with its criteria (default 120)'
			)
			.option('--items <n>', 'Candidates of a rank, or rows of a batch')
			.option(
				'--per-item',
				'Each item is its own request with the whole state (a batch), not packed (a rank)'
			)
	)
		.option('--json', 'Output as JSON (for scripting)')
		.action(handlers.cost);

	systemOne
		.command('guide [topic]')
		.description(
			'The System One playbook for agents: when to reach for it, how to ask, how to read the answer. Read it once per session before the first request; name a topic for depth (works with Maestro closed)'
		)
		.option('--list', 'List the topics')
		.option('--json', 'Output as JSON (for scripting)')
		.action(handlers.guide);

	systemOne
		.command('examples [name]')
		.description(
			'System One recipes ready to paste: gutcheck, triage, rank, verify, screen, dedupe. With no name, list them; all prints every one (works with Maestro closed)'
		)
		.option('--json', 'Output as JSON (for scripting)')
		.action(handlers.examples);
}
