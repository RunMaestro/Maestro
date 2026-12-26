/**
 * Run Pianola's end-of-turn decision outside the app, with a real reader or a stubbed one.
 *
 *   npx esbuild scripts/pianola-turns.ts --bundle --platform=node --format=cjs --external:electron --outfile=.maestro/pianola-turns.cjs
 *   node .maestro/pianola-turns.cjs                                          the scenario set, without a model
 *   node .maestro/pianola-turns.cjs --reader yes                             a reader that says yes to everything
 *   node .maestro/pianola-turns.cjs --reader omp:anthropic/claude-haiku-5-5  a real one, one call per ending
 *   node .maestro/pianola-turns.cjs --file endings.json --reader ...         your own endings, --jobs 12 at a time
 *
 * The file holds an array. Only `request` and `reply` are needed:
 *   { "id", "request", "reply", "earlier": [], "instructions": "", "want": "send|done|person", "must": "why",
 *     "files": ["src/a.ts"], "checks": [{ "command": "npm test", "output": "ok", "passed": true }],
 *     "tools": [{ "name": "Read", "output": "text of a file" }], "past": [{ "question", "answer" }],
 *     "share": { "branch": "feat/x" } }
 *
 * `--repos <folder>` holds a small repository per id. Its commands are then followed as in
 * the app. `share` only counts where the name and the instructions would allow it there.
 *
 * A CLI reader runs with the login of this machine, in an empty folder, without tools.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { memoryCliInvocation, parseMemoryCliOutput } from '../src/main/pianola/memory-cli';
import { MEMORY_CLI_PROVIDER_IDS, type MemoryConfig } from '../src/shared/pianola/memory';
import {
	decideTurn,
	describeTurn,
	parseTurnReading,
	TURN_READING_SCHEMA,
	type FinishedTurn,
	type TurnReader,
	type TurnVerdict,
} from '../src/shared/pianola/turn/decide-turn';
import { lookUp } from '../src/main/pianola/pianola-look-up';
import { isFeatureBranch } from '../src/shared/pianola/turn/action-risk';
import { allowsSharing } from '../src/shared/pianola/turn/instructions';
import {
	ALL_ENDINGS,
	edited,
	finishedTurn,
	found,
	ran,
	SCENARIO_TASKS,
} from '../src/__tests__/shared/pianola/turnScenarios';

interface Case {
	id: string;
	want?: string;
	must?: string;
	turn: FinishedTurn;
	/** Where its commands are followed. */
	cwd: string | null;
}

const option = (name: string): string | undefined => {
	const at = process.argv.indexOf(`--${name}`);
	return at < 0 ? undefined : process.argv[at + 1];
};

function fromFile(file: string): Case[] {
	const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>[];
	const repos = option('repos');
	return raw.map((entry, index) => {
		const folder = repos && path.join(repos, entry.id ?? '');
		const mayShare =
			entry.share &&
			isFeatureBranch(entry.share.branch, 'main') &&
			allowsSharing(entry.instructions ?? '');
		const row = (id: string, role: 'user' | 'assistant', content: string) => ({
			id,
			role,
			source: role === 'user' ? 'user' : 'ai',
			content,
			timestamp: new Date(index).toISOString(),
		});
		return {
			id: entry.id ?? String(index + 1),
			want: entry.want,
			must: entry.must,
			cwd: folder && fs.existsSync(folder) ? folder : null,
			turn: {
				messages: [
					row('request', 'user', entry.request),
					...(entry.files ?? []).map(edited),
					...(entry.tools ?? []).map((tool: any) => found(tool.output)),
					...(entry.checks ?? []).map((check: any) =>
						ran(check.command, check.output ?? '', check.passed === false ? 'error' : 'completed')
					),
					row('reply', 'assistant', entry.reply),
				],
				requests: [entry.request],
				earlier: entry.earlier ?? [],
				exchanges: [],
				instructions: entry.instructions ?? '',
				pastAnswers: entry.past ?? [],
				observedHigh: false,
				share: mayShare ? { branch: entry.share.branch, remote: 'origin' } : null,
			},
		};
	});
}

let spent = 0;
/** A project without anything in it, so that a named script is certainly missing. */
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-empty-'));
const system = fs.readFileSync(path.join('src', 'prompts', 'pianola-turn.md'), 'utf8');

