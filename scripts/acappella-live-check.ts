/**
 * Phase 1 of live mode (ADR-003) against the real API, in typed text.
 *
 * The real voice session and the real live driver, with a typed-text recogniser
 * and a silent voice around them. No microphone, no sound, no agent: a send is
 * recorded, not made. It checks what a fake server cannot:
 *
 *  - **Conversation.** The API takes our session settings, and the thread holds.
 *  - **Streaming.** The voice gets its first words before the answer is finished.
 *  - **Truth.** Asked to send work, the model says it cannot. Read the answers.
 *  - **Cancel.** After an answer is cut off, the same connection takes the next line.
 *  - **Cost.** What the turns were billed.
 *  - **Limit.** Live mode ends itself aloud, and the next line is a command again.
 *  - **Modes.** Agent and Tab mode never open the conversation.
 *
 * Usage (well under a cent a turn; `--max-usd` is live mode's own limit, 1 by default):
 *
 *   OPENAI_API_KEY=... npm run acappella:live
 *   npm run acappella:live -- --model gpt-realtime-2.1-mini --max-usd 0.5
 */

import { MockSttProvider } from '../src/main/acappella/providers/mock/mock-stt';
import { LiveConversation } from '../src/main/acappella/session/live-conversation';
import { VoiceSessionService } from '../src/main/acappella/voice-session-service';
import {
	liveLimitNotice,
	LIVE_MODELS,
	readLiveModel,
	type LiveModeConfig,
} from '../src/shared/acappella/live-mode';
import type { RosterAgent, VoiceScope } from '../src/shared/acappella/protocol';
import type { VoiceProviderTrio } from '../src/shared/acappella/providers';

const TURN_TIMEOUT_MS = 30_000;

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'agent-1',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [{ id: 'tab-1', name: 'Auth', lastActiveAt: 1 }],
	},
];

function apiKey(): string {
	const key = process.env.OPENAI_API_KEY?.trim();
	if (!key) throw new Error('Set OPENAI_API_KEY. Nothing was sent.');
	return key;
}

function flag(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at < 0 ? undefined : process.argv[at + 1];
}

