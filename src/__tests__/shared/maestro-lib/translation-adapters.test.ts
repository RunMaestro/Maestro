// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { planTranslation } from '../../../shared/maestro-lib/translation/registry';
import {
	encodeGrokCwdDirname,
	extractGrokConversation,
	extractNativeConversation,
} from '../../../shared/maestro-lib/translation/native-records';
import { translationArtifact } from '../../../shared/maestro-lib/translation/identity';
import {
	projectConversation,
	createTranslationRegistry,
	codexTranslationAdapter,
	projectedOriginKeys,
	claudeTranslationAdapter,
	claudeToolResultContent,
	grokStagedRowProblem,
	grokTranslationAdapter,
	projectGrokConversation,
	readGrokSessionSnapshot,
} from '../../../shared/maestro-lib/translation/adapters';
import {
	activeContextRecords,
	formatTranslationRecordCounts,
} from '../../../shared/maestro-lib/translation/context-window';
import { recordKey } from '../../../shared/maestro-lib/translation/identity';
import { TranslationArchive } from '../../../shared/maestro-lib/translation/archive';
import {
	importSelectedCodexResources,
	readCodexThreadItems,
	extractCodexItemHistory,
} from '../../../shared/maestro-lib/translation/codex-import';
import type { TranslationRpc } from '../../../shared/maestro-lib/translation/types';
import {
	TRANSLATION_DIRECTIONS,
	TRANSLATION_PROVIDER_VERSIONS,
	getDeclaredTranslationDirection,
} from '../../../shared/maestro-lib/translation/support';
import { canCreateFileSymlink } from '../../helpers/symlink';