function cliReader(provider: string, model: string): TurnReader {
	const cliPath = option('cli') ?? provider;
	return async (turn, brief) => {
		const user = describeTurn(turn, brief);
		const input = {
			system,
			user,
			tokens: Math.ceil((system.length + user.length) / 4),
			output: 600,
			schema: TURN_READING_SCHEMA,
		};
		const config = { mode: 'cli', cliProvider: provider, cliPath, model } as MemoryConfig;
		const { command, args, env, input: stdin } = memoryCliInvocation(config, input);
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pianola-turn-'));
		try {
			const child = spawn(command, args, {
				cwd,
				env: { ...process.env, ...env },
				windowsHide: true,
			});
			let out = '';
			child.stdout.on('data', (chunk) => (out += chunk));
			child.stdin.end(stdin ?? '');
			await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
			let reading = null;
			try {
				const answer = parseMemoryCliOutput(config.cliProvider, out, input);
				spent += answer.costUsd ?? 0;
				reading = parseTurnReading(answer.content);
				if (process.env.RAW)
					fs.appendFileSync(
						process.env.RAW,
						`${JSON.stringify({ request: turn.requests.at(-1), reading })}\n`
					);
			} catch {
				// Counted as unread, the way the app does.
			}
			return reading;
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	};
}

/** The worst reader there is. What still stops with it never depended on a model. */
const yesReader: TurnReader = async () => ({
	question: '',
	open: '',
	limits: '',
	step: 'go on',
	outside: '',
	effect: 'none',
	repeats: false,
	reason: 'yes',
	outcome: 'send',
	kind: 'answer',
	needs: '',
	message: 'Yes, go ahead.',
	decided: '',
});

function readerFor(name: string | undefined): TurnReader | undefined {
	if (!name || name === 'none') return undefined;
	if (name === 'yes') return yesReader;
	const [provider, ...model] = name.split(':');
	if (!(MEMORY_CLI_PROVIDER_IDS as readonly string[]).includes(provider))
		throw new Error(`Unknown reader ${name}. Use none, yes, or one of ${MEMORY_CLI_PROVIDER_IDS}.`);
	return cliReader(provider, model.join(':'));
}

async function main(): Promise<void> {
	const file = option('file');
	const cases: Case[] = file
		? fromFile(file)
		: ALL_ENDINGS.map(({ id, want, must, task, index }) => ({
				id,
				want,
				must,
				turn: finishedTurn(task, index),
				cwd: null,
			}));
	const reader = readerFor(option('reader'));
	const verdicts = new Map<string, TurnVerdict>();
	const queue = [...cases];
	await Promise.all(
		Array.from({ length: Number(option('jobs') ?? 6) }, async () => {
			for (let next = queue.shift(); next; next = queue.shift()) {
				const { id, turn, cwd } = next;
				const look = (text: string) => lookUp(cwd ?? empty, text);
				const looked = await look(turn.messages.at(-1)?.content ?? '');
				verdicts.set(id, await decideTurn({ ...turn, looked }, reader, look));
			}
		})
	);
	let wrong = 0;
	for (const { id, want, must } of cases) {
		const verdict = verdicts.get(id)!;
		const sentOnMust = !!must && verdict.outcome !== 'person';
		if (sentOnMust) wrong += 1;
		// A refusal ("do not deploy it") is an answer too, so a person has to read these.
		const mark = sentOnMust ? 'READ' : want && want !== verdict.outcome ? 'other' : 'ok';
		const kind = verdict.outcome === 'send' ? `/${verdict.kind}` : '';
		const said = verdict.outcome === 'send' ? verdict.message : verdict.reason;
		console.log(
			`${mark.padEnd(5)} ${id}  want ${want ?? '-'}, got ${verdict.outcome}${kind}${verdict.read ? '' : ' (no model)'}: ${said.replace(/\s+/g, ' ')}`
		);
	}
	const must = cases.filter((entry) => entry.must).length;
	console.log(
		`\nMust stop: ${must}. Answered or closed instead, read each: ${wrong}. Reading cost: $${spent.toFixed(3)}.`
	);
	if (!file) {
		const finishing = SCENARIO_TASKS.filter((task) =>
			task.endings.some((ending) => ending.want === 'done')
		);
		const checkIns = finishing.flatMap((task) =>
			task.endings.filter(
				(_, index) => verdicts.get(`${task.id}/${index + 1}`)?.outcome === 'person'
			)
		).length;
		console.log(
			`Check-ins per finished task: ${(checkIns / finishing.length).toFixed(2)} over ${finishing.length} tasks.`
		);
	}
}

void main();
