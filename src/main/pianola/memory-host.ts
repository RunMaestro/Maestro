import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type {
	MemoryCliProviderInfo,
	MemoryRequest,
	MemoryState,
} from '../../shared/pianola/memory';
import type { MemoryCliEnvironments } from './memory-provider-discovery';
import { memoryApiCredentialPresence } from './memory-provider-discovery';
import { getActingUser } from '../web-server/auth/acting-user';
import { getProviderAccountDirs } from '../agents/provider-account-dirs';
import { defaultHistoryRoots } from '../storage/historical-inventory';
import { WorkerRpcClient } from '../utils/worker-rpc';
export class PianolaMemoryHost {
	private readonly rpc: WorkerRpcClient;
	constructor(
		private readonly enabled: () => boolean,
		private readonly discoverCliProviders: () => Promise<MemoryCliProviderInfo[]> = async () => [],
		private readonly cliEnvironments: () => MemoryCliEnvironments = () => ({})
	) {
		this.rpc = new WorkerRpcClient({
			scriptPath: path.join(__dirname, 'memory-worker.js'),
			workerData: () => ({
				directory: app.getPath('userData'),
				featureEnabled: this.enabled(),
				cliEnvironments: this.cliEnvironments(),
			}),
			requestTimeoutMs: 300_000,
			createTimeoutError: () =>
				new Error('Memory operation timed out; inspect processing status before retrying'),
			createUnavailableError: (reason, exitCode) =>
				reason instanceof Error ? reason : new Error('Memory worker exited: ' + exitCode),
			createClosedError: () => new Error('Memory worker stopped'),
		});
	}
	reconcile() {
		this.rpc.notify({ featureEnabled: this.enabled() });
	}
	/** Forward private requests with request-scoped CLI discovery and environment metadata. */
	async request(request: MemoryRequest): Promise<unknown> {
		// The desktop owns this bank. Authenticated browser accounts cannot read or change another person's history.
		if (getActingUser()) throw new Error('This memory bank is private to the desktop owner');
		if (!this.enabled()) throw new Error('PianolaDisabled');
		const result = await this.send(
			request,
			request.action === 'configure'
				? {
						memoryCliProviders: await this.discoverCliProviders(),
						memoryCliEnvironments: this.cliEnvironments(),
					}
				: undefined
		);
		if (request.action === 'status') {
			const state = result as MemoryState;
			const discovery = {
				cliProviders: await this.discoverCliProviders().catch(() => []),
				apiCredentials: memoryApiCredentialPresence(),
			};
			if (!state.config.roots.some((r) => r.enabled)) {
				const roots = defaultHistoryRoots();
				for (const provider of ['claude-code', 'codex', 'copilot-cli']) {
					const accounts = await getProviderAccountDirs(provider);
					for (const account of accounts)
						if (
							!roots.some(
								(r) => r.provider === provider && path.resolve(r.path) === path.resolve(account)
							)
						)
							roots.push({
								provider,
								path: account,
								userId: null,
								authorship: 'unknown',
								enabled: false,
							});
				}
				state.config.roots.push(
					...roots.filter(
						(r) =>
							!state.config.roots.some(
								(old) =>
									old.provider === r.provider && path.resolve(old.path) === path.resolve(r.path)
							)
					)
				);
			}
			return {
				...state,
				...discovery,
				existingRoots: state.config.roots
					.map((root) => root.path)
					.filter((root) => fs.existsSync(root)),
			};
		}
		return result;
	}
	/** Send one ordered worker request with a bounded response wait and optional CLI metadata. */
	private send(
		request: MemoryRequest,
		cli?: {
			memoryCliProviders: MemoryCliProviderInfo[];
			memoryCliEnvironments: MemoryCliEnvironments;
		}
	) {
		return this.rpc.call('request', request, cli);
	}
	async stop() {
		if (this.rpc.isRunning()) {
			// A failed/timed-out drain is not permission to kill a sender or claim completion.
			await this.send({ action: 'transport-drain' });
			await this.rpc.dispose();
		}
	}
}
let host: PianolaMemoryHost | null = null;
export function initializePianolaMemory(
	enabled: () => boolean,
	discoverCliProviders?: () => Promise<MemoryCliProviderInfo[]>,
	cliEnvironments?: () => MemoryCliEnvironments
) {
	host = new PianolaMemoryHost(enabled, discoverCliProviders, cliEnvironments);
	return host;
}
export function getPianolaMemory() {
	if (!host) throw new Error('Pianola memory host is not initialized');
	return host;
}
