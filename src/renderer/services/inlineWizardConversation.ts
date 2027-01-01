/**
 * inlineWizardConversation.ts
 *
 * Service for managing AI conversations during inline wizard mode.
 * This service handles starting conversations with appropriate system prompts,
 * sending messages to the AI agent, and parsing structured responses.
 *
 * Unlike the onboarding wizard's conversationManager which uses a class singleton,
 * this service exports stateless functions that work with the useInlineWizard hook's state.
 *
 * The conversation is kept in this window for every agent. A hosted agent's turns run on its
 * Federation host (`hostedUnattendedTurn.ts`), read-only, and answer whole: nothing streams.
 */

import type { ToolType, ProcessConfig } from '../types';
import type { InlineWizardMessage } from '../hooks/batch/inlineWizard/types';
import type { ExistingDocument as BaseExistingDocument } from '../utils/existingDocsDetector';
import { logger } from '../utils/logger';
import {
	wizardHasOwnCommand,
	wizardProviderLabel,
	wizardTurnAccess,
	wizardTurnNamesAccess,
} from '../utils/wizardTurn';
import { CLAUDE_WIZARD_INTERVIEW_ARGS } from '../utils/claudeWizard';
import { wizardInterviewSpawnFields } from '../utils/wizardInterview';
import {
	recordWizardTurn,
	wizardSessionToResume,
	type WizardContinuation,
} from '../utils/wizardContinuation';
import { readGrokWizardOutput, GROK_WIZARD_DISCOVERY_ARGS } from '../utils/grokWizard';
import {
	parseStructuredOutput,
	getConfidenceColor,
} from '../components/Wizard/services/wizardPrompts';

import {
	runHostedUnattendedTurn,
	runsOnFederationHost,
	stopHostedUnattendedTurn,
} from './hostedUnattendedTurn';
import { getPrompt, loadPromptIds } from './promptCache';

const INLINE_WIZARD_CONVERSATION_PROMPT_IDS = [
	'wizard-inline-iterate',
	'wizard-inline-new',
] as const;

export async function loadInlineWizardConversationPrompts(force = false): Promise<void> {
	await loadPromptIds(INLINE_WIZARD_CONVERSATION_PROMPT_IDS, force);
}

function getWizardInlineIteratePrompt(): string {
	return getPrompt('wizard-inline-iterate');
}

function getWizardInlineNewPrompt(): string {
	return getPrompt('wizard-inline-new');
}

/**
 * Extended ExistingDocument interface that includes loaded content.
 * The base ExistingDocument from existingDocsDetector only has metadata;
 * this interface adds the content field needed for the iterate mode prompt.
 */
export interface ExistingDocumentWithContent extends BaseExistingDocument {
	/** Document content (must be loaded before passing to conversation) */
	content: string;
}

/**
 * Existing document type that can be either loaded (with content) or unloaded.
 * For iterate mode, documents should be loaded before passing to the service.
 */
export type ExistingDocument = BaseExistingDocument | ExistingDocumentWithContent;

/**
 * Type guard to check if a document has content loaded.
 */
function hasContent(doc: ExistingDocument): doc is ExistingDocumentWithContent {
	return 'content' in doc && typeof doc.content === 'string';
}
import { substituteTemplateVariables, type TemplateContext } from '../utils/templateVariables';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../shared/claudeTokenMode';
import { buildCrewPlaybookDiscoveryAddendum } from '../../shared/crew/crewPlaybookPrompt';

/**
 * Structured response format expected from the agent.
 * Same format as the onboarding wizard for consistency.
 */
export interface WizardResponse {
	/** Confidence level (0-100) indicating how well the agent understands the work */
	confidence: number;
	/** Whether the agent feels ready to proceed with document generation */
	ready: boolean;
	/** The agent's message to display to the user */
	message: string;
	/**
	 * Short human-readable name for the playbook (e.g. "HTML Chat Interface"),
	 * extracted from the agent's JSON. Optional - older prompts may omit it,
	 * and the wizard falls back to the session name when absent.
	 */
	projectName?: string;
}

/**
 * Result of sending a message to the wizard conversation.
 */
export interface InlineWizardSendResult {
	/** Whether the operation was successful */
	success: boolean;
	/** The parsed response (if successful) */
	response?: WizardResponse;
	/** Error message (if unsuccessful) */
	error?: string;
	/** Raw output from the agent (for debugging) */
	rawOutput?: string;
	/** The Claude agent session ID (session_id) extracted from output - can be used to resume */
	agentSessionId?: string;
}

/**
 * Configuration for starting an inline wizard conversation.
 */
