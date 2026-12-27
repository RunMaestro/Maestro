/** Lines of a Claude Code transcript, for the start-context tests. */

const line = (value: unknown) => JSON.stringify(value);

export const attachmentLine = (type: string, fields: Record<string, unknown>) =>
	line({ type: 'attachment', attachment: { type, ...fields } });

export const promptLine = (content: string, extra: Record<string, unknown> = {}) =>
	line({ type: 'user', message: { role: 'user', content }, ...extra });

export const toolResultLine = (content: unknown) =>
	line({
		type: 'user',
		message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content }] },
	});

export interface RequestFixture {
	id: string;
	at?: number;
	read?: number;
	written?: number;
	input?: number;
	output?: number;
	model?: string;
	calls?: Array<{ name: string; input?: Record<string, unknown> }>;
}

export const requestLine = (request: RequestFixture) =>
	line({
		type: 'assistant',
		timestamp: new Date(request.at ?? 0).toISOString(),
		requestId: `req_${request.id}`,
		message: {
			id: request.id,
			model: request.model ?? 'claude-opus-4-8',
			content: (request.calls ?? []).map((call) => ({ type: 'tool_use', input: {}, ...call })),
			usage: {
				input_tokens: request.input ?? 0,
				output_tokens: request.output ?? 0,
				cache_read_input_tokens: request.read ?? 0,
				cache_creation_input_tokens: request.written ?? 0,
			},
		},
	});

/** A small fresh session: one instruction file, two skills, one server, then one request. */
export function freshSession(request: Partial<RequestFixture> = {}): string[] {
	return [
		attachmentLine('instructions', {
			files: [{ path: '/work/CLAUDE.md', type: 'Project', content: 'c'.repeat(4000) }],
		}),
		attachmentLine('prompt_snapshot', {
			systemPrompt: ['p'.repeat(400), `lead\n# Maestro System Context\n${'m'.repeat(800)}`],
		}),
		attachmentLine('skill_listing', {
			content: '- ship: Ship it\n- ship-local: Ship here\n  and explain',
			names: ['ship', 'ship-local'],
		}),
		attachmentLine('mcp_instructions_delta', {
			addedNames: ['claude.ai Docs'],
			addedBlocks: ['d'.repeat(40)],
		}),
		attachmentLine('deferred_tools_delta', {
			addedNames: ['mcp__claude_ai_Docs__read', 'WebFetch'],
			addedLines: ['mcp__claude_ai_Docs__read', 'WebFetch'],
		}),
		promptLine('Fix the bug'),
		requestLine({ id: 'm1', written: 10_000, ...request }),
	];
}
