import * as os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	PianolaNewTabDispatch,
	pianolaNewTabSpawns,
	type PianolaNewTabRequest,
} from '../../../main/pianola/pianola-new-tab-dispatch';
import { createPianolaFsStore } from '../../../shared/pianola/fs-store';
import type { PianolaScopeSnapshot } from '../../../shared/pianola/pianola-scope-cycle';
import type { NewAITabWithPromptCallback } from '../../../shared/pianola/pianola-dispatch';
import * as promptManager from '../../../main/prompt-manager';
import * as tabHandlers from '../../../main/web-server/handlers/messageHandlers/tabs';
import * as supervision from '../../../main/web-server/handlers/messageHandlers/dispatchSupervision';
import { handleSendCommand } from '../../../main/web-server/handlers/messageHandlers/commands';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../main/web-server/handlers/messageHandlers/types';
import { NativeCurrentTurns, nativeCurrentTurns } from '../../../main/pianola/current-turn';
import { AgentRunCaptureService } from '../../../main/agent-run/capture-service';
import { migratePianolaLegacyWatches } from '../../../main/pianola/pianola-legacy-migration';
import { generateUUID } from '../../../shared/uuid';

const directories: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const root = os.tmpdir();
	fs.mkdirSync(root, { recursive: true });
	const dir = fs.mkdtempSync(path.join(root, 'native-new-tab-'));
	directories.push(dir);
	const store = createPianolaFsStore({ resolveDir: () => dir, indent: 2, trailingNewline: true });
	const scopeId = generateUUID();
	store.writeSupervisorTargets([
		{
			id: scopeId,
			kind: 'watch-scope',
			enabled: true,
			createdAt: 1,
			managerAgentId: 'manager',
			selection: {
				label: 'Workers',
				mode: 'agents-and-groups',
				agentIds: ['worker'],
				groupIds: [],
				excludedAgentIds: [],
			},
		},
	]);
	const snapshot: PianolaScopeSnapshot = {
		complete: true,
		capturedAt: 100,
		owners: [{ id: 'worker', cwd: process.cwd(), isPianola: false, remote: false, groupId: null }],
		tabs: [],
	};
	const client = { cliAuthenticated: true };
	const controller = new AbortController();
	const caller = {
		run: { agentId: 'manager', tabId: 'manager-tab', spawnGeneration: generateUUID() },
		signal: controller.signal,
		unattended: true,
		assertActive() {
			if (controller.signal.aborted) throw new Error('Revoked');
		},
	};
	const request: PianolaNewTabRequest = {
		dispatchId: generateUUID(),
		targetAgentId: 'worker',
		prompt: 'Implement the task',
		background: true,
		hidden: true,
	};
	const key = `worker-ai-${request.dispatchId}`;
	const events: string[] = [];
	const newTab = vi.fn<NewAITabWithPromptCallback>(
		async (_agent, prompt, _background, _hidden, _chain, _routing, control) => {
			if (control?.phase === 'prepare') {
				expect(prompt).toBe('');
				expect(() => pianolaNewTabSpawns.claim(key)).toThrow('DispatchAdmissionPending');
				if (!snapshot.tabs.length)
					snapshot.tabs.push({
						agentId: 'worker',
						tabId: control.tabId,
						createdAt: 99,
						busy: false,
						paused: false,
						consult: false,
						ephemeral: false,
						cursorAvailable: true,
						cursor: null,
					});
				events.push('prepared');
				return { success: true, tabId: control.tabId };
			}
			expect(control?.phase).toBe('release');
			expect(store.readScopeCheckpoint(scopeId)?.tabs[0].baseline).toBeNull();
			expect(store.readDispatchAdmission(request.dispatchId)?.outcome).toBe('unknown');
			expect(events).toContain('callback');
			const guard = pianolaNewTabSpawns.claim(key, control?.dispatchId);
			guard();
			events.push('spawn');
			pianolaNewTabSpawns.captured(key, 'actual-spawn-generation', control?.dispatchId);
			pianolaNewTabSpawns.started(key, undefined, control?.dispatchId);
			// First worker question can arrive before the renderer ack.
			snapshot.tabs[0].cursor = { id: 'first-question', count: 1, textLength: 20 };
			return { success: true, tabId: control?.tabId };
		}
	);
	const deps = {
		store,
		callers: { resolve: (c: object) => (c === client ? caller : undefined) },
		featureEnabled: () => true,
		snapshot: () => snapshot,
		ruleSetRevision: () => 'rules-1',
		newTab,
		onReconcileError: vi.fn(),
	};
	const adapter = new PianolaNewTabDispatch(deps);
	const arm = vi.fn(() => {
		events.push('callback');
		return 'callback-1';
	});
	return {
		dir,
		store,
		scopeId,
		snapshot,
		client,
		request,
		key,
		newTab,
		deps,
		adapter,
		arm,
		events,
	};
}

