/**
 * Context Grooming Service
 *
 * Manages the grooming process for merging multiple conversation contexts.
 * The grooming process:
 * 1. Creates a temporary AI session
 * 2. Sends the combined contexts with a grooming prompt
 * 3. Receives the consolidated/groomed response
 * 4. Cleans up the temporary session
 *
 * This service abstracts the complexity of managing temporary sessions
 * and provides progress callbacks for UI updates during long operations.
 */

import type { ToolType } from '../../shared/types';
import { getAgentDisplayName as getDisplayName } from '../../shared/agentMetadata';
import type { ContextSource, MergeRequest, GroomingProgress } from '../types/contextMerge';
import type { AITab, LogEntry, Session } from '../types';
import { codifyTurnSettings } from '../utils/providerTabSessions';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../shared/claudeTokenMode';
import { logger } from '../utils/logger';
import {
	formatLogsForGrooming,
	parseGroomedOutput,
	estimateTokenCount,
	calculateTotalTokens,
} from '../utils/contextExtractor';
import { getPrompt, loadPromptIds } from './promptCache';

const CONTEXT_GROOMER_PROMPT_IDS = ['context-grooming', 'context-transfer'] as const;

export async function loadContextGroomerPrompts(force = false): Promise<void> {
	await loadPromptIds(CONTEXT_GROOMER_PROMPT_IDS, force);
}

function getContextGroomingPrompt(): string {
	return getPrompt('context-grooming');
}

function getContextTransferPrompt(): string {
	return getPrompt('context-transfer');
}

/**
 * Agent-specific artifacts that should be removed when transferring context.
 * Each array contains patterns (commands, terms, references) that are specific
 * to that agent and should be removed or converted when sending to a different agent.
 */
export const AGENT_ARTIFACTS: Partial<Record<ToolType, string[]>> = {
	'claude-code': [
		// Slash commands
		'/clear',
		'/compact',
		'/cost',
		'/doctor',
		'/help',
		'/memory',
		'/model',
		'/review',
		'/vim',
		'/logout',
		'/login',
		'/config',
		// Brand and model references
		'Claude',
		'Anthropic',
		'sonnet',
		'opus',
		'haiku',
		'claude-3',
		'claude-4',
		'claude-3.5',
		'claude-opus',
		'claude-sonnet',
		// Tool-specific
		'claude code',
		'Claude Code',
		'CLAUDE.md',
	],
	opencode: [
		// Slash commands
		'/help',
		'/clear',
		'/cost',
		'/model',
		// Brand references
		'OpenCode',
		'opencode',
	],
	kilo: [
		// Slash commands
		'/help',
		'/clear',
		'/cost',
		'/model',
		// Brand references
		'KiloCode',
		'Kilo',
		'kilo',
	],
	codex: [
		// Slash commands
		'/help',
		'/clear',
		// Brand references
		'Codex',
		'OpenAI',
		'GPT',
		'o1',
		'o3',
		'o4-mini',
		// Tool-specific
		'openai codex',
		'OpenAI Codex',
	],
	'factory-droid': [
		// Brand references
		'Factory',
		'Droid',
		'Factory Droid',
	],
	'copilot-cli': [
		// Brand and CLI references
		'Copilot',
		'Copilot CLI',
		'GitHub Copilot',
		'~/.copilot',
		'--allow-all',
	],
	'qwen3-coder': [
		// Brand and CLI references
		'Qwen',
		'Qwen Code',
		'Qwen3 Coder',
		'QWEN.md',
	],
	hermes: [
		// Brand and CLI references
		'Hermes',
		'Nous Research',
		'HERMES_HOME',
	],
	pi: [
		// Brand and CLI references
		'Pi',
		'pi --mode json',
	],
	omp: [
		// Brand and CLI references
		'Oh My Pi',
		'omp',
		'~/.omp',
	],
	grok: [
		// Brand references (agentMetadata, provider capabilities)
		'Grok',
		'Grok CLI',
		'xAI',
		// Model references: the ids grok 1.0.70 lists in its account models_cache.json
		// (readGrokModelsCache in src/main/agents/detector.ts). This list is static
		// renderer data, so it cannot read discovery; refresh it with the cache.
		'grok-4.7',
		'grok-4.7-build-fast',
		'grok-4.6',
		'grok-4.5',
		// Session and headless-turn terms (provider definition, GrokSessionStorage).
		// No slash commands: supportsSlashCommands is false and the native catalog is
		// discovered per session, so there is no fixed list to scrub.
		'~/.grok',
		'~/.grok/sessions',
		'--resume',
		'--prompt-file',
		'--always-approve',
		'--permission-mode plan',
		'streaming-json',
	],
	antigravity: [
		// Brand references (agentMetadata, provider definition)
		'Antigravity',
		'Antigravity CLI',
		'agy',
		'Gemini',
		// Model families `agy models` lists (antigravityModels.ts splits the effort
		// suffix off). Static renderer data; refresh it with the CLI catalogue.
		'gemini-4-carbon',
		'gemini-4-neon',
		'gemini-4-hydrogen',
		'gemini-4-argon',
		'gpt-oss-120b',
		// Session and headless-turn terms (definition, AntigravitySessionStorage).
		// Skill names are discovered per folder (`agy -p /skills`), so there is no
		// fixed list to scrub.
		'~/.gemini/antigravity-cli',
		'--conversation',
		'--dangerously-skip-permissions',
		'--effort',
		'stream-json',
		'GEMINI.md',
	],
	acp: [
		// The protocol only. The agent behind it is the user's own choice, so its
		// brand and commands are not known here.
		'Agent Client Protocol',
	],
	terminal: [
		// Terminal has no agent-specific artifacts
	],
};

