import { describe, expect, it, vi } from 'vitest';
import { bytes, field } from '../../helpers/protobufFixture';
import {
	antigravityTranslationAdapter,
	openCodeTranslationAdapter,
} from '../../../shared/maestro-lib/translation/adapters';
import {
	ANTIGRAVITY_SNAPSHOT_FORMAT,
	extractAntigravityConversation,
} from '../../../shared/maestro-lib/translation/antigravity-records';
import { nativeRecordKey } from '../../../shared/maestro-lib/translation/identity';
import { createOpenCodeSessionPort } from '../../../shared/maestro-lib/translation/opencode-cli';
import {
	extractOpenCodeConversation,
	openCodeSessionSnapshot,
	projectOpenCodeSession,
} from '../../../shared/maestro-lib/translation/opencode-records';
import type {
	PortableConversation,
	TranslationIdentity,
	TranslationStageContext,
} from '../../../shared/maestro-lib/translation/types';

const identity = (provider: 'opencode' | 'antigravity'): TranslationIdentity => ({
	provider,
	version: provider === 'opencode' ? '2.5.1' : '1.6.5',
	accountRoot: '/account',
	projectRoot: '/project',
});
const PNG = Buffer.from('not really a png').toString('base64');

const nested = (path: number[], value: string): Uint8Array =>
	bytes(path.reduceRight<number[]>((body, n) => field(n, bytes(body)), [...Buffer.from(value)]));
const call = (id: string, name: string, args: string) =>
	bytes(field(1, id), field(2, name), field(3, args));

function antigravity(
	steps: Array<[type: number, payload: Uint8Array, status?: number]>,
	workspace: string | null = '/project'
): PortableConversation {
	const snapshot = {
		format: ANTIGRAVITY_SNAPSHOT_FORMAT,
		conversationId: 'conversation',
		workspace,
		steps: steps.map(([type, payload, status = 3], idx) => ({
			idx,
			type,
			status,
			payloadBase64: Buffer.from(payload).toString('base64'),
		})),
	};
	return extractAntigravityConversation(
		identity('antigravity'),
		'tab',
		'conversation',
		Buffer.from(JSON.stringify(snapshot))
	);
}
const CONVERSATION = () =>
	antigravity([
		[14, nested([19, 2], 'read the note')],
		[15, bytes(field(20, bytes(field(1, 'reading'), field(7, call('c1', 'view', '{"p":1}')))))],
		[
			132,
			bytes(
				field(5, bytes(field(4, call('c1', 'view', '{"p":1}')))),
				field(140, nested([2, 1], 'gauge'))
			),
		],
		[15, nested([20, 1], 'done')],
	]);
const shape = (conversation: PortableConversation) =>
	conversation.records.map((record) => [record.role, ...record.blocks.map((block) => block.kind)]);

describe('Antigravity conversations', () => {
	it('maps prompts, replies and tool calls with their results', () => {
		const conversation = CONVERSATION();
		expect(conversation.limitations).toEqual([]);
		expect(shape(conversation)).toEqual([
			['user', 'text'],
			['assistant', 'text', 'tool-call'],
			['user', 'tool-result'],
			['assistant', 'text'],
		]);
		expect(conversation.records[2].blocks[0]).toMatchObject({ callId: 'c1', output: 'gauge' });
	});

	it('carries a cut-off tool call as a failed one, with the call its reply never recorded', () => {
		const conversation = antigravity([
			[14, nested([19, 2], 'go')],
			[132, bytes(field(5, bytes(field(4, call('lost', 'run', '{}'))))), 5],
			[14, nested([19, 2], 'and now?')],
		]);
		expect(shape(conversation)).toEqual([
			['user', 'text'],
			['assistant', 'tool-call'],
			['user', 'tool-result'],
			['user', 'text'],
		]);
		expect(conversation.records[2].blocks[0]).toMatchObject({ isError: true });
		expect(conversation.limitations).toEqual([
			expect.objectContaining({ code: 'unfinished-antigravity-tools', severity: 'info' }),
		]);
	});

	it('resumes from the last compaction summary and archives what is before it', () => {
		const conversation = antigravity([
			[14, nested([19, 2], 'old')],
			[23, nested([30, 5], 'summary')],
			[14, nested([19, 2], 'new')],
		]);
		expect(conversation.records.map((record) => record.window)).toEqual([
			'archived',
			'active',
			'active',
		]);
	});

	it('refuses a conversation of another project, and is never a destination', async () => {
		expect(antigravity([[14, nested([19, 2], 'hi')]], '/elsewhere').limitations).toContainEqual(
			expect.objectContaining({ code: 'native-project-root-mismatch', severity: 'block' })
		);
		await expect(
			antigravityTranslationAdapter.stage(CONVERSATION(), {} as TranslationStageContext)
		).rejects.toThrow('only be a translation source');
	});
});

