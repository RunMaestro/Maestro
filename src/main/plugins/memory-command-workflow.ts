import { untilMemoryDraftStops } from './memory-command-deadline';
import { CODEX_STARTUP_TIMEOUT_MS } from '../../shared/plugins/headless-agent-timeouts';
import type { MemoryCommandAvailability } from '../../shared/memoryCommandDraft';
import { ipcMain, type WebContents, type IpcMainInvokeEvent } from 'electron';
import {
	MemoryCommandDraftService,
	type MemoryCommandDraftDeps,
	type MemoryCommandDraftOwner,
} from './memory-command-draft';
import { readMemoryCommandSource } from '../agents/memory-command-source';
import type { MemoryTarget } from '../../shared/agentMemory';
import { generateUUID } from '../../shared/uuid';
import type { MemoryCommandCliRequest } from '../../shared/memoryCommandDraft';
import {
	isMemoryCommandDraft,
	isMemoryCommandFileSelection,
	isMemoryCommandDiagnostic,
	MEMORY_COMMAND_CLI_PREFLIGHT_MS,
	MEMORY_COMMAND_MAX_BYTES,
	validateMemoryCommandSelection,
	type MemoryCommandDraft,
	type MemoryCommandSaveResult,
} from '../../shared/memoryCommandDraft';
import {
	createCustomAICommand,
	draftCommandNameDiagnostic,
	type CustomAICommand,
} from '../../shared/customAICommands';

export const MEMORY_COMMAND_PLUGIN = 'example.memory-command-draft';
export const MEMORY_COMMAND_ACTION = 'generate';

export interface MemoryCommandWorkflowDeps extends Omit<
	MemoryCommandDraftDeps,
	'isAllowed' | 'retainPreview'
> {
	getHost: () => WebContents | undefined;
	pluginsEnabled: () => boolean;
	getAuthority: NonNullable<MemoryCommandDraftDeps['getAuthority']>;
	onAuthorizationChange?: (listener: (pluginId: string) => void) => void;
	/** Active contribution, sandbox, feature, signature, exact grants and unattended consent. */
	availability: (
		generatorAgentId: string
	) => 'available' | 'plugin-unavailable' | 'permission-denied';
	generatorAvailability: (
		agentId: string,
		signal: AbortSignal
	) => Promise<
		| { diagnostic: NonNullable<MemoryCommandAvailability['diagnostic']> }
		| { route: { endpoint: string; model: string; binding: string } }
	>;
	invoke: (requestId: string) => Promise<unknown>;
	getCommands: () => CustomAICommand[];
	saveCommands: (commands: CustomAICommand[], senderWebContentsId?: number) => Promise<boolean>;
}

