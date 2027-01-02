import { canonicalJson } from '../../canonicalJson';
import { hasEmbeddedSystemPrompt, stripEmbeddedSystemPrompt } from '../../embeddedSystemPrompt';
import { fieldAt, fieldsAt, utf8, varintAt } from '../../protobufWire';
import { isPathAtOrUnderRoot } from '../../worktreePaths';
import { translationArtifact, translationHash } from './identity';
import { finishConversation, pushRecordLimitations } from './native-records';
import type {
	PortableBlock,
	PortableConversation,
	PortableRecord,
	TranslationIdentity,
} from './types';

export const ANTIGRAVITY_SNAPSHOT_FORMAT = 'maestro-antigravity-snapshot/1';

/** One conversation's `steps` table as the host read it. Payloads are the original protobuf bytes. */
export interface AntigravitySnapshot {
	format: typeof ANTIGRAVITY_SNAPSHOT_FORMAT;
	conversationId: string;
	/** The folder the conversation ran in, with links resolved; null when agy recorded none. */
	workspace: string | null;
	steps: Array<{ idx: number; type: number; status: number; payloadBase64: string }>;
}

/** `step_type` values, read off agy 1.6 stores (see `antigravity-step-store.ts` for the field map). */
const STEP = { user: 14, model: 15, checkpoint: 23, message: 101, tool: 132 } as const;
const STEP_DONE = 3;

/**
 * Map one Antigravity conversation to portable records: prompts, replies, tool calls with their
 * results, messages from other agents, and the summary of the last compaction. Thinking, API error
 * rows and unknown rows are archived. Antigravity can only be read: its store has no import.
 */
export function extractAntigravityConversation(
	identity: TranslationIdentity,
	tabId: string,
	sessionId: string,
	bytes: Buffer
): PortableConversation {
	const snapshot = JSON.parse(bytes.toString('utf8')) as AntigravitySnapshot;
	if (snapshot?.format !== ANTIGRAVITY_SNAPSHOT_FORMAT || !Array.isArray(snapshot.steps))
		throw new Error('Antigravity conversation snapshot has no declared schema mapping');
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
	const limit = (code: string, severity: 'info' | 'warning' | 'block', message: string) =>
		conversation.limitations.push({ code, severity, tabId, message });
	if (snapshot.conversationId !== sessionId)
		limit(
			'native-session-mismatch',
			'block',
			'Native transcript identity does not match the selected conversation.'
		);
	const slashed = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '');
	if (
		snapshot.workspace !== null &&
		!isPathAtOrUnderRoot(slashed(snapshot.workspace), slashed(identity.projectRoot))
	)
		limit(
			'native-project-root-mismatch',
			'block',
			'Selected native records originate outside the selected project root. Resolve their ownership before migration.'
		);
	const lastBoundary = snapshot.steps.map((step) => step.type).lastIndexOf(STEP.checkpoint);
	const account = translationHash(identity.accountRoot);
	const known = new Set<string>();
	let unfinished = 0;
	let promptsWithoutText = 0;
	for (const [position, step] of snapshot.steps.entries()) {
		const payload = Buffer.from(step.payloadBase64, 'base64');
		const seconds = varintAt(payload, [5, 1, 1]);
		// The payload stays in the archived snapshot; a second copy per record would double it.
		const native = {
			type: 'antigravity-step',
			idx: step.idx,
			step: step.type,
			status: step.status,
		};
		const push = (
			suffix: string,
			role: PortableRecord['role'],
			blocks: PortableBlock[],
			boundary?: PortableRecord['boundary']
		) => {
			const nativeId = `step:${step.idx}${suffix}`;
			const record: PortableRecord = {
				origin: { provider: identity.provider, account, sessionId, eventId: nativeId },
				nativeId,
				sequence: conversation.records.length,
				role,
				blocks: blocks.length ? blocks : [{ kind: 'opaque', native }],
				semanticHash: translationHash(
					canonicalJson({
						step: step.type,
						blocks: JSON.parse(JSON.stringify(blocks.filter((b) => b.kind !== 'opaque'))),
					})
				),
				native,
				timestamp: seconds ? new Date(seconds * 1000).toISOString() : undefined,
				boundary,
				window: position < lastBoundary ? 'archived' : 'active',
			};
			conversation.records.push(record);
			pushRecordLimitations(conversation, record, native);
		};
		const call = (at: Uint8Array): PortableBlock & { kind: 'tool-call' } => ({
			kind: 'tool-call',
			callId: utf8(fieldAt(at, [1])),
			name: utf8(fieldAt(at, [2])),
			input: utf8(fieldAt(at, [3])) || '{}',
		});
		const text = (at: number[]): PortableBlock[] => {
			const value = utf8(fieldAt(payload, at));
			return value ? [{ kind: 'text', text: value }] : [];
		};
		switch (step.type) {
			case STEP.user: {
				const prompt = utf8(fieldAt(payload, [19, 2]));
				if (!prompt) promptsWithoutText++;
				push(
					'',
					'user',
					hasEmbeddedSystemPrompt(prompt)
						? [
								{ kind: 'opaque', native: { type: 'historical-system-envelope', text: prompt } },
								{ kind: 'text', text: stripEmbeddedSystemPrompt(prompt) },
							]
						: text([19, 2])
				);
				break;
			}
			case STEP.model: {
				const calls = fieldsAt(payload, [20, 7]).map(call);
				for (const { callId } of calls) known.add(callId);
				push('', 'assistant', [...text([20, 1]), ...calls]);
				break;
			}
			case STEP.message:
				push('', 'user', text([114, 1]));
				break;
			case STEP.checkpoint:
				push('', 'user', text([30, 5]), 'compaction');
				break;
			case STEP.tool: {
				const source = fieldAt(payload, [5, 4]);
				if (!source) {
					push('', undefined, []);
					break;
				}
				const made = call(source);
				// A reply that was cut off keeps its tool step but not the call in a model step.
				if (!known.has(made.callId)) push(':call', 'assistant', [made]);
				known.add(made.callId);
				const output = utf8(fieldAt(payload, [140, 2, 1]));
				if (!output) unfinished++;
				push('', 'user', [
					{
						kind: 'tool-result',
						callId: made.callId,
						output: output || 'Antigravity recorded no output: the tool call did not finish.',
						...((!output || step.status !== STEP_DONE) && { isError: true }),
					},
				]);
				break;
			}
			default:
				push('', undefined, []);
		}
	}
	if (unfinished)
		limit(
			'unfinished-antigravity-tools',
			'info',
			`${unfinished} tool call(s) have no recorded output. They are carried as failed calls that say so.`
		);
	if (promptsWithoutText)
		limit(
			'antigravity-prompt-without-text',
			'warning',
			`${promptsWithoutText} prompt(s) hold no text (an image, for example) and are not carried.`
		);
	finishConversation(conversation, lastBoundary >= 0);
	return conversation;
}