export interface InlineWizardConversationConfig {
	/** The agent the wizard belongs to: a hosted agent's turns run on its host. */
	ownerAgentId?: string;
	/** Wizard mode ('new' or 'iterate') */
	mode: 'new' | 'iterate';
	/** The AI agent type to use */
	agentType: ToolType;
	/** Working directory path */
	directoryPath: string;
	/** Project name (derived from session or directory) */
	projectName: string;
	/** Goal for iterate mode (what the user wants to add/change) */
	goal?: string;
	/** Existing Auto Run documents (for iterate mode context) */
	existingDocs?: ExistingDocument[];
	/** Auto Run folder path */
	autoRunFolderPath?: string;
	/** SSH remote configuration (for remote execution) */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Conductor profile (user's About Me from settings) */
	conductorProfile?: string;
	/** History file path for task recall (optional, enables AI to recall recent work) */
	historyFilePath?: string;
	/** Custom path to agent binary (overrides agent-level) */
	sessionCustomPath?: string;
	/** Custom CLI arguments (overrides agent-level) */
	sessionCustomArgs?: string;
	/** Custom environment variables (overrides agent-level) */
	sessionCustomEnvVars?: Record<string, string>;
	/** Custom model ID (overrides agent-level) */
	sessionCustomModel?: string;
	sessionCustomEffort?: string;
	/** The agent's Claude token source, so a TUI agent's wizard runs through maestro-p */
	sessionClaudeTokenSource?: ClaudeTokenSourceFields;
	/** Whether to tailor discovery for a Crew-compatible Auto Run Playbook */
	crewCompatible?: boolean;
}

/**
 * Session state for tracking the inline wizard conversation.
 */
export interface InlineWizardConversationSession {
	/** Unique session ID for this wizard conversation */
	sessionId: string;
	/** The agent the wizard belongs to: a hosted agent's turns run on its host. */
	ownerAgentId?: string;
	/** The agent type */
	agentType: ToolType;
	/** Working directory */
	directoryPath: string;
	/** Project name */
	projectName: string;
	/** The generated system prompt */
	systemPrompt: string;
	/** Base system prompt without optional Crew discovery addendum */
	baseSystemPrompt?: string;
	/** Whether Crew-compatible Auto Run Playbook mode is active on this session */
	crewCompatible?: boolean;
	/** Whether the session is active */
	isActive: boolean;
	/** SSH remote configuration (for remote execution) */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Custom path to agent binary */
	sessionCustomPath?: string;
	/** Custom CLI arguments */
	sessionCustomArgs?: string;
	/** Custom environment variables */
	sessionCustomEnvVars?: Record<string, string>;
	/** Custom model ID */
	sessionCustomModel?: string;
	sessionCustomEffort?: string;
	/** The agent's Claude token source, so a TUI agent's wizard runs through maestro-p */
	sessionClaudeTokenSource?: ClaudeTokenSourceFields;
	/** The provider session the last answered message ran in, for the next one to continue */
	continuation?: WizardContinuation | null;
}

/**
 * Callback type for receiving output chunks during streaming.
 */
export type OnChunkCallback = (chunk: string) => void;

/**
 * Callbacks for conversation progress.
 */
export interface ConversationCallbacks {
	/** Called when message is being sent */
	onSending?: () => void;
	/** Called when agent starts responding */
	onReceiving?: () => void;
	/** Called with partial output chunks */
	onChunk?: OnChunkCallback;
	/** Called with thinking/reasoning content as it streams */
	onThinkingChunk?: OnChunkCallback;
	/** Called when a tool execution event is received (for showThinking display) */
	onToolExecution?: (toolEvent: { toolName: string; state?: unknown; timestamp: number }) => void;
	/** Called when response is complete */
	onComplete?: (result: InlineWizardSendResult) => void;
	/** Called when an error occurs */
	onError?: (error: string) => void;
	/** Whether the user stopped this message, so no process may start for it anymore */
	isCanceled?: () => boolean;
}

/**
 * Confidence threshold for the agent to be considered "ready".
 * Matches the onboarding wizard's threshold for consistency.
 */
export const READY_CONFIDENCE_THRESHOLD = 80;

/**
 * Suffix appended to each user message to remind the agent about JSON format.
 * Keep discovery turns bounded so tool loops cannot leave the wizard waiting
 * indefinitely. The launch request also carries Grok's read-only intent.
 */
const STRUCTURED_OUTPUT_SUFFIX = `

IMPORTANT: This is a discovery conversation. You may read files or fetch issue/docs URLs to scope the work, but do not implement changes or run long multi-step builds. Prefer short clarifying questions when context is thin. End every turn with ONLY valid JSON in this exact format:
{"confidence": <0-100>, "ready": <true/false>, "message": "<your response>"}`;

/**
 * Generate a unique session ID for wizard conversations.
 */
function generateWizardSessionId(): string {
	return `inline-wizard-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Generate the appropriate system prompt based on wizard mode.
 *
 * @param config Configuration including mode, project info, and existing docs
 * @returns The complete system prompt for the agent
 */
function generateBaseInlineWizardPrompt(config: InlineWizardConversationConfig): string {
	const { mode, projectName, directoryPath, goal, existingDocs, autoRunFolderPath } = config;

	// Select the base prompt based on mode
	let basePrompt: string;
	if (mode === 'iterate') {
		basePrompt = getWizardInlineIteratePrompt();
	} else {
		// 'new' mode uses the new plan prompt
		basePrompt = getWizardInlineNewPrompt();
	}

	// Handle wizard-specific variables that have different semantics from the central template system
	let prompt = basePrompt
		.replace(/\{\{PROJECT_NAME\}\}/gi, projectName || 'this project')
		.replace(/\{\{READY_CONFIDENCE_THRESHOLD\}\}/gi, String(READY_CONFIDENCE_THRESHOLD));

	// For iterate mode, add existing docs and goal
	if (mode === 'iterate') {
		// Format existing documents - only include content if loaded
		let docsContent = 'No existing documents found.';
		if (existingDocs && existingDocs.length > 0) {
			const formattedDocs = existingDocs.map((doc) => {
				if (hasContent(doc)) {
					return `### ${doc.filename}\n\n${doc.content}`;
				} else {
					// Document exists but content not loaded - show just the filename
					return `### ${doc.filename}\n\n(Content not loaded)`;
				}
			});
			docsContent = formattedDocs.join('\n\n---\n\n');
		}

		prompt = prompt
			.replace(/\{\{EXISTING_DOCS\}\}/gi, docsContent)
			.replace(/\{\{ITERATE_GOAL\}\}/gi, goal || 'Not specified');
	}

	// Build template context for remaining variables
	// Include historyFilePath for {{AGENT_HISTORY_PATH}} task recall
	const templateContext: TemplateContext = {
		session: {
			id: 'inline-wizard',
			name: projectName,
			toolType: config.agentType,
			cwd: directoryPath,
			fullPath: directoryPath,
			autoRunFolderPath: autoRunFolderPath,
		},
		autoRunFolder: autoRunFolderPath,
		conductorProfile: config.conductorProfile,
		historyFilePath: config.historyFilePath,
	};

	// Substitute any remaining template variables
	prompt = substituteTemplateVariables(prompt, templateContext);

	return prompt;
}

