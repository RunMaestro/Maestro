import { getAgentDisplayName } from '../../agentMetadata';
import type { AgentConfig } from './definitions';

export type HarnessControlMode = 'current' | 'native';

export type NativeRpcProtocol = 'pi-rpc' | 'omp-rpc';

const RPC_PROVIDERS: Record<string, NativeRpcProtocol> = {
	pi: 'pi-rpc',
	omp: 'omp-rpc',
};
const SDK_PROVIDERS: Record<string, true> = {
	'claude-code': true,
	'copilot-cli': true,
	hermes: true,
	antigravity: true,
};

const ACP_PROVIDERS: Record<string, true> = {
	grok: true,
	'qwen3-coder': true,
	'factory-droid': true,
	acp: true,
};

/** Providers with no CLI transport: they run over their native protocol or not at all. */
const NATIVE_ONLY_PROVIDERS: Record<string, true> = {
	acp: true,
};

const NATIVE_STEERING_PROVIDERS: Record<string, true> = {
	'claude-code': true,
	'copilot-cli': true,
	hermes: true,
	pi: true,
	omp: true,
};

/**
 * True when a second `session/prompt` steers the provider's running ACP turn. ACP v1 defines
 * no steering operation, so a provider is listed only once a live run showed it: agy 1.6.7
 * redirects the turn, during a command and during a background wait.
 */
export function steersByAcpPrompt(toolType: string): boolean {
	return toolType === 'antigravity';
}

/**
 * Whether an Antigravity turn runs on `agy acp`, its one transport that takes a steer. Print
 * mode holds a second message until the turn ends, and the SDK sidecar takes none. The spawn
 * and the Steer control share this rule, so the control is offered only where the turn steers.
 */
export function antigravityRunsOnAcp(turn: {
	/** The OMP Workbench Encore Feature is on. */
	workbench: boolean;
	/** The turn's resolved control mode is native. */
	native: boolean;
	readOnly: boolean;
	remote: boolean;
}): boolean {
	return turn.workbench && turn.native && !turn.readOnly && !turn.remote;
}

/** Narrow persisted/IPC input to the two supported harness-control modes. */
export function isHarnessControlMode(value: unknown): value is HarnessControlMode {
	return value === 'current' || value === 'native';
}
/** True for providers launched through the Agent Client Protocol stdio adapter. */
export function supportsAcpNativeControl(toolType: string): boolean {
	return ACP_PROVIDERS[toolType] === true;
}

/** True when any implemented native adapter can replace the provider's current transport. */
export function supportsNativeControl(toolType: string): boolean {
	return (
		ACP_PROVIDERS[toolType] === true ||
		SDK_PROVIDERS[toolType] === true ||
		RPC_PROVIDERS[toolType] !== undefined
	);
}

/** Select the Pi/OMP JSON-RPC launch protocol, or null for non-RPC providers. */
export function nativeRpcProtocol(toolType: string): NativeRpcProtocol | null {
	return RPC_PROVIDERS[toolType] ?? null;
}

/** True only when the selected native adapter accepts input during a running turn. */
export function supportsNativeSteering(toolType: string): boolean {
	return NATIVE_STEERING_PROVIDERS[toolType] === true;
}

/** True for a provider with no Current transport, so it has no Control Mode to choose. */
export function isNativeOnlyProvider(toolType: string): boolean {
	return NATIVE_ONLY_PROVIDERS[toolType] === true;
}

/**
 * Whether this machine can start the provider. One with no program of its own runs the
 * command its agent names, so looking for the provider's program says nothing about it.
 */
export function canStartProvider(agent: { id: string; available: boolean }): boolean {
	return agent.available || isNativeOnlyProvider(agent.id);
}

/**
 * Why this provider may not start on a CLI transport, or undefined when it may.
 * A path that builds a CLI turn asks before it spawns: a native-only provider's
 * command would otherwise run as an ordinary program with the prompt as an argument.
 */
export function cliTransportRefusal(toolType: string): string | undefined {
	if (!isNativeOnlyProvider(toolType)) return undefined;
	return `${getAgentDisplayName(toolType)} runs only over its native protocol, and this kind of run has no native transport. Nothing was started.`;
}

/**
 * Resolve an untrusted saved mode, falling back to Current for unsupported providers.
 * A provider with no CLI transport is Native whatever was saved.
 */
export function resolveHarnessControlMode(source: {
	toolType: string;
	harnessControlMode?: unknown;
}): HarnessControlMode {
	if (isNativeOnlyProvider(source.toolType)) return 'native';
	return supportsNativeControl(source.toolType) && source.harnessControlMode === 'native'
		? 'native'
		: 'current';
}

/** Base ACP launch args. Model, effort, and custom args are appended by the existing override pipeline. */
export function buildNativeAcpBaseArgs(
	agent: AgentConfig,
	permissionMode?: 'full' | 'standard' | 'readonly'
): string[] | null {
	if (!supportsAcpNativeControl(agent.id)) return null;
	const permissionArgs =
		permissionMode === 'full'
			? (agent.fullAccessArgs ?? agent.yoloModeArgs ?? [])
			: permissionMode === 'readonly'
				? (agent.readOnlyArgs ?? [])
				: [];
	switch (agent.id) {
		case 'grok':
			return ['agent', ...permissionArgs, 'stdio'];
		case 'qwen3-coder':
			return ['--acp', ...permissionArgs];
		case 'factory-droid':
			return ['exec', ...permissionArgs, '--output-format', 'acp'];
		case 'acp':
			// The agent's own custom args are the whole launch line. Permission mode is
			// answered over the protocol, never by a flag.
			return [];
		default:
			return null;
	}
}

/** Build the base Pi/OMP RPC launch args, including read-only enforcement when requested. */
export function buildNativeRpcBaseArgs(
	agent: AgentConfig,
	permissionMode?: 'full' | 'standard' | 'readonly'
): string[] | null {
	const protocol = nativeRpcProtocol(agent.id);
	if (!protocol) return null;
	const permissionArgs = permissionMode === 'readonly' ? (agent.readOnlyArgs ?? []) : [];
	return [...permissionArgs, '--mode', protocol === 'omp-rpc' ? 'rpc-ui' : 'rpc'];
}
