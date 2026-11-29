import {
	allowWhileEncoreOff,
	encoreCommand,
	isEncoreEnabled,
	readEncoreFlagsForHelp,
} from '../utils/encore-gate';
import type { Command } from 'commander';
import { readFile, stat } from 'fs/promises';
import {
	sendSimpleCommand,
	exitIfMaestroNotRunning,
	type SimpleResult,
} from '../services/session-command';
import { CommandTimeoutError, ConnectionClosedError } from '../services/maestro-client';
import { resolveCliPath } from '../utils/parse';
import {
	validateMemoryCommandSelection,
	isMemoryCommandDraft,
	MEMORY_COMMAND_MAX_BYTES,
	MEMORY_COMMAND_CLI_PREFLIGHT_MS,
	MEMORY_COMMAND_CLI_REPLY_MS,
	MEMORY_COMMAND_CLI_STATUS_MS,
	MEMORY_COMMAND_DIAGNOSTICS,
	isMemoryCommandDiagnostic,
	type MemoryCommandFileSelection,
} from '../../shared/memoryCommandDraft';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';

async function reconcileSave(draftRequestId: string, viewerId: string) {
	const result = await sendSimpleCommand(
		{
			type: 'memory_command',
			action: 'status',
			viewerId,
			draftRequestId,
			...(!readEncoreFlagsForHelp().plugins ? { receiptOnly: true } : {}),
		},
		'memory_command_result',
		MEMORY_COMMAND_CLI_STATUS_MS
	).catch(() => undefined);
	const matches = result?.success === true && result.draftRequestId === draftRequestId;
	const status = matches ? result.status : undefined;
	if (status === 'saved') return { success: true, draftRequestId, status };
	if (
		status === 'cancelled' ||
		(status === 'error' && result?.diagnostic !== 'MemoryCommandSaveUnknown')
	)
		return { success: false, draftRequestId, status };
	return {
		success: false,
		draftRequestId,
		...(status === 'saving' || status === 'preview' || status === 'error' ? { status } : {}),
		outcome: 'unknown',
		reconcile: { action: 'status', viewerId, draftRequestId },
		message:
			'Save outcome unknown. Check memory-command status with the same draft ID and --viewer before taking further action.',
	};
}