describe('OpenCode sessions', () => {
	const read = (document: unknown, sessionId: string) =>
		extractOpenCodeConversation(
			identity('opencode'),
			'tab',
			sessionId,
			openCodeSessionSnapshot(Buffer.from(JSON.stringify(document)))
		);

	it('reads back what it wrote, each record traced to the one it came from', () => {
		const source = CONVERSATION();
		const { document, lineage } = projectOpenCodeSession(source, '/project');
		const back = read(document, document.info.id);
		expect(back.limitations).toEqual([]);
		expect(shape(back)).toEqual(shape(source));
		expect(back.records.map((record) => lineage[record.nativeId]?.eventId)).toEqual(
			source.records.map((record) => record.nativeId)
		);
	});

	it('carries images of a prompt and of a tool result as files, never as text', () => {
		const document = {
			info: { id: 'ses_1', location: { directory: '/project' } },
			messages: [
				{ id: 'msg_1', type: 'user', text: 'look', files: [{ data: PNG, mime: 'image/png' }] },
				{
					id: 'msg_2',
					type: 'assistant',
					content: [
						{
							type: 'tool',
							id: 'c1',
							name: 'shot',
							state: {
								status: 'completed',
								input: {},
								content: [{ type: 'file', uri: `data:image/png;base64,${PNG}`, mime: 'image/png' }],
							},
						},
					],
				},
			],
		};
		const again = projectOpenCodeSession(read(document, 'ses_1'), '/project').document.messages;
		expect(again[0].files[0]).toMatchObject({ data: PNG, mime: 'image/png' });
		expect(again[1].content[0].state.content).toEqual(
			document.messages[1].content![0].state.content
		);
	});

	it('does not read a later title or cost as a changed conversation', () => {
		const { document } = projectOpenCodeSession(CONVERSATION(), '/project');
		const later = { ...document, info: { ...document.info, title: 'renamed', cost: 3 } };
		const bytes = (value: unknown) => openCodeSessionSnapshot(Buffer.from(JSON.stringify(value)));
		expect(bytes(later).equals(bytes(document))).toBe(true);
	});

	const stage = (openCode: TranslationStageContext['openCode'], recordIntent = vi.fn()) =>
		openCodeTranslationAdapter.stage(CONVERSATION(), {
			destination: identity('opencode'),
			openCode,
			recordIntent,
		} as unknown as TranslationStageContext);

	it('records its intent before the import, then checks what OpenCode stored', async () => {
		let stored = Buffer.alloc(0);
		const recordIntent = vi.fn(() => expect(stored).toHaveLength(0));
		const mapping = await stage(
			{
				importSession: async (document) => {
					stored = Buffer.from(document);
				},
				exportSession: async () => stored,
			},
			recordIntent
		);
		expect(recordIntent).toHaveBeenCalledTimes(1);
		const first = JSON.parse(stored.toString()).messages[0].id;
		expect(
			mapping.lineage[nativeRecordKey(identity('opencode'), mapping.destinationSessionId, first)]
		).toMatchObject({ provider: 'antigravity', eventId: 'step:0' });
	});

	it('refuses an import that came back changed or not at all', async () => {
		let stored = '';
		const importSession = async (document: string) => {
			stored = document.replace('gauge', 'other');
		};
		await expect(
			stage({ importSession, exportSession: async () => Buffer.from(stored) })
		).rejects.toThrow('changed an imported message');
		await expect(stage({ importSession, exportSession: async () => null })).rejects.toThrow(
			'does not have the session'
		);
	});

	it('takes only OpenCode saying so as proof that a session is gone', async () => {
		const port = (stderr: string) =>
			createOpenCodeSessionPort({
				binary: 'opencode',
				cwd: '/project',
				env: {},
				execFile: async () => ({ stdout: '', stderr, exitCode: 1 }),
			});
		expect(await port('Session not found: ses_1').exportSession('ses_1')).toBeNull();
		await expect(port('database is locked').exportSession('ses_1')).rejects.toThrow('locked');
	});
});
