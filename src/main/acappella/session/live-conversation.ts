/**
 * The live conversation: one Realtime session that keeps the thread on the
 * server's side and answers in text (ADR-003).
 *
 * Phase 1: text in, no tools. The model can talk and nothing else, so it can
 * neither reach an agent nor truthfully say that it did. Which turns come here
 * is `VoiceSessionService`'s decision; this file only holds the conversation.
 *
 * The connection opens with the first question, never before it: a session with
 * live mode on that asks nothing sends nothing.
 */

import {
	clampLiveLimitUsd,
	liveTextCostUsd,
	type LiveModel,
	type LiveModeUsage,
} from '../../../shared/acappella/live-mode';
import {
	VoiceProviderError,
	type VoiceProviderFailureKind,
} from '../../../shared/acappella/provider-errors';
import { logger } from '../../utils/logger';
import { getCredential } from '../providers/credentials';
import {
	defaultRealtimeSocketFactory,
	HARMLESS_ERROR_CODES,
	realtimeUrl,
	type RealtimeSocket,
	type RealtimeSocketFactory,
} from '../providers/realtime/realtime-session';

const LOG_CONTEXT = 'ACappella';

/** Names the live conversation in errors, as a provider id names a provider. */
export const LIVE_CONVERSATION_ID = 'openai-realtime-live';

const CONNECT_TIMEOUT_MS = 10_000;
/** Silence from the server while an answer is owed. */
const ANSWER_TIMEOUT_MS = 20_000;
/** How long a cancelled answer may take to end before its connection is given up. */
const CANCEL_TIMEOUT_MS = 2_000;

/** Fixed for the whole session: changing it would bill the conversation uncached. */
export const LIVE_INSTRUCTIONS = [
	'You are the voice of Maestro, an app that runs coding agents for the user.',
	'Talk with the user. Your words are spoken aloud: one or two short sentences, no lists, no markdown, no code, no symbols.',
	"You cannot see the user's agents, files or screen. You cannot send work, run anything or change anything.",
	'When the user asks for that, say in one sentence that you cannot do it here, and that a spoken command can.',
	'Never say that work was sent, started or finished.',
].join('\n');

interface ServerEvent {
	type: string;
	delta?: string;
	error?: { code?: string; message?: string };
	response?: {
		status?: string;
		status_details?: { error?: { message?: string } } | null;
		usage?: {
			input_tokens?: number;
			output_tokens?: number;
			input_token_details?: { cached_tokens?: number };
		};
	};
}

/** The answer being written. The API writes one at a time, and so does this. */
interface Answer {
	deltas: string[];
	error: Error | null;
	/** The server has ended it, or can no longer. */
	ended: boolean;
	/** Something above changed. */
	wake: () => void;
}

export interface LiveConversationOptions {
	model: LiveModel;
	readCredential?: typeof getCredential;
	socketFactory?: RealtimeSocketFactory;
	answerTimeoutMs?: number;
	cancelTimeoutMs?: number;
}

export class LiveConversation {
	readonly model: LiveModel;
	private readonly readCredential: typeof getCredential;
	private readonly socketFactory: RealtimeSocketFactory;
	private readonly answerTimeoutMs: number;
	private readonly cancelTimeoutMs: number;

	private socket: RealtimeSocket | null = null;
	private opening: Promise<void> | null = null;
	private answer: Answer | null = null;
	private spent = 0;
	private answers = 0;

	constructor(options: LiveConversationOptions) {
		this.model = options.model;
		this.readCredential = options.readCredential ?? getCredential;
		this.socketFactory = options.socketFactory ?? defaultRealtimeSocketFactory;
		this.answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
		this.cancelTimeoutMs = options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
	}

	/** USD billed so far, over every connection this conversation has had. */
	get spentUsd(): number {
		return this.spent;
	}

	usage(limitUsd: number): LiveModeUsage {
		return {
			model: this.model,
			limitUsd: clampLiveLimitUsd(limitUsd),
			spentUsd: this.spent,
			answers: this.answers,
		};
	}