export function generateInlineWizardPrompt(config: InlineWizardConversationConfig): string {
	const basePrompt = generateBaseInlineWizardPrompt(config);
	if (config.crewCompatible) {
		return `${basePrompt}\n\n${buildCrewPlaybookDiscoveryAddendum()}`;
	}
	return basePrompt;
}

/**
 * Syncs an existing conversation session's system prompt when the user toggles
 * Crew-compatible Auto Run Playbook mode mid-discovery.
 */
export function applyCrewCompatibleToSession(
	session: InlineWizardConversationSession,
	crewCompatible: boolean
): void {
	const base = session.baseSystemPrompt ?? session.systemPrompt;
	session.baseSystemPrompt = base;
	session.crewCompatible = crewCompatible;
	session.systemPrompt = crewCompatible
		? `${base}\n\n${buildCrewPlaybookDiscoveryAddendum()}`
		: base;
}

/**
 * Start an inline wizard conversation session.
 *
 * This creates a session configuration that can be used for subsequent
 * message exchanges. Unlike the onboarding wizard, this doesn't spawn
 * a persistent process - each message is a separate agent invocation.
 *
 * @param config Configuration for the conversation
 * @returns Session information for the conversation
 */
export function startInlineWizardConversation(
	config: InlineWizardConversationConfig
): InlineWizardConversationSession {
	const sessionId = generateWizardSessionId();
	const baseSystemPrompt = generateBaseInlineWizardPrompt(config);
	const crewCompatible = Boolean(config.crewCompatible);
	const systemPrompt = crewCompatible
		? `${baseSystemPrompt}\n\n${buildCrewPlaybookDiscoveryAddendum()}`
		: baseSystemPrompt;

	logger.info(`Created wizard conversation session`, '[InlineWizardConversation]', {
		sessionId,
		mode: config.mode,
		agentType: config.agentType,
		projectName: config.projectName,
		promptLength: systemPrompt.length,
	});

	return {
		sessionId,
		ownerAgentId: config.ownerAgentId,
		agentType: config.agentType,
		directoryPath: config.directoryPath,
		projectName: config.projectName,
		systemPrompt,
		baseSystemPrompt,
		crewCompatible,
		isActive: true,
		// Only pass SSH config if it is explicitly enabled to prevent false positives in process manager
		sessionSshRemoteConfig: config.sessionSshRemoteConfig?.enabled
			? config.sessionSshRemoteConfig
			: undefined,
		sessionCustomPath: config.sessionCustomPath,
		sessionCustomArgs: config.sessionCustomArgs,
		sessionCustomEnvVars: config.sessionCustomEnvVars,
		sessionCustomModel: config.sessionCustomModel,
		sessionCustomEffort: config.sessionCustomEffort,
		sessionClaudeTokenSource: config.sessionClaudeTokenSource,
	};
}

