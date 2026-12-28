import { antigravitySdkSelection } from '../../../shared/antigravityModels';
import { EventEmitter } from 'events';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import {
	NdJsonConnection,
	type NdJsonRecord,
	type NdJsonServerResponse,
} from '../../../shared/maestro-lib/harness/rpc/connection';
import { harnessInteractionBroker } from '../../harness-control/integration';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import type { SteeringResultFrame } from '../../../shared/chatSteering';
import { ANTIGRAVITY_SDK_SIDECAR } from './antigravitySdkSidecar';
import {
	ChildNativeTurnBase,
	createManagedStreamProcess,
	createNativeTurnContext,
	spawnWithStandardFallback,
	type NativeTurnContext,
} from './NativeTurnBase';

const LOG_CONTEXT = 'AntigravitySdk';

export class AntigravitySdkSpawner {
	private readonly context: NativeTurnContext;

	constructor(
		processes: Map<string, ManagedProcess>,
		emitter: EventEmitter,
		bufferManager: DataBufferManager,
		private readonly fallbackToCli: (config: ProcessConfig) => SpawnResult
	) {
		this.context = createNativeTurnContext(processes, emitter, bufferManager, fallbackToCli);
	}

	spawn(config: ProcessConfig): SpawnResult {
		if (config.toolType !== 'antigravity' || config.harnessControlMode !== 'native') {
			return this.fallbackToCli(config);
		}
		return spawnWithStandardFallback(config, 'Antigravity native mode', this.fallbackToCli, () => {
			if ((config.images?.length ?? 0) > 0) {
				throw new Error('Antigravity SDK native mode does not support image prompts');
			}
			if (config.agentSessionId) {
				throw new Error('Antigravity SDK resume is not supported; use the current transport');
			}
			return new AntigravityTurn(this.context, config).start();
		});
	}
}

class AntigravityTurn extends ChildNativeTurnBase {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly logTag = '[AntigravityTurn]';
	private connection?: NdJsonConnection;
	private readonly capabilities: HarnessControlCapabilities = {
		protocol: 'antigravity-sdk',
		protocolVersion: '1',
		steering: 'none',
		permissionRequests: true,
		questions: false,
		elicitations: false,
		modelSwitch: false,
		modeSwitch: false,
		imagePrompts: false,
		resume: false,
	};

	constructor(ctx: NativeTurnContext, config: ProcessConfig) {
		super(ctx, config);
		this.managedProcess = createManagedStreamProcess(config, {
			useAcpOutputParser: true,
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: () => this.close(),
			},
			harnessControl: {
				getCapabilities: () => this.capabilities,
				closed: this.closed.promise,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				close: async () => this.close(),
			},
		});
	}

	start(): SpawnResult {
		const python = this.config.customEnvVars?.ANTIGRAVITY_PYTHON || 'python';
		this.startChildProcess({
			command: python,
			args: ['-u', '-c', ANTIGRAVITY_SDK_SIDECAR],
			label: 'antigravity-sdk',
			isResuming: false,
			attachChildProcess: true,
		});
		this.registerProcess();
		void this.turn.done.then((exit) =>
			this.handleChildExit(exit, { onBeforeExit: () => this.connection?.close() })
		);
		void this.run().catch((error) =>
			this.handleRunError(error, {
				errorPrefix: 'Antigravity SDK transport error',
				allowFallback: false,
				onBeforeError: () => this.stopChildForTerminate('error'),
			})
		);
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		this.connection = new NdJsonConnection(this.turn.child, {
			protocol: 'jsonrpc',
			onNotification: (record) => this.onNotification(record),
			onServerRequest: (record) => this.onServerRequest(record),
		});
		const selection = antigravitySdkSelection(this.config.modelId, this.config.effort);
		await this.connection.request('start', {
			cwd: this.config.cwd,
			prompt: this.config.prompt ?? '',
			model: selection.model,
			effort: selection.effort,
			permission_mode: this.config.permissionMode ?? 'standard',
		});
	}

	private onNotification(record: NdJsonRecord): void {
		if (this.isSuperseded()) return;
		const params = (record.params ?? {}) as Record<string, unknown>;
		switch (record.method) {
			case 'text':
				this.forwardLine(JSON.stringify({ type: 'acp.text', text: params.text ?? '' }));
				return;
			case 'complete':
				this.forwardLine(JSON.stringify({ type: 'acp.result', stopReason: 'end_turn' }));
				this.finish(typeof params.code === 'number' ? params.code : 0);
				this.turn.child.stdin?.end();
				return;
			case 'error':
				this.forwardLine(JSON.stringify({ type: 'acp.error', message: params.message }));
				return;
			default:
				this.forwardLine(JSON.stringify({ type: 'acp.system', update: record }));
		}
	}

	private async onServerRequest(record: NdJsonRecord): Promise<NdJsonServerResponse> {
		const params = (record.params ?? {}) as Record<string, unknown>;
		const opened = harnessInteractionBroker.open({
			sessionId: this.config.sessionId,
			tabId: this.config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			kind: 'permission',
			provider: 'antigravity',
			title: `Antigravity wants to use ${String(params.tool ?? 'a tool')}`,
			toolName: typeof params.tool === 'string' ? params.tool : undefined,
			input:
				params.input && typeof params.input === 'object'
					? (params.input as Record<string, unknown>)
					: undefined,
			options: [
				{ optionId: 'allow', label: 'Allow once', kind: 'allow-once' },
				{ optionId: 'deny', label: 'Deny', kind: 'reject-once' },
			],
		});
		const resolution = await opened.completion;
		return {
			kind: 'result',
			value: { allow: resolution.outcome === 'selected' && resolution.optionId === 'allow' },
		};
	}

	private steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		return Promise.resolve({
			type: 'steering',
			id: request.id,
			verdict: 'refused',
			refusal: 'editor-unavailable',
			detail: 'Antigravity SDK does not expose mid-turn steering.',
		});
	}

	private async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('interrupt').catch(() => undefined);
		this.stopChildForInterrupt();
	}

	private async close(): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('close').catch(() => undefined);
		this.stopChildForTerminate('close');
	}
}
