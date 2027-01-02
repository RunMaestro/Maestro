// Auto-run command - configure and optionally launch an auto-run session in Maestro

import * as fs from 'fs';
import * as path from 'path';
import { withMaestroClient, resolveTargetSessionId } from '../services/maestro-client';
import { failCommand, failFromError } from '../services/session-command';
import { readRunOnFlags, reportedRunOnFlagContext } from '../services/run-on';
import { getSessionById, readSessions } from '../services/storage';
import type { RunOnTarget } from '../../shared/local-models/run-on';
import type { SessionInfo } from '../../shared/types';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import type { BackgroundFlags } from '../../shared/focusPlacement';

interface AutoRunOptions extends BackgroundFlags {
	agent?: string;
	prompt?: string;
	loop?: boolean;
	maxLoops?: string;
	saveAs?: string;
	launch?: boolean;
	resetOnCompletion?: boolean;
	worktree?: boolean;
	branch?: string;
	baseBranch?: string;
	worktreePath?: string;
	createPr?: boolean;
	prTargetBranch?: string;
	// Run-scoped overrides: they win over the agent's configured model/effort for
	// this run only and are never written back to the session.
	model?: string;
	effort?: string;
	/** Skip the documents' MAESTRO:MODEL markers for this run (--ignore-model-hints). */
	ignoreModelHints?: boolean;
	/** This run's model source (`<source id>:<model>` or `provider`), and its context. */
	modelSource?: string;
	modelSourceContext?: string;
	/** One agent turn per document instead of one per task (--per-document). */
	perDocument?: boolean;
	/** Commander's `--no-auto-resume`: true unless the flag was passed. */
	autoResume?: boolean;
	autoResumeAfter?: string;
	maxAutoResumes?: string;
	json?: boolean;
	/** Launch now if the agent is idle, else queue behind its current Auto Run. */
	queue?: boolean;
}

/** A whole-number flag of 1 or more, or exit naming the flag that was wrong. */
function positiveCountFlag(raw: string | undefined, flag: string): number | undefined {
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1) {
		console.error(`Error: ${flag} must be a positive integer`);
		process.exit(1);
	}
	return n;
}

/**
 * The run's model source from `--model-source` / `--model-source-context`, read by the
 * rules `update-agent` uses (`readRunOnFlags`), against the agent the run
 * belongs to. `provider` sends a source-backed agent's run to its provider.
 */
async function readRunOnOverride(
	options: AutoRunOptions,
	sessionId: string
): Promise<RunOnTarget | undefined> {
	if (options.modelSource === undefined && options.modelSourceContext === undefined)
		return undefined;
	const agent = readSessions().find((session) => session.id === sessionId);
	if (!agent) failCommand(`Agent not found: ${sessionId}`, options.json);
	const reported = await reportedRunOnFlagContext(options);
	const edit = readRunOnFlags(options, agent!, reported);
	if (edit.kind === 'refused') failCommand(edit.error, options.json);
	if (edit.kind !== 'set') return undefined;
	return edit.target ?? { type: 'provider' };
}

/** Whether the agent's files live on an SSH remote rather than this computer. */
function isSshAgent(session: SessionInfo | undefined): boolean {
	return Boolean(session?.sshRemoteId || session?.sessionSshRemoteConfig?.enabled);
}

/**
 * Turn the document arguments into the paths the desktop resolves against the
 * agent's Auto Run folder. A local agent's documents are on this computer, so
 * each one is resolved and checked here. An SSH agent's documents are on its
 * remote: a path is passed as typed (absolute on the remote, or relative to the
 * agent's Auto Run folder) and the desktop, which reads them over SSH, resolves it.
 */
function resolveDocumentPaths(docs: string[], onRemote: boolean, json?: boolean): string[] {
	const resolved: string[] = [];
	for (const doc of docs) {
		if (onRemote) {
			const name = doc.trim();
			if (!name) failCommand('Document path is empty', json);
			resolved.push(name);
			continue;
		}

		const absolutePath = path.resolve(doc);

		if (!fs.existsSync(absolutePath)) {
			failCommand(`File not found: ${absolutePath}`, json);
		}

		if (path.extname(absolutePath).toLowerCase() !== '.md') {
			failCommand(`File must be a .md file: ${absolutePath}`, json);
		}

		resolved.push(absolutePath);
	}
	return resolved;
}