/**
 * Notes about target agent capabilities that should be included in the transfer prompt.
 * Helps the grooming agent understand what the target can and cannot do.
 */
export const AGENT_TARGET_NOTES: Partial<Record<ToolType, string>> = {
	'claude-code': `
    Claude Code is an AI coding assistant by Anthropic.
    It can read and edit files, run terminal commands, search code, and interact with git.
    It uses slash commands like /compact, /clear, /cost for session management.
    It can handle large codebases and multi-file changes.
  `,
	opencode: `
    OpenCode is a multi-model AI coding assistant.
    It supports multiple AI providers and models.
    It can read and edit files, run commands, and search code.
  `,
	kilo: `
    Kilo (KiloCode) is a multi-model AI coding assistant, forked from OpenCode.
    It supports multiple AI providers and models.
    It can read and edit files, run commands, and search code.
  `,
	codex: `
    OpenAI Codex is an AI coding assistant by OpenAI.
    It uses reasoning models like o1, o3, and o4-mini.
    It can read files, edit code, and run terminal commands.
    It excels at complex reasoning and problem-solving.
  `,
	'factory-droid': `
    Factory Droid is an enterprise AI coding assistant by Factory.
    It supports multiple model providers (Claude, GPT, Gemini).
    It can read and edit files, run commands, search code, and interact with git.
    It has tiered autonomy levels for controlling operation permissions.
  `,
	grok: `
    Grok CLI is xAI's coding agent CLI.
    Maestro drives it headless: one prompt per turn, chained by resuming the same session.
    It can read and edit files, run terminal commands, and search code.
    It accepts images referenced by file path and supports model selection.
    It has no slash commands, project memory file, or appended system rules here,
    so put every instruction and piece of context directly in the transferred message.
  `,
	antigravity: `
    Antigravity CLI is Google's coding agent CLI (agy), running Gemini models.
    Maestro drives it headless: one prompt per turn, chained by resuming the same conversation.
    It can read and edit files, run terminal commands, and search code.
    It accepts images referenced by file path and supports model and reasoning-effort selection.
    Its slash commands here are only its skills; it has no session commands (/clear, /compact)
    or appended system rules, so put every instruction and piece of context directly in the
    transferred message.
  `,
	'copilot-cli': `
    GitHub Copilot CLI is an AI coding assistant supporting multiple models.
    It can read and edit files, run commands, search code, and accept image attachments.
  `,
	'qwen3-coder': `
    Qwen3 Coder is a CLI coding assistant supporting headless stream-json turns.
    It can read and edit files, run commands, search code, and resume prior sessions.
  `,
	hermes: `
    Hermes is Nous Research's CLI coding assistant.
    Maestro runs it in plain-text single-turn mode without native session resume,
    so put every needed fact and instruction directly in the transferred message.
  `,
	pi: `
    Pi is an extensible CLI coding harness.
    It can read and edit files, run commands, search code, and resume sessions.
  `,
	omp: `
    Oh My Pi (omp) is a multi-model coding agent CLI.
    It can read and edit files, run commands, search code, and resume sessions.
  `,
	acp: `
    This is an agent that speaks the Agent Client Protocol; its product and model are not known.
    It can usually read and edit files, run commands, and search code.
    Assume no project memory file, slash commands, or appended system rules,
    so put every instruction and piece of context directly in the transferred message.
  `,
	terminal: `
    Terminal is a raw shell interface.
    It executes shell commands directly without AI interpretation.
  `,
};

