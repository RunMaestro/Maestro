/**
 * The project the trial tasks work in: the small shop in `shop/`, plus files
 * that are easier to generate than to keep. Every task gets the same bytes, but
 * for what `spoil` and `change` do to them.
 *
 * What the shop prints is 4 to 30 KB a command: under that the proxy leaves a
 * result alone, over it Claude Code itself swaps the result for a preview. The
 * text is as repetitive as real output is, no more, or the trial would flatter
 * whatever shortens it.
 */

import { execFileSync } from 'child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';
import { shuffleWithSeed } from '../../../shared/shuffle';

const SHOP_DIR = path.join(__dirname, 'shop');

/** What a command run for a fixture sees: nothing of this process's own git or npm. */
export const FIXTURE_ENV: NodeJS.ProcessEnv = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1',
	GIT_AUTHOR_DATE: '2026-09-30T12:00:00Z',
	GIT_COMMITTER_DATE: '2026-09-30T12:00:00Z',
};

const range = (count: number): number[] => Array.from({ length: count }, (_, at) => at);
const pad = (value: number, width: number): string => String(value).padStart(width, '0');
/** `seconds` after midnight, as `HH:MM:SS`. */
const clock = (seconds: number): string =>
	[seconds / 3600, (seconds / 60) % 60, seconds % 60].map((n) => pad(Math.floor(n), 2)).join(':');
/** Six hex digits that look like nothing in particular. */
const trace = (seed: number): string =>
	pad(0, 6)
		.concat(((seed * 7_368_787) % 0xffffff).toString(16))
		.slice(-6);

/** Replace the one place `from` is in a file. Anywhere else than one is a broken fixture. */
export function replaceOnce(dir: string, file: string, from: string, to: string): void {
	const target = path.join(dir, file);
	const parts = readFileSync(target, 'utf-8').split(from);
	if (parts.length !== 2) throw new Error(`${file} has ${parts.length - 1} of: ${from}`);
	writeFileSync(target, parts.join(to));
}

// ---------------------------------------------------------------- var/ records

const REGIONS = ['eu-west', 'eu-north', 'us-east', 'us-west', 'ap-south'];

/** The step the deploy log says took longest, in the middle of it. */
export const SLOWEST_DEPLOY_STEP = { at: 83, ms: 9417, trace: trace(84) };

function deployLog(): string {
	const steps = ['sync-assets', 'warm-cache', 'swap-route', 'drain-node', 'check-health'];
	return range(170)
		.map((at) => {
			let ms = 180 + ((at * 7919) % 6100);
			if (at === SLOWEST_DEPLOY_STEP.at) ms = SLOWEST_DEPLOY_STEP.ms;
			// Second and third, where an excerpt does show them.
			if (at === 6) ms = 8930;
			if (at === 164) ms = 9071;
			const step = `${steps[at % 5]} region=${REGIONS[(at * 3) % 5]}`;
			return `${clock(64_800 + at * 7)} step ${pad(at + 1, 3)}/170 ${step} trace=${trace(at + 1)} took ${ms} ms`;
		})
		.join('\n');
}

/** Jobs that timed out and never completed. */
const LOST_JOBS = [4109, 4123, 4131, 4138, 4144, 4157, 4166];
/** Jobs that timed out, were tried again and completed. */
const LATE_JOBS = [4104, 4112, 4119, 4126, 4135, 4140, 4149, 4152, 4161, 4170, 4173];
/** Lost jobs that were tried twice: they have two lines that say so. */
const LOST_TWICE = [4123, 4144];

function workerLog(): string {
	const kinds = ['invoice-export', 'stock-count', 'price-feed', 'label-print'];
	const events: Array<{ at: number; text: string }> = [];
	range(75).forEach((n) => {
		const job = 4101 + n;
		const start = n * 41;
		const say = (at: number, text: string) =>
			events.push({ at, text: `worker-${1 + (n % 4)} job=${job} ${kinds[(n * 3) % 4]} ${text}` });
		say(start, 'attempt=1 started');
		const slow = LOST_JOBS.includes(job) || LATE_JOBS.includes(job);
		if (!slow) {
			say(start + 4 + (n % 19), `attempt=1 completed rows=${120 + ((n * 97) % 800)}`);
			return;
		}
		say(start + 30, 'attempt=1 timed out after 30s');
		if (LOST_JOBS.includes(job) && !LOST_TWICE.includes(job)) return;
		say(start + 35, 'attempt=2 started');
		if (LOST_TWICE.includes(job)) say(start + 65, 'attempt=2 timed out after 30s');
		else say(start + 52, `attempt=2 completed rows=${120 + ((n * 97) % 800)}`);
	});
	return events
		.sort((a, b) => a.at - b.at)
		.map(({ at, text }) => `2026-09-14T${clock(7200 + at)}Z ${text}`)
		.join('\n');
}