export async function autoRun(docs: string[], options: AutoRunOptions): Promise<void> {
	if (!docs || docs.length === 0) {
		failCommand('At least one document path is required', options.json);
	}

	const sessionId = resolveTargetSessionId(options.agent);
	const resolvedPaths = resolveDocumentPaths(
		docs,
		isSshAgent(getSessionById(sessionId)),
		options.json
	);

	const documents = resolvedPaths.map((d) => ({
		filename: d,
		resetOnCompletion: options.resetOnCompletion || false,
	}));

	const loopEnabled = options.loop || options.maxLoops !== undefined;
	const maxLoops =
		options.maxLoops !== undefined
			? Number.isInteger(Number(options.maxLoops)) && Number(options.maxLoops) > 0
				? Number(options.maxLoops)
				: NaN
			: undefined;

	if (maxLoops !== undefined && (isNaN(maxLoops) || maxLoops < 1)) {
		failCommand('--max-loops must be a positive integer', options.json);
	}

	// --queue launches too: it only decides what happens when a run is already
	// going. A saved playbook is not a run, and a worktree run gets an agent of
	// its own, so neither can wait behind this agent's run.
	if (options.queue) {
		if (options.saveAs) {
			failCommand('--queue cannot be combined with --save-as', options.json);
		}
		if (options.worktree) {
			failCommand(
				'--queue cannot be combined with --worktree (a worktree run gets its own agent and never waits)',
				options.json
			);
		}
	}
	const launch = options.launch || options.queue || undefined;

	// Worktree configuration: requires --launch and --branch.
	// The desktop app handles worktree creation, branch checkout, and (optionally)
	// PR creation on completion via the same code path used by the Auto Run UI.
	let worktree:
		| {
				enabled: boolean;
				path: string;
				branchName: string;
				baseBranch: string;
				createPROnCompletion: boolean;
				prTargetBranch: string;
		  }
		| undefined;
	if (options.worktree) {
		if (!launch) {
			failCommand('--worktree requires --launch', options.json);
		} else if (!options.branch || options.branch.trim() === '') {
			failCommand('--worktree requires --branch <name>', options.json);
		} else if (!options.worktreePath || options.worktreePath.trim() === '') {
			failCommand('--worktree requires --worktree-path <path>', options.json);
		} else {
			worktree = {
				enabled: true,
				path: path.resolve(options.worktreePath),
				branchName: options.branch.trim(),
				baseBranch: options.baseBranch?.trim() || '',
				createPROnCompletion: options.createPr || false,
				prTargetBranch: options.prTargetBranch?.trim() || '',
			};
		}
	} else if (
		options.branch ||
		options.baseBranch ||
		options.worktreePath ||
		options.createPr ||
		options.prTargetBranch
	) {
		failCommand(
			'--branch, --base-branch, --worktree-path, --create-pr, and --pr-target-branch require --worktree',
			options.json
		);
	}

	// Auto-resume after an error, this run only, as the Auto Run panel sets it. Absent fields keep
	// the defaults; `autoResumeOnError` defaults to on, so only the opt-out is sent.
	const autoResumeAfterMin = positiveCountFlag(options.autoResumeAfter, '--auto-resume-after');
	const maxAutoResumes = positiveCountFlag(options.maxAutoResumes, '--max-auto-resumes');

	// Run-scoped model/effort overrides. Sent only when set so an omitted flag
	// leaves the agent's configured default untouched.
	const runModel = options.model?.trim() || undefined;
	const runEffort = options.effort?.trim() || undefined;
	const runOn = await readRunOnOverride(options, sessionId);

	try {
		const result = await withMaestroClient(async (client) => {
			return client.sendCommand<{
				type: string;
				success: boolean;
				playbookId?: string;
				queued?: boolean;
				queueId?: string;
				position?: number;
				error?: string;
			}>(
				{
					type: 'configure_auto_run',
					sessionId,
					documents,
					prompt: options.prompt,
					loopEnabled: loopEnabled || undefined,
					maxLoops,
					saveAsPlaybook: options.saveAs,
					launch,
					...(options.queue && { queue: true }),
					worktree,
					...(resolveBackgroundFlag(options, 'auto-run') && { background: true }),
					...(runModel && { model: runModel }),
					...(runEffort && { effort: runEffort }),
					...(runOn && { runOn }),
					...(options.ignoreModelHints && { ignoreModelHints: true }),
					...(options.perDocument && { taskSelectionMode: 'document' }),
					...(options.autoResume === false && { autoResumeOnError: false }),
					...(autoResumeAfterMin !== undefined && { autoResumeAfterMin }),
					...(maxAutoResumes !== undefined && { maxAutoResumes }),
				},
				'configure_auto_run_result'
			);
		});

		if (result.success) {
			if (options.json) {
				console.log(
					JSON.stringify({
						success: true,
						documents: documents.length,
						launched: Boolean(launch) && !result.queued,
						...(result.queued
							? { queued: true, queueId: result.queueId, position: result.position }
							: {}),
						...(result.playbookId ? { playbookId: result.playbookId } : {}),
						...(options.saveAs ? { savedAs: options.saveAs } : {}),
					})
				);
			} else if (options.saveAs) {
				console.log(
					`Playbook '${options.saveAs}' saved${result.playbookId ? ` (ID: ${result.playbookId})` : ''}`
				);
			} else if (result.queued) {
				console.log(
					`Auto-run queued with ${documents.length} document${documents.length !== 1 ? 's' : ''} at position ${result.position ?? '?'} (queue ID: ${result.queueId}). It starts when the run ahead of it finishes.`
				);
			} else if (launch) {
				console.log(
					`Auto-run launched with ${documents.length} document${documents.length !== 1 ? 's' : ''}`
				);
			} else {
				console.log(
					`Auto-run configured with ${documents.length} document${documents.length !== 1 ? 's' : ''}`
				);
			}
		} else {
			failCommand(result.error || 'Failed to configure auto-run', options.json);
		}
	} catch (error) {
		failFromError(error, options.json);
	}
}