/**
 * Build the full prompt including conversation context.
 *
 * Uses array.join() for efficient string building with large conversation histories.
 *
 * @param session The conversation session
 * @param userMessage The current user message
 * @param conversationHistory Previous messages in the conversation
 * @returns The complete prompt to send to the agent
 */
function buildPromptWithContext(
	session: InlineWizardConversationSession,
	userMessage: string,
	conversationHistory: InlineWizardMessage[]
): string {
	const parts: string[] = [session.systemPrompt, ''];

	// Add conversation history using array.join() for efficiency
	if (conversationHistory.length > 0) {
		parts.push('## Previous Conversation', '');
		const historyLines = conversationHistory
			.filter((msg) => msg.role === 'user' || msg.role === 'assistant')
			.map((msg) => `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`);
		parts.push(...historyLines, '');
	}

	// Add the current user message with structured output suffix
	parts.push('## Current Message', '');
	parts.push(userMessage + STRUCTURED_OUTPUT_SUFFIX);

	return parts.join('\n');
}

/**
 * Parse a structured response from the agent.
 *
 * Delegates to the shared parseStructuredOutput from wizardPrompts.ts to avoid
 * code duplication. The shared implementation handles multiple fallback strategies
 * for extracting JSON from agent responses.
 *
 * @param response The raw response string from the agent
 * @returns Parsed WizardResponse or null if parsing failed
 */
export function parseWizardResponse(
	response: string,
	requireStructured = false
): WizardResponse | null {
	const result = parseStructuredOutput(response);
	if (
		requireStructured &&
		(!result.parseSuccess ||
			!result.structured?.message.trim() ||
			!Number.isFinite(result.structured.confidence))
	)
		return null;

	if (result.parseSuccess && result.structured) {
		// Apply our ready threshold check on top of the shared parsing
		return {
			confidence: result.structured.confidence,
			ready: result.structured.ready && result.structured.confidence >= READY_CONFIDENCE_THRESHOLD,
			message: result.structured.message,
			projectName: result.structured.projectName,
		};
	}

	// If parsing failed but we have a structured response from fallback, use it
	if (result.structured) {
		return {
			confidence: result.structured.confidence,
			ready: result.structured.ready && result.structured.confidence >= READY_CONFIDENCE_THRESHOLD,
			message: result.structured.message,
			projectName: result.structured.projectName,
		};
	}

	return null;
}

/**
 * Extract the provider session ID from agent JSON output.
 * Returns the first session identifier found in init or result-style messages.
 */
function extractAgentSessionIdFromOutput(output: string): string | null {
	try {
		const lines = output.split('\n');
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const msg = JSON.parse(line);
				if (msg.session_id) {
					return msg.session_id;
				}
				if (msg.sessionId) {
					return msg.sessionId;
				}
				if (msg.data?.sessionId) {
					return msg.data.sessionId;
				}
			} catch {
				// Ignore non-JSON lines
			}
		}
	} catch {
		// Fallback
	}
	return null;
}

/**
 * Extract the result text from agent JSON output.
 * Handles different agent output formats (Claude Code, Copilot, OpenCode, Codex, Grok).
 */
function extractResultFromStreamJson(output: string, agentType: ToolType): string | null {
	try {
		const lines = output.split('\n');

		// For OpenCode: concatenate all text parts
		if (agentType === 'opencode' || agentType === 'kilo') {
			const textParts: string[] = [];
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line);
					if (msg.type === 'text' && msg.part?.text) {
						textParts.push(msg.part.text);
					}
				} catch {
					// Ignore non-JSON lines
				}
			}
			if (textParts.length > 0) {
				return textParts.join('');
			}
		}

		// For Codex: look for message content
		if (agentType === 'codex') {
			const textParts: string[] = [];
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line);
					if (msg.type === 'agent_message' && msg.content) {
						for (const block of msg.content) {
							if (block.type === 'text' && block.text) {
								textParts.push(block.text);
							}
						}
					}
					if (msg.type === 'message' && msg.text) {
						textParts.push(msg.text);
					}
				} catch {
					// Ignore non-JSON lines
				}
			}
			if (textParts.length > 0) {
				return textParts.join('');
			}
		}

		// For Copilot: final answers arrive as assistant.message with phase=final_answer
		if (agentType === 'copilot-cli') {
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const msg = JSON.parse(line);
					if (msg.type === 'assistant.message' && msg.data?.phase === 'final_answer') {
						return typeof msg.data?.content === 'string' ? msg.data.content : null;
					}
				} catch {
					// Ignore non-JSON lines
				}
			}
		}

		// For Claude Code: look for result message
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const msg = JSON.parse(line);
				if (msg.type === 'result' && msg.result) {
					return msg.result;
				}
			} catch {
				// Ignore non-JSON lines
			}
		}
	} catch {
		// Fallback to raw output
	}
	return null;
}

