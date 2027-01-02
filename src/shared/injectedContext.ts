/**
 * A conversation as plain-text context for another tab, agent or provider.
 *
 * Merge Into, Summarize & Continue, and a tab whose conversation no converter can carry
 * (`translation/plain-text.ts`) all build their text here, on the desktop and headless alike.
 */

import { getContextWindowForAgent } from './agentConstants';
import { resolveContextWindow } from './contextWindowPrecedence';
import { estimateTokenCount } from './formatters';
import {
	projectTabProvider,
	type ProviderAgentOverrides,
	type ProviderSwitchAgent,
	type ProviderSwitchTab,
} from './maestro-lib/agents/providerSwap';
import type { LogEntryRecord } from './maestro-lib/store/transcript';
import { redactSecrets } from './redactSecrets';
import type { ToolType } from './types';

// Marks a text projection so shared formatters keep its provenance and tool
// evidence. It conveys no native ownership or permission to resume/migrate.
export const GROK_CONTEXT_PROVENANCE_ID = 'grok-context-provenance';

/** The transcript fields the text is built from; every host's entry has them. */
export type InjectableLogEntry = Pick<LogEntryRecord, 'id' | 'source' | 'text'> & {
	images?: readonly string[];
	metadata?: { toolState?: { status?: string; output?: unknown } };
};

/** The agent and tab that will read the text: they decide how much of it fits. */
export type InjectionTargetAgent = ProviderAgentOverrides &
	Pick<ProviderSwitchAgent, 'toolType' | 'providerOverrides'> & {
		contextWindowSource?: 'user-edited';
	};
export type InjectionTargetTab = ProviderSwitchTab & { id?: string };

/** Options for {@link formatLogsForContextInjection}. */
export interface ContextInjectionOptions {
	/** Provider that produced the logs; Grok text is redacted like its export. */
	sourceAgentType?: ToolType;
	/** Include visible reasoning entries (default false: the visibility policy omits them). */
	includeThinking?: boolean;
	/**
	 * Token budget for the formatted context. 0 or absent means unbounded.
	 * Oldest whole entries are dropped first so the newest turns survive.
	 */
	maxTokens?: number;
}

/** Result of {@link formatLogsForContextInjection}. */
export interface ContextInjectionResult {
	/** Formatted conversation, or '' when nothing survives. */
	text: string;
	/** Entries carried, in source order. */
	includedEntries: number;
	/** Maestro notices, agent errors and stderr left out of the conversation. */
	omittedNotices: number;
	/** Reasoning entries left out by the visibility policy. */
	omittedThinking: number;
	/** Oldest entries dropped to fit `maxTokens`. */
	omittedForBudget: number;
	/** The newest entry alone was over `maxTokens`, so only its start is carried. */
	newestCut: boolean;
	/** Image attachments named but not carried (images are not text). */
	omittedImages: number;
	/** Estimated tokens of `text`, from its characters (never from usage totals). */
	estimatedTokens: number;
}

const INJECTED_TOOL_OUTPUT_MAX_CHARS = 2000;

function describeInjectedTool(log: InjectableLogEntry): string {
	const state = log.metadata?.toolState;
	const status = state?.status ? `, ${state.status}` : '';
	const lines = [`Tool call${status} (historical; it does not run again): ${log.text.trim()}`];
	const output = state?.output;
	if (typeof output === 'string' && output.trim()) {
		const trimmed = output.trim();
		lines.push(
			trimmed.length > INJECTED_TOOL_OUTPUT_MAX_CHARS
				? `Result (truncated): ${trimmed.slice(0, INJECTED_TOOL_OUTPUT_MAX_CHARS)}...`
				: `Result: ${trimmed}`
		);
	}
	return lines.join('\n');
}

/**
 * Format a tab's logs as conversation context for ANOTHER agent's prompt (the
 * merge-into-tab path).
 *
 * - Keeps source order; never re-sorts by timestamp (unknown timestamps are NaN).
 * - Keeps user prose, assistant prose and tool calls distinct instead of
 *   labelling everything that is not the user "Assistant".
 * - Leaves Maestro notices (`system`, `error`, `stderr`) out of the
 *   conversation, except a stored Grok export's provenance disclosure.
 * - Omits reasoning unless `includeThinking` is set.
 * - Names attached images by count; their bytes are not carried in text.
 * - Bounds the result to `maxTokens`, dropping the oldest entries first and
 *   saying so, so a long conversation cannot overflow the target's window.
 */
