// Run playbook command
// Executes a playbook and streams events to stdout

import { getSessionById } from '../services/storage';
import { findPlaybookById } from '../services/playbooks';
import { runPlaybook as executePlaybook } from '../services/batch-processor';
import { formatInfo } from '../output/formatter';
import {
	autoRunLaunchCommand,
	failJsonl,
	printRunOverrideInfo,
	requireRunnableAgent,
	streamHeadlessRun,
} from '../services/headless-run';

interface RunPlaybookOptions {
	dryRun?: boolean;
	history?: boolean; // commander uses --no-history which becomes history: false
	json?: boolean;
	debug?: boolean;
	verbose?: boolean;
	synopsis?: boolean; // commander uses --no-synopsis which becomes synopsis: false
	wait?: boolean;
	/**
	 * Run-scoped model/effort overrides. When set they win over the agent's
	 * configured `customModel` / `customEffort` for this run's spawns only and
	 * are never written back to the stored session.
	 */
	model?: string;
	effort?: string;
	/** Skip the documents' MAESTRO:MODEL markers for this run (--ignore-model-hints). */
	ignoreModelHints?: boolean;
}

export async function runPlaybook(playbookId: string, options: RunPlaybookOptions): Promise<void> {
	const useJson = options.json;

	try {
		let agentId: string;
		let playbook;

		// Find playbook across all agents
		try {
			const result = findPlaybookById(playbookId);
			playbook = result.playbook;
			agentId = result.agentId;
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error';
			failJsonl(message, 'PLAYBOOK_NOT_FOUND', useJson);
		}

		const agent = getSessionById(agentId)!;
		await requireRunnableAgent(agent, {
			wait: options.wait,
			useJson,
			busyWaitHint: true,
			hostCommand: autoRunLaunchCommand(
				agent.id,
				playbook.documents.map((doc) => `${doc.filename}.md`),
				{
					loop: playbook.loopEnabled,
					maxLoops: playbook.maxLoops,
					resetOnCompletion: playbook.documents.some((doc) => doc.resetOnCompletion),
					prompt: playbook.prompt,
				}
			),
		});

		// Determine Auto Run folder path
		const folderPath = agent.autoRunFolderPath;
		if (!folderPath) {
			failJsonl('Agent does not have an Auto Run folder configured', 'NO_AUTORUN_FOLDER', useJson);
		}

		// Show startup info in human-readable mode
		if (!useJson) {
			console.log(formatInfo(`Running playbook: ${playbook.name}`));
			console.log(formatInfo(`Agent: ${agent.name}`));
			console.log(formatInfo(`Documents: ${playbook.documents.length}`));
			if (playbook.loopEnabled) {
				const loopInfo = playbook.maxLoops ? `max ${playbook.maxLoops}` : '∞';
				console.log(formatInfo(`Loop: enabled (${loopInfo})`));
			}
			printRunOverrideInfo(options);
			console.log('');
		}

		await streamHeadlessRun(
			(signal) =>
				executePlaybook(agent, playbook, folderPath, {
					signal,
					dryRun: options.dryRun,
					writeHistory: options.history !== false, // --no-history sets history to false
					debug: options.debug,
					verbose: options.verbose,
					skipSynopsis: options.synopsis === false, // --no-synopsis sets synopsis to false
					model: options.model?.trim() || undefined,
					effort: options.effort?.trim() || undefined,
					ignoreModelHints: options.ignoreModelHints || undefined,
				}),
			{ useJson, debug: options.debug, exitOnStoppedComplete: true }
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		failJsonl(`Failed to run playbook: ${message}`, 'EXECUTION_ERROR', useJson);
	}
}