/**
 * Build CLI args for the agent based on its type and capabilities.
 * For wizard conversations, we restrict tool usage to read-only operations
 * to prevent the agent from making changes during the discovery phase.
 */
function buildArgsForAgent(agent: any): string[] {
	const agentId = agent.id;

	switch (agentId) {
		case 'claude-code': {
			const args = [...(agent.args || [])];
			// Ensure stream-json output format for proper parsing and thinking-chunk events
			if (!args.includes('--output-format')) {
				args.push('--output-format', 'stream-json');
			}
			if (!args.includes('--include-partial-messages')) {
				args.push('--include-partial-messages');
			}
			// The interview reads the project and must not change it.
			// --allowedTools only pre-approves the read tools; the interview args
			// are what block the shell and file-writing tools.
			if (!args.includes('--allowedTools')) {
				// Split tools into separate arguments for better cross-platform compatibility (especially Windows)
				args.push('--allowedTools', 'Read', 'Glob', 'Grep', 'LS');
			}
			args.push(...CLAUDE_WIZARD_INTERVIEW_ARGS);
			return args;
		}

		case 'codex': {
			// Return only base args - the IPC handler's buildAgentArgs() adds
			// batchModePrefix, batchModeArgs, jsonOutputArgs, and workingDirArgs
			// automatically when a prompt is present. Adding them here would
			// duplicate flags and cause "unexpected argument" exit code 2.
			return [...(agent.args || [])];
		}

		case 'grok': {
			// Shared discovery caps; permission intent travels through process.spawn.
			// Leave batch/json/cwd/prompt out - IPC buildAgentArgs adds those.
			const args = [...(agent.args || [])];
			args.push(...GROK_WIZARD_DISCOVERY_ARGS);
			return args;
		}

		default: {
			return [...(agent.args || [])];
		}
	}
}

/** How long one discovery turn may take on a host, whose silence nobody here can hear. */
const HOSTED_TURN_TIMEOUT_MS = 20 * 60_000;

/** One discovery turn of a hosted agent, on its host. */
async function sendWizardMessageOnHost(
	session: InlineWizardConversationSession,
	ownerAgentId: string,
	prompt: string,
	callbacks: ConversationCallbacks | undefined,
	images: string[] | undefined
): Promise<InlineWizardSendResult> {
	callbacks?.onReceiving?.();
	const turn = await runHostedUnattendedTurn({
		agentId: ownerAgentId,
		key: session.sessionId,
		prompt,
		permissionMode: 'readonly',
		timeoutMs: HOSTED_TURN_TIMEOUT_MS,
		...(images?.length ? { images } : {}),
		...(session.sessionCustomModel ? { model: session.sessionCustomModel } : {}),
		...(session.sessionCustomEffort ? { effort: session.sessionCustomEffort } : {}),
	});
	if (!turn.ok) return { success: false, error: turn.error };
	// As for a turn run here: Grok requires validated structure and never hands on a session id.
	const isGrok = session.agentType === 'grok';
	const response = turn.answer.trim() ? parseWizardResponse(turn.answer, isGrok) : null;
	const agentSessionId = isGrok ? undefined : turn.agentSessionId;
	return response
		? { success: true, response, rawOutput: turn.answer, agentSessionId }
		: {
				success: false,
				error: 'Failed to parse agent response',
				rawOutput: turn.answer,
				agentSessionId,
			};
}

/**
 * Send a message to the inline wizard conversation and wait for a response.
 *
 * Each message runs a new agent process (batch mode). It continues the provider
 * session of the previous message when there is one to continue, and otherwise
 * sends the whole conversation.
 *
 * @param session The conversation session
 * @param userMessage The user's message to send
 * @param conversationHistory Previous messages in the conversation
 * @param callbacks Optional callbacks for progress updates
 * @param images Image data URLs attached to this message
 * @returns The result of sending the message
 */
