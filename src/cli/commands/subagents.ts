// `maestro-cli subagents list|show`: the subagents an AI tab started, as the
// Subagents tab of the Right Bar shows them. The desktop app answers, because it
// owns the tab.

import { resolveContextTab } from './tab';
import {
	errorFrameMessage,
	exitIfMaestroNotRunning,
	failCommand,
	sendSimpleCommand,
	type SimpleResult,
} from '../services/session-command';
import type { DesktopTabEntry } from '../../shared/desktopTabs';
import { formatDurationHuman } from '../../shared/duration';
import { describeToolActivity } from '../../shared/toolActivityLabel';
import {
	SUBAGENTS_COMMAND_TIMEOUT_MS,
	type SubagentSummary,
	type SubagentsCommandRequest,
	type SubagentsCommandResult,
} from '../../shared/subagentCommands';
import type { SubagentStep } from '../../shared/subagents/types';

interface SubagentsOptions {
	/** The AI tab (exact id, unique prefix, or "active"). Default: the active tab. */
	tab?: string;
	/** Whose active tab, when no tab is named. */
	agent?: string;
	json?: boolean;
}

/** Resolve the tab, ask the app, and hand back the answer, or exit. */
async function sendSubagentsCommand(
	options: SubagentsOptions,
	request: Omit<SubagentsCommandRequest, 'sessionId' | 'tabId'>
): Promise<{ entry: DesktopTabEntry; result: SubagentsCommandResult }> {
	const entry = await resolveContextTab(options.tab, options.agent, options.json);
	let result: SimpleResult & SubagentsCommandResult;
	try {
		result = await sendSimpleCommand<SimpleResult & SubagentsCommandResult>(
			{ type: 'subagents_command', sessionId: entry.agentId, tabId: entry.tabId, ...request },
			'subagents_command_result',
			// The app's own wait ends first, so its reason is the one reported.
			SUBAGENTS_COMMAND_TIMEOUT_MS + 5_000
		);
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json });
		return failCommand(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!result.success) {
		failCommand(
			result.error || errorFrameMessage(result) || 'Subagents command failed',
			options.json
		);
	}
	return { entry, result };
}

function printJson(entry: DesktopTabEntry, fields: Record<string, unknown>): void {
	console.log(
		JSON.stringify(
			{ success: true, agentId: entry.agentId, tabId: entry.tabId, ...fields },
			null,
			2
		)
	);
}

/** On stderr, so a script that reads the list still learns it may be short. */
function warnReadError(readError: string | undefined): void {
	if (!readError) return;
	console.error(`Warning: the subagent transcripts could not be read: ${readError}`);
	console.error('Shown is what the tab holds. Long text is cut and nested steps can be missing.');
}

function describeSubagent(subagent: SubagentSummary): string {
	const { status, startedAt, endedAt } = subagent;
	const facts = [
		subagent.agentType,
		subagent.model,
		subagent.background ? 'background' : undefined,
		startedAt !== undefined && endedAt !== undefined
			? formatDurationHuman(endedAt - startedAt)
			: undefined,
	].filter(Boolean);
	const indent = '  '.repeat(subagent.depth + 1);
	return `${indent}${subagent.id}  [${status}]  ${subagent.name}${facts.length ? `  (${facts.join(', ')})` : ''}`;
}

function describeStep(step: SubagentStep): string {
	if (step.kind === 'text') return `  ${step.received ? '(message sent to it) ' : ''}${step.text}`;
	const { verb, target } = describeToolActivity(step.name, step.input);
	return `  [${step.status}] ${verb} ${target}`.trimEnd();
}

/** `maestro-cli subagents list` - the subagents of a tab's conversation. */
export async function subagentsList(options: SubagentsOptions): Promise<void> {
	const { entry, result } = await sendSubagentsCommand(options, { action: 'list' });
	const subagents = result.subagents ?? [];
	const runningCount = result.runningCount ?? 0;
	if (options.json) {
		printJson(entry, { runningCount, subagents, readError: result.readError });
		return;
	}
	warnReadError(result.readError);
	if (subagents.length === 0) {
		console.log(`No subagents in tab ${entry.tabId}`);
		return;
	}
	console.log(`Subagents in tab ${entry.tabId} (${runningCount} running):`);
	for (const subagent of subagents) console.log(describeSubagent(subagent));
}

/** `maestro-cli subagents show <id>` - one subagent's prompt, steps and answer. */
export async function subagentsShow(subagentId: string, options: SubagentsOptions): Promise<void> {
	const { entry, result } = await sendSubagentsCommand(options, { action: 'show', subagentId });
	const { subagent, source, readError } = result;
	if (!subagent) return failCommand('Maestro sent no subagent back', options.json);
	if (options.json) {
		printJson(entry, { source, subagent, readError });
		return;
	}
	warnReadError(readError);
	console.log(describeSubagent({ ...subagent, depth: 0 }).trim());
	console.log(`\nPrompt:\n${subagent.prompt ?? '(not recorded)'}`);
	console.log(`\nSteps (${subagent.steps.length}):`);
	for (const step of subagent.steps) console.log(describeStep(step));
	const noAnswer = subagent.status === 'running' ? '(still running)' : '(none)';
	console.log(`\nAnswer:\n${subagent.answer ?? noAnswer}`);
}