/**
 * Get the human-readable name for an agent type.
 */
export function getAgentDisplayName(agentType: ToolType): string {
	return getDisplayName(agentType);
}

/**
 * Build a context transfer prompt with agent-specific artifact information.
 *
 * @param sourceAgent - The agent type the context is coming from
 * @param targetAgent - The agent type the context is going to
 * @returns A customized transfer prompt with agent-specific details
 */
export function buildContextTransferPrompt(sourceAgent: ToolType, targetAgent: ToolType): string {
	const sourceArtifacts = AGENT_ARTIFACTS[sourceAgent] || [];
	const targetNotes = AGENT_TARGET_NOTES[targetAgent] || 'No specific notes for this agent.';

	// Format artifacts as a bullet list
	const artifactList =
		sourceArtifacts.length > 0
			? sourceArtifacts.map((a) => `- "${a}"`).join('\n')
			: '- No specific artifacts to remove';

	// Replace template variables in the transfer prompt
	return getContextTransferPrompt()
		.replace('{{sourceAgent}}', getAgentDisplayName(sourceAgent))
		.replace('{{targetAgent}}', getAgentDisplayName(targetAgent))
		.replace('{{sourceAgentArtifacts}}', artifactList)
		.replace('{{targetAgentNotes}}', targetNotes.trim());
}

/**
 * Result of the grooming process.
 */
export interface GroomingResult {
	/** The consolidated log entries after grooming */
	groomedLogs: LogEntry[];
	/** Estimated tokens saved through deduplication and consolidation */
	tokensSaved: number;
	/** Whether the grooming was successful */
	success: boolean;
	/** Error message if grooming failed */
	error?: string;
}

/**
 * Configuration options for the grooming service.
 */
export interface GroomingConfig {
	/** Maximum time to wait for grooming response (ms) */
	timeoutMs?: number;
	/** Default agent type for grooming session */
	defaultAgentType?: ToolType;
}

/**
 * The grooming agent's own identity, read from the session whose provider
 * runs the turn, for a {@link MergeRequest}. Without it the turn runs under
 * the process-global account and locally, even for an agent on a remote.
 */
export function groomingIdentityOf(
	session: Pick<
		Session,
		| 'id'
		| 'sessionSshRemoteConfig'
		| 'customPath'
		| 'customArgs'
		| 'customEnvVars'
		| 'customModel'
		| 'customEffort'
		| 'toolType'
	> &
		ClaudeTokenSourceFields,
	tab?: Pick<AITab, 'customModel' | 'customEffort'>
): Pick<
	MergeRequest,
	| 'sshRemoteConfig'
	| 'customPath'
	| 'customArgs'
	| 'customEnvVars'
	| 'customModel'
	| 'claudeTokenSource'
	| 'ownerAgentId'