/** Host identities come from authenticated transports, never renderer/plugin arguments. */
export function registerMemoryCommandWorkflow(deps: MemoryCommandWorkflowDeps) {
	const clients = new Map<string, WebContents>();
	const observed = new WeakSet<WebContents>();
	// All local CLI processes holding this boot's secret share one host principal.
	// Commands reconnect between verbs; socket close must not discard their requests.
	const cliClientId = `cli-${generateUUID()}`;
	const routeSecret = randomBytes(32);
	let routeEpoch = 0;
	// Boot-local, opaque receipt for exactly the route read in the availability call.
	const routeReceipt = (client: string, agentId: string, binding: string) =>
		createHmac('sha256', routeSecret)
			.update(canonicalJson([routeEpoch, client, agentId, binding]))
			.digest('hex');
	const matchesReceipt =
		(client: string, agentId: string, receipt: unknown) => (binding: string | undefined) =>
			!!binding &&
			typeof receipt === 'string' &&
			routeReceipt(client, agentId, binding) === receipt;
	const dispatching = new Set<string>();
	const cliSelections = new Map<string, object>();
	// The native form receives an opaque alias, never authority to choose a CLI owner.
	let editor:
		| { viewerId: string; client: string; owner: MemoryCommandDraftOwner; requestId: string }
		| undefined;
	const hostOwner = (client: string, viewerId: unknown, requestId?: string) => {
		if (editor && editor.viewerId === viewerId) {
			if (editor.client !== client || (requestId !== undefined && editor.requestId !== requestId))
				throw new Error('MemoryCommandDenied');
			return editor.owner;
		}
		return owner(client, viewerId);
	};
	const service = new MemoryCommandDraftService({
		onPluginCleanup: (id) => {
			if (id === MEMORY_COMMAND_PLUGIN) routeEpoch++;
		},
		retainPreview: (binding) => binding.hostClientId === cliClientId,
		retainSavedReceipt: (binding) => binding.hostClientId === cliClientId,
		getSource: deps.getSource,
		getAuthority: deps.getAuthority,
		getGenerator: deps.getGenerator,
		isAllowed: (binding) => {
			const host = clients.get(binding.hostClientId);
			return (
				!!host &&
				!host.isDestroyed() &&
				host === deps.getHost() &&
				binding.pluginId === MEMORY_COMMAND_PLUGIN &&
				deps.availability(binding.generatorAgentId) === 'available'
			);
		},
	});
	deps.onAuthorizationChange?.((id) => {
		if (id === MEMORY_COMMAND_PLUGIN) service.cleanupPlugin(id);
	});
	const observeHost = (host: WebContents): string => {
		const id = String(host.id);
		clients.set(id, host);
		if (!observed.has(host)) {
			observed.add(host);
			const cleanup = () => {
				routeEpoch++;
				service.cleanupClient(id);
				service.cleanupClient(cliClientId);
				clients.delete(id);
				clients.delete(cliClientId);
				editor = undefined;
			};
			host.once('destroyed', cleanup);
			host.on('render-process-gone', cleanup);
			host.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
				if (mainFrame) cleanup();
			});
		}
		return id;
	};
	const authenticate = (event: IpcMainInvokeEvent): string => {
		const host = deps.getHost();
		if (
			!host ||
			host.isDestroyed() ||
			event.sender !== host ||
			event.senderFrame !== host.mainFrame
		)
			throw new Error('MemoryCommandDenied');
		return observeHost(host);
	};
	const owner = (client: string, viewerId: unknown): MemoryCommandDraftOwner => {
		if (typeof viewerId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(viewerId))
			throw new Error('MemoryCommandInvalid');
		return { hostClientId: client, viewerId, pluginId: MEMORY_COMMAND_PLUGIN };
	};
	// Return fixed codes only; IPC errors and provider replies can contain the source.
	const handle = (verb: string, action: (client: string, ...args: unknown[]) => unknown) => {
		ipcMain.handle(`memory:command:${verb}`, async (event, ...args) => {
			try {
				return await action(authenticate(event), ...args);
			} catch (error) {
				if (error instanceof Error && isMemoryCommandDiagnostic(error.message))
					throw new Error(error.message);
				throw new Error('MemoryCommandUnavailable');
			}
		});
	};
	const availability = async (
		client: string,
		generatorId: unknown,
		budget = AbortSignal.timeout(CODEX_STARTUP_TIMEOUT_MS)
	): Promise<MemoryCommandAvailability> => {
		if (typeof generatorId !== 'string') return { status: 'permission-denied' };
		const epoch = routeEpoch;
		const generator = await untilMemoryDraftStops(budget, () =>
			deps.generatorAvailability(generatorId, budget)
		).catch(() => ({
			diagnostic: budget.aborted
				? ('MemoryCommandDeadline' as const)
				: ('MemoryCommandCredentialStore' as const),
		}));
		if ('diagnostic' in generator)
			return { status: 'generator-unavailable', diagnostic: generator.diagnostic };
		if (epoch !== routeEpoch)
			return { status: 'generator-unavailable', diagnostic: 'MemoryCommandGeneratorChanged' };
		const status = deps.availability(generatorId);
		const { route } = generator;
		return {
			status,
			...(status === 'available'
				? {
						route: {
							endpoint: route.endpoint,
							model: route.model,
							receipt: routeReceipt(client, generatorId, route.binding),
						},
					}
				: {}),
		};
	};
	handle('availability', (client, id) => availability(client, id));
	const confirmRoute = async (
		client: string,
		generatorId: string,
		receipt: unknown,
		budget: AbortSignal
	) => {
		if (deps.availability(generatorId) !== 'available') throw new Error('MemoryCommandDenied');
		if (typeof receipt !== 'string' || !/^[a-f0-9]{64}$/.test(receipt))
			throw new Error('MemoryCommandGeneratorChanged');
		const generator = await untilMemoryDraftStops(budget, async () =>
			deps.getGenerator(generatorId, budget)
		).catch(() => {
			throw new Error(budget.aborted ? 'MemoryCommandDeadline' : 'MemoryCommandGeneratorChanged');
		});
		if (!generator || !matchesReceipt(client, generatorId, receipt)(generator.binding))
			throw new Error('MemoryCommandGeneratorChanged');
		if (
			generator.agentId !== generatorId ||
			generator.provider !== 'codex' ||
			deps.availability(generatorId) !== 'available'
		)
			throw new Error('MemoryCommandDenied');
		return generator;
	};
	handle('readSource', async (_client, value, filename) => {
		const target = value as Partial<MemoryTarget> | null;
		if (
			!target ||
			typeof target.agentId !== 'string' ||
			typeof target.toolType !== 'string' ||
			typeof target.projectPath !== 'string' ||
			typeof filename !== 'string'
		)
			throw new Error('MemoryCommandInvalid');
		const source = await deps.getSource(target.agentId, target as MemoryTarget);
		if (!source || source.sourceAgentId !== target.agentId)
			throw new Error('MemoryCommandUnavailable');
		return {
			success: true,
			...(await readMemoryCommandSource(source, filename, MEMORY_COMMAND_MAX_BYTES)),
		};
	});

	const generate = async (
		binding: MemoryCommandDraftOwner,
		requestId: string,
		budget?: AbortSignal
	) => {
		service.getStatus(binding, requestId); // Ownership before any dispatch/replay handling.
		if (dispatching.has(requestId)) throw new Error('MemoryCommandInvalid');
		try {
			await service.get(binding.pluginId, requestId, budget); // Live checks; no caller-supplied text.
		} catch (error) {
			const { diagnostic } = service.getStatus(binding, requestId);
			if (diagnostic) throw new Error(diagnostic);
			throw error;
		}
		if (dispatching.has(requestId)) throw new Error('MemoryCommandInvalid');
		dispatching.add(requestId);
		const run = async () => {
			try {
				await deps.invoke(requestId);
				const result = service.getStatus(binding, requestId);
				if (!['preview', 'saving', 'saved', 'cancelled'].includes(result.status))
					service.fail(binding, requestId);
			} catch {
				// Client/plugin cleanup may already have removed the request.
				try {
					service.fail(binding, requestId);
				} catch {
					/* Already cleaned up. */
				}
			} finally {
				dispatching.delete(requestId);
			}
		};
		return { run };
	};
	handle('generate', async (client, viewerId, selection, receipt) => {
		const binding = owner(client, viewerId);
		validateMemoryCommandSelection(selection);
		const generatorId = selection.generator.agentId;
		if (deps.availability(generatorId) !== 'available') throw new Error('MemoryCommandDenied');
		let requestId: string | undefined;
		try {
			const status = await service.register(
				binding,
				selection,
				matchesReceipt(client, generatorId, receipt)
			);
			requestId = status.requestId;
			await (await generate(binding, requestId)).run();
			return service.getStatus(binding, requestId);
		} catch (error) {
			if (requestId) {
				const status = service.getStatus(binding, requestId);
				if (status.diagnostic) return status;
			}
			if (error instanceof Error && isMemoryCommandDiagnostic(error.message))
				return {
					requestId: requestId ?? selection.requestId,
					status: 'error',
					diagnostic: error.message,
				};
			throw error;
		}
	});
	const requestIdOf = (value: unknown): string => {
		if (typeof value !== 'string') throw new Error('MemoryCommandInvalid');
		return value;
	};
	handle('status', (client, viewerId, requestId) =>
		service.getStatus(hostOwner(client, viewerId, requestIdOf(requestId)), requestIdOf(requestId))
	);
	handle('close', (client, viewerId) => {
		const binding = hostOwner(client, viewerId);
		if (editor && editor.viewerId === viewerId) {
			const target = editor;
			editor = undefined;
			// A replaced CLI selection may already have removed the old request.
			try {
				service.cancelForHost(binding, target.requestId);
			} catch {
				/* Already cleaned up. */
			}
			return;
		}
		service.closeViewer(binding.hostClientId, binding.viewerId);
	});
	handle('cancel', (client, viewerId, requestId) =>
		service.cancelForHost(
			hostOwner(client, viewerId, requestIdOf(requestId)),
			requestIdOf(requestId)
		)
	);
	const save = async (
		binding: MemoryCommandDraftOwner,
		requestId: string,
		fields: unknown,
		senderWebContentsId: number | undefined,
		cliPreflight?: { signal: AbortSignal; deadlineAt: number; writeStarted: boolean }
	): Promise<MemoryCommandSaveResult> => {
		if (!isMemoryCommandDraft(fields)) throw new Error('MemoryCommandInvalid');
		const draft = { ...fields };
		let commands: CustomAICommand[] = [];
		let collision = false;
		let nameDiagnostic: ReturnType<typeof draftCommandNameDiagnostic>;
		const saved = await service.save(
			binding,
			requestId,
			async () => {
				nameDiagnostic = draftCommandNameDiagnostic(draft.command);
				if (nameDiagnostic) return false;
				const current = deps.getCommands();
				const command = createCustomAICommand(draft, current, `custom-${generateUUID()}`);
				if (!command) {
					collision = true;
					return false;
				}
				commands = [...current, command];
				if (cliPreflight) cliPreflight.writeStarted = true;
				try {
					return await deps.saveCommands(commands, senderWebContentsId);
				} catch (error) {
					if (cliPreflight) throw new Error('MemoryCommandSaveUnknown');
					throw error;
				}
			},
			draft,
			cliPreflight?.signal,
			cliPreflight?.deadlineAt
		);
		if (nameDiagnostic) return { requestId, status: 'invalid-name', diagnostic: nameDiagnostic };
		return saved
			? { requestId, status: 'saved', commands }
			: { requestId, status: collision ? 'collision' : 'retry' };
	};
	handle('save', (client, viewerId, requestId, draft) =>
		save(
			hostOwner(client, viewerId, requestIdOf(requestId)),
			requestIdOf(requestId),
			draft,
			Number(client)
		)
	);
	return {
		service,
		/** Only the local CLI-secret WebSocket handler may call this entry. */
		cli: async (request: MemoryCommandCliRequest, preflightDeadlineAt?: number) => {
			const binding = owner(cliClientId, request.viewerId);
			if (!deps.pluginsEnabled() || (request.action === 'status' && request.receiptOnly)) {
				if (request.action !== 'status') throw new Error('MemoryCommandDenied');
				return {
					success: true,
					...service.getSavedStatus(binding, requestIdOf(request.draftRequestId)),
				};
			}
			const host = deps.getHost();
			if (!host || host.isDestroyed()) {
				if (request.action === 'status') {
					return {
						success: true,
						...service.getSavedStatus(binding, requestIdOf(request.draftRequestId)),
					};
				}
				throw new Error('MemoryCommandUnavailable');
			}
			// Reuse Electron lifecycle observation without accepting an IPC identity from the CLI.
			observeHost(host);
			clients.set(cliClientId, host);
			const now = Date.now();
			const deadlineAt = Math.min(
				preflightDeadlineAt ?? Infinity,
				now + MEMORY_COMMAND_CLI_PREFLIGHT_MS
			);
			const remaining = deadlineAt - now;
			if (remaining <= 0 && request.action !== 'status' && request.action !== 'cancel')
				throw new Error('MemoryCommandDeadline');
			const budget = AbortSignal.timeout(Math.max(0, remaining));
			if (request.action === 'availability') {
				const status = await availability(cliClientId, request.generatorId, budget);
				return { success: status.status === 'available', ...status };
			}
			if (request.action === 'select') {
				const token = {};
				cliSelections.set(binding.viewerId, token);
				const assertCurrent = () => {
					if (cliSelections.get(binding.viewerId) !== token)
						throw new Error('MemoryCommandCancelled');
				};
				try {
					let selection = request.selection;
					if (request.source !== undefined) {
						if (selection !== undefined || !isMemoryCommandFileSelection(request.source))
							throw new Error('MemoryCommandInvalid');
						const { sourceAgentId, relativePath, generatorAgentId } = request.source;
						const generator = await confirmRoute(
							cliClientId,
							generatorAgentId,
							request.routeReceipt,
							budget
						);
						const { sourceRef, content } = await untilMemoryDraftStops(budget, async () => {
							const source = await deps.getSource(sourceAgentId);
							budget.throwIfAborted();
							if (!source || source.sourceAgentId !== sourceAgentId)
								throw new Error('MemoryCommandUnavailable');
							return readMemoryCommandSource(source, relativePath, MEMORY_COMMAND_MAX_BYTES);
						}).catch((error) => {
							if (budget.aborted) throw new Error('MemoryCommandDeadline');
							throw error;
						});
						selection = {
							requestId: generateUUID(),
							status: 'selected',
							sourceRef,
							textSnapshot: request.source.textSnapshot ?? content,
							dirty:
								request.source.textSnapshot !== undefined &&
								request.source.textSnapshot !== content,
							selection: request.source.selection,
							generator: {
								agentId: generator.agentId,
								provider: generator.provider,
								model: generator.model,
								effort: generator.effort,
							},
						};
					}
					validateMemoryCommandSelection(selection);
					assertCurrent();
					const receipt = await service.register(
						binding,
						selection,
						matchesReceipt(cliClientId, selection.generator.agentId, request.routeReceipt),
						budget,
						assertCurrent
					);
					return { success: true, ...receipt };
				} finally {
					if (cliSelections.get(binding.viewerId) === token) cliSelections.delete(binding.viewerId);
				}
			}
			const requestId = requestIdOf(request.draftRequestId);
			if (request.action === 'generate') {
				const pending = await generate(binding, requestId, budget);
				void pending.run(); // The existing runner owns timeout/abort; status is polled separately.
				return { success: true, ...service.getStatus(binding, requestId) };
			}
			if (request.action === 'cancel') service.cancelForHost(binding, requestId);
			if (request.action === 'save') {
				const preflight = { signal: budget, deadlineAt, writeStarted: false };
				const result = await untilMemoryDraftStops(budget, () =>
					save(binding, requestId, request.draft, undefined, preflight)
				).catch((error) => {
					if (!budget.aborted) throw error;
					if (error instanceof Error && error.message === 'MemoryCommandSaveUnknown') throw error;
					let status: ReturnType<typeof service.getStatus>;
					try {
						status = service.getStatus(binding, requestId);
					} catch {
						throw new Error(
							preflight.writeStarted ? 'MemoryCommandSaveUnknown' : 'MemoryCommandDeadline'
						);
					}
					// An admitted write retains its own lifecycle and receipt.
					if (status.status === 'saved' || status.status === 'saving') return status;
					if (preflight.writeStarted) throw new Error('MemoryCommandSaveUnknown');
					if (status.diagnostic) throw new Error(status.diagnostic);
					throw new Error('MemoryCommandDeadline');
				});
				return { success: result.status === 'saved', ...result };
			}
			if (request.action === 'preview') {
				const draft = await service.getPreview(binding, requestId, budget);
				service.assertLiveAuthority(binding.pluginId, requestId, 'preview');
				if (request.editor) {
					if (editor && editor.requestId !== requestId) {
						let status: string | undefined;
						try {
							status = service.getStatus(editor.owner, editor.requestId).status;
						} catch {
							/* Cleaned up. */
						}
						if (status === 'preview' || status === 'saving') throw new Error('MemoryCommandBusy');
					}
					if (!editor || editor.requestId !== requestId)
						editor = {
							viewerId: generateUUID(),
							client: String(host.id),
							owner: binding,
							requestId,
						};
					host.send('memory:command:editor', {
						viewerId: editor.viewerId,
						requestId,
						draft,
						background: request.background === true,
					});
				}
				return {
					success: true,
					...service.getStatus(binding, requestId),
					draft,
					...(request.editor ? { editor: request.background === true ? 'staged' : 'opened' } : {}),
				};
			}
			if (request.action !== 'status' && request.action !== 'cancel')
				throw new Error('MemoryCommandInvalid');
			return { success: true, ...service.getStatus(binding, requestId) };
		},
		preview: (value: {
			owner: MemoryCommandDraftOwner;
			requestId: string;
			draft: MemoryCommandDraft;
		}) => {
			const host = clients.get(value.owner.hostClientId);
			if (!host || host.isDestroyed() || host !== deps.getHost())
				throw new Error('MemoryCommandUnavailable');
			if (value.owner.hostClientId === cliClientId) return; // CLI reads its own preview explicitly.
			host.send('memory:command:draft', {
				viewerId: value.owner.viewerId,
				requestId: value.requestId,
				draft: value.draft,
			});
		},
	};
}
import { createHmac, randomBytes } from 'node:crypto';
import { canonicalJson } from '../../shared/canonicalJson';
