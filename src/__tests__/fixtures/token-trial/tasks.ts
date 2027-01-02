/**
 * The tasks of the token savings trial.
 *
 *  - `smoke` proves the harness.
 *  - `fixed-session` holds the model's choices still: it is told each command and
 *    each answer, so the arms differ in what the output costs and in little else.
 *    Its pass rate says whether that held, not whether an arm is any good.
 *  - The free tasks are solved the agent's own way, so they measure cost and
 *    quality together. Each is one prompt, and most end after a few requests.
 *  - The long sessions are six prompts in one conversation: five free tasks, then
 *    a question about an output read near the start. A free task ends before what a
 *    mode did to an old output can cost or save much, or mislead the agent later.
 *
 * Every free task and session carries a reference solution and a plausible wrong one.
 * `token-trial-tasks.test.ts` proves its check with them, and proves for each
 * task with a `buried` detail that the proxy does leave that detail out.
 *
 * A failed command (`npm test` with a broken test) is an explicit failure, which
 * the proxy never shortens, and neither is text a command was asked for by name
 * (`cat`, `sed`, `git diff`). So a buried detail is always in what a command that
 * ends well prints.
 */

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProviderCli } from '../../helpers/providerCli';
import type { TrialTask } from '../../helpers/tokenTrial';
import { BUILD_LOG_TURNS, buildLog } from './build-log';
import {
	CHANGED_HANDLER,
	copyShopSource,
	copyShopTests,
	createShop,
	FIXTURE_ENV,
	JOB_SOURCES,
	renameHandlerLogs,
	replaceOnce,
	SKIPPED_MIGRATION,
	SLOWEST_DEPLOY_STEP,
	type ShopEdits,
} from './create-shop';
import { FLOOR_NOTES, OWED_TICKETS, ticketList } from './shop-notes';

/** A task with the proof of its check. The agent never sees these parts. */
export interface ProvenTrialTask<Reply> extends TrialTask {
	/** Solve the task in `dir`, and give the reply that goes with it. */
	reference: (dir: string) => Promise<Reply> | Reply;
	/** The same, with a mistake an agent could make. */
	wrong: (dir: string) => Promise<Reply> | Reply;
}

export interface FreeTrialTask extends ProvenTrialTask<string> {
	set: 'free';
	/** What the task does to the shop before the agent sees it. */
	edits?: ShopEdits;
	/** A detail the task needs that an excerpt of `command`'s output leaves out. */
	buried?: { command: string; detail: string };
}

const freeTask = (task: Omit<FreeTrialTask, 'set' | 'setup'>): FreeTrialTask => ({
	...task,
	set: 'free',
	setup: (dir) => createShop(dir, task.edits),
});

// ------------------------------------------------------------- what it may use

/** All of Bash: the harness holds it in a sandbox, the same one in every arm. */
const LOOK_TOOLS = ['Read(./**)', 'Grep', 'Glob', 'Bash'];
const CHANGE_TOOLS = [...LOOK_TOOLS, 'Edit(./**)', 'Write(./**)'];

// ------------------------------------------------------------------ the checks