> {
	return {
		ownerAgentId: session.id,
		sshRemoteConfig: session.sessionSshRemoteConfig,
		customPath: session.customPath,
		customArgs: session.customArgs,
		customEnvVars: session.customEnvVars,
		// The model the tab's chat turns run on (the agent's without a tab), so grooming runs
		// on it rather than on a CLI default the account may refuse.
		customModel: codifyTurnSettings(tab, session).turnModel,
		claudeTokenSource: getClaudeTokenSourceFields(session),
	};
}

/**
 * Options for the grooming turn. Grooming only reads the prompt and answers,
 * so it is always a read-only turn: the main process applies the provider's
 * enforced read-only flags, and refuses a provider that cannot enforce them
 * (Grok's prompt-file route) instead of running it unrestricted. Tools are not
 * disabled here: Grok has no verified all-tools-off flag and the main process
 * refuses `disableTools` for it. Not a cheap turn: the output BECOMES context.
 */
function groomingTurnOptions(
	request: MergeRequest
): NonNullable<Parameters<typeof window.maestro.context.groomContext>[3]> {
	return {
		readOnly: true,
		sshRemoteConfig: request.sshRemoteConfig,
		customPath: request.customPath,
		customArgs: request.customArgs,
		customEnvVars: request.customEnvVars,
		customModel: request.customModel,
		claudeTokenSource: request.claudeTokenSource,
		ownerAgentId: request.ownerAgentId,
	};
}

/**
 * Service for grooming and consolidating multiple conversation contexts.
 *
 * @example
 * const groomer = new ContextGroomingService();
 * const result = await groomer.groomContexts(
 *   { sources, targetAgent: 'claude-code', targetProjectRoot: '/project' },
 *   (progress) => updateUI(progress)
 * );
 */
export class ContextGroomingService {
	/**
	 * How many grooming calls are waiting on the main process. A count, not a
	 * flag: two surfaces can groom at once, and the first to finish must not
	 * report the other as idle.
	 */
	private groomingInFlight = 0;

	constructor(_config: GroomingConfig = {}) {
		// Config reserved for future use (e.g., custom grooming parameters)
	}

	/**
	 * Groom multiple contexts into a consolidated set of log entries.
	 *
	 * This method orchestrates the entire grooming process:
	 * 1. Collects and formats all source contexts
	 * 2. Creates a temporary grooming session
	 * 3. Sends the formatted contexts with grooming instructions
	 * 4. Parses the groomed output back to log entries
	 * 5. Cleans up the temporary session
	 *
	 * @param request - The merge request containing source contexts and target info
	 * @param onProgress - Callback for progress updates during the grooming process
	 * @returns Promise resolving to the grooming result with consolidated logs
	 *
	 * @example
	 * const result = await service.groomContexts(
	 *   {
	 *     sources: [context1, context2],
	 *     targetAgent: 'claude-code',
	 *     targetProjectRoot: '/my/project',
	 *   },
	 *   (progress) => logger.info(`${progress.progress}%: ${progress.message}`)
	 * );
	 */
	async groomContexts(
		request: MergeRequest,
		onProgress: (progress: GroomingProgress) => void
	): Promise<GroomingResult> {
		const { sources, targetProjectRoot, groomingPrompt } = request;

		// Initial progress update
		onProgress({
			stage: 'collecting',
			progress: 0,
			message: 'Collecting contexts...',
		});

		try {
			// Stage 1: Collect and format contexts
			const formattedContexts = this.formatContextsForGrooming(sources);
			const originalTokenCount = calculateTotalTokens(sources);

			onProgress({
				stage: 'collecting',
				progress: 25,
				message: `Collected ${sources.length} context(s) with ~${originalTokenCount} tokens`,
			});

			// Stage 2: Create grooming session
			onProgress({
				stage: 'grooming',
				progress: 30,
				message: 'Starting grooming session...',
			});

			// Build the grooming prompt
			const prompt = this.buildGroomingPrompt(formattedContexts, groomingPrompt);

			onProgress({
				stage: 'grooming',
				progress: 40,
				message: 'Sending contexts for consolidation...',
			});

			// One call: the main process spawns a batch turn with the prompt and
			// returns its response. Counted while it is out, so a cancel knows
			// there is something to stop.
			this.groomingInFlight++;
			let groomedText: string;
			try {
				groomedText = await window.maestro.context.groomContext(
					targetProjectRoot,
					request.targetAgent,
					prompt,
					groomingTurnOptions(request)
				);
			} finally {
				this.groomingInFlight--;
			}

			onProgress({
				stage: 'grooming',
				progress: 80,
				message: 'Processing groomed output...',
			});

			// Parse the groomed output
			const groomedLogs = parseGroomedOutput(groomedText);
			const groomedTokenCount = this.estimateGroomedTokens(groomedLogs);
			const tokensSaved = Math.max(0, originalTokenCount - groomedTokenCount);

			onProgress({
				stage: 'complete',
				progress: 100,
				message: `Grooming complete. Saved ~${tokensSaved} tokens`,
			});

			return {
				groomedLogs,
				tokensSaved,
				success: true,
			};
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error during grooming';

			onProgress({
				stage: 'complete',
				progress: 100,
				message: `Grooming failed: ${errorMessage}`,
			});

			return {
				groomedLogs: [],
				tokensSaved: 0,
				success: false,
				error: errorMessage,
			};
		}
	}

