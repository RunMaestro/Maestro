/**
 * OpenAI's side of a live conversation, driven by a test.
 */

import { expect, vi } from 'vitest';

import type { RealtimeSocket } from '../../../../main/acappella/providers/realtime/realtime-session';
import { LiveConversation } from '../../../../main/acappella/session/live-conversation';

export type Sent = { type: string; [key: string]: unknown };

/** OpenAI's side of the wire, driven by the test. */
export class FakeServer implements RealtimeSocket {
	readonly sent: Sent[] = [];
	closed = false;
	private handlers: Record<string, Array<(...args: never[]) => void>> = {};

	private log: Array<{ id?: string; who?: string; text?: string; deleted?: string }> = [];
	private writing = '';
	private answers = 0;

	send(data: string): void {
		const event = JSON.parse(data) as Sent;
		this.sent.push(event);
		if (event.type === 'conversation.item.delete') {
			this.log.push({ deleted: event.item_id as string });
		}
		const item = event.item as { id?: string; role?: string; content?: Array<{ text: string }> };
		if (item?.role === 'user' || item?.role === 'assistant') {
			this.log.push({ id: item.id, who: item.role, text: item.content![0].text });
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.emit('close');
	}

	on(event: string, handler: (...args: never[]) => void): void {
		(this.handlers[event] ??= []).push(handler);
	}

	emit(event: string, ...args: unknown[]): void {
		for (const handler of this.handlers[event] ?? []) {
			(handler as (...inner: unknown[]) => void)(...args);
		}
	}

	push(payload: Record<string, unknown>): void {
		this.emit('message', JSON.stringify(payload));
	}

	write(delta: string): void {
		if (!this.writing) {
			this.answers += 1;
			this.push({
				type: 'response.output_item.added',
				item: { id: `answer-${this.answers}`, type: 'message' },
			});
		}
		this.writing += delta;
		this.push({ type: 'response.output_text.delta', delta });
	}

	finish(usage: { input?: number; cached?: number; output?: number } = {}, status = 'completed') {
		if (this.writing) {
			this.log.push({ id: `answer-${this.answers}`, who: 'assistant', text: this.writing });
			this.writing = '';
		}
		this.push({
			type: 'response.done',
			response: {
				status,
				usage: {
					input_tokens: usage.input ?? 0,
					output_tokens: usage.output ?? 0,
					input_token_details: { cached_tokens: usage.cached ?? 0 },
				},
			},
		});
	}

	/** An answer that is a tool call and nothing else. */
	call(name: string, args: Record<string, unknown>, callId = `call-${name}`): void {
		this.push({
			type: 'response.done',
			response: {
				status: 'completed',
				output: [{ type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) }],
				usage: { input_tokens: 10, output_tokens: 10 },
			},
		});
	}

	/** What the model was told about its calls, one or all of them. */
	results(callId?: string): string[] {
		return this.sent
			.map((event) => event.item as { type?: string; call_id?: string; output?: string })
			.filter((item) => item?.type === 'function_call_output')
			.filter((item) => !callId || item.call_id === callId)
			.map((item) => item.output!);
	}

	/** The tools offered with the newest answer. */
	get offered(): string[] {
		const request = this.sent.filter((event) => event.type === 'response.create').at(-1)!;
		return (request.response as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
	}

	/** What a new connection was told of the last one. */
	get seed(): string {
		return (
			this.sent
				.map((event) => event.item as { role?: string; content?: Array<{ text: string }> })
				.filter((item) => item?.role === 'system')
				.map((item) => item.content![0].text)
				.find((text) => text.startsWith('This conversation continues')) ?? ''
		);
	}

	/** The conversation as the server holds it: what was said, less what was taken out. */
	get conversation(): string[] {
		const kept: Array<{ id?: string; who: string; text: string }> = [];
		for (const event of this.log) {
			if (event.deleted) {
				const at = kept.findIndex((item) => item.id === event.deleted);
				if (at >= 0) kept.splice(at, 1);
			} else if (event.text) kept.push({ id: event.id, who: event.who!, text: event.text });
		}
		return kept.map((item) => `${item.who}: ${item.text}`);
	}

	/** Everything the model was given to read, as one text. */
	get everything(): string {
		return JSON.stringify(this.sent);
	}

	count(type: string): number {
		return this.sent.filter((event) => event.type === type).length;
	}

	/** The user lines the server was given, in order. */
	get lines(): string[] {
		return this.sent
			.filter((event) => event.type === 'conversation.item.create')
			.map((event) => event.item as { role?: string; content: Array<{ text: string }> })
			.filter((item) => item.role === 'user')
			.map((item) => item.content[0].text);
	}
}

/** A conversation whose connections the test opens, answers and drops. */
export function makeConversation(
	options: Partial<ConstructorParameters<typeof LiveConversation>[0]> = {}
) {
	const servers: FakeServer[] = [];
	const urls: string[] = [];
	const built: { facts: () => string[] } = { facts: () => [] };
	const live = new LiveConversation(
		{
			model: 'gpt-realtime-2.1',
			readCredential: () => 'key',
			socketFactory: (url) => {
				const server = new FakeServer();
				servers.push(server);
				urls.push(url);
				queueMicrotask(() => server.emit('open'));
				return server;
			},
			...options,
		},
		() => built.facts()
	);
	return {
		live,
		servers,
		urls,
		server: () => servers.at(-1)!,
		withFacts: (facts: () => string[]) => {
			built.facts = facts;
			return live;
		},
	};
}

/** Wait until the newest connection has been asked for its `count`th answer. */
export async function asked(server: () => FakeServer | undefined, count = 1): Promise<void> {
	await vi.waitFor(() => expect(server()?.count('response.create')).toBe(count), { interval: 5 });
}