/** Every verb uses the authenticated desktop workflow; no source/settings writes or local runner. */
export function registerMemoryCommandCommands(program: Command): void {
	const memory = encoreCommand(
		program,
		'memory-command',
		'plugins',
		readEncoreFlagsForHelp()
	).description(
		'Draft, preview and explicitly save a global command from selected agent memory (JSON output)'
	);
	const run = async (action: string, command: Command, draftRequestId?: string) => {
		try {
			const options = command.opts();
			if (action === 'select' && !/^[a-f0-9]{64}$/.test(options.routeReceipt ?? '')) {
				console.log(
					JSON.stringify({
						success: false,
						diagnostic: 'MemoryCommandGeneratorChanged',
						message:
							'Review memory-command availability and pass its route.receipt with --route-receipt.',
					})
				);
				process.exitCode = 1;
				return;
			}
			let fileValue: unknown;
			const source: MemoryCommandFileSelection | undefined =
				action === 'select' && !options.file
					? {
							sourceAgentId: options.agent,
							relativePath: options.memory,
							generatorAgentId: options.generator,
						}
					: undefined;
			if (
				action === 'select' &&
				(source
					? !source.sourceAgentId || !source.relativePath || !source.generatorAgentId
					: options.agent ||
						options.memory ||
						options.generator ||
						options.snapshot ||
						options.start !== undefined ||
						options.end !== undefined)
			)
				throw new Error('MemoryCommandInvalid');
			if (source) {
				if (options.snapshot) {
					const snapshot = resolveCliPath(options.snapshot);
					if ((await stat(snapshot)).size > MEMORY_COMMAND_MAX_BYTES)
						throw new Error('MemoryCommandInvalid');
					source.textSnapshot = await readFile(snapshot, 'utf8');
					if (Buffer.byteLength(source.textSnapshot) > MEMORY_COMMAND_MAX_BYTES)
						throw new Error('MemoryCommandInvalid');
				}
				if (options.start !== undefined || options.end !== undefined) {
					if (!/^\d+$/.test(options.start ?? '') || !/^\d+$/.test(options.end ?? ''))
						throw new Error('MemoryCommandInvalid');
					const start = Number(options.start);
					const end = Number(options.end);
					if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start)
						throw new Error('MemoryCommandInvalid');
					source.selection = { start, end };
				}
			}

			if ((action === 'select' && !source) || action === 'save') {
				const file = resolveCliPath(options.file);
				// Bound the JSON envelope too; validation separately bounds the UTF-8 snapshot.
				if ((await stat(file)).size > MEMORY_COMMAND_MAX_BYTES * 8)
					throw new Error('MemoryCommandInvalid');
				const text = await readFile(file, 'utf8');
				if (Buffer.byteLength(text) > MEMORY_COMMAND_MAX_BYTES * 8)
					throw new Error('MemoryCommandInvalid');
				fileValue = JSON.parse(text);
				if (action === 'select') validateMemoryCommandSelection(fileValue);
				else if (!isMemoryCommandDraft(fileValue)) throw new Error('MemoryCommandInvalid');
			}
			const result = await sendSimpleCommand(
				{
					type: 'memory_command',
					preflightDeadlineAt: Date.now() + MEMORY_COMMAND_CLI_PREFLIGHT_MS,
					...(action === 'availability' ? { generatorId: options.generator } : {}),
					action,
					...(action === 'status' && !isEncoreEnabled('plugins') ? { receiptOnly: true } : {}),
					viewerId: action === 'availability' ? 'cli' : options.viewer,
					...(action === 'select' ? { routeReceipt: options.routeReceipt } : {}),
					...(action === 'availability'
						? {}
						: source
							? { source }
							: action === 'select'
								? { selection: fileValue }
								: { draftRequestId }),
					...(action === 'save' ? { draft: fileValue } : {}),
					...(action === 'preview'
						? {
								background: resolveBackgroundFlag(options, 'memory-command-preview'),
								...(options.editor ? { editor: true } : {}),
							}
						: {}),
				},
				'memory_command_result',
				MEMORY_COMMAND_CLI_REPLY_MS
			).catch((error: unknown): SimpleResult => {
				if (
					action === 'save' &&
					(error instanceof CommandTimeoutError || error instanceof ConnectionClosedError)
				)
					return { success: false, outcome: 'unknown' };
				throw error;
			});
			if (
				action === 'save' &&
				draftRequestId &&
				(result.outcome === 'unknown' ||
					result.type === 'error' ||
					result.status === 'saving' ||
					(result.status === 'saved' && result.draftRequestId !== draftRequestId) ||
					result.diagnostic === 'MemoryCommandSaveUnknown')
			) {
				const receipt = await reconcileSave(draftRequestId, options.viewer);
				console.log(JSON.stringify(receipt, null, 2));
				if (!receipt.success) process.exitCode = 1;
				return;
			}
			// Do not print the transport correlation ID as a draft request ID.
			const { requestId: _correlation, type: _type, ...payload } = result;
			const diagnostic = isMemoryCommandDiagnostic(payload.diagnostic)
				? { message: MEMORY_COMMAND_DIAGNOSTICS[payload.diagnostic] }
				: {};
			console.log(JSON.stringify({ ...payload, ...diagnostic }, null, 2));
			if (!result.success || (action === 'save' && result.status !== 'saved')) process.exitCode = 1;
		} catch (error) {
			exitIfMaestroNotRunning(error, { json: true });
			// JSON parse/provider/transport errors can echo supplied source text.
			console.log(JSON.stringify({ success: false, error: 'MemoryCommandUnavailable' }));
			process.exitCode = 1;
		}
	};
	memory
		.command('availability')
		.description(
			'Check the selected agent’s separate API draft route without reading memory or contacting OpenAI'
		)
		.requiredOption('--generator <id>', 'Configured Codex drafting agent ID')
		.option('--json', 'Output JSON')
		.action((_options, command: Command) => run('availability', command));

	memory
		.command('select')
		.description('Select a saved memory entry or a snapshot JSON file without starting generation')
		.option('--route-receipt <receipt>', 'Required confirmation from memory-command availability')
		.option('--agent <id>', 'Source agent ID')
		.option('--memory <name>', 'Memory Viewer entry name relative to the agent memory root')
		.option('--generator <id>', 'Configured Codex drafting agent ID')
		.option('--snapshot <path>', 'Use this explicit UTF-8 snapshot of the bound memory entry')
		.option('--start <offset>', 'Start of the selected excerpt in UTF-16 code units')
		.option('--end <offset>', 'Exclusive end of the selected excerpt in UTF-16 code units')
		.option('--file <path>', 'Explicit selection JSON file, instead of agent/memory/generator')
		.option('--viewer <id>', 'Workflow owner namespace (reuse for subsequent verbs)', 'cli')
		.option('--json', 'Output JSON')
		.action((_options, command: Command) => run('select', command));
	for (const action of ['generate', 'status', 'cancel', 'preview'] as const) {
		const verb = memory
			.command(`${action} <request-id>`)
			.description(
				action === 'preview'
					? 'Read the draft as JSON; --editor also delivers an editable preview without saving'
					: ({
							generate: 'Start an owned request asynchronously; poll status for completion',
							status: 'Read an owned request status without source or response text',
							cancel: 'Cancel an owned request and clear its transient text',
						}[action] ?? action)
			)
			.option('--viewer <id>', 'Workflow owner namespace used by select', 'cli')
			.option('--json', 'Output JSON');
		if (action === 'status') allowWhileEncoreOff(verb);
		if (action === 'preview')
			verb
				.option('--editor', 'Stage the existing command editor; --focus opens Settings')
				.option('--background', 'Keep the current view (default)')
				.option('--focus', 'Allow foreground placement');
		verb.action((id: string, _options, command: Command) => run(action, command, id));
	}
	memory
		.command('save <request-id>')
		.description(
			'Explicitly save edited command/description/prompt JSON through the owned host request'
		)
		.requiredOption('--file <path>', 'JSON object with exactly command, description and prompt')
		.option('--viewer <id>', 'Workflow owner namespace used by select', 'cli')
		.option('--json', 'Output JSON')
		.action((id: string, _options, command: Command) => run('save', command, id));
}
