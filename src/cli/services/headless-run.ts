// Shared preflight, error emission, and event-streaming helpers for headless
// CLI runner commands (run-playbook, run-doc, goal-run).

import type { ToolType } from '../../shared/types';
import { getAgentDefinition } from '../../shared/maestro-lib/providers/definitions';
import { hostedAgentsEnabled, hostedPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import { buildShellCommand } from '../../shared/maestro-lib/launch/shell-escape';
import { ExitCode, exitWith } from '../exit-codes';
import { formatError, formatInfo, formatRunEvent, type RunEvent } from '../output/formatter';
import { emitError, type CompleteEvent } from '../output/jsonl';
import { checkAgentBusy, waitForAgentAvailable } from './agent-busy';
import { detectAgent } from './agent-spawner';
import { readSettings } from './storage';
import { installInterruptHandler } from '../utils/interrupt';

/**
 * Emit a JSONL error event (or formatted human error) and exit the process.
 */
export function failJsonl(
	message: string,
	code: string,
	useJson?: boolean,
	exitCode: ExitCode = ExitCode.GeneralError
): never {
	if (useJson) {
		emitError(message, code);
	} else {
		console.error(formatError(message));
	}
	return exitWith(exitCode);
}

export interface RequireRunnableAgentOptions {
	/** Poll until the agent becomes free instead of failing immediately. */
	wait?: boolean;
	/** Emit JSONL error frames instead of formatted text. */
	useJson?: boolean;
	/** Include the "Use --wait to wait for availability." hint when busy. */
	busyWaitHint?: boolean;
	/** The command that runs the same thing on a hosted agent's host, named in the refusal. */
	hostCommand?: string;
}

/**
 * Why a headless run of this agent cannot start here, or undefined when it can. A hosted agent's
 * turns run on its host, and this command would run them from this process.
 */
export function hostedRunRefusal(
	agent: { name: string; liftedTo?: unknown },
	hostCommand?: string
): string | undefined {
	const pointer = hostedPointer(agent, () => hostedAgentsEnabled(readSettings()));
	if (!pointer) return undefined;
	return (
		`Agent "${agent.name}" runs on its Federation host "${pointer.peer}", so this command does not run it from here.` +
		(hostCommand ? ` Run it on the host, through the Maestro app: ${hostCommand}` : '')
	);
}

/** The `auto-run --launch` command that runs these documents where the agent runs. */
export function autoRunLaunchCommand(
	agentId: string,
	docs: string[],
	options: {
		loop?: boolean;
		maxLoops?: number | string | null;
		resetOnCompletion?: boolean;
		prompt?: string;
	} = {}
): string {
	return [
		buildShellCommand('maestro-cli auto-run', docs),
		`--agent ${agentId}`,
		'--launch',
		...(options.maxLoops ? [`--max-loops ${options.maxLoops}`] : options.loop ? ['--loop'] : []),
		...(options.resetOnCompletion ? ['--reset-on-completion'] : []),
		...(options.prompt?.trim() ? ['--prompt <your prompt>'] : []),
	].join(' ');
}

/**
 * Verify that the agent runs from this machine, its provider is supported in CLI batch mode, its CLI
 * binary is installed, and the agent is not currently busy (waiting if asked).
 */
export async function requireRunnableAgent(
	agent: { id: string; name: string; toolType: ToolType; liftedTo?: unknown },
	options: RequireRunnableAgentOptions = {}
): Promise<void> {
	const { useJson, wait, busyWaitHint } = options;

	const hosted = hostedRunRefusal(agent, options.hostCommand);
	if (hosted) failJsonl(hosted, 'AGENT_HOSTED', useJson);

	const def = getAgentDefinition(agent.toolType);
	if (!def) {
		failJsonl(
			`Agent type "${agent.toolType}" is not supported in CLI batch mode yet.`,
			'AGENT_UNSUPPORTED',
			useJson
		);
	}

	const detection = await detectAgent(agent.toolType);
	if (!detection.available) {
		const errorCode = `${agent.toolType.toUpperCase().replace(/-/g, '_')}_NOT_FOUND`;
		failJsonl(`${def.name} CLI not found. Please install ${def.name}.`, errorCode, useJson);
	}

	const busyCheck = checkAgentBusy(agent.id);
	if (busyCheck.busy) {
		if (wait) {
			await waitForAgentAvailable(agent, busyCheck, { useJson });
		} else {
			const suffix = busyWaitHint ? ' Use --wait to wait for availability.' : '';
			failJsonl(
				`Agent "${agent.name}" is busy: ${busyCheck.reason}.${suffix}`,
				'AGENT_BUSY',
				useJson
			);
		}
	}
}

export interface PrintRunOverrideInfoOptions {
	model?: string;
	effort?: string;
	ignoreModelHints?: boolean;
	dryRun?: boolean;
}

/** Print human-readable startup lines for per-run model/effort/hint/dry-run overrides. */
export function printRunOverrideInfo(options: PrintRunOverrideInfoOptions): void {
	const runModel = options.model?.trim();
	const runEffort = options.effort?.trim();
	if (runModel) console.log(formatInfo(`Model: ${runModel} (this run only)`));
	if (runEffort) console.log(formatInfo(`Effort: ${runEffort} (this run only)`));
	if (options.ignoreModelHints) {
		console.log(formatInfo('Model hints in documents: ignored (this run only)'));
	}
	if (options.dryRun) {
		console.log(formatInfo('Dry run mode - no changes will be made'));
	}
}

export interface StreamHeadlessRunOptions<T = unknown> {
	useJson?: boolean;
	debug?: boolean;
	/** Set exitCode = 130 when a `complete` event reports `stopped: true`. */
	exitOnStoppedComplete?: boolean;
	/** Set exitCode = 130 when the interrupt signal was aborted. */
	exitOnAbort?: boolean;
	/** Sees every event as it is printed, for a caller whose exit code depends on how the run ended. */
	onEvent?: (event: T) => void;
}

/**
 * Install the two-stage Ctrl+C interrupt handler, stream events from a headless
 * runner generator to stdout (JSONL or formatted human text), and set SIGINT
 * exit code (130) if the run was stopped.
 */
export async function streamHeadlessRun<T extends { type: string }>(
	createGenerator: (signal: AbortSignal) => AsyncIterable<T>,
	options: StreamHeadlessRunOptions<T> = {}
): Promise<void> {
	const { useJson, debug, exitOnStoppedComplete, exitOnAbort, onEvent } = options;

	const interrupt = installInterruptHandler({
		onFirst: () => {
			if (!useJson) {
				console.log(formatInfo('Stopping... press Ctrl+C again to quit immediately.'));
			}
		},
	});

	const generator = createGenerator(interrupt.signal);
	try {
		for await (const event of generator) {
			onEvent?.(event);
			if (useJson) {
				console.log(JSON.stringify(event));
			} else {
				console.log(formatRunEvent(event as unknown as RunEvent, { debug: debug ?? false }));
			}
			if (
				exitOnStoppedComplete &&
				event.type === 'complete' &&
				(event as unknown as CompleteEvent).stopped
			) {
				process.exitCode = ExitCode.Interrupted;
			}
		}
		if (exitOnAbort && interrupt.signal.aborted) {
			process.exitCode = ExitCode.Interrupted;
		}
	} finally {
		interrupt.dispose();
	}
}