const WAREHOUSES = ['Rotterdam', 'Gdansk', 'Porto'];
const PRODUCTS = ['desk lamp', 'wall hook', 'oak shelf', 'floor mat', 'door bell', 'tea kettle'];

function stockRecords(): object[] {
	return range(90).map((at) => {
		const onHand = 12 + ((at * 53) % 240);
		return {
			sku: `KT-${2020 + Math.floor(at / 3)}`,
			name: PRODUCTS[Math.floor(at / 3) % 6],
			warehouse: WAREHOUSES[at % 3],
			onHand,
			reserved: (at * 31) % onHand,
			bin: `${'ABCDEF'[(at * 5) % 6]}${pad((at * 17) % 60, 2)}`,
		};
	});
}

function orderRecords(): object[] {
	const statuses = ['paid', 'shipped', 'refunded', 'paid', 'shipped', 'shipped', 'refunded'];
	const currencies = ['EUR', 'USD', 'EUR', 'GBP'];
	return shuffleWithSeed(range(260), 20_260_914).map((n, at) => ({
		id: `A-${7000 + at}`,
		placed: `2026-09-${pad(1 + Math.floor(at / 9), 2)}`,
		status: statuses[n % 7],
		currency: currencies[(n * 5 + 1) % 4],
		totalCents: 1200 + ((n * 7_703) % 48_000),
	}));
}

/** The migration that was passed over, in the middle of those that ran. */
export const SKIPPED_MIGRATION = '0091_add_lot_to_stock';

function migrationList(): string {
	const verbs = ['add', 'drop', 'rename', 'index', 'backfill'];
	const things = [
		'order_note',
		'stock_bin',
		'invoice_day',
		'carrier_code',
		'user_locale',
		'price_from',
	];
	return range(180)
		.map((at) => {
			const name = `${pad(at + 1, 4)}_${verbs[at % 5]}_${things[(at * 5 + 2) % 6]}`;
			if (at === 90) return `${SKIPPED_MIGRATION.padEnd(34)} not run    -           -`;
			const day = new Date(Date.UTC(2024, 0, 3 + at * 5)).toISOString().slice(0, 10);
			return `${name.padEnd(34)} applied    ${day}  ${20 + ((at * 37) % 900)} ms`;
		})
		.join('\n');
}

function shopBuildLog(): string {
	const parts = ['catalog', 'checkout', 'account', 'admin', 'search', 'email', 'print'];
	const lines = ['shop 2.4.0, production build', 'cache: 0 of 168 modules'];
	range(168).forEach((at) => {
		const part = parts[at % 7];
		lines.push(
			`[${pad(at + 1, 3)}/168] ${part}/module-${pad((at * 29) % 168, 3)}.js  ${1 + ((at * 13) % 41)}.${at % 10} kB  ${3 + ((at * 11) % 90)} ms`
		);
		if (at % 24 === 11) {
			lines.push(
				`  warning: ${part}/module-${pad((at * 29) % 168, 3)}.js imports all of "dates", 1 of 3 used`
			);
		}
	});
	lines.push(
		'',
		...parts.map((part, at) => `dist/${part}.js  ${84 + at * 31}.2 kB`),
		'built in 6.4 s'
	);
	return lines.join('\n');
}

// ----------------------------------------------------------- src/ generated code

const JOB_VERBS = [
	'sync',
	'export',
	'import',
	'purge',
	'check',
	'print',
	'send',
	'merge',
	'price',
	'count',
];
const JOB_NOUNS = ['orders', 'stock', 'carriers', 'labels', 'invoices', 'refunds'];
const TIMEOUTS = ['5_000', '10_000', '15_000', '20_000', '30_000', '45_000', '60_000', '90_000'];

const JOB_NAMES = JOB_VERBS.flatMap((verb) => JOB_NOUNS.map((noun) => `${verb}-${noun}`)).sort();

function jobSource(name: string, at: number): string {
	const [verb, noun] = name.split('-');
	const timeout = (n: number) => TIMEOUTS[(at * 3 + n * 5) % 8];
	return `const { request } = require('../http');

module.exports = async () => {
	await request('POST', '/v2/${noun}/lock', { retries: ${at % 3}, timeoutMs: ${timeout(0)} });
	return request('POST', '/v2/${noun}/${verb}', { retries: ${(at + 1) % 4}, timeoutMs: ${timeout(1)} });
};
`;
}

/** Every job of the shop, by its path. Each asks the platform twice. */
export const JOB_SOURCES: ReadonlyMap<string, string> = new Map(
	JOB_NAMES.map((name, at) => [`src/jobs/${name}.js`, jobSource(name, at)])
);

/** Who may start which job: the one long file of the source. */
const routesSource = (): string => `/** The jobs a person can start, and the role that takes. */
module.exports = [
${JOB_NAMES.map((name, at) => {
	const [verb, noun] = name.split('-');
	const role = ['clerk', 'manager', 'accountant', 'owner'][(at * 7) % 4];
	return `	{ method: 'POST', path: '/jobs/${noun}/${verb}', role: '${role}', perHour: ${2 + ((at * 11) % 58)}, run: require('./jobs/${name}') },`;
}).join('\n')}
];
`;

