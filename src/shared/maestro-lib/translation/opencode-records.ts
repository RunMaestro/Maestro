import { canonicalJson } from '../../canonicalJson';
import { parseBase64DataUrl } from '../../dataUrl';
import { hasEmbeddedSystemPrompt, stripEmbeddedSystemPrompt } from '../../embeddedSystemPrompt';
import { truncateAtWordBoundary } from '../../formatters';
import { generateUUID } from '../../uuid';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { activeContextRecords } from './context-window';
import { translationArtifact, translationHash } from './identity';
import { finishConversation, pushImageAttachment, pushRecordLimitations } from './native-records';
import type {
	PortableBlock,
	PortableConversation,
	PortableRecord,
	RecordOrigin,
	TranslationIdentity,
} from './types';

/** The JSON `opencode session export` writes and `opencode session import` reads (OpenCode v2). */
export interface OpenCodeSessionDocument {
	info: Record<string, any>;
	messages: Record<string, any>[];
}

/** Names OpenCode shows for turns another provider wrote. It is never selected as a model. */
const IMPORTED_MODEL = { id: 'maestro-translation', providerID: 'maestro' };

export function parseOpenCodeSession(bytes: Buffer): OpenCodeSessionDocument {
	const value = JSON.parse(bytes.toString('utf8'));
	if (!value || typeof value.info?.id !== 'string' || !Array.isArray(value.messages))
		throw new Error('OpenCode session export has no declared schema mapping');
	return value;
}

/**
 * The parts of an export that identify the conversation. OpenCode rewrites the rest of `info`
 * (title, cost, idle time) after a turn, which must not read as a changed conversation.
 */
export function openCodeSessionSnapshot(exported: Buffer): Buffer {
	const { info, messages } = parseOpenCodeSession(exported);
	return Buffer.from(
		JSON.stringify({ info: { id: info.id, location: info.location ?? null }, messages })
	);
}

function timestamp(message: Record<string, any>): string | undefined {
	const created = message.time?.created;
	return typeof created === 'number' && Number.isFinite(created)
		? new Date(created).toISOString()
		: undefined;
}

/** Tool output parts in the shape every destination projection reads. */
function toolOutput(state: Record<string, any>): unknown {
	const parts: Record<string, any>[] = Array.isArray(state.content) ? state.content : [];
	const error = typeof state.error?.message === 'string' ? state.error.message : '';
	if (parts.every((part) => part?.type === 'text'))
		return [...parts.map((part) => String(part.text ?? '')), error].filter(Boolean).join('\n');
	return [
		...parts.map((part) => {
			const inline = part?.type === 'file' ? parseBase64DataUrl(String(part.uri ?? '')) : null;
			if (inline?.mediaType.startsWith('image/'))
				return {
					type: 'image',
					source: { type: 'base64', media_type: inline.mediaType, data: inline.base64 },
				};
			return part?.type === 'text' ? part : { type: 'text', text: canonicalJson(part ?? null) };
		}),
		...(error ? [{ type: 'text', text: error }] : []),
	];
}

/**
 * Map one exported OpenCode session to portable records. A tool result lives inside the assistant
 * message that made the call, so it becomes its own user record (`<message>:result:<call>`), the
 * layout every other provider uses. Reasoning and runtime rows are archived, never projected.
 */