describe('native new-tab Pianola admission adapter', () => {
	it('keeps the consult chain separate from routing and native admission control', async () => {
		const f = fixture();
		const chain = { chainId: 'chain', depth: 2 };
		const request = { ...f.request, consultChain: chain, mentionRouting: 'parallel' as const };
		await f.adapter.run(f.client, request, f.arm);
		for (const phase of ['prepare', 'release'])
			expect(f.newTab).toHaveBeenCalledWith(
				'worker',
				phase === 'prepare' ? '' : request.prompt,
				true,
				true,
				chain,
				'parallel',
				{ phase, dispatchId: request.dispatchId, tabId: request.dispatchId }
			);
	});

	it.each([
		'valid',
		'restart',
		'revision',
		'revision-before-release',
		'revision-before-spawn',
		'runtime-after-row',
		'runtime-after-claim',
		'row-edited',
		'order-changed',
		'provider-rebound',
		'media-edited',
		'nonstart-after-ack',
		'changed-binding',
		'unverified',
		'image-only',
		'wrong-text',
		'missing-boundary',
		'missing-capture',
		'paused',
		'unmarked',
	] as const)(
		'manager dispatch from a migrated incomplete tab fences the actual spawn: %s',
		async (mode) => {
			const f = fixture();
			const scope = f.store.readSupervisorTargets()[0];
			scope.delegationPolicy = {
				version: 1,
				revision: 1,
				enabled: true,
				managerAgentId: 'manager',
				coverage: 'selected-agents',
				ruleSetRevision: 'rules-1',
			};
			f.snapshot.owners.push({ id: 'manager', cwd: process.cwd(), isPianola: true, remote: false });
			f.store.writeSupervisorTargets([
				{
					id: 'legacy',
					enabled: true,
					kind: 'watch',
					createdAt: 1,
					agentId: 'worker',
					tabId: 'restored',
				},
			]);
			const tabId = 'restored';
			const key = `worker-ai-${tabId}`;
			const binding = {
				agentId: 'worker',
				tabId,
				createdAt: 90,
				provider: 'codex',
				agentSessionId: null,
				open: true,
			};
			nativeCurrentTurns.setEnabled(true);
			const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
			let sequence = 0;
			const publish = (
				native: NativeCurrentTurns,
				rows: Array<{
					id: string;
					source: 'user' | 'ai';
					text: string;
					timestamp: number;
					images?: string[];
				}>,
				orderIds: string[],
				snapshot = false,
				runtime: Record<string, unknown> = { state: 'idle' }
			) =>
				native.commit({
					sessionId: 'worker',
					tabId,
					field: 'logs',
					snapshot,
					upserts: rows,
					orderIds,
					removedIds: [],
					runtime,
					observation: {
						sourceGeneration: 'renderer',
						sequence: ++sequence,
						createdAt: 90,
						provider: 'codex',
					},
				});
			const history = {
				id: 'historical',
				source: 'ai' as const,
				timestamp: 1,
				text: 'Old question',
			};
			const previous = mode === 'restart' ? new NativeCurrentTurns() : nativeCurrentTurns;
			publish(previous, [history], [history.id], true);
			const mark = previous.read(binding).cursor;
			f.snapshot.tabs.push({
				...binding,
				cursorAvailable: false,
				cursor: null,
				historicalHandover: mark,
				busy: false,
				paused: false,
				consult: false,
				ephemeral: false,
			});
			try {
				expect(
					await migratePianolaLegacyWatches(scope, {
						store: f.store,
						snapshot: () => f.snapshot,
						canFence: () => true,
						featureEnabled: () => true,
					})
				).toMatchObject({ status: 'migrated' });
				const updateCursor = () => {
					f.snapshot.tabs[0].historicalHandover = nativeCurrentTurns.read(binding).cursor;
				};
				if (mode === 'restart') {
					sequence = 0;
					publish(nativeCurrentTurns, [history], [history.id], true);
					updateCursor();
					expect(f.snapshot.tabs[0].historicalHandover?.generation).not.toBe(mark.generation);
				}
				if (mode === 'revision') {
					publish(nativeCurrentTurns, [], []);
					updateCursor();
				}
				if (mode === 'unverified') delete f.snapshot.tabs[0].historicalHandover;
				if (mode === 'changed-binding') {
					f.snapshot.tabs[0].historicalHandover = { ...mark, agentSessionId: 'other-session' };
					f.snapshot.tabs[0].agentSessionId = 'other-session';
				}
				if (mode === 'revision-before-release') {
					const write = f.store.writeDispatchAdmission;
					vi.spyOn(f.store, 'writeDispatchAdmission').mockImplementation((record) => {
						write(record);
						if (record.phase === 'enrolled') {
							publish(nativeCurrentTurns, [], []);
							updateCursor();
						}
					});
				}
				const spawn = vi.fn();
				let refuseAfterAck: (() => void) | undefined;
				const hasImage = mode === 'image-only' || mode === 'media-edited';
				const imagePrompt = 'Describe this fixture image';
				const executeCommand = vi.fn(async (_agent: string, command: string) => {
					if (mode === 'image-only') expect(command).toBe('');
					const submitted = {
						id: 'submitted',
						source: 'user' as const,
						timestamp: 2,
						text:
							mode === 'wrong-text'
								? 'Different task'
								: mode === 'image-only'
									? imagePrompt
									: command,
						...(hasImage && { images: [image] }),
					};
					if (mode === 'revision-before-spawn') publish(nativeCurrentTurns, [], []);
					publish(nativeCurrentTurns, [submitted], [history.id, submitted.id]);
					// The renderer publishes an independent runtime patch with empty transcript arrays.
					if (mode === 'runtime-after-row')
						publish(nativeCurrentTurns, [], [], false, {
							state: 'busy',
							statusMessage: 'Preparing',
						});
					if (mode === 'row-edited')
						publish(nativeCurrentTurns, [{ ...submitted, text: 'Different task' }], [submitted.id]);
					if (mode === 'media-edited')
						publish(
							nativeCurrentTurns,
							[{ ...submitted, images: ['other-image'] }],
							[submitted.id]
						);
					if (mode === 'order-changed')
						publish(
							nativeCurrentTurns,
							[{ ...history, id: 'inserted' }],
							['inserted', submitted.id]
						);
					if (mode === 'provider-rebound')
						publish(nativeCurrentTurns, [], [], false, { agentSessionId: 'other-session' });
					if (mode === 'nonstart-after-ack') {
						refuseAfterAck = () => {
							expect(() => pianolaNewTabSpawns.claim(key, f.request.dispatchId)).toThrow(
								'DispatchHandoverBoundaryMissing'
							);
						};
						return { accepted: true };
					}
					if (mode === 'paused') f.snapshot.tabs[0].paused = true;
					let guard;
					try {
						guard = pianolaNewTabSpawns.claim(
							key,
							f.request.dispatchId,
							undefined,
							mode === 'missing-boundary' ? undefined : 'submitted'
						);
						if (mode === 'runtime-after-claim')
							publish(nativeCurrentTurns, [], [], false, {
								state: 'busy',
								statusMessage: 'Starting',
							});
						guard();
					} catch {
						guard?.notStarted();
						return { accepted: mode === 'wrong-text' }; // A renderer acknowledgement can precede native refusal.
					}
					spawn();
					if (mode !== 'missing-capture') {
						const capture = new AgentRunCaptureService({
							getAgentRun: () => undefined,
							upsertAgentRun: (run) => run,
							appendAgentRunEvent: (event) => event,
							findActiveRunBySession: () => undefined,
						});
						const run = capture.captureSpawn({
							sessionId: key,
							toolType: 'codex',
							cwd: process.cwd(),
							transcriptBoundaryId: 'submitted',
							nativeTabSession: { agentId: 'worker', tabId, createdAt: 90 },
						})!;
						nativeCurrentTurns.begin(run, 'submitted');
						pianolaNewTabSpawns.captured(key, run.id, f.request.dispatchId);
					}
					pianolaNewTabSpawns.started(key, undefined, f.request.dispatchId);
					return { accepted: true };
				});
				const adapter = new PianolaNewTabDispatch({ ...f.deps, executeCommand });
				const request = { ...f.request, targetTabId: tabId, ...(hasImage && { images: [image] }) };
				await expect(adapter.runExisting({}, request, f.arm)).rejects.toThrow(
					'CallerRunUnavailable'
				);
				if (mode === 'unmarked') {
					const checkpoint = f.store.readScopeCheckpoint(f.scopeId)!;
					delete checkpoint.tabs[0].handover;
					f.store.writeScopeCheckpoint(checkpoint);
				}
				if (
					['unmarked', 'unverified', 'changed-binding', 'revision-before-release'].includes(mode)
				) {
					await expect(adapter.runExisting(f.client, request, f.arm)).rejects.toThrow(
						'DispatchBaselineUnavailable'
					);
					expect(executeCommand).not.toHaveBeenCalled();
					return;
				}
				let outcome: string | undefined;
				if (mode === 'image-only') {
					vi.stubEnv('MAESTRO_USER_DATA', f.dir);
					vi.spyOn(promptManager, 'getPrompt').mockReturnValue(imagePrompt);
					vi.spyOn(tabHandlers, 'newTabAdmission').mockReturnValue(adapter);
					vi.spyOn(supervision, 'dispatchSupervision').mockReturnValue({ managed: true });
					const send = vi.fn();
					const ctx = {
						send,
						callbacks: { getSessionDetail: () => ({ state: 'idle', inputMode: 'ai' }) },
					} as unknown as MessageHandlerContext;
					handleSendCommand(ctx, f.client as WebClient, {
						type: 'send_command',
						sessionId: 'worker',
						tabId,
						inputMode: 'ai',
						dispatchId: f.request.dispatchId,
						images: [image],
						background: true,
					});
					await vi.waitFor(() => expect(send).toHaveBeenCalled());
					const result = send.mock.calls[0][1];
					expect(result).toMatchObject({ type: 'command_result', success: true });
					outcome = result.admission.outcome;
				} else {
					outcome = (await adapter.runExisting(f.client, request, f.arm)).receipt.outcome;
				}
				const accepted = [
					'valid',
					'restart',
					'revision',
					'image-only',
					'runtime-after-row',
					'runtime-after-claim',
				].includes(mode);
				const uncertain = mode === 'missing-capture' || mode === 'nonstart-after-ack';
				expect(executeCommand).toHaveBeenCalledOnce();
				expect(spawn).toHaveBeenCalledTimes(accepted || mode === 'missing-capture' ? 1 : 0);
				expect(outcome).toBe(accepted ? 'accepted' : uncertain ? 'unknown' : 'rejected');
				if (refuseAfterAck) {
					refuseAfterAck();
					await vi.waitFor(() =>
						expect(f.store.readDispatchAdmission(f.request.dispatchId)?.outcome).toBe('rejected')
					);
					expect((await adapter.runExisting(f.client, request, f.arm)).receipt.outcome).toBe(
						'rejected'
					);
					expect(executeCommand).toHaveBeenCalledOnce();
				}
				expect(f.store.readScopeCheckpoint(f.scopeId)?.tabs[0].handover).toEqual(mark);
			} finally {
				pianolaNewTabSpawns.cancelHold('worker', tabId);
				nativeCurrentTurns.setEnabled(false);
			}
		}
	);

	it.each([false, true])(
		'releases an existing-tab fence only after proven nonstart: %s',
		async (changed) => {
			const f = fixture();
			const tabId = 'existing';
			f.snapshot.tabs.push({
				agentId: 'worker',
				tabId,
				createdAt: 99,
				busy: false,
				paused: false,
				consult: false,
				ephemeral: false,
				cursorAvailable: true,
				cursor: null,
			});
			const executeCommand = vi.fn(async () => ({ accepted: true }));
			const adapter = new PianolaNewTabDispatch({ ...f.deps, executeCommand });
			const write = f.store.writeDispatchAdmission.bind(f.store);
			vi.spyOn(f.store, 'writeDispatchAdmission').mockImplementation((record) => {
				write(record);
				if (changed && record.phase === 'released') f.snapshot.tabs[0].createdAt++;
			});
			try {
				const result = await adapter.runExisting(
					f.client,
					{ ...f.request, targetTabId: tabId },
					f.arm
				);
				expect(result.receipt.outcome).toBe(changed ? 'rejected' : 'unknown');
				expect(executeCommand).toHaveBeenCalledTimes(changed ? 0 : 1);
				expect(pianolaNewTabSpawns.isHeld('worker', tabId)).toBe(!changed);
				if (changed) expect(() => pianolaNewTabSpawns.claim('worker-ai-existing')).not.toThrow();
			} finally {
				pianolaNewTabSpawns.cancelHold('worker', tabId);
			}
		}
	);
	it('re-resolves group ownership at the native boundary even when parent identity is unchanged', async () => {
		const f = fixture();
		const scope = f.store.readSupervisorTargets()[0];
		scope.selection = {
			label: 'Group',
			mode: 'agents-and-groups',
			agentIds: [],
			groupIds: ['selected'],
			excludedAgentIds: [],
		};
		f.store.writeSupervisorTargets([scope]);
		f.snapshot.owners[0].groupId = 'selected';
		const original = f.newTab.getMockImplementation()!;
		f.newTab.mockImplementation(async (...args) => {
			if (args[6]?.phase === 'release') f.snapshot.owners[0].groupId = 'different';
			return original(...args);
		});
		const result = await f.adapter.run(f.client, f.request, f.arm);
		expect(result.receipt.outcome).toBe('unknown');
		expect(f.events).not.toContain('spawn');
	});

	it('does not adopt or lock an unrelated tab that collides with the requested ID', async () => {
		const f = fixture();
		f.snapshot.tabs.push({
			agentId: 'worker',
			tabId: f.request.dispatchId,
			createdAt: 80,
			busy: false,
			paused: false,
			consult: false,
			ephemeral: false,
			cursorAvailable: true,
			cursor: null,
		});
		await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow(
			'DispatchPrepareUnknown'
		);
		await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow(
			'DispatchPrepareUnknown'
		);
		expect(f.newTab).not.toHaveBeenCalled();
		expect(pianolaNewTabSpawns.isHeld('worker', f.request.dispatchId)).toBe(false);
	});

	it.each(['checkpoint', 'bind', 'enroll', 'callback'] as const)(
		'cleans up a persisted empty tab after %s failure so a normal send can start',
		async (failure) => {
			const f = fixture();
			if (failure === 'checkpoint')
				vi.spyOn(f.store, 'withScopeCheckpointLockAsync').mockImplementationOnce(() => {
					throw new Error('WriteFailed');
				});
			else if (failure === 'callback')
				f.arm.mockImplementationOnce(() => {
					throw new Error('WriteFailed');
				});
			else {
				const write = f.store.writeDispatchAdmission.bind(f.store);
				vi.spyOn(f.store, 'writeDispatchAdmission').mockImplementation((record) => {
					if (record.phase === (failure === 'bind' ? 'bound' : 'enrolled'))
						throw new Error('WriteFailed');
					write(record);
				});
			}
			await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow('WriteFailed');
			expect(f.snapshot.tabs).toHaveLength(1);
			expect(f.events).not.toContain('spawn');
			expect(pianolaNewTabSpawns.isHeld('worker', f.request.dispatchId)).toBe(false);
			expect(() => pianolaNewTabSpawns.claim(f.key)).not.toThrow();
		}
	);

	it('refuses markerless and foreign sends while release is delayed without consuming the fence', async () => {
		const f = fixture();
		let continueRelease!: () => void;
		const delayed = new Promise<void>((resolve) => {
			continueRelease = resolve;
		});
		let reachedRelease!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedRelease = resolve;
		});
		const original = f.newTab.getMockImplementation()!;
		f.newTab.mockImplementation(async (...args) => {
			if (args[6]?.phase === 'release') {
				reachedRelease();
				await delayed;
			}
			return original(...args);
		});
		const result = f.adapter.run(f.client, f.request, f.arm);
		await reached;
		expect(() => pianolaNewTabSpawns.claim(f.key)).toThrow('DispatchIdentityMismatch');
		expect(() => pianolaNewTabSpawns.claim(f.key, 'foreign')).toThrow('DispatchIdentityMismatch');
		expect(f.adapter.admission.status(f.client, f.request.dispatchId).outcome).toBe('unknown');
		expect(pianolaNewTabSpawns.isHeld('worker', f.request.dispatchId)).toBe(true);
		continueRelease();
		expect((await result).receipt.outcome).toBe('accepted');
		expect(f.events.filter((e) => e === 'spawn')).toHaveLength(1);
	});

	it('binds and durably enrolls the empty tab and arms the callback before a fast first turn', async () => {
		const f = fixture();
		const result = await f.adapter.run(f.client, f.request, f.arm);
		expect(result.receipt).toMatchObject({
			outcome: 'accepted',
			supervision: 'enrolled',
			targetTabId: f.request.dispatchId,
			runId: 'actual-spawn-generation',
		});
		expect(f.events).toEqual(['prepared', 'callback', 'spawn']);
		expect(f.store.readScopeCheckpoint(f.scopeId)?.tabs[0].baseline).toBeNull();
	});
	it('serializes simultaneous copies of one dispatch ID without creating or sending twice', async () => {
		const f = fixture();
		const results = await Promise.all([
			f.adapter.run(f.client, f.request, f.arm),
			f.adapter.run(f.client, f.request, f.arm),
		]);
		expect(results[0]).toEqual(results[1]);
		expect(f.newTab).toHaveBeenCalledTimes(2); // one prepare, one release
		expect(f.arm).toHaveBeenCalledOnce();
		await expect(
			f.adapter.run(f.client, { ...f.request, prompt: 'Different' }, f.arm)
		).rejects.toThrow('DispatchIntentMismatch');
	});
	it('does not send again after a lost release ack, including adapter reconstruction', async () => {
		const f = fixture();
		const original = f.newTab.getMockImplementation()!;
		f.newTab.mockImplementation(async (...args) => {
			if (args[6]?.phase === 'prepare') return original(...args);
			return { success: false, unknown: true };
		});
		const first = await f.adapter.run(f.client, f.request, f.arm);
		expect(first.receipt.outcome).toBe('unknown');
		const recovered = await new PianolaNewTabDispatch(f.deps).run(f.client, f.request, f.arm);
		expect(recovered.receipt).toEqual(first.receipt);
		expect(f.newTab).toHaveBeenCalledTimes(2);
		await f.adapter.admission.reconcile(f.request.dispatchId, 'accepted', 'late-native-run');
		expect(f.adapter.admission.status(f.client, f.request.dispatchId).runId).toBe(
			'late-native-run'
		);
	});
	it('uses the same empty address after a lost prepare confirmation', async () => {
		const f = fixture();
		const original = f.newTab.getMockImplementation()!;
		f.newTab.mockImplementationOnce(async (...args) => {
			await original(...args);
			return { success: false, unknown: true };
		});
		await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow(
			'DispatchPrepareUnknown'
		);
		expect(f.snapshot.tabs).toHaveLength(1);
		expect(pianolaNewTabSpawns.isHeld('worker', f.request.dispatchId)).toBe(true);
		expect(() => pianolaNewTabSpawns.claim(f.key)).toThrow('DispatchAdmissionPending');
		await f.adapter.run(f.client, f.request, f.arm);
		expect(f.snapshot.tabs).toHaveLength(1);
		expect(f.events.filter((e) => e === 'spawn')).toHaveLength(1);
	});
	it('blocks a pause between prepare and release without sending a prompt', async () => {
		const f = fixture();
		f.arm.mockImplementation(() => {
			f.snapshot.tabs[0].paused = true;
			return 'callback';
		});
		await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow();
		expect(f.newTab).toHaveBeenCalledTimes(1);
		expect(pianolaNewTabSpawns.isHeld('worker', f.request.dispatchId)).toBe(false);
		expect(() => pianolaNewTabSpawns.claim(f.key)).not.toThrow();
	});
	it('rechecks pause after renderer preparation at the native spawn and does not retry unknown delivery', async () => {
		const f = fixture();
		const original = f.newTab.getMockImplementation()!;
		f.newTab.mockImplementation(async (...args) => {
			if (args[6]?.phase === 'prepare') return original(...args);
			const guard = pianolaNewTabSpawns.claim(f.key, f.request.dispatchId);
			expect(() => pianolaNewTabSpawns.claim(f.key, f.request.dispatchId)).toThrow(
				'DispatchAlreadyStarting'
			);
			f.snapshot.tabs[0].paused = true;
			guard();
			return { success: true };
		});
		const result = await f.adapter.run(f.client, f.request, f.arm);
		expect(result.receipt.outcome).toBe('unknown');
		await f.adapter.run(f.client, f.request, f.arm);
		expect(f.newTab).toHaveBeenCalledTimes(2);
		expect(f.events).not.toContain('spawn');
	});
	it('fails before tab creation for feature off, foreign caller, and unavailable baseline persistence', async () => {
		const f = fixture();
		await expect(
			new PianolaNewTabDispatch({ ...f.deps, featureEnabled: () => false }).run(
				f.client,
				f.request,
				f.arm
			)
		).rejects.toThrow('PianolaFeatureOff');
		await expect(f.adapter.run({}, f.request, f.arm)).rejects.toThrow('CallerRunUnavailable');
		expect(f.newTab).not.toHaveBeenCalled();
		vi.spyOn(f.store, 'withScopeCheckpointLockAsync').mockImplementation(() => {
			throw new Error('DiskFull');
		});
		await expect(f.adapter.run(f.client, f.request, f.arm)).rejects.toThrow('DiskFull');
		expect(f.newTab).toHaveBeenCalledTimes(1);
		expect(f.events).not.toContain('spawn');
	});
});

describe('a message of the person beside one that Pianola is sending', () => {
	it('goes first, and the other one is refused instead', () => {
		pianolaNewTabSpawns.hold('a', 't');
		pianolaNewTabSpawns.arm(
			'a',
			't',
			() => {},
			() => {},
			'driven',
			{
				captured() {},
				notStarted() {},
				yields: true,
			}
		);
		expect(() => pianolaNewTabSpawns.claim('a-ai-t')).not.toThrow();
		expect(() => pianolaNewTabSpawns.claim('a-ai-t', 'driven')).toThrow('DispatchFenceUnavailable');
	});

	it('does not break into a dispatch that did not agree to it', () => {
		pianolaNewTabSpawns.hold('a', 't');
		pianolaNewTabSpawns.arm(
			'a',
			't',
			() => {},
			() => {},
			'task'
		);
		expect(() => pianolaNewTabSpawns.claim('a-ai-t')).toThrow('DispatchIdentityMismatch');
		pianolaNewTabSpawns.cancelHold('a', 't');
	});
});