	/**
	 * Say `text` to the model and stream its answer as it is written.
	 *
	 * Leaving the loop early, or aborting, cancels the answer on the server too,
	 * so nobody pays for words nobody will hear.
	 */
	async *ask(text: string, signal?: AbortSignal): AsyncGenerator<string> {
		await this.cancelledAnswerEnded();
		if (signal?.aborted) return;
		await this.connect();
		if (signal?.aborted) return;

		const answer: Answer = { deltas: [], error: null, ended: false, wake: () => {} };
		this.answer = answer;
		const onAbort = (): void => answer.wake();
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			this.send({
				type: 'conversation.item.create',
				item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
			});
			this.send({ type: 'response.create' });

			for (;;) {
				if (signal?.aborted) return;
				const delta = answer.deltas.shift();
				if (delta !== undefined) {
					yield delta;
					continue;
				}
				if (answer.error) throw answer.error;
				if (answer.ended) return;
				if (!(await changed(answer, this.answerTimeoutMs))) {
					// A connection that has gone quiet is not one to ask again.
					this.drop();
					throw liveError('The live conversation did not answer in time.', 'timeout');
				}
			}
		} finally {
			signal?.removeEventListener('abort', onAbort);
			if (!answer.ended) this.send({ type: 'response.cancel' });
		}
	}

	/** End the conversation. The spending so far stays readable. */
	close(): void {
		this.drop();
	}

	// -- Connection ----------------------------------------------------------

	/** One connection for the whole conversation. A lost one starts a new conversation. */
	private connect(): Promise<void> {
		this.opening ??= this.open().catch((error: Error) => {
			this.drop();
			throw error;
		});
		return this.opening;
	}

	private async open(): Promise<void> {
		const key = this.readCredential('openai');
		if (!key) {
			throw liveError(
				'Live mode needs an OpenAI API key. Add one in Settings > Plugins > A Cappella > Voice Providers, or turn live mode off.',
				'unavailable'
			);
		}
		const socket = this.socketFactory(realtimeUrl(this.model), { Authorization: `Bearer ${key}` });
		this.socket = socket;

		let timer: ReturnType<typeof setTimeout> | undefined;
		await new Promise<void>((resolve, reject) => {
			timer = setTimeout(
				() => reject(liveError('The live conversation did not connect in time.', 'timeout')),
				CONNECT_TIMEOUT_MS
			);
			socket.on('open', resolve);
			socket.on('error', (error) =>
				reject(
					liveError(`The live conversation failed to connect: ${error.message}.`, 'network', error)
				)
			);
			socket.on('close', () => {
				reject(liveError('The live conversation closed before it opened.', 'network'));
				if (this.socket === socket) this.lost();
			});
			socket.on('message', (data) => {
				if (this.socket === socket) this.receive(data);
			});
		}).finally(() => clearTimeout(timer));

		this.send({
			type: 'session.update',
			session: {
				type: 'realtime',
				output_modalities: ['text'],
				instructions: LIVE_INSTRUCTIONS,
				// Drops old history in blocks, which keeps the rest cached between drops.
				truncation: { type: 'retention_ratio', retention_ratio: 0.8 },
			},
		});
	}

	/** The server hung up. A half-written answer cannot be finished. */
	private lost(): void {
		logger.info('The live conversation closed; the next line starts a new one', LOG_CONTEXT);
		const answer = this.answer;
		if (answer && !answer.ended) {
			answer.error ??= liveError('The live conversation lost its connection.', 'network');
		}
		this.drop();
	}

	private drop(): void {
		const socket = this.socket;
		// Cleared first, so the close this causes is not reported as a loss.
		this.socket = null;
		this.opening = null;
		if (this.answer) {
			this.answer.ended = true;
			this.answer.wake();
			this.answer = null;
		}
		socket?.close();
	}

	/** The API refuses a second response while one is being written, even a cancelled one. */
	private async cancelledAnswerEnded(): Promise<void> {
		const answer = this.answer;
		if (!answer || answer.ended) return;
		while (!answer.ended) {
			if (await changed(answer, this.cancelTimeoutMs)) continue;
			this.drop();
			return;
		}
	}

	// -- Protocol ------------------------------------------------------------

	private send(payload: Record<string, unknown>): void {
		this.socket?.send(JSON.stringify(payload));
	}

	private receive(data: string): void {
		const event = JSON.parse(data) as ServerEvent;
		const answer = this.answer;
		switch (event.type) {
			case 'response.output_text.delta':
				if (event.delta) answer?.deltas.push(event.delta);
				break;
			case 'response.done': {
				this.bill(event.response?.usage);
				if (!answer) return;
				if (event.response?.status === 'failed') {
					answer.error = liveError(
						event.response.status_details?.error?.message ?? 'The live model failed to answer.',
						'server'
					);
				}
				answer.ended = true;
				break;
			}
			case 'error': {
				if (HARMLESS_ERROR_CODES.has(event.error?.code ?? '')) return;
				const message = event.error?.message ?? 'The live conversation reported an error.';
				logger.warn(`Live conversation error: ${message}`, LOG_CONTEXT);
				if (answer) answer.error = liveError(message, 'server');
				break;
			}
			default:
				return;
		}
		answer?.wake();
	}

	private bill(usage: NonNullable<ServerEvent['response']>['usage']): void {
		if (!usage) {
			logger.warn('A live answer came with no usage; its cost is not counted', LOG_CONTEXT);
			return;
		}
		this.answers += 1;
		this.spent += liveTextCostUsd(this.model, {
			input: usage.input_tokens ?? 0,
			cached: usage.input_token_details?.cached_tokens ?? 0,
			output: usage.output_tokens ?? 0,
		});
	}
}

/** Resolve `true` at the answer's next change, `false` when none comes in time. */
function changed(answer: Answer, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), timeoutMs);
		answer.wake = () => {
			clearTimeout(timer);
			resolve(true);
		};
	});
}

function liveError(
	message: string,
	kind: VoiceProviderFailureKind,
	cause?: Error
): VoiceProviderError {
	return new VoiceProviderError(message, { kind, providerId: LIVE_CONVERSATION_ID, cause });
}