const identity = {
	provider: 'claude-code' as const,
	version: '2.1.296',
	accountRoot: '/isolated/claude',
	projectRoot: '/isolated/project',
};
describe('destination native projections', () => {
	it('counts user and assistant messages separately from native bookkeeping and tool events', () => {
		const conversation = extractNativeConversation(
			identity,
			'tab',
			'native',
			Buffer.from(
				[
					{ type: 'user', uuid: 'user', message: { role: 'user', content: 'Question' } },
					{
						type: 'assistant',
						uuid: 'tool',
						message: {
							role: 'assistant',
							content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { path: 'file' } }],
						},
					},
					{
						type: 'user',
						uuid: 'result',
						message: {
							role: 'user',
							content: [{ type: 'tool_result', tool_use_id: 'call', content: 'Result' }],
						},
					},
					{ type: 'assistant', uuid: 'answer', message: { role: 'assistant', content: 'Answer' } },
					{ type: 'progress', uuid: 'progress', message: 'Bookkeeping' },
				]
					.map((row) => JSON.stringify(row))
					.join('\n')
			)
		);
		const plan = planTranslation({
			agentId: 'agent',
			source: identity,
			destination: { ...identity, provider: 'codex', version: '0.162.1' },
			scope: { projectKnowledge: true, selectedUserResources: [] },
			conversations: [conversation],
			registry: createTranslationRegistry(),
		});
		expect(plan.counts.messages).toBe(2);
		expect(plan.counts.records).toBeGreaterThan(plan.counts.messages!);
	});

	it.each([
		['claude-compactions', 'claude-code', 7, 2],
		['codex-compacted-replacement', 'codex', 4, 4],
		['codex-compacted-message', 'codex', 4, 2],
	] as const)(
		'projects only the active %s window to both destinations and reports retained counts',
		async (fixture, source, archivedCount, activeCount) => {
			const sourceIdentity =
				source === 'claude-code'
					? identity
					: { ...identity, provider: 'codex' as const, version: '0.162.1' };
			const bytes = await fs.readFile(
				path.resolve('src/__tests__/fixtures/provider-translation', `${fixture}.jsonl`)
			);
			const conversation = extractNativeConversation(
				sourceIdentity,
				'tab',
				'synthetic-compacted',
				bytes
			);
			const active = activeContextRecords(conversation.records);
			expect(active).toHaveLength(activeCount);
			for (const destination of ['claude-code', 'codex'] as const) {
				const projected = projectConversation(conversation, destination, 'destination');
				expect(projected).toHaveLength(activeCount);
				expect(projectedOriginKeys(projected)).toEqual(active.map((r) => recordKey(r.origin)));
				expect(JSON.stringify(projected)).not.toMatch(
					/Archived request|Earlier provider summary|archived-call|Fallback summary/
				);
				expect(JSON.stringify(projected[0].item)).toContain(
					'Latest provider summary: archived lookup resolved to alpha.'
				);
				if (destination === 'claude-code')
					for (const [index, row] of projected.entries())
						expect(row.item.parentUuid).toBe(index ? projected[index - 1].id : null);
				const readback = extractNativeConversation(
					{
						...sourceIdentity,
						provider: destination,
						version: destination === 'codex' ? '0.162.1' : identity.version,
					},
					'tab',
					'destination',
					Buffer.from(
						projected
							.map((row) =>
								JSON.stringify(
									destination === 'codex' ? { type: 'response_item', payload: row.item } : row.item
								)
							)
							.join('\n')
					)
				);
				expect(readback.limitations.filter((limit) => limit.severity === 'block')).toEqual([]);
				expect(readback.records[0].blocks).toEqual(active[0].blocks);
				expect(readback.records.at(-1)?.blocks).toEqual(active.at(-1)?.blocks);
				if (fixture === 'codex-compacted-replacement') {
					expect(readback.records[1].blocks).toMatchObject([
						{
							kind: 'tool-call',
							callId: 'active-call',
							name: 'Read',
							input: destination === 'codex' ? '{"path":"next.txt"}' : { path: 'next.txt' },
						},
					]);
					expect(readback.records[2].blocks).toMatchObject([
						{ kind: 'tool-result', callId: 'active-call', output: 'Synthetic next result.' },
					]);
				}
			}
			const plan = planTranslation({
				agentId: 'agent',
				source: sourceIdentity,
				destination:
					source === 'codex' ? identity : { ...identity, provider: 'codex', version: '0.162.1' },
				scope: { projectKnowledge: true, selectedUserResources: [] },
				conversations: [conversation],
				registry: createTranslationRegistry(),
			});
			expect(plan.tabs[0]).toMatchObject({
				records: activeCount + archivedCount,
				activeRecords: activeCount,
				archivedRecords: archivedCount,
			});
			expect(plan.counts.records).toBe(activeCount + archivedCount);
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-compaction-'));
			try {
				const archive = new TranslationArchive(root);
				await archive.write({
					schemaVersion: 1,
					plan,
					state: 'planned',
					conversations: [conversation],
					resources: [],
					mappings: [],
					resourceWrites: [],
				});
				const saved = await archive.read(plan.agentId, plan.id);
				expect(saved.conversations[0].records).toEqual(conversation.records);
				const artifact = saved.conversations[0].artifacts[0];
				expect(Buffer.from(artifact.bytesBase64, 'base64')).toEqual(bytes);
				expect(
					await fs.readFile(
						path.join(
							path.dirname(archive.operationPath(plan.agentId, plan.id)),
							`${artifact.sha256}.bytes`
						)
					)
				).toEqual(bytes);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('keeps legacy records active and renders both new and saved plan counts', () => {
		const conversation = extractNativeConversation(
			identity,
			'tab',
			'source',
			Buffer.from(JSON.stringify({ type: 'user', uuid: 'old', message: { content: 'Legacy' } }))
		);
		delete conversation.records[0].window;
		for (const destination of ['claude-code', 'codex'] as const)
			expect(projectConversation(conversation, destination, 'destination')).toHaveLength(1);
		expect(
			formatTranslationRecordCounts({ records: 4492, activeRecords: 312, archivedRecords: 4180 })
		).toBe('312 records carried, 4,180 archived before the last compaction');
		expect(formatTranslationRecordCounts({ records: 12 })).toBe('12 records carried');
	});
	it('uses the picker declarations for native direction and version registration', () => {
		const registry = createTranslationRegistry();
		for (const direction of TRANSLATION_DIRECTIONS) {
			for (const sourceVersion of [direction.sourceMinVersion, ...direction.sourceTestedVersions])
				for (const destinationVersion of [
					direction.destinationMinVersion,
					...direction.destinationTestedVersions,
				])
					expect(
						registry.direction(
							{ ...identity, provider: direction.source, version: sourceVersion },
							{ ...identity, provider: direction.destination, version: destinationVersion }
						)
					).toEqual(direction);
			expect(
				registry.direction(
					{ ...identity, provider: direction.source, version: direction.sourceTestedVersions[0] },
					{
						...identity,
						provider: direction.destination,
						version: direction.destinationTestedVersions[0],
					}
				)
			).toEqual(getDeclaredTranslationDirection(direction.source, direction.destination));
			expect(registry.get(direction.source)?.minVersion).toBe(direction.sourceMinVersion);
			expect(registry.get(direction.source)?.testedVersions).toEqual(
				direction.sourceTestedVersions
			);
			expect(direction.verification).toBe('unverified');
		}
		// Antigravity can be read but has no way in; Copilot is not read at all.
		expect(getDeclaredTranslationDirection('antigravity', 'claude-code')).toBeDefined();
		expect(getDeclaredTranslationDirection('claude-code', 'antigravity')).toBeUndefined();
		expect(getDeclaredTranslationDirection('copilot-cli', 'codex')).toBeUndefined();
		expect(getDeclaredTranslationDirection('codex', 'codex')).toBeUndefined();
		expect(getDeclaredTranslationDirection('unknown-provider', 'codex')).toBeUndefined();
	});
	it.each([
		['claude-code', '2.1.295', 'block'],
		['claude-code', '2.1.296', undefined],
		['claude-code', '2.1.302', undefined],
		['claude-code', '2.1.351', undefined],
		['claude-code', '2.1.358', undefined],
		['claude-code', '2.1.297', 'warning'],
		['claude-code', '2.1.301', 'warning'],
		['claude-code', '3.0.0', 'warning'],
		['claude-code', 'garbage', 'block'],
		['claude-code', '', 'block'],
		['codex', '0.162.0', 'block'],
		['codex', '0.162.1', undefined],
		['codex', '0.162.2', 'warning'],
		['codex', '0.163.0', undefined],
		['codex', '0.178.0', undefined],
		['codex', '0.180.0', undefined],
		['codex', 'garbage', 'block'],
		['grok', '1.0.69', 'block'],
		['grok', '1.0.70', undefined],
		['grok', '1.0.71', 'block'],
		['grok', '', 'block'],
	] as const)('checks %s %s as source and destination', (provider, version, severity) => {
		const registry = createTranslationRegistry();
		const selected = { ...identity, provider, version };
		const other = {
			...identity,
			provider: provider === 'codex' ? ('claude-code' as const) : ('codex' as const),
			version: provider === 'codex' ? '2.1.296' : '0.162.1',
		};
		for (const [source, destination] of [
			[selected, other],
			[other, selected],
		]) {
			const plan = planTranslation({
				agentId: 'a',
				source,
				destination,
				scope: { projectKnowledge: true, selectedUserResources: [] },
				conversations: [],
				registry,
			});
			const versionLimits = plan.limitations.filter((limit) => limit.code.endsWith('-version'));
			expect(plan.status).toBe(severity === 'block' ? 'blocked' : 'ready');
			expect(Boolean(registry.direction(source, destination))).toBe(severity !== 'block');
			if (severity) {
				expect(versionLimits).toHaveLength(1);
				expect(versionLimits[0]).toMatchObject({
					code: severity === 'block' ? 'unknown-version' : 'untested-version',
					severity,
				});
				expect(versionLimits[0].message).toContain(version || 'unknown');
				if (severity === 'warning') {
					expect(versionLimits[0].message).toContain(registry.get(provider)!.testedVersions[0]);
					expect(plan.limitations.some((limit) => limit.code === 'unsupported-direction')).toBe(
						false
					);
				}
			} else expect(versionLimits).toEqual([]);
		}
	});
	it.each([false, true])(
		'uses provider-assigned IDs and checks persisted content (changed=%s)',
		async (changed) => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-native-ids-'));
			try {
				const file = path.join(root, 'sessions', 'native.jsonl');
				await fs.mkdir(path.dirname(file));
				const conversation = extractNativeConversation(
					{ ...identity, version: '2.1.302' },
					'tab',
					'source',
					Buffer.from(
						JSON.stringify({
							type: 'user',
							uuid: 'one',
							message: { role: 'user', content: 'remember marker' },
						})
					)
				);
				const request = vi.fn(async (method, params) => {
					if (method === 'thread/start') return { thread: { id: 'native', path: file } };
					expect(params.items[0]).not.toHaveProperty('id');
					await fs.writeFile(
						file,
						params.items
							.map((item: Record<string, unknown>, i: number) =>
								JSON.stringify({
									type: 'response_item',
									payload: {
										...item,
										id: `msg_native_${i}`,
										...(changed && { content: [{ type: 'input_text', text: 'changed' }] }),
										internal_chat_message_metadata_passthrough: { turn_id: 'native-turn' },
									},
								})
							)
							.join('\n')
					);
					return {};
				});
				const staged = codexTranslationAdapter.stage(conversation, {
					operationId: 'operation',
					destination: { ...identity, provider: 'codex', version: '0.163.0', accountRoot: root },
					codex: { request: request as TranslationRpc['request'], onNotification: () => () => {} },
					recordIntent: async () => {},
				});
				if (changed) await expect(staged).rejects.toThrow('changed an injected item');
				else {
					const mapping = await staged;
					expect(Object.keys(mapping.lineage).map((key) => JSON.parse(key).eventId)).toEqual([
						'msg_native_0',
					]);
					expect(Object.values(mapping.lineage)).toEqual([conversation.records[0].origin]);
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);
	it('writes Claude history into the selected shared projects root with the destination version', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-shared-projects-'));
		try {
			const nativeSessionRoot = path.join(root, 'shared-projects');
			await fs.mkdir(nativeSessionRoot);
			const conversation = extractNativeConversation(
				identity,
				'tab',
				'source',
				Buffer.from(
					JSON.stringify({
						type: 'user',
						uuid: 'one',
						message: { role: 'user', content: 'marker' },
					})
				)
			);
			const mapping = await claudeTranslationAdapter.stage(conversation, {
				operationId: 'operation',
				destination: {
					...identity,
					version: '2.1.302',
					accountRoot: path.join(root, 'profile'),
					nativeSessionRoot,
				},
				recordIntent: async () => {},
			});
			expect(mapping.artifacts[0].path.startsWith(nativeSessionRoot + path.sep)).toBe(true);
			expect(
				JSON.parse((await fs.readFile(mapping.artifacts[0].path, 'utf8')).trim()).version
			).toBe('2.1.302');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	/** A Codex `thread/start` + `thread/inject_items` double that persists what it was given. */
	function codexImportRpc(file: string) {
		return vi.fn(async (method: string, params: { items: Record<string, unknown>[] }) => {
			if (method === 'thread/start') return { thread: { id: 'native', path: file } };
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(
				file,
				params.items
					.map((item, i) =>
						JSON.stringify({ type: 'response_item', payload: { ...item, id: `msg_native_${i}` } })
					)
					.join('\n')
			);
			return {};
		});
	}
	const codexStageConversation = () =>
		extractNativeConversation(
			identity,
			'tab',
			'source',
			Buffer.from(
				JSON.stringify({
					type: 'user',
					uuid: 'one',
					message: { role: 'user', content: 'synthetic' },
				})
			)
		);
	it('stages into a Codex account whose sessions folder links to a shared folder', async () => {
		// The reported setup: CODEX_HOME=~/.codex-banaco with `sessions -> ../.codex/sessions`.
		const root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), 'translation-codex-shared-'))
		);
		try {
			const accountRoot = path.join(root, 'codex-banaco');
			const shared = path.join(root, 'codex/sessions');
			await fs.mkdir(accountRoot);
			await fs.mkdir(shared, { recursive: true });
			await fs.symlink('../codex/sessions', path.join(accountRoot, 'sessions'), 'dir');
			const file = path.join(accountRoot, 'sessions/2026/12/17/rollout-native.jsonl');
			const request = codexImportRpc(file);
			const mapping = await codexTranslationAdapter.stage(codexStageConversation(), {
				operationId: 'operation',
				destination: { ...identity, provider: 'codex', version: '0.163.0', accountRoot },
				codex: { request: request as TranslationRpc['request'], onNotification: () => () => {} },
				recordIntent: async () => {},
			});
			expect(mapping.destinationSessionId).toBe('native');
			expect(mapping.artifacts[0].path).toBe(file);
			expect(request.mock.calls.map(([method]) => method)).toEqual([
				'thread/start',
				'thread/inject_items',
			]);
			expect(await fs.readdir(path.join(shared, '2026/12/17'))).toEqual(['rollout-native.jsonl']);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('refuses a link inside the Codex sessions folder before injecting history', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-codex-target-'));
		try {
			const accountRoot = path.join(root, 'codex');
			const external = path.join(root, 'external');
			await fs.mkdir(path.join(accountRoot, 'sessions'), { recursive: true });
			await fs.mkdir(external);
			await fs.symlink(external, path.join(accountRoot, 'sessions', '2026'), 'junction');
			const request = codexImportRpc(path.join(accountRoot, 'sessions/2026/rollout-native.jsonl'));
			await expect(
				codexTranslationAdapter.stage(codexStageConversation(), {
					operationId: 'operation',
					destination: { ...identity, provider: 'codex', version: '0.162.1', accountRoot },
					codex: { request: request as TranslationRpc['request'], onNotification: () => () => {} },
					recordIntent: async () => {},
				})
			).rejects.toThrow('symlink');
			expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/start']);
			expect(await fs.readdir(external)).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('refuses a Codex rollout outside the sessions folder before injecting history', async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), 'translation-codex-outside-'));
		try {
			const request = codexImportRpc(path.join(root, 'rollout-native.jsonl'));
			await expect(
				codexTranslationAdapter.stage(codexStageConversation(), {
					operationId: 'operation',
					destination: { ...identity, provider: 'codex', version: '0.162.1', accountRoot: root },
					codex: { request: request as TranslationRpc['request'], onNotification: () => () => {} },
					recordIntent: async () => {},
				})
			).rejects.toThrow('outside the selected account');
			expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/start']);
			expect(await fs.readdir(root)).toEqual([]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it('reports archive-only assistant images before applying a Codex projection', () => {
		const conversation = extractNativeConversation(
			identity,
			'tab',
			'native',
			Buffer.from(
				JSON.stringify({
					type: 'assistant',
					uuid: 'image',
					message: {
						role: 'assistant',
						content: [
							{
								type: 'image',
								source: {
									type: 'base64',
									media_type: 'image/png',
									data: Buffer.from('synthetic image').toString('base64'),
								},
							},
						],
					},
				})
			)
		);
		const plan = planTranslation({
			agentId: 'agent',
			source: identity,
			destination: { ...identity, provider: 'codex', version: '0.162.1' },
			scope: { projectKnowledge: true, selectedUserResources: [] },
			conversations: [conversation],
			registry: createTranslationRegistry(),
		});
		expect(plan.limitations).toContainEqual(
			expect.objectContaining({ code: 'assistant-attachment-projection', severity: 'warning' })
		);
	});
	it('archives installed paginated item records and blocks conversion without raw native evidence', () => {
		const entries = [
			{
				turnId: 'turn',
				item: { id: 'item', type: 'agentMessage', phase: 'final_answer', text: 'synthetic' },
			},
		];
		const snapshot = extractCodexItemHistory(
			{ ...identity, provider: 'codex', version: '0.162.1' },
			't',
			'native',
			entries
		);
		expect(JSON.parse(Buffer.from(snapshot.artifacts[0].bytesBase64, 'base64').toString())).toEqual(
			entries
		);
		expect(snapshot.limitations[0]).toMatchObject({
			code: 'missing-native-rollout',
			severity: 'block',
		});
	});
	it('writes ordered tool history and excludes signed reasoning and historical system instructions', () => {
		const rows = [
			{
				uuid: 'a',
				type: 'assistant',
				message: {
					role: 'assistant',
					content: [
						{ type: 'text', text: 'before' },
						{ type: 'tool_use', id: 'c', name: 'read', input: {} },
						{ type: 'text', text: 'after' },
						{ type: 'thinking', thinking: 'opaque', signature: 'never-forge' },
					],
				},
			},
			{
				uuid: 'b',
				type: 'user',
				message: {
					role: 'user',
					content: [{ type: 'tool_result', tool_use_id: 'c', content: 'output' }],
				},
			},
		];
		const bundle = extractNativeConversation(
			identity,
			't',
			's',
			Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'))
		);
		const projected = projectConversation(bundle, 'codex', 'dest');
		expect(projected.map((r) => r.item.type)).toEqual([
			'message',
			'function_call',
			'message',
			'function_call_output',
		]);
		expect(JSON.stringify(projected)).not.toContain('never-forge');
		expect(projected[3].item.call_id).toBe('c');
		expect(projectConversation(bundle, 'codex', 'again')).toEqual(projected);
	});
	it.each(['claude-code', 'codex'] as const)(
		'projects a stopped parallel tool tail from %s without replay or fabricated results',
		(provider) => {
			const calls = ['completed', 'stopped-one', 'stopped-two'];
			const rows =
				provider === 'claude-code'
					? [
							{
								type: 'assistant',
								uuid: 'calls',
								message: {
									role: 'assistant',
									content: [
										{ type: 'text', text: 'Keep this text' },
										...calls.map((id) => ({ type: 'tool_use', id, name: 'Read', input: {} })),
									],
								},
							},
							{
								type: 'user',
								uuid: 'result',
								message: {
									role: 'user',
									content: [{ type: 'tool_result', tool_use_id: 'completed', content: 'ok' }],
								},
							},
						]
					: [
							{
								type: 'response_item',
								payload: {
									type: 'message',
									role: 'assistant',
									content: [{ type: 'output_text', text: 'Keep this text' }],
								},
							},
							...calls.map((call_id) => ({
								type: 'response_item',
								payload: {
									type: 'custom_tool_call',
									call_id,
									name: 'Read',
									input: 'synthetic',
								},
							})),
							{
								type: 'response_item',
								payload: { type: 'custom_tool_call_output', call_id: 'completed', output: 'ok' },
							},
						];
			const bundle = extractNativeConversation(
				{ ...identity, provider },
				't',
				's',
				Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n'))
			);
			expect(bundle.limitations.some((l) => l.severity === 'block')).toBe(false);
			expect(bundle.limitations.filter((l) => l.code === 'interrupted-tool-call-dropped')).toEqual([
				expect.objectContaining({
					severity: 'warning',
					message: expect.stringContaining('stopped-one, stopped-two'),
				}),
			]);
			for (const destination of ['claude-code', 'codex'] as const) {
				const projected = projectConversation(bundle, destination, 'destination');
				const serialized = JSON.stringify(projected);
				expect(serialized).toContain('Keep this text');
				expect(serialized).not.toContain('stopped-one');
				expect(serialized).not.toContain('stopped-two');
				if (destination === 'codex') {
					expect(projected.map((r) => r.item.type)).toEqual([
						'message',
						provider === 'codex' ? 'custom_tool_call' : 'function_call',
						provider === 'codex' ? 'custom_tool_call_output' : 'function_call_output',
					]);
					expect(projected[1].item.call_id).toBe('completed');
					expect(projected[2].item.call_id).toBe('completed');
				} else {
					expect(
						projected.flatMap((r) => (r.item.message as { content: unknown[] }).content)
					).toEqual([
						{ type: 'text', text: 'Keep this text' },
						{
							type: 'tool_use',
							id: 'completed',
							name: 'Read',
							input: provider === 'codex' ? { input: 'synthetic' } : {},
						},
						{ type: 'tool_result', tool_use_id: 'completed', content: 'ok' },
					]);
				}
			}
		}
	);
	// Pedsidian: a Codex tool output carried as `input_text` parts made Claude answer every later
	// turn of the tab with "Input tag 'input_text' found using 'type' does not match".
	it("writes a Codex tool output as Claude's own tool_result blocks", () => {
		const rows = [
			{
				type: 'response_item',
				payload: { type: 'function_call', call_id: 'c', name: 'shell', arguments: '{}' },
			},
			{
				type: 'response_item',
				payload: {
					type: 'function_call_output',
					call_id: 'c',
					output: [
						{ type: 'input_text', text: 'listing' },
						{ type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
					],
				},
			},
		];
		const bundle = extractNativeConversation(
			{ ...identity, provider: 'codex' },
			't',
			's',
			Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n'))
		);
		const projected = projectConversation(bundle, 'claude-code', 'destination');
		const result = projected
			.flatMap((r) => (r.item.message as { content: Array<Record<string, unknown>> }).content)
			.find((block) => block.type === 'tool_result');
		expect(result?.content).toEqual([
			{ type: 'text', text: 'listing' },
			{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
		]);
		expect(JSON.stringify(projected)).not.toMatch(/input_text|input_image/);
	});
	it('keeps a tool output Claude cannot hold as text, never as a foreign block', () => {
		expect(claudeToolResultContent('plain')).toBe('plain');
		expect(claudeToolResultContent(null)).toBe('');
		expect(claudeToolResultContent({ exit: 0 })).toBe('{"exit":0}');
		expect(
			claudeToolResultContent([
				{ type: 'output_text', text: 'done' },
				{ type: 'input_image', image_url: 'https://example.invalid/remote.png' },
			])
		).toEqual([
			{ type: 'text', text: 'done' },
			{
				type: 'text',
				text: '{"image_url":"https://example.invalid/remote.png","type":"input_image"}',
			},
		]);
	});
	it('builds new Claude parent relationships without foreign reasoning signatures', () => {
		const bytes = Buffer.from(
			[
				{
					type: 'response_item',
					payload: {
						type: 'message',
						id: 'one',
						role: 'user',
						content: [{ type: 'input_text', text: 'same' }],
					},
				},
				{
					type: 'response_item',
					payload: {
						type: 'message',
						id: 'two',
						role: 'assistant',
						content: [{ type: 'output_text', text: 'same' }],
					},
				},
			]
				.map((r) => JSON.stringify(r))
				.join('\n')
		);
		const bundle = extractNativeConversation(
			{ ...identity, provider: 'codex', version: '0.162.1' },
			't',
			's',
			bytes
		);
		const rows = projectConversation(bundle, 'claude-code', 'new-native');
		expect(rows[0].item.parentUuid).toBeNull();
		expect(rows[1].item.parentUuid).toBe(rows[0].id);
		expect(rows.every((r) => r.item.sessionId === 'new-native')).toBe(true);
		expect(rows.every((r) => r.item.version === '2.1.296')).toBe(true);
		expect(createTranslationRegistry().get('copilot-cli')).toBeUndefined();
	});
	it('refuses broad imports before sending RPC', async () => {
		const rpc = { request: vi.fn(), onNotification: vi.fn() } as unknown as TranslationRpc;
		await expect(
			importSelectedCodexResources(rpc, '/project', [
				{ cwd: '', itemType: 'MEMORY', description: 'unsafe', details: { memory: [] } },
			])
		).rejects.toThrow('Unsafe broad');
		expect(rpc.request).not.toHaveBeenCalled();
	});
	it('awaits asynchronous completion even when it arrives before the import response', async () => {
		let listener!: (method: string, params: unknown) => void;
		const remove = vi.fn();
		const rpc: TranslationRpc = {
			onNotification: (fn) => {
				listener = fn;
				return remove;
			},
			request: async <T>() => {
				listener('externalAgentConfig/import/completed', {
					importId: 'i',
					itemTypeResults: [{ itemType: 'MEMORY', successes: [], failures: [] }],
				});
				return { importId: 'i' } as T;
			},
		};
		const result = await importSelectedCodexResources(rpc, '/project', [
			{
				cwd: '/project',
				itemType: 'MEMORY',
				description: 'selected',
				details: { memory: ['topic.md'] },
			},
		]);
		expect(result.importId).toBe('i');
		expect(remove).toHaveBeenCalled();
	});
	it('reads all native history pages and detects a repeated cursor', async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce({ data: [{ id: 'a' }], nextCursor: 'next' })
			.mockResolvedValueOnce({ data: [{ id: 'b' }] });
		expect(
			await readCodexThreadItems({ request, onNotification: () => () => {} }, 'native')
		).toEqual([{ id: 'a' }, { id: 'b' }]);
		expect(request.mock.calls[1][1].cursor).toBe('next');
	});
});

// Sanitized Grok fixtures: temp accounts and projects only, synthetic text.
describe('Grok native reader, projection and staging', () => {
	const grokVersion = TRANSLATION_PROVIDER_VERSIONS.grok.testedVersions[0];
	async function grokFixture() {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'translation-grok-')));
		const projectRoot = path.join(root, 'project');
		await fs.mkdir(projectRoot);
		const account = (name: string) => ({
			provider: 'grok' as const,
			version: grokVersion,
			accountRoot: path.join(root, name),
			projectRoot,
		});
		const writeSession = async (
			accountRoot: string,
			sessionId: string,
			rows: unknown[],
			summary: Record<string, unknown> = {
				info: { id: sessionId, cwd: projectRoot },
				chat_format_version: 1,
			}
		) => {
			const dir = path.join(accountRoot, 'sessions', encodeGrokCwdDirname(projectRoot)!, sessionId);
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary));
			await fs.writeFile(
				path.join(dir, 'chat_history.jsonl'),
				rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
			);
			return dir;
		};
		return { root, projectRoot, account, writeSession };
	}

	it('reads only the selected account and refuses missing, unsafe and escaping sessions', async () => {
		const { root, account, writeSession } = await grokFixture();
		try {
			const a = account('grok-a');
			const b = account('grok-b');
			await writeSession(a.accountRoot, 'sess', [{ type: 'user', content: 'from account A' }]);
			await writeSession(b.accountRoot, 'sess', [{ type: 'user', content: 'from account B' }]);
			await fs.writeFile(path.join(a.accountRoot, 'auth.json'), 'SYNTHETIC-CREDENTIAL');
			const readA = await readGrokSessionSnapshot(a, 'sess');
			const readB = await readGrokSessionSnapshot(b, 'sess');
			const conversationA = extractGrokConversation(a, 'tab', 'sess', readA.bytes);
			const conversationB = extractGrokConversation(b, 'tab', 'sess', readB.bytes);
			expect(conversationA.records[0].blocks).toEqual([{ kind: 'text', text: 'from account A' }]);
			expect(conversationB.records[0].blocks).toEqual([{ kind: 'text', text: 'from account B' }]);
			expect(conversationA.limitations.filter((l) => l.severity === 'block')).toEqual([]);
			expect(readA.transcriptPath.startsWith(a.accountRoot + path.sep)).toBe(true);
			expect(readA.bytes.toString()).not.toContain(
				Buffer.from('SYNTHETIC-CREDENTIAL').toString('base64')
			);
			await expect(readGrokSessionSnapshot(a, 'absent')).rejects.toThrow('missing');
			await expect(readGrokSessionSnapshot(a, '../sess')).rejects.toThrow('Unsafe');
			await expect(
				readGrokSessionSnapshot({ ...a, provider: 'claude-code' as never }, 'sess')
			).rejects.toThrow('Not a Grok');

			// A sessions folder linked to another account reads nothing from it.
			const c = account('grok-c');
			await fs.mkdir(c.accountRoot);
			await fs.symlink(
				path.join(b.accountRoot, 'sessions'),
				path.join(c.accountRoot, 'sessions'),
				'junction'
			);
			await expect(readGrokSessionSnapshot(c, 'sess')).rejects.toThrow('symlink');
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(!canCreateFileSymlink)(
		'never follows a transcript linked to a file outside the account',
		async () => {
			const { root, account, writeSession } = await grokFixture();
			try {
				const a = account('grok-a');
				const outside = path.join(root, 'outside.jsonl');
				await fs.writeFile(outside, '{"type":"user","content":"SYNTHETIC-OUTSIDE"}\n');
				const linked = await writeSession(a.accountRoot, 'linked', []);
				await fs.rm(path.join(linked, 'chat_history.jsonl'));
				await fs.symlink(outside, path.join(linked, 'chat_history.jsonl'));
				await expect(readGrokSessionSnapshot(a, 'linked')).rejects.toThrow('symlink');
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	);

	it('stages a Claude conversation as a new Grok session that reads back with linkage intact', async () => {
		const { root, projectRoot, account } = await grokFixture();
		try {
			const destination = account('grok-dest');
			const claude = extractNativeConversation(
				{ ...identity, projectRoot },
				'tab',
				'source',
				Buffer.from(
					[
						{ type: 'user', uuid: 'u1', message: { role: 'user', content: 'please read' } },
						{
							type: 'assistant',
							uuid: 'a1',
							message: {
								role: 'assistant',
								content: [
									{ type: 'thinking', thinking: 'SYNTHETIC-THINKING', signature: 'SYNTHETIC-SIG' },
									{ type: 'text', text: 'reading' },
									{ type: 'tool_use', id: 'toolu_dup_safe', name: 'Read', input: { p: 1 } },
								],
							},
						},
						{
							type: 'user',
							uuid: 'u2',
							message: {
								role: 'user',
								content: [
									{
										type: 'tool_result',
										tool_use_id: 'toolu_dup_safe',
										is_error: true,
										content: [{ type: 'text', text: 'denied' }],
									},
								],
							},
						},
					]
						.map((r) => JSON.stringify(r))
						.join('\n')
				)
			);
			const intents: number[] = [];
			const context = {
				operationId: 'operation',
				destination,
				recordIntent: async (mapping: { artifacts: { created: boolean }[] }) => {
					intents.push(mapping.artifacts.filter((a) => a.created).length);
				},
			};
			await expect(grokTranslationAdapter.stage(claude, context)).rejects.toThrow('model');
			await expect(fs.readdir(destination.accountRoot)).rejects.toThrow();
			const mapping = await grokTranslationAdapter.stage(claude, {
				...context,
				destinationModel: 'synthetic-grok-model',
			});
			expect(intents).toEqual([0, 1, 2]);
			const staged = await readGrokSessionSnapshot(destination, mapping.destinationSessionId);
			const back = extractGrokConversation(
				destination,
				'tab',
				mapping.destinationSessionId,
				staged.bytes
			);
			expect(back.records.map((r) => r.role)).toEqual(['user', 'assistant', 'user']);
			expect(back.records[1].blocks).toContainEqual(
				expect.objectContaining({ kind: 'tool-call', callId: 'toolu_dup_safe', input: '{"p":1}' })
			);
			expect(back.records[2].blocks[0]).toEqual({
				kind: 'tool-result',
				callId: 'toolu_dup_safe',
				output: 'denied',
			});
			expect(back.limitations.filter((l) => l.severity === 'block')).toEqual([]);
			const written = await fs.readFile(staged.transcriptPath, 'utf8');
			for (const forbidden of ['SYNTHETIC-THINKING', 'SYNTHETIC-SIG', 'model_id', 'is_error'])
				expect(written).not.toContain(forbidden);
			expect(Object.keys(mapping.lineage)).toHaveLength(3);
			if (process.platform !== 'win32')
				expect((await fs.stat(staged.transcriptPath)).mode & 0o777).toBe(0o600);
			// A second stage never reuses the first session directory.
			const again = await grokTranslationAdapter.stage(claude, {
				...context,
				destinationModel: 'synthetic-grok-model',
			});
			expect(again.destinationSessionId).not.toBe(mapping.destinationSessionId);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it('refuses to project content Grok cannot hold and validates staged rows strictly', () => {
		const conversation = (blocks: unknown[], artifacts: unknown[] = []) =>
			({
				tabId: 'tab',
				nativeSessionId: 'source',
				identity,
				records: [
					{
						origin: { provider: 'claude-code', account: 'a', sessionId: 's', eventId: 'e' },
						nativeId: 'e',
						sequence: 0,
						role: 'user',
						blocks,
						semanticHash: 'h',
					},
				],
				artifacts,
				limitations: [],
			}) as never;
		const pdf = translationArtifact('attachment', 'doc', 'doc.bin', Buffer.from('%PDF'));
		expect(() =>
			projectGrokConversation(
				conversation(
					[{ kind: 'attachment', artifactId: pdf.id, mediaType: 'application/pdf' }],
					[pdf]
				)
			)
		).toThrow('inline image');
		expect(() =>
			projectGrokConversation(
				conversation([{ kind: 'attachment', artifactId: 'gone', mediaType: 'image/png' }])
			)
		).toThrow('Missing or corrupt attachment');
		expect(() =>
			projectGrokConversation(conversation([{ kind: 'tool-result', output: 'x' }]))
		).toThrow('call ID');
		expect(projectGrokConversation(conversation([{ kind: 'opaque', native: {} }]))).toEqual([]);
		for (const row of [
			{ type: 'user', content: [{ type: 'text', text: 'x' }], model_id: 'm' },
			{ type: 'user', content: [] },
			{ type: 'user', content: [{ type: 'image', url: 'https://example.invalid/a.png' }] },
			{ type: 'assistant', content: 'x', tool_calls: [] },
			{ type: 'assistant', content: 'x', tool_calls: [{ id: 'c', name: 'n', arguments: {} }] },
			{ type: 'tool_result', tool_call_id: '', content: 'x' },
			{
				type: 'tool_result',
				tool_call_id: 'c',
				content: 'x',
				images: [{ type: 'text', text: 'x' }],
			},
			{ type: 'reasoning', content: 'x' },
		])
			expect(grokStagedRowProblem(row)).not.toBeNull();
		expect(grokStagedRowProblem({ type: 'assistant', content: '' })).toBeNull();
	});

	it('plans Grok directions with explicit limitations and blocks unknown versions and long paths', () => {
		const registry = createTranslationRegistry();
		const claude = extractNativeConversation(
			identity,
			'tab',
			'source',
			Buffer.from(
				[
					{
						type: 'user',
						uuid: 'u1',
						timestamp: '2026-01-01T00:00:00Z',
						message: { role: 'user', content: 'hi' },
					},
					{
						type: 'assistant',
						uuid: 'a1',
						message: {
							role: 'assistant',
							content: [
								{
									type: 'image',
									source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
								},
								{ type: 'tool_use', id: 't1', name: 'Run', input: {} },
							],
						},
					},
					{
						type: 'user',
						uuid: 'u2',
						message: {
							role: 'user',
							content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'no' }],
						},
					},
				]
					.map((r) => JSON.stringify(r))
					.join('\n')
			)
		);
		const grok = {
			provider: 'grok' as const,
			version: grokVersion,
			accountRoot: '/isolated/grok',
			projectRoot: '/isolated/project',
		};
		const plan = (destination: typeof grok, conversations = [claude], source = identity) =>
			planTranslation({
				agentId: 'agent',
				source,
				destination,
				scope: { projectKnowledge: false, selectedUserResources: [] },
				conversations,
				registry,
			} as never);
		const ready = plan(grok);
		expect(ready.status).toBe('ready');
		expect(ready.verification).toBe('unverified');
		expect(ready.limitations.map((l) => l.code)).toEqual(
			expect.arrayContaining([
				'assistant-attachment-projection',
				'tool-error-flag-lost',
				'source-timestamps-dropped',
				'grok-native-replay-absent',
				'grok-search-index-unaffected',
				'grok-remote-session-sync-unverified',
				'unverified-native-resume',
			])
		);
		const longCwd = plan({ ...grok, projectRoot: '/' + 'd'.repeat(300) });
		expect(longCwd.status).toBe('blocked');
		expect(longCwd.limitations).toContainEqual(
			expect.objectContaining({ code: 'grok-long-cwd-unsupported', severity: 'block' })
		);
		const unknown = plan({ ...grok, version: '9.9.9' });
		expect(unknown.limitations).toContainEqual(
			expect.objectContaining({ code: 'unknown-version', severity: 'block' })
		);
		expect(unknown.limitations).toContainEqual(
			expect.objectContaining({ code: 'unsupported-direction', severity: 'block' })
		);
		// Extractors report per record: a long transcript must not make the plan's list as long.
		const repeated = (count: number, lastMessage: string, tabId?: string) => {
			const limitations = Array.from({ length: count }, (_, i) => ({
				code: 'repeated',
				severity: 'warning' as const,
				...(tabId && { tabId }),
				message: i === count - 1 ? lastMessage : `Opaque content at line:${i}.`,
			}));
			return plan(grok, [{ ...claude, limitations }]).limitations.filter(
				(l) => l.code === 'repeated'
			);
		};
		expect(repeated(5, 'last', 'tab')).toHaveLength(5);
		const folded = repeated(5000, 'last', 'tab');
		expect(folded).toEqual([
			{
				code: 'repeated',
				severity: 'warning',
				tabId: 'tab',
				message: '5,000 like this, the first: Opaque content at line:0.',
				digest: expect.any(String),
			},
		]);
		// Consent compares whole entries, so a change to a member that is not shown must alter it.
		expect(repeated(5000, 'last', 'tab')).toEqual(folded);
		expect(repeated(5000, 'changed', 'tab')).not.toEqual(folded);
		// A limitation tied to no tab names a resource the user consents to: always listed.
		expect(repeated(50, 'last')).toHaveLength(50);
		// Grok to Grok on another account has no declared contract.
		const sameProvider = plan({ ...grok, accountRoot: '/isolated/grok-b' }, [claude], grok);
		expect(sameProvider.limitations).toContainEqual(
			expect.objectContaining({ code: 'unsupported-direction' })
		);
	});
});