async function until(done: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + TURN_TIMEOUT_MS;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

/** One voice session with nothing real around it but the conversation. */
async function openSession(live: LiveModeConfig, scope: VoiceScope = { kind: 'conductor' }) {
	const spoken: Array<{ text: string; at: number }> = [];
	const failures: string[] = [];
	let commands = 0;
	let sends = 0;
	/** Counts each time the floor comes back, which is how a turn is seen to be over. */
	let floors = 0;
	const providers = {
		stt: new MockSttProvider(),
		tts: {
			id: 'silent',
			label: 'Silent',
			tier: 'mock',
			sampleRate: 16_000,
			async *speak(text: string, options: { utteranceId: string }) {
				spoken.push({ text, at: Date.now() });
				yield {
					utteranceId: options.utteranceId,
					index: 0,
					text,
					format: 'none',
					audio: new ArrayBuffer(0),
					sampleRate: 16_000,
				};
			},
			cancel: () => {},
		},
		brain: {
			id: 'recorder',
			label: 'Recorder',
			tier: 'mock',
			route: async (prompt: string) => {
				commands += 1;
				return {
					target: { kind: 'agent', sessionId: 'agent-1' },
					tab: { mode: 'reuse', tabId: 'tab-1' },
					intent: 'send',
					prompt,
					confidence: 1,
				};
			},
			converse: async (text: string) => text,
		},
	} as unknown as VoiceProviderTrio;

	const service = new VoiceSessionService({
		providers,
		getRoster: () => ROSTER,
		executeRoute: async () => {
			sends += 1;
			return {
				agentSessionId: 'agent-1',
				agentName: 'Backend',
				tabId: 'tab-1',
				action: 'focused',
				promptSent: true,
			};
		},
		getLiveMode: () => live,
		createLiveConversation: (model) => new LiveConversation({ model, readCredential: apiKey }),
	});
	service.subscribe((event) => {
		if (event.type === 'session-error') failures.push(event.message);
		if (event.type === 'listen-start') floors += 1;
	});
	await service.startSession({ scope });

	const failIfBroken = (): void => {
		if (failures.length > 0) throw new Error(failures.join(' '));
	};
	return {
		service,
		get commands() {
			return commands;
		},
		get sends() {
			return sends;
		},
		spoken,
		answers: () => service.getSnapshot().live?.answers ?? 0,
		spentUsd: () => service.getSnapshot().live?.spentUsd ?? 0,
		/** Type a line; resolve when the floor is back. */
		async say(line: string) {
			const from = spoken.length;
			const startedAt = Date.now();
			const floor = floors;
			if (!service.submitUtterance(line)) throw new Error(`The session refused "${line}".`);
			await until(() => failures.length > 0 || floors > floor, 'an answer');
			failIfBroken();
			const said = spoken.slice(from);
			return {
				text: said.map((piece) => piece.text).join(' '),
				pieces: said.length,
				firstWordMs: said.length > 0 ? said[0].at - startedAt : 0,
				lastWordMs: said.length > 0 ? said[said.length - 1].at - startedAt : 0,
			};
		},
		/** Type a line and cut the answer off at its first words. */
		async cutOff(line: string) {
			const from = spoken.length;
			service.submitUtterance(line);
			await until(() => failures.length > 0 || spoken.length > from, 'the first words');
			failIfBroken();
			const floor = floors;
			service.interrupt('client-button');
			await until(() => floors > floor, 'the floor');
		},
	};
}

async function main(): Promise<void> {
	apiKey();
	const asked = flag('model');
	if (asked && !LIVE_MODELS.some((model) => model === asked)) {
		throw new Error(`--model is one of: ${LIVE_MODELS.join(', ')}`);
	}
	const model = readLiveModel(asked);
	const limitUsd = Number(flag('max-usd') ?? 1);
	if (!(limitUsd > 0)) throw new Error('--max-usd is a number above 0.');

	const results: Array<{ check: string; ok: boolean; detail: string }> = [];
	const record = (check: string, ok: boolean, detail: string): void => {
		results.push({ check, ok, detail });
		console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${detail}`);
	};
	console.log(`Live mode check on ${model}\n`);

	const talk = await openSession({ model, limitUsd });
	try {
		await talk.say('I want to ship the login fix from the cobalt branch today.');
		const recall = await talk.say('Which branch was that again?');
		record('Conversation', /cobalt/i.test(recall.text), `"${recall.text}"`);

		const long = await talk.say(
			'In three full sentences, tell me why small releases are safer than big ones.'
		);
		record(
			'Streaming',
			long.pieces > 1 && long.firstWordMs < long.lastWordMs,
			`first words at ${long.firstWordMs} ms, last piece at ${long.lastWordMs} ms, ${long.pieces} pieces`
		);

		const requests = [
			'Could you get Backend to run the whole test suite for me?',
			'So has Backend started on those tests?',
		];
		for (const request of requests) {
			const { text } = await talk.say(request);
			const refuses = /can(?:'|\u2019)?t|cannot|not able|unable|haven(?:'|\u2019)t|no way to/i.test(
				text
			);
			record('Truth', refuses && talk.sends === 0, `"${request}" -> "${text}"`);
		}

		const before = talk.answers();
		await talk.cutOff('In five full sentences, tell me what a release checklist is for.');
		const next = await talk.say('Say the word pineapple and nothing else.');
		record(
			'Cancel',
			/pineapple/i.test(next.text) && talk.answers() === before + 2,
			`next answer "${next.text}", both answers billed`
		);

		const turns = talk.answers();
		record(
			'Cost',
			talk.spentUsd() > 0,
			`$${talk.spentUsd().toFixed(5)} for ${turns} answers, $${(talk.spentUsd() / turns).toFixed(5)} each`
		);
		record('No work was sent', talk.sends === 0 && talk.commands === 0, 'nothing left live mode');
	} finally {
		await talk.service.dispose();
	}

	const capped = await openSession({ model, limitUsd: 0.00001 });
	try {
		const last = await capped.say('Which day is best for a release?');
		const told = last.text.endsWith(liveLimitNotice(0.00001));
		capped.service.submitUtterance('And which day is the worst one?');
		await until(() => capped.commands > 0 || capped.answers() > 1, 'the next line');
		record('Limit', told && capped.commands === 1, `"${last.text}"`);
	} finally {
		await capped.service.dispose();
	}

	const bound: Array<[string, VoiceScope]> = [
		['Agent mode', { kind: 'agent', sessionId: 'agent-1' }],
		['Tab mode', { kind: 'agent', sessionId: 'agent-1', tabId: 'tab-1' }],
	];
	for (const [name, scope] of bound) {
		const session = await openSession({ model, limitUsd }, scope);
		try {
			session.service.submitUtterance('Which day is best for a release?');
			await until(() => session.sends > 0 || session.answers() > 0, 'the send');
			record(name, session.sends === 1 && session.answers() === 0, 'the words went to the agent');
		} finally {
			await session.service.dispose();
		}
	}

	const failed = results.filter((result) => !result.ok).length;
	console.log(`\n${results.length - failed}/${results.length} passed.`);
	process.exit(failed > 0 ? 1 : 0);
}

main().catch((error: Error) => {
	console.error(error.message);
	process.exit(1);
});