	/**
	 * Format all source contexts into a single text for the grooming prompt.
	 *
	 * @param sources - Array of context sources to format
	 * @returns Formatted string containing all contexts
	 */
	private formatContextsForGrooming(sources: ContextSource[]): string {
		const sections: string[] = [];

		for (let i = 0; i < sources.length; i++) {
			const source = sources[i];
			const tokenEstimate = estimateTokenCount(source);

			sections.push(`
---
### Context ${i + 1}: ${source.name}
Agent: ${source.agentType}
Project: ${source.projectRoot}
Estimated tokens: ~${tokenEstimate}
---

${formatLogsForGrooming(source.logs)}
`);
		}

		return sections.join('\n\n');
	}

	/**
	 * Build the complete grooming prompt with system instructions and contexts.
	 *
	 * @param formattedContexts - The formatted context string
	 * @param customPrompt - Optional custom grooming instructions
	 * @returns Complete prompt to send to the grooming agent
	 */
	private buildGroomingPrompt(formattedContexts: string, customPrompt?: string): string {
		const systemPrompt = customPrompt || getContextGroomingPrompt();

		return `${systemPrompt}

${formattedContexts}

---

Please consolidate the above contexts into a single, coherent summary following the output format specified. Remove duplicates, summarize repetitive discussions, and preserve all important decisions and code changes.`;
	}

	/**
	 * Estimate token count for groomed log entries.
	 *
	 * @param logs - The groomed log entries
	 * @returns Estimated token count
	 */
	private estimateGroomedTokens(logs: LogEntry[]): number {
		let totalChars = 0;
		for (const log of logs) {
			totalChars += log.text.length;
		}
		// Use same 4 chars per token heuristic as contextExtractor
		return Math.ceil(totalChars / 4);
	}

	/**
	 * Cancel any active grooming operation.
	 * This should be called when the user cancels the merge operation.
	 *
	 * The grooming turn runs in the main process, so that is where it is
	 * stopped: `cancelGrooming` kills it, and the `groomContext` call waiting on
	 * it rejects. The same call the summarizer's cancel makes.
	 */
	async cancelGrooming(): Promise<void> {
		if (this.groomingInFlight === 0) return;
		try {
			await window.maestro.context.cancelGrooming();
		} catch (error) {
			logger.error('[ContextGroomer] Failed to cancel grooming:', undefined, error);
		}
	}

	/**
	 * Check if a grooming operation is currently in progress.
	 */
	isGroomingActive(): boolean {
		return this.groomingInFlight > 0;
	}
}

/**
 * Default singleton instance of the grooming service.
 * Use this for most cases unless you need custom configuration.
 */
export const contextGroomingService = new ContextGroomingService();