export function extractOpenCodeConversation(
	identity: TranslationIdentity,
	tabId: string,
	sessionId: string,
	bytes: Buffer
): PortableConversation {
	const { info, messages } = parseOpenCodeSession(bytes);
	const conversation: PortableConversation = {
		tabId,
		nativeSessionId: sessionId,
		identity,
		records: [],
		artifacts: [
			translationArtifact(
				'transcript',
				`${identity.provider}:${sessionId}`,
				`${sessionId}.json`,
				bytes
			),
		],
		limitations: [],
	};
	const block = (code: string, message: string) =>
		conversation.limitations.push({ code, severity: 'block', tabId, message });
	if (info.id !== sessionId)
		block(
			'native-session-mismatch',
			'Native transcript identity does not match the selected conversation.'
		);
	const directory = info.location?.directory;
	const slashed = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
	if (
		typeof directory !== 'string' ||
		!isPathAtOrUnderRoot(slashed(directory), slashed(identity.projectRoot))
	)
		block(
			'native-project-root-mismatch',
			'Selected native records originate outside the selected project root. Resolve their ownership before migration.'
		);
	const lastBoundary = messages
		.map((message) => message?.type === 'compaction' && message.status === 'completed')
		.lastIndexOf(true);
	const account = translationHash(identity.accountRoot);
	const seen = new Set<string>();
	const push = (
		index: number,
		message: Record<string, any>,
		nativeId: string,
		role: PortableRecord['role'],
		blocks: (origin: RecordOrigin) => PortableBlock[],
		boundary?: PortableRecord['boundary']
	) => {
		if (seen.has(nativeId))
			block('duplicate-native-id', `Native identity ${nativeId} occurs more than once.`);
		seen.add(nativeId);
		const origin = { provider: identity.provider, account, sessionId, eventId: nativeId };
		const mapped = blocks(origin);
		const record: PortableRecord = {
			origin,
			nativeId,
			sequence: conversation.records.length,
			role,
			blocks: mapped,
			// OpenCode rewrites bookkeeping (cost, snapshots) in place; only the content is the identity.
			semanticHash: translationHash(
				canonicalJson({
					type: message.type,
					role: role ?? null,
					blocks: JSON.parse(JSON.stringify(mapped.filter((b) => b.kind !== 'opaque'))),
				})
			),
			native: message,
			timestamp: timestamp(message),
			boundary,
			window: index < lastBoundary ? 'archived' : 'active',
		};
		conversation.records.push(record);
		pushRecordLimitations(conversation, record, message);
	};
	for (const [index, value] of messages.entries()) {
		const message: Record<string, any> = value && typeof value === 'object' ? value : {};
		const id = typeof message.id === 'string' ? message.id : `line:${index}`;
		const text = typeof message.text === 'string' ? message.text : '';
		switch (message.type) {
			case 'user':
				push(index, message, id, 'user', (origin) => {
					const blocks: PortableBlock[] = [];
					if (hasEmbeddedSystemPrompt(text)) {
						blocks.push({ kind: 'opaque', native: { type: 'historical-system-envelope', text } });
						blocks.push({ kind: 'text', text: stripEmbeddedSystemPrompt(text) });
					} else if (text) blocks.push({ kind: 'text', text });
					for (const file of Array.isArray(message.files) ? message.files : []) {
						if (String(file?.mime).startsWith('image/'))
							pushImageAttachment(conversation, origin, blocks, file.data, file.mime, file);
						else {
							blocks.push({ kind: 'opaque', native: file });
							conversation.limitations.push({
								code: 'unsupported-attachment-type',
								severity: 'warning',
								tabId,
								message: `The ${String(file?.mime ?? 'unknown')} attachment ${String(file?.name ?? '')} at ${id} is archived but not carried: only images are.`,
							});
						}
					}
					return blocks;
				});
				break;
			// Text OpenCode itself put in front of the model on the user's side.
			case 'synthetic':
			case 'skill':
				push(index, message, id, 'user', () => (text ? [{ kind: 'text', text }] : []));
				break;
			case 'shell':
				push(index, message, id, 'user', () => [
					{
						kind: 'text',
						text: `$ ${String(message.command ?? '')}\n${String(message.output?.output ?? '')}`,
					},
				]);
				break;
			case 'compaction': {
				const completed = message.status === 'completed' && typeof message.summary === 'string';
				push(
					index,
					message,
					id,
					completed ? 'user' : undefined,
					() =>
						completed
							? [{ kind: 'text', text: message.summary }]
							: [{ kind: 'opaque', native: message }],
					completed ? 'compaction' : undefined
				);
				break;
			}
			case 'assistant': {
				const content: Record<string, any>[] = Array.isArray(message.content)
					? message.content
					: [];
				push(index, message, id, 'assistant', () =>
					content.map((part): PortableBlock => {
						if (part?.type === 'text') return { kind: 'text', text: String(part.text ?? '') };
						if (part?.type === 'tool')
							return {
								kind: 'tool-call',
								callId: part.id,
								name: part.name,
								input: part.state?.input ?? {},
							};
						return { kind: 'opaque', native: part };
					})
				);
				for (const part of content) {
					const status = part?.type === 'tool' ? part.state?.status : undefined;
					if (status !== 'completed' && status !== 'error') continue;
					push(index, message, `${id}:result:${part.id}`, 'user', () => [
						{
							kind: 'tool-result',
							callId: part.id,
							output: toolOutput(part.state),
							...(status === 'error' && { isError: true }),
						},
					]);
				}
				break;
			}
			case 'system':
				push(index, message, id, 'system', () => [{ kind: 'opaque', native: message }]);
				break;
			default:
				push(index, message, id, undefined, () => [{ kind: 'opaque', native: message }]);
		}
	}
	finishConversation(conversation, lastBoundary >= 0);
	return conversation;
}

/** OpenCode IDs: a prefix, 12 hex digits that sort in time order, then 14 characters that make it unique. */
function openCodeId(prefix: 'ses' | 'msg', order: number): string {
	return `${prefix}_${order.toString(16).padStart(12, '0')}${generateUUID().replace(/-/g, '').slice(0, 14)}`;
}

function toolInput(input: unknown): Record<string, unknown> {
	let value = input;
	if (typeof value === 'string')
		try {
			value = JSON.parse(value);
		} catch {
			return { input };
		}
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: { input };
}