export async function sendWizardMessage(
	session: InlineWizardConversationSession,
	userMessage: string,
	conversationHistory: InlineWizardMessage[],
	callbacks?: ConversationCallbacks,
	images?: string[]
): Promise<InlineWizardSendResult> {
	if (!session.isActive) {
		return {
			success: false,
			error: 'Session is not active',
		};
	}

	callbacks?.onSending?.();

	try {
		const { ownerAgentId } = session;
		if (runsOnFederationHost(ownerAgentId)) {
			const answered = await sendWizardMessageOnHost(
				session,
				ownerAgentId,
				buildPromptWithContext(session, userMessage, conversationHistory),
				callbacks,
				images
			);
			if (answered.success) callbacks?.onComplete?.(answered);
			else callbacks?.onError?.(answered.error || 'Unknown error');
			return answered;
		}

		// Get the agent configuration
		const [agent, providerSettings] = await Promise.all([
			window.maestro.agents.get(session.agentType),
			window.maestro.agents.getConfig(session.agentType),
		]);
		// For SSH remote sessions, skip local availability checks since agent may be remote
		const isRemoteSession = session.sessionSshRemoteConfig?.enabled;
		if (
			!agent &&
			!isRemoteSession &&
			!wizardHasOwnCommand(session.agentType, session.sessionCustomPath)
		) {
			return {
				success: false,
				error: `Agent ${session.agentType} is not available`,
			};
		}
		if (
			agent &&
			!agent.available &&
			!isRemoteSession &&
			!wizardHasOwnCommand(session.agentType, session.sessionCustomPath)
		) {
			return {
				success: false,
				error: `Agent ${session.agentType} is not available`,
			};
		}

		const launch = {
			agentType: session.agentType,
			directoryPath: session.directoryPath,
			systemPrompt: session.systemPrompt,
			sshRemoteConfig: session.sessionSshRemoteConfig,
			customPath: session.sessionCustomPath,
			customArgs: session.sessionCustomArgs,
			customEnvVars: session.sessionCustomEnvVars,
			model: session.sessionCustomModel,
			effort: session.sessionCustomEffort,
			claudeTokenSource: session.sessionClaudeTokenSource,
			providerSettings,
		};
		const resumeSessionId = wizardSessionToResume(
			agent,
			session.continuation,
			launch,
			conversationHistory
		);
		// Only an answered message leaves a session to continue.
		session.continuation = null;
		const prompt = resumeSessionId
			? userMessage + STRUCTURED_OUTPUT_SUFFIX
			: buildPromptWithContext(session, userMessage, conversationHistory);

		logger.info(
			`Sending wizard message for remote execution: ${isRemoteSession}`,
			'[InlineWizardConversation]',
			{
				sessionId: session.sessionId,
				agentType: session.agentType,
				isRemote: isRemoteSession,
				promptLength: prompt.length,
				resumes: resumeSessionId !== undefined,
				agentAvailable: agent?.available ?? false,
			}
		);

		// Build args for the agent
		const argsForSpawn = agent
			? buildArgsForAgent(agent)
			: session.agentType === 'grok'
				? [...GROK_WIZARD_DISCOVERY_ARGS]
				: [];
		// The user may have ended the wizard or stopped this message in the meantime.
		if (!session.isActive || callbacks?.isCanceled?.()) {
			return { success: false, error: 'Session is not active' };
		}

		let providerSessionId = resumeSessionId;
		let sessionLost = false;
		// An answer can parse even though its turn failed. The user still sees it, but
		// a session that ended that way is not continued.
		let turnFailed = false;

		// Spawn agent and collect output
		const result = await new Promise<InlineWizardSendResult>((resolve) => {
			let outputBuffer = '';
			let dataListenerCleanup: (() => void) | undefined;
			let exitListenerCleanup: (() => void) | undefined;
			let errorListenerCleanup: (() => void) | undefined;
			let sessionIdListenerCleanup: (() => void) | undefined;
			let providerError: string | undefined;

			// Activity-based timeout: resets whenever the agent produces output.
			// This prevents false timeouts on complex prompts where the agent is
			// actively reading files or thinking, while still catching true stalls.
			const INACTIVITY_TIMEOUT_MS = 1200000; // 20 minutes of inactivity
			let lastActivityTime = Date.now();
			let timeoutId: ReturnType<typeof setTimeout>;

			const resetTimeout = () => {
				clearTimeout(timeoutId);
				lastActivityTime = Date.now();
				timeoutId = setTimeout(() => {
					const timeSinceLastActivity = Date.now() - lastActivityTime;
					logger.warn('Inline wizard inactivity timeout', '[InlineWizardConversation]', {
						sessionId: session.sessionId,
						timeoutMs: INACTIVITY_TIMEOUT_MS,
						timeSinceLastActivityMs: timeSinceLastActivity,
						outputBufferLength: outputBuffer.length,
					});
					cleanupListeners();
					// Kill the orphaned agent process to prevent resource leaks
					window.maestro.process.kill(session.sessionId).catch((err) => {
						logger.warn(
							'Failed to kill timed-out inline wizard process',
							'[InlineWizardConversation]',
							{
								sessionId: session.sessionId,
								error: (err as Error)?.message || 'Unknown error',
							}
						);
					});
					resolve({
						success: false,
						error: 'Response timeout - agent did not complete in time',
						rawOutput: outputBuffer,
					});
				}, INACTIVITY_TIMEOUT_MS);
			};

			// Start the initial timeout
			resetTimeout();

			let thinkingListenerCleanup: (() => void) | undefined;
			let toolExecutionListenerCleanup: (() => void) | undefined;

			function cleanupListeners() {
				errorListenerCleanup?.();
				errorListenerCleanup = undefined;
				sessionIdListenerCleanup?.();
				sessionIdListenerCleanup = undefined;
				if (dataListenerCleanup) {
					dataListenerCleanup();
					dataListenerCleanup = undefined;
				}
				if (exitListenerCleanup) {
					exitListenerCleanup();
					exitListenerCleanup = undefined;
				}
				if (thinkingListenerCleanup) {
					thinkingListenerCleanup();
					thinkingListenerCleanup = undefined;
				}
				if (toolExecutionListenerCleanup) {
					toolExecutionListenerCleanup();
					toolExecutionListenerCleanup = undefined;
				}
			}

			errorListenerCleanup = window.maestro.process.onAgentError((id, error) => {
				if (id !== session.sessionId) return;
				turnFailed = true;
				if (error.type === 'session_not_found') sessionLost = true;
				if (wizardTurnNamesAccess(session.agentType)) {
					providerError ??=
						error.message || `${wizardProviderLabel(session.agentType)} wizard turn failed.`;
				}
			});

			sessionIdListenerCleanup = window.maestro.process.onSessionId((id, startedSessionId) => {
				if (id === session.sessionId) providerSessionId = startedSessionId;
			});

			// Set up data listener
			dataListenerCleanup = window.maestro.process.onData(
				(receivedSessionId: string, data: string) => {
					if (receivedSessionId === session.sessionId) {
						outputBuffer += data;
						resetTimeout();
						callbacks?.onChunk?.(data);
					}
				}
			);

			// Set up thinking chunk listener - uses the dedicated event from process-manager
			// This receives parsed thinking content (isPartial text) that's already extracted
			if (callbacks?.onThinkingChunk) {
				thinkingListenerCleanup = window.maestro.process.onThinkingChunk(
					(receivedSessionId: string, content: string) => {
						if (receivedSessionId === session.sessionId && content) {
							resetTimeout();
							try {
								callbacks.onThinkingChunk!(content);
							} catch (err) {
								logger.error('onThinkingChunk callback threw error', '[InlineWizardConversation]', {
									sessionId: session.sessionId,
									error: (err as Error)?.message || 'Unknown error',
								});
							}
						}
					}
				);
			}

			// Set up tool execution listener - shows tool use (Read, Write, etc.) when showThinking is enabled
			// This is important because in batch mode, we don't get streaming assistant messages,
			// but we DO get tool execution events which show what the agent is doing
			if (callbacks?.onToolExecution) {
				toolExecutionListenerCleanup = window.maestro.process.onToolExecution?.(
					(
						receivedSessionId: string,
						toolEvent: { toolName: string; state?: unknown; timestamp: number }
					) => {
						if (receivedSessionId === session.sessionId) {
							resetTimeout();
							try {
								callbacks.onToolExecution!(toolEvent);
							} catch (err) {
								logger.error('onToolExecution callback threw error', '[InlineWizardConversation]', {
									sessionId: session.sessionId,
									toolName: toolEvent.toolName,
									error: (err as Error)?.message || 'Unknown error',
								});
							}
						}
					}
				);
			}

			// Set up exit listener
			exitListenerCleanup = window.maestro.process.onExit(
				(receivedSessionId: string, code: number, signal?: number) => {
					if (receivedSessionId === session.sessionId) {
						if (code !== 0 || signal != null) turnFailed = true;
						clearTimeout(timeoutId);
						cleanupListeners();

						// Grok continues through explicit history replay here. An ephemeral
						// wizard ID has no bound owner, so never promote a bare native ID
						// into a normal tab where it would imply verified native resume.
						const isGrok = session.agentType === 'grok';
						const agentSessionId = isGrok ? null : extractAgentSessionIdFromOutput(outputBuffer);
						const grokOutput = isGrok ? readGrokWizardOutput(outputBuffer) : undefined;
						if (
							isGrok &&
							(providerError ||
								grokOutput?.error ||
								code !== 0 ||
								signal != null ||
								!session.isActive)
						) {
							resolve({
								success: false,
								error:
									providerError ||
									grokOutput?.error ||
									(signal != null || !session.isActive
										? 'Grok wizard conversation was cancelled.'
										: `Agent exited with code ${code}`),
								rawOutput: outputBuffer,
							});
							return;
						}

						// Preserve reference-provider parsing; Grok requires validated structure.
						const extractedResult = extractResultFromStreamJson(outputBuffer, session.agentType);
						const textToParse = grokOutput ? grokOutput.text : extractedResult || outputBuffer;
						const parsedResponse = textToParse.trim()
							? parseWizardResponse(textToParse, isGrok)
							: null;

						if (parsedResponse) {
							resolve({
								success: true,
								response: parsedResponse,
								rawOutput: outputBuffer,
								agentSessionId: agentSessionId || undefined,
							});
						} else if (code === 0) {
							resolve({
								success: false,
								error: 'Failed to parse agent response',
								rawOutput: outputBuffer,
								agentSessionId: agentSessionId || undefined,
							});
						} else {
							resolve({
								success: false,
								error: providerError || `Agent exited with code ${code}`,
								rawOutput: outputBuffer,
								agentSessionId: agentSessionId || undefined,
							});
						}
					}
				}
			);

			// Use the agent's resolved path if available, falling back to command name or agent type
			// This is critical for packaged Electron apps where PATH may not include agent locations
			// For remote sessions, we use the agent type name since the agent is installed on the remote host
			const commandToUse = agent?.path || agent?.command || session.agentType;

			// Spawn the agent process
			logger.info(`Spawning wizard agent process`, '[InlineWizardConversation]', {
				sessionId: session.sessionId,
				agentType: session.agentType,
				command: commandToUse,
				agentPath: agent?.path,
				agentCommand: agent?.command,
				cwd: session.directoryPath,
				historyLength: conversationHistory.length,
				hasAgent: !!agent,
				isRemote: isRemoteSession,
			});

			window.maestro.process
				.spawn({
					sessionId: session.sessionId,
					toolType: session.agentType,
					cwd: session.directoryPath,
					command: commandToUse,
					args: argsForSpawn,
					prompt,
					...(resumeSessionId ? { agentSessionId: resumeSessionId } : {}),
					...wizardInterviewSpawnFields(agent),
					...wizardTurnAccess(session.agentType, 'discovery'),
					// Images the user attached to this message. The composer staged them
					// and the history shows them; without this they never reached the
					// provider. The main process delivers them locally and over SSH.
					...(images && images.length > 0 ? { images } : {}),
					// Pass SSH config for remote execution
					sessionSshRemoteConfig: session.sessionSshRemoteConfig,
					// Pass session-level overrides
					sessionCustomPath: session.sessionCustomPath,
					sessionCustomArgs: session.sessionCustomArgs,
					sessionCustomEnvVars: session.sessionCustomEnvVars,
					sessionCustomModel: session.sessionCustomModel,
					sessionCustomEffort: session.sessionCustomEffort,
					// The wizard's process id carries no agent id, so the TUI setting
					// travels inline.
					...getClaudeTokenSourceFields(session.sessionClaudeTokenSource),
				} as ProcessConfig)
				.then((spawnResult) => {
					if (wizardTurnNamesAccess(session.agentType) && !spawnResult.success) {
						cleanupListeners();
						clearTimeout(timeoutId);
						resolve({
							success: false,
							error:
								providerError ||
								`${wizardProviderLabel(session.agentType)} wizard launch was refused.`,
						});
						return;
					}
					callbacks?.onReceiving?.();
				})
				.catch((error: Error) => {
					cleanupListeners();
					clearTimeout(timeoutId);
					resolve({
						success: false,
						error: `Failed to spawn agent: ${error.message}`,
					});
				});
		});

		if (resumeSessionId && sessionLost && !result.success && session.isActive) {
			// The provider no longer has the session and refused before doing any work.
			// The continuation is cleared, so this sends the whole conversation.
			return sendWizardMessage(session, userMessage, conversationHistory, callbacks, images);
		}

		if (result.success) {
			session.continuation = recordWizardTurn(
				turnFailed ? undefined : providerSessionId,
				launch,
				conversationHistory,
				userMessage
			);
			callbacks?.onComplete?.(result);
		} else {
			callbacks?.onError?.(result.error || 'Unknown error');
		}

		return result;
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
		callbacks?.onError?.(errorMessage);
		return {
			success: false,
			error: errorMessage,
		};
	}
}

/**
 * Check if a response indicates the agent is ready to proceed.
 *
 * @param response The wizard response to check
 * @returns Whether the agent is ready (confidence >= threshold and ready=true)
 */
export function isReadyToProceed(response: WizardResponse): boolean {
	return response.ready && response.confidence >= READY_CONFIDENCE_THRESHOLD;
}

/**
 * End an inline wizard conversation session.
 *
 * @param session The session to end
 */
export async function endInlineWizardConversation(
	session: InlineWizardConversationSession
): Promise<void> {
	if (!session.isActive) return;

	// Mark session as inactive
	session.isActive = false;

	if (stopHostedUnattendedTurn(session.sessionId)) return;

	// Try to kill any running process
	try {
		await window.maestro.process.kill(session.sessionId);
	} catch {
		// Process may already be dead
	}
}

// Re-export getConfidenceColor from the shared location for backwards compatibility
export { getConfidenceColor };