/** The handlers of the shop, and what each refuses. */
const HANDLERS: ReadonlyArray<readonly [name: string, limit: string, floor: number]> = [
	['accept-return', 'openReturns', 5],
	['add-voucher', 'vouchers', 3],
	['assign-picker', 'openPicks', 12],
	['cancel-order', 'cancelled', 4],
	['change-address', 'addressChanges', 2],
	['close-till', 'openTills', 1],
	['extend-credit', 'creditLines', 2],
	['hold-stock', 'holds', 20],
	['merge-carts', 'carts', 6],
	['move-pallet', 'pallets', 40],
	['open-dispute', 'disputes', 3],
	['reprint-label', 'reprints', 5],
	['resend-receipt', 'resends', 3],
	['reserve-slot', 'slots', 8],
	['split-parcel', 'parcels', 10],
	['swap-item', 'swaps', 4],
];

/** The handler whose limit the change under review also moves. */
export const CHANGED_HANDLER = 'src/handlers/reserve-slot.js';

function handlerSource(
	[name, limit, floor]: (typeof HANDLERS)[number],
	renamed: boolean,
	slip: boolean
): string {
	const say = (event: string) =>
		renamed
			? `log('${name} ${event}', order.id);`
			: `console.log('${name}: ${event} ' + order.id);`;
	const moved = slip && CHANGED_HANDLER.endsWith(`/${name}.js`);
	return `${renamed ? "const { log } = require('../log');\n\n" : ''}module.exports = (order, user) => {
	${say('asked')}
	if (user.${limit} ${moved ? '>' : '>='} ${floor}) {
		${say('refused')}
		return { status: 409, reason: 'no more than ${floor} ${limit}' };
	}
	user.${limit} += 1;
	${say('done')}
	return { status: 200, order: order.id };
};
`;
}

// ---------------------------------------------------------------- the project

function writeHandlers(dir: string, renamed: boolean, slip = false): void {
	for (const handler of HANDLERS) {
		writeFileSync(
			path.join(dir, 'src', 'handlers', `${handler[0]}.js`),
			handlerSource(handler, renamed, slip)
		);
	}
}

/** Every handler logs through `log()`. With `slip`, one of them also moves its limit. */
export const renameHandlerLogs = (dir: string, slip: boolean): void =>
	writeHandlers(dir, true, slip);

/** The tests of the shop as it is meant to be, whatever an agent did to its own. */
export function copyShopTests(dir: string): void {
	cpSync(path.join(SHOP_DIR, 'test'), path.join(dir, 'test'), { recursive: true });
}

/** Put the shop's own `src/` back, without what a task spoiled in it. */
export function copyShopSource(dir: string): void {
	cpSync(path.join(SHOP_DIR, 'src'), path.join(dir, 'src'), { recursive: true });
}

/**
 * Write the shop into an empty directory as a git repository with one commit.
 * `spoil` runs before the commit, so the agent cannot find it in a diff;
 * `change` runs after, so that is all a diff shows.
 */
export function createShop(
	dir: string,
	edits: { spoil?: (dir: string) => void; change?: (dir: string) => void } = {}
): void {
	cpSync(SHOP_DIR, dir, { recursive: true });
	for (const folder of ['assets/icons', 'var', 'src/jobs', 'src/handlers']) {
		mkdirSync(path.join(dir, folder), { recursive: true });
	}
	const rows = (records: object[]) =>
		`[\n${records.map((record) => `  ${JSON.stringify(record)}`).join(',\n')}\n]`;
	const records: Record<string, string> = {
		'build.log': shopBuildLog(),
		'deploy.log': deployLog(),
		'migrations.txt': migrationList(),
		'orders.json': rows(orderRecords()),
		'stock.json': JSON.stringify(stockRecords(), null, 2),
		'worker.log': workerLog(),
	};
	for (const [file, text] of Object.entries(records)) {
		writeFileSync(path.join(dir, 'var', file), `${text}\n`);
	}
	for (const [file, source] of JOB_SOURCES) writeFileSync(path.join(dir, file), source);
	writeFileSync(path.join(dir, 'src', 'routes.js'), routesSource());
	for (const name of JOB_NAMES) {
		writeFileSync(
			path.join(dir, 'assets', 'icons', `${name}.svg`),
			'<svg viewBox="0 0 16 16" />\n'
		);
	}
	writeHandlers(dir, false);
	edits.spoil?.(dir);

	const git = (...args: string[]) =>
		execFileSync('git', args, { cwd: dir, env: FIXTURE_ENV, stdio: 'ignore' });
	git('init', '--initial-branch=main');
	git('add', '--all');
	git(
		'-c',
		'user.name=Shop',
		'-c',
		'user.email=shop@example.com',
		'commit',
		'--message=Shop 2.4.0'
	);
	edits.change?.(dir);
}