/** A foreign tool result as OpenCode content: text parts, and images as inline files. */
function toolContent(output: unknown): Record<string, unknown>[] {
	if (output === undefined || output === null) return [];
	if (!Array.isArray(output))
		return [{ type: 'text', text: typeof output === 'string' ? output : canonicalJson(output) }];
	return output.map((value) => {
		const part = (value ?? {}) as Record<string, any>;
		if (
			typeof part.text === 'string' &&
			['text', 'input_text', 'output_text'].includes(String(part.type))
		)
			return { type: 'text', text: part.text };
		if (part.type === 'image' && part.source?.type === 'base64')
			return {
				type: 'file',
				uri: `data:${part.source.media_type};base64,${part.source.data}`,
				mime: part.source.media_type,
			};
		const inline =
			part.type === 'input_image' && typeof part.image_url === 'string'
				? parseBase64DataUrl(part.image_url)
				: null;
		if (inline) return { type: 'file', uri: part.image_url, mime: inline.mediaType };
		return { type: 'text', text: canonicalJson(value ?? null) };
	});
}

/**
 * Portable records as a new OpenCode session. `lineage` is keyed by the native IDs
 * {@link extractOpenCodeConversation} assigns when it reads the session back.
 */
export function projectOpenCodeSession(
	conversation: PortableConversation,
	directory: string
): { document: OpenCodeSessionDocument; lineage: Record<string, RecordOrigin> } {
	const messages: Record<string, any>[] = [];
	const lineage: Record<string, RecordOrigin> = {};
	const calls = new Map<string, { messageId: string; part: Record<string, any> }>();
	const now = Date.now();
	let time = 0;
	for (const record of activeContextRecords(conversation.records)) {
		if ((record.native as { isSidechain?: boolean } | undefined)?.isSidechain) continue;
		if (record.role !== 'user' && record.role !== 'assistant') continue;
		// Source times are kept, but never step back: OpenCode orders a session by them.
		time = Math.max(time, Date.parse(record.timestamp ?? '') || time || now);
		const id = openCodeId('msg', messages.length);
		const texts: string[] = [];
		const files: Record<string, unknown>[] = [];
		const content: Record<string, any>[] = [];
		for (const block of record.blocks) {
			if (block.kind === 'text') {
				if (record.role === 'user') texts.push(block.text);
				else if (block.text) content.push({ type: 'text', text: block.text });
			} else if (block.kind === 'attachment' && record.role === 'user') {
				const artifact = conversation.artifacts.find((a) => a.id === block.artifactId);
				if (
					!artifact ||
					translationHash(Buffer.from(artifact.bytesBase64, 'base64')) !== artifact.sha256
				)
					throw new Error('Missing or corrupt attachment');
				files.push({
					data: artifact.bytesBase64,
					mime: block.mediaType,
					source: { type: 'inline' },
				});
			} else if (block.kind === 'tool-call' && !block.interrupted) {
				const part = {
					type: 'tool',
					id: block.callId,
					name: block.name,
					executed: false,
					state: { status: 'running', input: toolInput(block.input), metadata: {} },
					time: { created: time, ran: time },
				};
				content.push(part);
				calls.set(block.callId, { messageId: id, part });
			} else if (block.kind === 'tool-result') {
				const call = calls.get(block.callId);
				if (!call) throw new Error('A tool result without its call cannot be written to OpenCode');
				const { input } = call.part.state;
				const parts = toolContent(block.output);
				call.part.state = block.isError
					? {
							status: 'error',
							input,
							error: { type: 'tool.error', message: 'The tool reported an error.' },
							content: parts,
						}
					: { status: 'completed', input, content: parts, metadata: {} };
				call.part.time.completed = time;
				lineage[`${call.messageId}:result:${block.callId}`] = record.origin;
			}
		}
		if (record.role === 'user') {
			if (!texts.length && !files.length) continue;
			messages.push({
				id,
				time: { created: time },
				text: texts.join('\n\n'),
				files,
				type: 'user',
			});
		} else {
			if (!content.length) continue;
			messages.push({
				id,
				time: { created: time, completed: time },
				type: 'assistant',
				agent: 'build',
				model: IMPORTED_MODEL,
				content,
				finish: content.some((part) => part.type === 'tool') ? 'tool-calls' : 'stop',
				cost: 0,
				tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
			});
		}
		lineage[id] = record.origin;
	}
	if ([...calls.values()].some(({ part }) => part.state.status === 'running'))
		throw new Error('A tool call without a result cannot be written to OpenCode');
	const firstPrompt = messages.find((message) => message.type === 'user' && message.text)?.text;
	return {
		document: {
			info: {
				id: openCodeId('ses', now),
				// OpenCode replaces this with the project that owns the import directory.
				projectID: 'global',
				cost: 0,
				tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
				time: { created: messages[0]?.time.created ?? now, updated: now },
				title: truncateAtWordBoundary(
					String(firstPrompt ?? 'Carried conversation').replace(/\s+/g, ' '),
					80
				),
				location: { directory },
			},
			messages,
		},
		lineage,
	};
}