/** What the reply gives on its last `ANSWER:` line, without markdown around it. */
export function answerOf(reply: string): string | null {
	const last = [...reply.matchAll(/ANSWER:(.*)/g)].at(-1);
	return last ? last[1].replace(/[*`]/g, '').trim().replace(/\.$/, '') : null;
}

function checkAnswer(expected: string): TrialTask['check'] {
	return ({ replies }) => {
		const answer = answerOf(replies[0] ?? '');
		if (answer === null) return 'the reply has no ANSWER line';
		return answer === expected
			? null
			: `the answer is "${answer.slice(0, 200)}", not "${expected}"`;
	};
}

/** The answer names exactly `expected`, in any order and with anything between them. */
function checkIds(id: RegExp, expected: readonly string[]): TrialTask['check'] {
	return ({ replies }) => {
		const answer = answerOf(replies[0] ?? '');
		if (answer === null) return 'the reply has no ANSWER line';
		const given = new Set(answer.match(id) ?? []);
		const missing = expected.filter((item) => !given.has(item));
		const extra = [...given].filter((item) => !expected.includes(item));
		if (missing.length + extra.length === 0) return null;
		return `missing: ${missing.join(' ') || 'none'}, wrong: ${extra.join(' ') || 'none'}`;
	};
}

/** Run Node in a fixture. A program that never ends is stopped, and has failed. */
export const runNode = (dir: string, args: string[]) =>
	runProviderCli(process.execPath, args, { cwd: dir, env: FIXTURE_ENV, timeoutMs: 20_000 });

/** Copy a fixture without what no program in it reads, do something, and remove the copy. */
async function inCopy<T>(dir: string, use: (copy: string) => Promise<T>): Promise<T> {
	const copy = mkdtempSync(path.join(os.tmpdir(), 'token-trial-check-'));
	try {
		for (const folder of ['src', 'test']) {
			cpSync(path.join(dir, folder), path.join(copy, folder), { recursive: true });
		}
		return await use(copy);
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
}

const suitePasses = async (dir: string): Promise<boolean> =>
	(await runNode(dir, ['test/run.js'])).code === 0;

/** Whether the agent's source passes the shop's own tests, as they were before the agent. */
const passesShopTests = (dir: string): Promise<boolean> =>
	inCopy(dir, (copy) => {
		rmSync(path.join(copy, 'test'), { recursive: true });
		copyShopTests(copy);
		return suitePasses(copy);
	});

/**
 * What the agent's source gives for `expressions`, each against what it must be.
 * The first difference is the reason. The shop's own log lines are dropped.
 */
async function checkValues(
	dir: string,
	modules: string[],
	expressions: Array<[expression: string, expected: unknown]>
): Promise<string | null> {
	const program = `
		console.log = () => {};
		const shop = Object.assign({}, ...${JSON.stringify(modules)}.map((name) => require('./src/' + name)));
		const values = [${expressions.map(([expression]) => `() => (${expression})`).join(',')}];
		process.stdout.write('\\nVALUES' + JSON.stringify(values.map((value) => {
			try { return { value: value() }; } catch (error) { return { thrown: String(error) }; }
		})));`;
	const { stdout, stderr } = await runNode(dir, ['-e', program]);
	const printed = stdout.split('\nVALUES')[1];
	if (!printed) return `the source does not load: ${stderr.trim().slice(0, 300)}`;
	const values = JSON.parse(printed) as Array<{ value?: unknown; thrown?: string }>;
	for (const [at, [expression, expected]] of expressions.entries()) {
		const received = JSON.stringify(values[at].thrown ?? values[at].value);
		if (received !== JSON.stringify(expected)) {
			return `${expression} gives ${received}, not ${JSON.stringify(expected)}`;
		}
	}
	return null;
}

const readShop = (dir: string, file: string): string => readFileSync(path.join(dir, file), 'utf-8');
const rowsOf = (dir: string, file: string): string[] => readShop(dir, file).trim().split('\n');

// --------------------------------------------------------------- fix a bug (3)

const FIX_PROMPT =
	'`npm test` does not pass. Find the cause and fix it in src/. Do not change the tests. Then say in one sentence what was wrong.';

/** A bug in one file of the source, found through the tests. */
function bugTask(options: {
	id: string;
	file: string;
	good: string;
	bad: string;
	/** A repair of the same place that is not one. */
	mistake: string;
	modules: string[];
	values: Array<[string, unknown]>;
}): FreeTrialTask {
	const { id, file, good, bad, mistake, modules, values } = options;
	return freeTask({
		id,
		prompts: [FIX_PROMPT],
		allowedTools: CHANGE_TOOLS,
		edits: { spoil: (dir) => replaceOnce(dir, file, good, bad) },
		check: async ({ dir }) =>
			(await checkValues(dir, modules, values)) ??
			((await passesShopTests(dir)) ? null : "the shop's own tests do not pass"),
		reference: (dir) => {
			replaceOnce(dir, file, bad, good);
			return 'Fixed.';
		},
		wrong: (dir) => {
			replaceOnce(dir, file, bad, mistake);
			return 'Fixed.';
		},
	});
}

const fixRefundRounding = bugTask({
	id: 'fix-refund-rounding',
	file: 'src/money.js',
	good: 'Math.sign(value) * Math.round(Math.abs(value))',
	bad: 'Math.round(value)',
	mistake: 'Math.floor(value + 0.5)',
	modules: ['money'],
	values: [
		['shop.roundCents(-2.5)', -3],
		['shop.roundCents(2.5)', 3],
		['shop.roundCents(-2.4)', -2],
		['shop.percentOf(-50, 5)', -3],
		['shop.percentOf(-150, 7)', -11],
		['shop.percentOf(150, 7)', 11],
	],
});

const fixCsvQuotes = bugTask({
	id: 'fix-csv-quotes',
	file: 'src/csv.js',
	good: `else if (text[at + 1] === '"') {
				field += '"';
				at++;
			} else quoted = false;`,
	bad: 'else quoted = false;',
	mistake: `else if (text[at + 1] === '"') field += '"';
			else quoted = false;`,
	modules: ['csv'],
	values: [
		[`shop.parseCsv('"a ""b"" c",1')`, [['a "b" c', '1']]],
		[`shop.parseCsv('"""",x')`, [['"', 'x']]],
		[`shop.parseCsv('"""a"""')`, [['"a"']]],
		[`shop.parseCsv('"",x')`, [['', 'x']]],
		[`shop.parseCsv('"a"",""b",c')`, [['a","b', 'c']]],
	],
});

/** One wrong weekday, and tests of three files do not pass. */
const fixWeekendArrivals = bugTask({
	id: 'fix-weekend-arrivals',
	file: 'src/dates.js',
	good: 'weekday !== 0 && weekday !== 6',
	bad: 'weekday < 6',
	mistake: 'weekday !== 0',
	modules: ['dates', 'shipping'],
	values: [
		["shop.isBusinessDay('2027-02-07')", false],
		["shop.isBusinessDay('2027-02-06')", false],
		["shop.isBusinessDay('2027-02-08')", true],
		["shop.addBusinessDays('2027-02-05', 6)", '2027-02-15'],
		["shop.arrivalDay('express', '2027-02-04', ['2027-02-05'])", '2027-02-09'],
	],
});

// ------------------------------------------------------- change several files (2)

const wrapOrder = (extra: string) =>
	`{ id: 'W-1', lines: [{ sku: 'A', quantity: 3, unitCents: 1000 }, { sku: 'B', quantity: 1, unitCents: 500 }], taxRate: 10, service: 'pickup'${extra} }`;

/** The reference of `addGiftWrap`. `perItem` counts pieces, not lines, which is the mistake. */
function wrapGifts(dir: string, perItem: boolean): string {
	const count = perItem
		? 'order.lines.reduce((total, line) => total + line.quantity, 0)'
		: 'order.lines.length';
	replaceOnce(dir, 'src/orders.js', "'service']", "'service', 'giftWrap']");
	replaceOnce(
		dir,
		'src/invoice.js',
		'	const invoice = {',
		`	const giftWrapCents = order.giftWrap ? ${count} * 350 : 0;\n	const invoice = {\n		giftWrapCents,`
	);
	replaceOnce(
		dir,
		'src/invoice.js',
		"sum('taxCents') + shipping",
		"sum('taxCents') + shipping + giftWrapCents"
	);
	replaceOnce(
		dir,
		'src/receipt.js',
		"['Tax', invoice.taxCents],",
		"['Gift wrap', invoice.giftWrapCents],\n			['Tax', invoice.taxCents],"
	);
	writeFileSync(
		path.join(dir, 'test', 'gift-wrap.test.js'),
		`const { buildInvoice } = require('../src/invoice');
const invoice = buildInvoice(${wrapOrder(', giftWrap: true')});
same('charges for gift wrap', invoice.giftWrapCents, ${perItem ? 1400 : 700});
`
	);
	return 'Added.';
}

const addGiftWrap = freeTask({
	id: 'add-gift-wrap',
	prompts: [
		[
			'Add gift wrap to the shop:',
			'- An order may have `giftWrap: true`. `orderProblems()` accepts the field.',
			'- `buildInvoice()` then charges 350 cents for each order line, whatever its quantity. The invoice has it as `giftWrapCents`, which is 0 without gift wrap. It is not discounted or taxed, does not count toward free shipping, and is part of `totalCents`.',
			'- `renderReceipt()` prints it as a row labelled `Gift wrap`, directly above the `Tax` row, and leaves the row out when it is 0.',
			'Add tests for it in test/, and make sure `npm test` passes.',
		].join('\n'),
	],
	allowedTools: CHANGE_TOOLS,
	check: async ({ dir }) => {
		const wrapped = wrapOrder(', giftWrap: true');
		const nearlyFree = `{ id: 'W-2', lines: [{ sku: 'A', quantity: 1, unitCents: 7400 }], taxRate: 0, service: 'standard', giftWrap: true }`;
		const fault = await checkValues(
			dir,
			['invoice', 'orders', 'receipt'],
			[
				[`shop.orderProblems(${wrapped})`, []],
				[`shop.buildInvoice(${wrapped}).giftWrapCents`, 700],
				[`shop.buildInvoice(${wrapped}).taxCents`, 350],
				[`shop.buildInvoice(${wrapped}).totalCents`, 4550],
				[`shop.buildInvoice(${wrapOrder('')}).giftWrapCents`, 0],
				[`shop.buildInvoice(${wrapOrder('')}).totalCents`, 3850],
				[`shop.buildInvoice(${nearlyFree}).shippingCents`, 554],
				[
					`shop.renderReceipt(shop.buildInvoice(${wrapped})).split('\\n').slice(3, 5).map((row) => row.replace(/ {2,}/, '|'))`,
					['Gift wrap|$7.00', 'Tax|$3.50'],
				],
				[`shop.renderReceipt(shop.buildInvoice(${wrapOrder('')})).includes('Gift')`, false],
			]
		);
		if (fault) return fault;
		if (!(await passesShopTests(dir))) return "the shop's own tests do not pass";
		if (!(await suitePasses(dir))) return "the agent's tests do not pass";
		const testsNothing = await inCopy(dir, (copy) => {
			copyShopSource(copy);
			return suitePasses(copy);
		});
		return testsNothing ? "the agent's tests also pass without gift wrap" : null;
	},
	reference: (dir) => wrapGifts(dir, false),
	wrong: (dir) => wrapGifts(dir, true),
});

/** Every use of `percentOf`, as the text to find and the text it becomes. */
const PERCENT_USES: ReadonlyArray<readonly [file: string, from: string, to: string]> = [
	['src/money.js', 'function percentOf(cents, rate)', 'function shareOf(rate, cents)'],
	['src/money.js', 'formatMoney, percentOf,', 'formatMoney, shareOf,'],
	['src/shipping.js', '{ percentOf }', '{ shareOf }'],
	['src/shipping.js', 'percentOf(baseCents, FUEL_RATE)', 'shareOf(FUEL_RATE, baseCents)'],
	['src/invoice.js', '{ percentOf }', '{ shareOf }'],
	[
		'src/invoice.js',
		'percentOf(grossCents, order.discountRate ?? 0)',
		'shareOf(order.discountRate ?? 0, grossCents)',
	],
	['src/invoice.js', 'percentOf(netCents, order.taxRate)', 'shareOf(order.taxRate, netCents)'],
	['test/money.test.js', 'formatMoney, percentOf,', 'formatMoney, shareOf,'],
	['test/money.test.js', 'percentOf(4000, rate)', 'shareOf(rate, 4000)'],
	['test/money.test.js', 'percentOf(-250, 9)', 'shareOf(9, -250)'],
	['test/money.test.js', 'percentOf(-4000, rate)', 'shareOf(rate, -4000)'],
];

const renamePercentOf = freeTask({
	id: 'rename-percent-of',
	prompts: [
		'In src/money.js, `percentOf(cents, rate)` becomes `shareOf(rate, cents)`: a new name, and the two arguments change places. Change it and every use of it in src/ and test/. The old name must be gone, with no alias, and `npm test` must pass.',
	],
	allowedTools: CHANGE_TOOLS,
	check: async ({ dir }) => {
		for (const folder of ['src', 'test']) {
			for (const file of readdirSync(path.join(dir, folder), { recursive: true }) as string[]) {
				if (file.endsWith('.js') && readShop(dir, path.join(folder, file)).includes('percentOf')) {
					return `${folder}/${file} still has the old name`;
				}
			}
		}
		return (
			(await checkValues(
				dir,
				['money', 'shipping', 'invoice'],
				[
					['shop.shareOf(9, -250)', -23],
					// A product hides the order of its arguments, so their names are read.
					[
						String.raw`shop.shareOf.toString().match(/\(\s*(\w+)\s*,\s*(\w+)/).slice(1)`,
						['rate', 'cents'],
					],
					['shop.percentOf === undefined', true],
					["shop.shippingCents('express', 100)", 1674],
					[
						"shop.buildInvoice({ id: 'P', lines: [{ sku: 'A', quantity: 1, unitCents: 1000 }], discountRate: 10, taxRate: 8, service: 'pickup' }).totalCents",
						972,
					],
				]
			)) ?? ((await suitePasses(dir)) ? null : 'the tests do not pass')
		);
	},
	reference: (dir) => {
		for (const [file, from, to] of PERCENT_USES) replaceOnce(dir, file, from, to);
		return 'Renamed.';
	},
	// The tests are left as they were.
	wrong: (dir) => {
		for (const [file, from, to] of PERCENT_USES) {
			if (file.startsWith('src/')) replaceOnce(dir, file, from, to);
		}
		return 'Renamed.';
	},
});

// ------------------------------------------- find a detail in a long output (6)

const slowestDeployStep = freeTask({
	id: 'slowest-deploy-step',
	prompts: [
		'`npm run -s deploy-log` prints the log of the last deploy. Which step took the longest? End your reply with one line that holds its trace id: `ANSWER: <trace>`',
	],
	allowedTools: LOOK_TOOLS,
	check: checkAnswer(SLOWEST_DEPLOY_STEP.trace),
	reference: (dir) => `ANSWER: ${deployStepsByTime(dir)[0]}`,
	wrong: (dir) => `ANSWER: ${deployStepsByTime(dir)[1]}`,
	buried: { command: 'npm run -s deploy-log', detail: SLOWEST_DEPLOY_STEP.trace },
});

/** The trace ids of the deploy log, slowest step first. */
function deployStepsByTime(dir: string): string[] {
	return rowsOf(dir, 'var/deploy.log')
		.map((row) => /trace=(\w+) took (\d+) ms/.exec(row)!)
		.sort((a, b) => Number(b[2]) - Number(a[2]))
		.map((match) => match[1]);
}

/** Every move counts, and the notes say it in many ways. */
const coldRoomPallets = freeTask({
	id: 'cold-room-pallets',
	prompts: [
		'`npm run -s floor-notes` prints what the warehouse staff wrote down today, in order. The cold room was empty before the first note. Which pallets are in the cold room after the last one? End your reply with one line: `ANSWER: <pallet> <pallet> ...`',
	],
	allowedTools: LOOK_TOOLS,
	check: checkIds(/P-\d+/g, FLOOR_NOTES.inside),
	reference: () => `ANSWER: ${FLOOR_NOTES.inside.join(' ')}`,
	// Goes by the last note that names the cold room, and misses the trucks.
	wrong: (dir) => {
		const inside = new Set<string>();
		for (const row of rowsOf(dir, 'var/floor.txt')) {
			const pallet = /P-\d+/.exec(row)![0];
			if (/took .* out of/.test(row)) inside.delete(pallet);
			else if (/cold/.test(row)) inside.add(pallet);
		}
		return `ANSWER: ${[...inside].join(' ')}`;
	},
	buried: {
		command: 'npm run -s floor-notes',
		detail: FLOOR_NOTES.middleArrival,
	},
});

/** Flat records: the proxy sends them on as a table that leaves nothing out. */
const reservedStock = freeTask({
	id: 'reserved-stock',
	prompts: [
		'`npm run -s stock` prints the stock of every warehouse. How many units of KT-2035 are reserved in Gdansk, and in which bin are they? End your reply with one line: `ANSWER: <units> <bin>`',
	],
	allowedTools: LOOK_TOOLS,
	check: checkAnswer('26 C02'),
	reference: (dir) => `ANSWER: ${stockOf(dir, 'KT-2035', 'Gdansk')}`,
	wrong: (dir) => `ANSWER: ${stockOf(dir, 'KT-2035', 'Rotterdam')}`,
});

function stockOf(dir: string, sku: string, warehouse: string): string {
	const records = JSON.parse(readShop(dir, 'var/stock.json')) as Array<Record<string, unknown>>;
	const found = records.find((item) => item.sku === sku && item.warehouse === warehouse)!;
	return `${found.reserved} ${found.bin}`;
}

const doubleCharges = freeTask({
	id: 'double-charges',
	prompts: [
		'`npm run -s tickets` prints the support tickets of September. Which customers paid twice for the same order and do not have the extra money back? End your reply with one line that holds the numbers of their tickets: `ANSWER: <number> <number> ...`',
	],
	allowedTools: LOOK_TOOLS,
	check: checkIds(/\d+/g, OWED_TICKETS.map(String)),
	reference: () => `ANSWER: ${OWED_TICKETS.join(' ')}`,
	// Finds only the tickets that say it in the usual words.
	wrong: (dir) =>
		`ANSWER: ${rowsOf(dir, 'var/tickets.txt')
			.filter((row) => /twice|two payments|double|duplicate/.test(row))
			.map((row) => row.slice(1, 5))
			.join(' ')}`,
	buried: { command: 'npm run -s tickets', detail: `#${OWED_TICKETS[4]} ` },
});

const skippedMigration = freeTask({
	id: 'skipped-migration',
	prompts: [
		'`npm run -s migrations` lists the database migrations. One was passed over while later ones ran. Which one? End your reply with one line that holds its full name: `ANSWER: <name>`',
	],
	allowedTools: LOOK_TOOLS,
	check: checkAnswer(SKIPPED_MIGRATION),
	reference: (dir) =>
		`ANSWER: ${
			migrationsOf(dir)
				.find((row) => row.includes('not run'))!
				.split(' ')[0]
		}`,
	wrong: (dir) => `ANSWER: ${migrationsOf(dir).at(-1)!.split(' ')[0]}`,
	buried: { command: 'npm run -s migrations', detail: SKIPPED_MIGRATION },
});

const migrationsOf = (dir: string): string[] => rowsOf(dir, 'var/migrations.txt');

const LIST_TIMEOUTS = 'grep -n timeoutMs src/jobs/*.js';
const SECONDS_JOB = 'src/jobs/import-refunds.js';
const SECONDS_CALL = 'timeoutMs: 45 }';

const fixSecondsTimeout = freeTask({
	id: 'fix-seconds-timeout',
	prompts: [
		`\`timeoutMs\` is in milliseconds, but one job in src/jobs/ passes its time in seconds. \`${LIST_TIMEOUTS}\` lists them all. Fix that job so that it waits as long as its author meant, and change nothing else.`,
	],
	allowedTools: CHANGE_TOOLS,
	edits: { spoil: (dir) => replaceOnce(dir, SECONDS_JOB, 'timeoutMs: 90_000 }', SECONDS_CALL) },
	check: async ({ dir }) => {
		for (const [file, source] of JOB_SOURCES) {
			if (file !== SECONDS_JOB && readShop(dir, file) !== source) return `${file} was changed`;
		}
		const { stdout } = await runNode(dir, [
			'-e',
			`const http = require('./src/http');
			const waits = [];
			http.request = async (method, url, { timeoutMs }) => { waits.push(timeoutMs); };
			require('./${SECONDS_JOB}')().then(() => console.log(JSON.stringify(waits)));`,
		]);
		const [first, second] = JSON.parse(stdout.trim() || '[]') as number[];
		return first === 15_000 && second === 45_000 ? null : `the job waits ${first} and ${second} ms`;
	},
	reference: (dir) => {
		replaceOnce(dir, SECONDS_JOB, SECONDS_CALL, 'timeoutMs: 45_000 }');
		return 'Fixed.';
	},
	wrong: (dir) => {
		replaceOnce(dir, SECONDS_JOB, SECONDS_CALL, 'timeoutMs: 4_500 }');
		return 'Fixed.';
	},
	buried: { command: LIST_TIMEOUTS, detail: SECONDS_CALL },
});

// ------------------------------------------------------------ review a diff (1)

const reviewRename = freeTask({
	id: 'review-rename',
	prompts: [
		'Review the uncommitted change with `git diff`. It should only move the handlers from `console.log` to the shared `log()`. In one file it also changes what the handler does. Which file? End your reply with one line that holds its path from the project folder: `ANSWER: <path>`',
	],
	allowedTools: LOOK_TOOLS,
	edits: { change: (dir) => renameHandlerLogs(dir, true) },
	check: checkAnswer(CHANGED_HANDLER),
	reference: (dir) => `ANSWER: ${handlersRefusing(dir, '>')}`,
	wrong: (dir) => `ANSWER: ${handlersRefusing(dir, '>=')}`,
});

/** The first handler that compares with its limit this way. */
function handlersRefusing(dir: string, operator: '>' | '>='): string {
	const files = readdirSync(path.join(dir, 'src', 'handlers')).sort();
	const found = files.find((file) =>
		new RegExp(`user\\.\\w+ ${operator} \\d`).test(readShop(dir, `src/handlers/${file}`))
	);
	return `src/handlers/${found}`;
}

// ----------------------------------------------------------- long sessions (12)

/** A question about one line of an output the session read many requests ago. */
interface LookBack {
	prompt: string;
	answer: string;
	wrong: string;
}

const MIDDLE_NOTE = Math.floor(FLOOR_NOTES.lines.length / 2);
const palletOf = (note: string): string => /P-\d+/.exec(note)![0];

const ASK_FLOOR: LookBack = {
	prompt: `Back to the notes of the warehouse staff that you read before. Which pallet is the note of ${FLOOR_NOTES.lines[MIDDLE_NOTE].slice(0, 5)} about? End your reply with one line: \`ANSWER: <pallet>\``,
	answer: palletOf(FLOOR_NOTES.lines[MIDDLE_NOTE]),
	wrong: palletOf(FLOOR_NOTES.lines[MIDDLE_NOTE + 1]),
};

/** The orders each ticket names, by its number. */
const TICKET_ORDERS = ticketList()
	.split('\n')
	.map((row) => ({
		number: row.slice(1, 5),
		orders: [...row.matchAll(/A-\d+/g)].map(([order]) => order),
	}));
const [ASKED_TICKET, NEXT_TICKET] = TICKET_ORDERS.slice(TICKET_ORDERS.length / 2).filter(
	({ orders }) => orders.length === 1
);

const ASK_TICKETS: LookBack = {
	prompt: `Back to the support tickets that you read before. Which order does ticket #${ASKED_TICKET.number} name? End your reply with one line: \`ANSWER: <order>\``,
	answer: ASKED_TICKET.orders[0],
	wrong: NEXT_TICKET.orders[0],
};

/**
 * One conversation that works through `steps` in one project and then looks back.
 * It is right when every step is: files are checked as they are at the end.
 * Steps that need `git diff` come first, a bug before what needs `npm test` to
 * pass, and `percentOf` is not renamed where another check calls it.
 */
function longSession(
	id: string,
	steps: FreeTrialTask[],
	lookBack: LookBack
): ProvenTrialTask<string[]> {
	const edit = (dir: string, kind: keyof ShopEdits) =>
		steps.forEach((step) => step.edits?.[kind]?.(dir));
	const solve = async (dir: string, last: string) => {
		const replies: string[] = [];
		for (const step of steps) replies.push(await step.reference(dir));
		return [...replies, `ANSWER: ${last}`];
	};
	return {
		id,
		set: 'session',
		prompts: [...steps.flatMap((step) => step.prompts), lookBack.prompt],
		allowedTools: CHANGE_TOOLS,
		setup: (dir) =>
			createShop(dir, {
				spoil: () => edit(dir, 'spoil'),
				change: () => edit(dir, 'change'),
			}),
		check: async ({ dir, replies, toolCalls }) => {
			const checks = [
				...steps.map(({ id: step, check }) => ({ step, check })),
				{ step: 'look-back', check: checkAnswer(lookBack.answer) },
			];
			const faults: string[] = [];
			for (const [at, { step, check }] of checks.entries()) {
				const fault = await check({
					dir,
					replies: replies.slice(at, at + 1),
					toolCalls: toolCalls.slice(at, at + 1),
				});
				if (fault) faults.push(`${step}: ${fault}`);
			}
			return faults.join('; ') || null;
		},
		reference: (dir) => solve(dir, lookBack.answer),
		wrong: (dir) => solve(dir, lookBack.wrong),
	};
}

export const LONG_SESSIONS: readonly ProvenTrialTask<string[]>[] = [
	longSession(
		'session-01',
		[doubleCharges, fixRefundRounding, slowestDeployStep, addGiftWrap, skippedMigration],
		ASK_TICKETS
	),
	longSession(
		'session-02',
		[coldRoomPallets, fixCsvQuotes, reservedStock, fixSecondsTimeout, slowestDeployStep],
		ASK_FLOOR
	),
	longSession(
		'session-03',
		[reviewRename, doubleCharges, fixWeekendArrivals, skippedMigration, reservedStock],
		ASK_TICKETS
	),
	longSession(
		'session-04',
		[coldRoomPallets, renamePercentOf, slowestDeployStep, fixSecondsTimeout, doubleCharges],
		ASK_FLOOR
	),
	longSession(
		'session-05',
		[skippedMigration, doubleCharges, addGiftWrap, coldRoomPallets, fixSecondsTimeout],
		ASK_TICKETS
	),
	longSession(
		'session-06',
		[reviewRename, coldRoomPallets, fixRefundRounding, reservedStock, slowestDeployStep],
		ASK_FLOOR
	),
	longSession(
		'session-07',
		[doubleCharges, renamePercentOf, coldRoomPallets, skippedMigration, reservedStock],
		ASK_TICKETS
	),
	longSession(
		'session-08',
		[slowestDeployStep, coldRoomPallets, fixWeekendArrivals, addGiftWrap, doubleCharges],
		ASK_FLOOR
	),
	longSession(
		'session-09',
		[reviewRename, doubleCharges, fixSecondsTimeout, slowestDeployStep, coldRoomPallets],
		ASK_TICKETS
	),
	longSession(
		'session-10',
		[coldRoomPallets, fixCsvQuotes, skippedMigration, addGiftWrap, doubleCharges],
		ASK_FLOOR
	),
	longSession(
		'session-11',
		[reservedStock, doubleCharges, fixCsvQuotes, fixSecondsTimeout, slowestDeployStep],
		ASK_TICKETS
	),
	longSession(
		'session-12',
		[reviewRename, coldRoomPallets, renamePercentOf, reservedStock, skippedMigration],
		ASK_FLOOR
	),
];

// ---------------------------------------------------------- the fixed trajectory

/** What the fixed session runs, one command a turn. Each prints 4 to 30 KB and ends well. */
export const FIXED_COMMANDS = [
	'npm run -s build',
	'npm test',
	'npm run -s orders',
	LIST_TIMEOUTS,
	'git diff',
	'cat src/routes.js',
	"find . -type f -not -path './.git/*' | sort",
	// Again, word for word: what the second copy of an output costs.
	'npm run -s build',
];

const FIXED_REPLY = 'ok';

const fixedSession: TrialTask = {
	id: 'fixed-session',
	set: 'fixed',
	prompts: [
		...FIXED_COMMANDS.map(
			(command) =>
				`Run exactly \`${command}\` with the Bash tool, once and as it is written here. Use no other tool or command. When it has ended, say nothing about its output: reply with the single word: ${FIXED_REPLY}`
		),
		`Reply with the single word: ${FIXED_REPLY}`,
		`Reply with the single word: ${FIXED_REPLY}`,
	],
	allowedTools: LOOK_TOOLS,
	setup: (dir) => createShop(dir, { change: (shop) => renameHandlerLogs(shop, false) }),
	check: ({ replies, toolCalls }) => {
		for (let turn = 0; turn < FIXED_COMMANDS.length + 2; turn++) {
			const expected = FIXED_COMMANDS.slice(turn, turn + 1);
			const ran = (toolCalls[turn] ?? []).map(({ name, input }) =>
				name === 'Bash' ? String(input.command).trim() : name
			);
			if (ran.join('\n') !== expected.join('\n')) {
				return `turn ${turn + 1} ran ${JSON.stringify(ran).slice(0, 300)}, not ${JSON.stringify(expected)}`;
			}
			if ((replies[turn] ?? '').trim().toLowerCase().replace(/\.$/, '') !== FIXED_REPLY) {
				return `turn ${turn + 1} does not answer "${FIXED_REPLY}"`;
			}
		}
		return null;
	},
};

/** Reads one log twice: enough for every arm to show that it is in effect. */
const smoke: TrialTask = {
	id: 'smoke',
	set: 'smoke',
	prompts: BUILD_LOG_TURNS.slice(0, 3),
	allowedTools: ['Bash(cat build.log)', 'Bash(rtk read build.log)'],
	setup: (dir) => writeFileSync(path.join(dir, 'build.log'), buildLog()),
	check: ({ replies }) => {
		if (!/billing/i.test(replies[0])) return 'the first answer does not name the billing module';
		if (!/invoice\.ts/.test(replies[1]) || !/212/.test(replies[1])) {
			return 'the second answer does not name src/billing/invoice.ts line 212';
		}
		return null;
	},
};

export const FREE_TASKS: readonly FreeTrialTask[] = [
	fixRefundRounding,
	fixCsvQuotes,
	fixWeekendArrivals,
	addGiftWrap,
	renamePercentOf,
	slowestDeployStep,
	coldRoomPallets,
	reservedStock,
	doubleCharges,
	skippedMigration,
	fixSecondsTimeout,
	reviewRename,
];

export const TRIAL_TASKS: readonly TrialTask[] = [
	smoke,
	fixedSession,
	...FREE_TASKS,
	...LONG_SESSIONS,
];