export function formatLogsForContextInjection(
	logs: readonly InjectableLogEntry[],
	options: ContextInjectionOptions = {}
): ContextInjectionResult {
	const { includeThinking = false, maxTokens = 0, sourceAgentType } = options;
	let omittedNotices = 0;
	let omittedThinking = 0;
	let omittedImages = 0;
	const blocks: string[] = [];

	for (const log of logs) {
		if (!log.text || !log.text.trim()) continue;
		let block: string | null = null;
		switch (log.source) {
			case 'user':
				block = `User: ${log.text}`;
				break;
			case 'ai':
			case 'stdout':
				block = `Assistant: ${log.text}`;
				break;
			case 'tool':
				block = describeInjectedTool(log);
				break;
			case 'thinking':
				if (includeThinking) block = `Assistant reasoning (visible text): ${log.text}`;
				else omittedThinking++;
				break;
			case 'system':
				if (log.id === GROK_CONTEXT_PROVENANCE_ID) block = `Provenance: ${log.text}`;
				else omittedNotices++;
				break;
			default:
				// error, stderr and any future notice kind: Maestro's, not the conversation's.
				omittedNotices++;
		}
		if (block === null) continue;
		const imageCount = log.images?.length ?? 0;
		if (imageCount > 0) {
			omittedImages += imageCount;
			block += `\n[${imageCount} attached image(s) not carried over; re-attach them to share their content]`;
		}
		blocks.push(block);
	}

	let kept = blocks;
	let omittedForBudget = 0;
	let newestCut = false;
	if (maxTokens > 0) {
		let used = 0;
		let start = blocks.length;
		while (start > 0) {
			const cost = estimateTokenCount(blocks[start - 1]) + 1;
			if (used + cost > maxTokens) break;
			used += cost;
			start--;
		}
		if (start === blocks.length && blocks.length > 0) {
			// The newest entry alone exceeds the budget: keep its head, marked.
			const newest = blocks[blocks.length - 1];
			const chars = Math.max(0, maxTokens * 4 - 64);
			kept = [`${newest.slice(0, chars)}\n[Entry truncated to fit the target's context budget]`];
			omittedForBudget = blocks.length - 1;
			newestCut = true;
		} else {
			kept = blocks.slice(start);
			omittedForBudget = start;
		}
		if (omittedForBudget > 0) {
			kept = [
				`[${omittedForBudget} earlier entr${omittedForBudget === 1 ? 'y' : 'ies'} omitted to fit the target's context budget]`,
				...kept,
			];
		}
	}

	let text = kept.join('\n\n');
	if (sourceAgentType === 'grok') text = redactSecrets(text).text;
	return {
		text,
		includedEntries: blocks.length - omittedForBudget,
		omittedNotices,
		omittedThinking,
		omittedForBudget,
		newestCut,
		omittedImages,
		estimatedTokens: estimateTokenCount(text),
	};
}

/**
 * Maximum recommended context tokens before warning the user, and the bound for
 * context injected into a target whose window is unknown (safe for most models).
 */
export const MAX_CONTEXT_TOKENS_WARNING = 100000;

/**
 * Share of the target's context window injected context may take, leaving
 * room for the target's own conversation and the reply.
 */
const INJECTED_CONTEXT_WINDOW_SHARE = 0.5;

export interface InjectionBudget {
	maxTokens: number;
	windowKnown: boolean;
}

/**
 * Token budget for context injected into a target tab. Uses the same window
 * ranking as the header gauge (model marker, user-edited, provider-reported,
 * stored, agent default). A provider with no known window (Grok until its
 * selected model reports one) gets the conservative fixed bound, never a
 * figure derived from cumulative usage totals.
 */
export function resolveInjectionBudget(
	targetAgent: InjectionTargetAgent,
	targetTab: InjectionTargetTab | undefined,
	provider?: ToolType
): InjectionBudget {
	if (!targetTab) return { maxTokens: MAX_CONTEXT_TOKENS_WARNING, windowKnown: false };
	// The tab's own provider decides the window, not the agent's default one.
	const { agent, tab = targetTab } = projectTabProvider(targetAgent, targetTab, provider);
	const { window } = resolveContextWindow({
		customModel: tab.customModel ?? agent.customModel,
		customContextWindow: agent.customContextWindow,
		contextWindowSource: agent.contextWindowSource,
		reportedWindow: tab.usageStats?.contextWindow,
		reportedResolved: tab.usageStats?.contextWindowResolved,
		configuredWindow: getContextWindowForAgent(agent.toolType),
	});
	if (window > 0)
		return { maxTokens: Math.floor(window * INJECTED_CONTEXT_WINDOW_SHARE), windowKnown: true };
	return { maxTokens: MAX_CONTEXT_TOKENS_WARNING, windowKnown: false };
}

/**
 * A conversation as plain-text context for another provider's next prompt: `header`, a line for
 * anything left out, then the transcript, bounded to the target's context window. The counts say
 * what was left out, so the caller can tell the user too. Undefined when the logs hold no
 * conversation.
 */
export function buildInjectedContext(
	logs: readonly InjectableLogEntry[],
	options: {
		header: string;
		/** Provider that produced the logs; Grok text is redacted like its export. */
		sourceAgentType?: ToolType;
		target: InjectionTargetAgent;
		targetTab: InjectionTargetTab | undefined;
		/** The provider the target tab runs on, when it is not the tab's own. */
		targetProvider?: ToolType;
	}
): ContextInjectionResult | undefined {
	const budget = resolveInjectionBudget(options.target, options.targetTab, options.targetProvider);
	const injected = formatLogsForContextInjection(logs, {
		sourceAgentType: options.sourceAgentType,
		maxTokens: budget.maxTokens,
	});
	if (!injected.text) return undefined;
	return {
		...injected,
		text: [options.header, ...describeOmissions(injected, budget), injected.text].join('\n\n'),
	};
}

/** A line for each thing injected context leaves out, so the receiver knows it is partial. */
export function describeOmissions(
	injected: { omittedForBudget: number; omittedImages: number },
	budget: InjectionBudget
): string[] {
	const lines: string[] = [];
	if (injected.omittedForBudget > 0)
		lines.push(
			budget.windowKnown
				? `Earlier entries were left out to fit this agent's context window.`
				: `Earlier entries were left out to fit a conservative bound; this agent's context window is unknown.`
		);
	if (injected.omittedImages > 0)
		lines.push(`${injected.omittedImages} image attachment(s) were not carried over.`);
	return lines;
}
