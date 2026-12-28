import { workerData } from 'node:worker_threads';
import type Store from 'electron-store';
import { registerSessionStorage } from '../agents/session-storage';
import { ClaudeSessionStorage } from '../storage/claude-session-storage';
import { CodexSessionStorage } from '../storage/codex-session-storage';
import { CopilotSessionStorage } from '../storage/copilot-session-storage';
import { OpenCodeSessionStorage } from '../storage/opencode-session-storage';
import { FactoryDroidSessionStorage } from '../storage/factory-droid-session-storage';
import { OmpSessionStorage } from '../storage/omp-session-storage';
import { GrokSessionStorage } from '../storage/grok-session-storage';
import type { ClaudeSessionOriginsData } from '../storage/claude-session-storage';
import type { MemoryCliProviderInfo, MemoryRequest } from '../../shared/pianola/memory';
import type { MemoryCliEnvironments } from './memory-provider-discovery';
import { MemoryEngine } from './memory-engine';
import { serveWorkerRpc } from '../utils/worker-rpc';

// Transcript normalization does not use origin mutations. Keep Electron Store out of the Node worker.
const origins = {
	get: () => ({}),
	set: () => {
		throw new Error('Historical ingestion cannot mutate provider metadata');
	},
} as unknown as Store<ClaudeSessionOriginsData>;
for (const reader of [
	new ClaudeSessionStorage(origins),
	new CodexSessionStorage(),
	new CopilotSessionStorage(),
	new OpenCodeSessionStorage(),
	new FactoryDroidSessionStorage(),
	new OmpSessionStorage(),
	new GrokSessionStorage(),
])
	registerSessionStorage(reader);
let featureEnabled = workerData.featureEnabled !== false;
let cliProviders: MemoryCliProviderInfo[] = [];
let cliEnvironments: MemoryCliEnvironments = workerData.cliEnvironments ?? {};
// A bank that cannot be opened is an answer to give, not a reason to exit: a worker
// that dies with SQLite half open can take the whole app down with it.
let engine: MemoryEngine | undefined;
let openError = '';
try {
	engine = new MemoryEngine(workerData.directory, () => featureEnabled, {
		cliProviders: () => cliProviders,
		cliEnvironments: () => cliEnvironments,
	});
} catch (error) {
	openError = error instanceof Error ? error.message : String(error);
}
serveWorkerRpc({
	requireParent: false,
	serialize: true,
	onNotification: (message) => {
		if (typeof message === 'object' && message !== null && 'featureEnabled' in message) {
			featureEnabled = Boolean((message as { featureEnabled: boolean }).featureEnabled);
		}
	},
	dispatch: async (method, args) => {
		if (method !== 'request') throw new Error(`Invalid memory worker operation: ${method}`);
		if (!engine) throw new Error(openError);
		const [request, cli] = args as [
			MemoryRequest,
			(
				| {
						memoryCliProviders?: MemoryCliProviderInfo[];
						memoryCliEnvironments?: MemoryCliEnvironments;
				  }
				| undefined
			),
		];
		if (cli?.memoryCliProviders) cliProviders = cli.memoryCliProviders;
		if (cli?.memoryCliEnvironments) cliEnvironments = cli.memoryCliEnvironments;
		const result = await engine.request(request);
		if (request.action === 'configure' && engine.database.config().enabled)
			await engine.migrateProfiles();
		return result;
	},
});
if (
	engine?.database.config().enabled &&
	!engine.database.get<boolean>('paused') &&
	engine.database.transport.ready(engine.transportOwner)
)
	engine.start();
