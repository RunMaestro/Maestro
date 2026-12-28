/**
 * Context Extraction Utilities
 *
 * Functions for extracting, formatting, and analyzing context from sessions and tabs
 * for use in context merging and cross-agent transfer operations.
 *
 * SYNC: Uses calculateContextTokens() from shared/contextUsage.ts (via re-export).
 * See that file for the canonical formula and all locations that must stay in sync.
 */

import type { AITab, LogEntry, Session } from '../types';
import type { ContextSource, DuplicateDetectionResult, DuplicateInfo } from '../types/contextMerge';
import type { ToolType } from '../../shared/types';
import type { SessionMessagesResult, SessionReadOptions } from '../../main/agents/session-storage';
import { canonicalJson } from '../../shared/canonicalJson';
import { redactSecrets } from '../../shared/redactSecrets';
import { matchesNativeSessionBinding } from '../../shared/maestro-lib/agents/providerSwap';
import { getContextWindowForAgent } from '../../shared/agentConstants';
import { resolveContextWindow } from './contextWindowPrecedence';
import { countTokens, estimateTokens } from './tokenCounter';
import { calculateContextTokens } from './contextUsage';
import { logger } from './logger';
import { projectTabProvider, resolveTabNativeProvider } from './providerTabSessions';

// Marks a text projection so shared formatters keep its provenance and tool
// evidence. It conveys no native ownership or permission to resume/migrate.
const GROK_CONTEXT_PROVENANCE_ID = 'grok-context-provenance';

/**
 * Extract context from an AI tab's conversation logs.
 *
 * @param tab - The AI tab to extract context from
 * @param sessionName - Name of the parent session (used for display)
 * @param session - The parent session containing this tab
 * @returns ContextSource representing the tab's context
 *
 * @example
 * const activeTab = getActiveTab(session);
 * if (activeTab) {
 *   const context = extractTabContext(activeTab, session.name, session);
 *   logger.info(`Extracted ${context.logs.length} log entries`);
 * }
 */
export function extractTabContext(
	tab: AITab,
	sessionName: string,
	session: Session
): ContextSource {
	const native = projectTabProvider(session, tab, resolveTabNativeProvider(tab, session));
	// Build a display name that includes both session and tab info
	const tabDisplayName = tab.name || (native.tab?.agentSessionId?.slice(0, 8) ?? 'New Tab');
	const displayName = `${sessionName} / ${tabDisplayName}`;

	return {
		type: 'tab',
		sessionId: session.id,
		tabId: tab.id,
		agentSessionId: native.tab?.agentSessionId ?? undefined,
		projectRoot: session.projectRoot,
		name: displayName,
		logs: [...tab.logs], // Shallow copy to prevent mutations
		usageStats: native.tab?.usageStats ? { ...native.tab.usageStats } : undefined,
		agentType: native.agent.toolType,
	};
}

/**
 * Extract context from a stored/closed agent session.
 * Fetches the session data from the agent's session storage via IPC.
 *
 * @param agentId - The agent type (e.g., 'claude-code')
 * @param projectRoot - The project root path where the session is stored
 * @param agentSessionId - The agent's session identifier
 * @param options - Grok requires the owning Maestro agent; its existing history
 * boundary resolves and rechecks account, cwd and host. A retained binding may
 * pin a previously selected native session. Thinking text is opt-in.
 * @returns ContextSource, or null if session not found. Grok scope/read failures
 * reject; unavailable/partial source reads return explicit context notices.
 *
 * @example
 * const context = await extractStoredSessionContext(
 *   'claude-code',
 *   '/path/to/project',
 *   'abc123-session-id'
 * );
 * if (context) {
 *   logger.info(`Loaded ${context.logs.length} messages from stored session`);
 * }
 */
export async function extractStoredSessionContext(
	agentId: ToolType,
	projectRoot: string,
	agentSessionId: string,
	options?: Pick<SessionReadOptions, 'nativeSessionBinding'> & {
		ownerAgentId?: string;
		sshRemoteId?: string;
		includeThinking?: boolean;
	}
): Promise<ContextSource | null> {
	if (agentId === 'grok' && !options?.ownerAgentId?.trim()) {
		throw new Error('Select the owning Grok agent before exporting its stored context.');
	}
	try {
		// One bounded snapshot, rather than stitching pages from different native
		// generations. Grok returns the latest 1,000 records in source order.
		const result: SessionMessagesResult | null =
			agentId === 'grok' || options
				? await window.maestro.agentSessions.read(
						agentId,
						projectRoot,
						agentSessionId,
						{
							ownerAgentId: options?.ownerAgentId,
							nativeSessionBinding: options?.nativeSessionBinding,
							...(agentId === 'grok' ? { includeNativeRecords: true, offset: 0, limit: 1000 } : {}),
						},
						options?.sshRemoteId
					)
				: await window.maestro.agentSessions.read(agentId, projectRoot, agentSessionId);

		if (agentId === 'grok') {
			if (!result)
				throw new Error('Grok context could not be read. Refresh the history selection.');
			const binding = result.nativeSessionBinding;
			const observed =
				binding?.state === 'bound' &&
				binding.provider === 'grok' &&
				binding.nativeSessionId === agentSessionId &&
				matchesNativeSessionBinding(binding, options?.nativeSessionBinding ?? binding);
			if (!observed && result.messages.length) {
				throw new Error('Grok context ownership is unverified. Refresh the history selection.');
			}
			const notices = [
				'Grok context export: a redacted text projection, not lossless native migration or a resumable session.',
				'Historical tools and image references are inert evidence; no stored tool ran and no referenced image file or URL was opened.',
				// Raw assistant/unknown rows may embed legacy or opaque reasoning.
				// Keep line references, never leak those bytes through another role.
				'Raw native payloads and opaque reasoning are omitted; unknown or unprojected content requires the original source.',
				options?.includeThinking
					? 'Normalized visible reasoning text is available only when the output visibility policy includes it.'
					: 'Reasoning text is omitted by the export visibility policy.',
				`Source: ${canonicalJson(result.source ?? { provider: 'grok', status: 'unavailable', reason: 'source-status-unobserved' })}`,
				`Ownership: ${observed ? canonicalJson(binding) : 'unverified; no transcript content exported'}`,
			];
			if (!result.source || result.source.status !== 'available') {
				notices.push(
					'Missing content: the native source is partial or unavailable; this is not an empty complete transcript.'
				);
			}
			if (result.hasMore || result.total > result.messages.length) {
				notices.push(
					`Partial export: the latest ${result.messages.length} of ${result.total} normalized records are included; earlier content is omitted.`
				);
			}
			if (observed && !result.messages.length && result.source?.status === 'available') {
				notices.push('The observed transcript contains no records.');
			}
			const logs: LogEntry[] = [
				{
					id: GROK_CONTEXT_PROVENANCE_ID,
					timestamp: Number.NaN,
					source: 'system',
					text: redactSecrets(notices.join('\n')).text,
				},
			];
			for (const [index, msg] of result.messages.entries()) {
				const thinking = msg.type === 'reasoning';
				const text = [
					`[Grok ${msg.type}; role ${msg.role ?? msg.type}; source line ${msg.native?.line ?? 'unknown'}; timestamp ${msg.timestamp || 'unknown'}]`,
					thinking && !options?.includeThinking
						? '[Reasoning text omitted by export visibility policy]'
						: msg.content || '[No normalized text; original content may be unavailable or opaque]',
				];
				if (msg.toolUse !== undefined)
					text.push(`Historical tool calls: ${canonicalJson(msg.toolUse)}`);
				if (msg.toolCallId !== undefined) text.push(`Tool result for call: ${msg.toolCallId}`);
				if (msg.native?.issues?.length) text.push(`Source issues: ${msg.native.issues.join(', ')}`);
				const references = msg.imageReferences ?? msg.images;
				if (references?.length) {
					text.push(
						`Image references (not loaded; image content not interpreted): ${canonicalJson(references)}`
					);
				}
				logs.push({
					id: msg.uuid || `grok-context-${index}`,
					// NaN is unknown in the existing LogEntry shape, never a made-up date.
					timestamp: new Date(msg.timestamp).getTime(),
					source: thinking
						? options?.includeThinking
							? 'thinking'
							: 'system'
						: msg.type === 'tool_result' || msg.type === 'backend_tool_call'
							? 'tool'
							: mapRoleToSource(msg.role || msg.type),
					// No native raw, live tool state, executable metadata or image URLs
					// escape in secondary fields; redact the entire final evidence text.
					text: redactSecrets(text.join('\n\n')).text,
				});
			}
			return {
				type: 'session',
				sessionId: options!.ownerAgentId!,
				agentSessionId,
				projectRoot,
				name: redactSecrets(`Grok context ${agentSessionId.slice(0, 8)}`).text,
				logs,
				agentType: agentId,
			};
		}

		if (!result || !result.messages || result.messages.length === 0) {
			return null;
		}

		// Convert agent session messages to LogEntry format
		const logs: LogEntry[] = result.messages.map((msg, index) => ({
			id: msg.uuid || `stored-${index}`,
			timestamp: new Date(msg.timestamp).getTime(),
			source: mapRoleToSource(msg.role || msg.type),
			text: msg.content,
			turnProvider: agentId,
		}));

		// Build display name from first user message or session ID
		const firstUserMessage = result.messages.find((m) => m.role === 'user' || m.type === 'user');
		const displayName = firstUserMessage
			? truncateForDisplay(firstUserMessage.content, 50)
			: `Session ${agentSessionId.slice(0, 8)}`;

		return {
			type: 'session',
			sessionId: '', // Stored sessions don't have a Maestro session ID
			agentSessionId,
			projectRoot,
			name: displayName,
			logs,
			agentType: agentId,
		};
	} catch (error) {
		if (agentId === 'grok') throw error;
		logger.error('Failed to extract stored session context:', undefined, error);
		return null;
	}
}

/**
 * Map agent message role/type to LogEntry source.
 */
function mapRoleToSource(role: string): LogEntry['source'] {
	switch (role.toLowerCase()) {
		case 'user':
			return 'user';
		case 'assistant':
		case 'ai':
			return 'ai';
		case 'system':
			return 'system';
		case 'error':
			return 'error';
		default:
			return 'stdout';
	}
}

/**
 * Truncate text for display purposes.
 */
function truncateForDisplay(text: string, maxLength: number): string {
	if (text.length <= maxLength) {
		return text;
	}
	return text.slice(0, maxLength - 3) + '...';
}

/** A stored context projection must keep its disclosure/evidence through formatting. */
function isGrokContextExport(logs: LogEntry[]): boolean {
	return logs.some((log) => log.id === GROK_CONTEXT_PROVENANCE_ID && log.source === 'system');
}

/**
 * Format log entries into a text summary suitable for grooming.
 * Produces a structured markdown-like format that preserves conversation flow.
 *
 * Optimizations applied:
 * - Full file contents in code blocks are replaced with file path references
 * - Images are stripped (oldest first) based on token budget
 *
 * @param logs - Array of log entries to format
 * @param options - Optional configuration for stripping content
 * @returns Formatted text representation of the logs
 *
 * @example
 * const formattedText = formatLogsForGrooming(context.logs);
 * // Returns:
 * // ## User
 * // How do I implement feature X?
 * //
 * // ## Assistant
 * // To implement feature X, you should...
 */
export function formatLogsForGrooming(
	logs: LogEntry[],
	options: {
		/** Maximum tokens for images before stripping oldest (default: 0 = strip all) */
		maxImageTokens?: number;
	} = {}
): string {
	const { maxImageTokens = 0 } = options;
	const sections: string[] = [];
	const storedContext = isGrokContextExport(logs);

	// Track images for potential stripping (oldest first)
	const imageEntries: Array<{ logIndex: number; images: string[]; timestamp: number }> = [];

	for (let i = 0; i < logs.length; i++) {
		const log = logs[i];

		// Skip empty or system-only logs that don't carry meaningful context
		if (!log.text || log.text.trim() === '') {
			continue;
		}

		// Skip internal system messages (like connection status)
		if (!storedContext && log.source === 'system' && isInternalSystemMessage(log.text)) {
			continue;
		}

		// Track images for this log entry
		if (log.images && log.images.length > 0) {
			imageEntries.push({
				logIndex: i,
				images: log.images,
				timestamp: log.timestamp,
			});
		}

		// Strip full file contents from code blocks and map source to header
		// Historical/remote tool output may be the only surviving evidence. A
		// context export must never replace it with a claim of current disk access.
		const processedText = storedContext ? log.text : stripFullFileContents(log.text);
		const header = getSourceHeader(log.source);
		sections.push(`## ${header}\n${processedText}`);
	}

	// Calculate image tokens and strip if over budget
	let result = sections.join('\n\n');

	if (imageEntries.length > 0) {
		// Sort by timestamp (oldest first) for stripping
		imageEntries.sort((a, b) => a.timestamp - b.timestamp);

		// Calculate total image tokens (estimate ~1500 tokens per image)
		const TOKENS_PER_IMAGE = 1500;
		let totalImageTokens = imageEntries.reduce(
			(sum, entry) => sum + entry.images.length * TOKENS_PER_IMAGE,
			0
		);

		// Strip images oldest-first until under budget
		const strippedImages: string[] = [];
		for (const entry of imageEntries) {
			if (totalImageTokens <= maxImageTokens) {
				break;
			}
			for (const imagePath of entry.images) {
				strippedImages.push(imagePath);
				totalImageTokens -= TOKENS_PER_IMAGE;
				if (totalImageTokens <= maxImageTokens) {
					break;
				}
			}
		}

		// Add note about stripped images if any were removed
		if (strippedImages.length > 0) {
			result += `\n\n---\n[Note: ${strippedImages.length} image(s) stripped from context to reduce tokens. Images can be re-referenced by path if needed.]`;
		}
	}

	return storedContext ? redactSecrets(result).text : result;
}

/**
 * Minimum lines for a code block to be considered a "full file"
 * Small snippets (< 15 lines) are kept as they're likely examples or diffs
 */
const MIN_FULL_FILE_LINES = 15;

/**
 * Pattern to detect code blocks with file paths.
 * Matches: ```language:path/to/file.ext or ```language path/to/file.ext
 * Also matches Read tool output patterns like "Contents of /path/to/file:"
 */
const FILE_PATH_CODE_BLOCK_PATTERN = /```(\w+)?[:\s]+([^\n`]+\.\w+)\n([\s\S]*?)```/g;
const READ_TOOL_PATTERN = /(?:Contents of|File:|Reading) ([^\n:]+):\n```[\s\S]*?```/g;

/**
 * Strip full file contents from text, replacing with file path references.
 * Preserves small code snippets and diffs.
 */
function stripFullFileContents(text: string): string {
	let result = text;

	// Replace code blocks with file paths that have substantial content
	result = result.replace(FILE_PATH_CODE_BLOCK_PATTERN, (match, lang, filePath, content) => {
		const lineCount = content.split('\n').length;

		// Keep small snippets (likely examples, not full files)
		if (lineCount < MIN_FULL_FILE_LINES) {
			return match;
		}

		// Replace with reference
		const langStr = lang ? `${lang} ` : '';
		return `\`\`\`${langStr}[File: ${filePath.trim()} - ${lineCount} lines, content available on disk]\`\`\``;
	});

	// Handle Read tool output patterns
	result = result.replace(READ_TOOL_PATTERN, (match, filePath) => {
		// Extract line count from the original match
		const codeBlockMatch = match.match(/```[\s\S]*?```/);
		if (codeBlockMatch) {
			const lineCount = codeBlockMatch[0].split('\n').length - 2; // Subtract ``` lines
			if (lineCount >= MIN_FULL_FILE_LINES) {
				return `[Read: ${filePath.trim()} - ${lineCount} lines, content available on disk]`;
			}
		}
		return match;
	});

	return result;
}

/**
 * Get a human-readable header for a log source.
 */
function getSourceHeader(source: LogEntry['source']): string {
	switch (source) {
		case 'user':
			return 'User';
		case 'ai':
			return 'Assistant';
		case 'system':
			return 'System';
		case 'thinking':
			return 'Reasoning';
		case 'tool':
			return 'Tool';
		case 'error':
			return 'Error';
		case 'stdout':
			return 'Output';
		case 'stderr':
			return 'Error Output';
		default:
			return 'Message';
	}
}

/**
 * Check if a system message is internal and should be filtered out.
 */
function isInternalSystemMessage(text: string): boolean {
	const internalPatterns = [
		/^Connecting\.\.\./i,
		/^Connected to/i,
		/^Session started/i,
		/^Session resumed/i,
		/^Agent process/i,
		/^Waiting for/i,
	];

	return internalPatterns.some((pattern) => pattern.test(text));
}

/**
 * Parse groomed output text back into LogEntry format.
 * Attempts to reconstruct the original structure from the formatted text.
 *
 * @param groomedText - The groomed text output from the grooming agent
 * @returns Array of LogEntry objects reconstructed from the text
 *
 * @example
 * const groomedOutput = "## Summary\n- Fixed bug in auth module\n\n## Key Decisions...";
 * const logs = parseGroomedOutput(groomedOutput);
 */
export function parseGroomedOutput(groomedText: string): LogEntry[] {
	const logs: LogEntry[] = [];

	// Split by markdown headers (##)
	const sections = groomedText.split(/^## /m).filter(Boolean);

	for (const section of sections) {
		const lines = section.split('\n');
		const headerLine = lines[0]?.trim() || '';
		const content = lines.slice(1).join('\n').trim();

		if (!content) {
			continue;
		}

		// Map header back to source
		const source = mapHeaderToSource(headerLine);

		logs.push({
			id: `groomed-${Date.now()}-${logs.length}`,
			timestamp: Date.now(),
			source,
			text: content,
		});
	}

	// If no structured sections found, treat entire text as a single AI message
	if (logs.length === 0 && groomedText.trim()) {
		logs.push({
			id: `groomed-${Date.now()}`,
			timestamp: Date.now(),
			source: 'ai',
			text: groomedText.trim(),
		});
	}

	return logs;
}

/**
 * Map a section header back to a LogEntry source.
 */
function mapHeaderToSource(header: string): LogEntry['source'] {
	const normalizedHeader = header.toLowerCase();

	if (normalizedHeader.includes('user')) {
		return 'user';
	}
	if (normalizedHeader.includes('assistant') || normalizedHeader.includes('ai')) {
		return 'ai';
	}
	if (normalizedHeader.includes('error')) {
		return 'error';
	}
	if (normalizedHeader.includes('system')) {
		return 'system';
	}
	if (normalizedHeader.includes('output')) {
		return 'stdout';
	}

	// Default to AI for summary sections
	return 'ai';
}

/**
 * Whether a source's usage stats measure the context it carries. Grok's usage
 * is per-turn and per-session accounting (phase03 semantics): a cumulative
 * session total is not context occupancy, and its combined-window gauge math
 * is unverified. Size a Grok context from its text instead.
 */
function usageStatsMeasureContext(
	context: ContextSource
): context is ContextSource & { usageStats: NonNullable<ContextSource['usageStats']> } {
	return !!context.usageStats && context.agentType !== 'grok';
}

/**
 * Estimate the token count for a context source (synchronous).
 * Uses a character-based heuristic for quick estimates.
 * For accurate counts, use countContextTokens() instead.
 *
 * @param context - The context source to estimate
 * @returns Estimated token count
 *
 * @example
 * const tokens = estimateTokenCount(context);
 * logger.info(`Approximately ${tokens} tokens`);
 */
export function estimateTokenCount(context: ContextSource): number {
	// If we have usage stats, use the actual token counts with agent-specific logic
	if (usageStatsMeasureContext(context)) {
		return calculateContextTokens(
			{
				inputTokens: context.usageStats.inputTokens ?? 0,
				outputTokens: context.usageStats.outputTokens ?? 0,
				cacheCreationInputTokens: context.usageStats.cacheCreationInputTokens ?? 0,
				cacheReadInputTokens: context.usageStats.cacheReadInputTokens ?? 0,
			},
			context.agentType
		);
	}

	// Otherwise, estimate from log content
	let totalTokens = 0;

	for (const log of context.logs ?? []) {
		totalTokens += estimateTokens(log.text);

		// Add overhead for images if present
		if (log.images && log.images.length > 0) {
			// Rough estimate: images add significant token overhead
			// A typical image might use 1000-2000 tokens
			totalTokens += log.images.length * 1500;
		}
	}

	return totalTokens;
}

/**
 * Count tokens accurately for a context source using tiktoken.
 * This is async and more accurate than estimateTokenCount().
 *
 * @param context - The context source to count tokens for
 * @returns Promise resolving to accurate token count
 */
export async function countContextTokens(context: ContextSource): Promise<number> {
	// If we have usage stats, use the actual token counts with agent-specific logic
	if (usageStatsMeasureContext(context)) {
		return calculateContextTokens(
			{
				inputTokens: context.usageStats.inputTokens ?? 0,
				outputTokens: context.usageStats.outputTokens ?? 0,
				cacheCreationInputTokens: context.usageStats.cacheCreationInputTokens ?? 0,
				cacheReadInputTokens: context.usageStats.cacheReadInputTokens ?? 0,
			},
			context.agentType
		);
	}

	// Count tokens for all log content
	let totalTokens = 0;

	for (const log of context.logs ?? []) {
		totalTokens += await countTokens(log.text);

		// Add overhead for images if present
		if (log.images && log.images.length > 0) {
			// Rough estimate: images add significant token overhead
			totalTokens += log.images.length * 1500;
		}
	}

	return totalTokens;
}

/**
 * Estimate token count from raw text (synchronous).
 * For accurate counts, use countTokens() from tokenCounter.ts.
 *
 * @param text - The text to estimate
 * @returns Estimated token count
 */
export function estimateTextTokenCount(text: string): number {
	return estimateTokens(text);
}

/**
 * Find duplicate or redundant content across multiple context sources.
 * Identifies repeated text blocks that could be deduplicated during grooming.
 *
 * @param contexts - Array of context sources to analyze
 * @returns Object containing duplicate information and estimated savings
 *
 * @example
 * const { duplicates, estimatedSavings } = findDuplicateContent(contexts);
 * logger.info(`Found ${duplicates.length} duplicates, saving ~${estimatedSavings} tokens`);
 */
export function findDuplicateContent(contexts: ContextSource[]): DuplicateDetectionResult {
	const duplicates: DuplicateInfo[] = [];
	const seenContent = new Map<string, { sourceIndex: number; content: string }>();
	let estimatedSavings = 0;

	// Minimum length for a text block to be considered for deduplication
	const MIN_DUPLICATE_LENGTH = 100;

	for (let sourceIndex = 0; sourceIndex < contexts.length; sourceIndex++) {
		const context = contexts[sourceIndex];

		for (const log of context.logs ?? []) {
			// Skip short messages - not worth deduplicating
			if (log.text.length < MIN_DUPLICATE_LENGTH) {
				continue;
			}

			// Normalize the text for comparison (trim whitespace, normalize line endings)
			const normalizedText = normalizeForComparison(log.text);

			// Check if we've seen this content before
			const existing = seenContent.get(normalizedText);

			if (existing) {
				// Found a duplicate
				duplicates.push({
					sourceIndex,
					content: truncateForDisplay(log.text, 100),
				});

				// Estimate tokens saved by removing this duplicate
				estimatedSavings += estimateTokens(log.text);
			} else {
				// First occurrence - record it
				seenContent.set(normalizedText, {
					sourceIndex,
					content: log.text,
				});
			}
		}
	}

	// Also check for partial duplicates (common code blocks, file paths, etc.)
	const partialDuplicates = findPartialDuplicates(contexts);
	duplicates.push(...partialDuplicates.duplicates);
	estimatedSavings += partialDuplicates.savings;

	return {
		duplicates,
		estimatedSavings,
	};
}

/**
 * Normalize text for duplicate comparison.
 */
function normalizeForComparison(text: string): string {
	return text
		.trim()
		.replace(/\r\n/g, '\n') // Normalize line endings
		.replace(/\s+/g, ' '); // Normalize whitespace
}

/**
 * Find partial duplicates like repeated code blocks or file listings.
 */
function findPartialDuplicates(contexts: ContextSource[]): {
	duplicates: DuplicateInfo[];
	savings: number;
} {
	const duplicates: DuplicateInfo[] = [];
	let savings = 0;

	// Track code blocks that appear multiple times
	const codeBlockPattern = /```[\s\S]*?```/g;
	const seenCodeBlocks = new Map<string, number>();

	for (let sourceIndex = 0; sourceIndex < contexts.length; sourceIndex++) {
		const context = contexts[sourceIndex];

		for (const log of context.logs ?? []) {
			const codeBlocks = log.text.match(codeBlockPattern) || [];

			for (const block of codeBlocks) {
				// Only consider substantial code blocks
				if (block.length < 200) {
					continue;
				}

				const normalized = normalizeForComparison(block);
				const existingIndex = seenCodeBlocks.get(normalized);

				if (existingIndex !== undefined && existingIndex !== sourceIndex) {
					duplicates.push({
						sourceIndex,
						content: `[Code block: ${truncateForDisplay(block, 50)}]`,
					});
					savings += estimateTokens(block);
				} else {
					seenCodeBlocks.set(normalized, sourceIndex);
				}
			}
		}
	}

	return { duplicates, savings };
}

/**
 * Calculate the total token count across multiple context sources.
 *
 * @param contexts - Array of context sources
 * @returns Total estimated tokens
 */
export function calculateTotalTokens(contexts: ContextSource[]): number {
	return contexts.reduce((total, context) => total + estimateTokenCount(context), 0);
}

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
	/** Image attachments named but not carried (images are not text). */
	omittedImages: number;
	/** Estimated tokens of `text`, from its characters (never from usage totals). */
	estimatedTokens: number;
}

const INJECTED_TOOL_OUTPUT_MAX_CHARS = 2000;

function describeInjectedTool(log: LogEntry): string {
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
	logs: LogEntry[],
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
	if (maxTokens > 0) {
		let used = 0;
		let start = blocks.length;
		while (start > 0) {
			const cost = estimateTokens(blocks[start - 1]) + 1;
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
		omittedImages,
		estimatedTokens: estimateTokens(text),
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
	targetAgent: Session,
	targetTab: AITab | undefined,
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
 * A conversation as plain-text context for another tab or provider's next prompt: `header`, a
 * line for anything left out, then the transcript, bounded to the target's context window.
 * Undefined when the logs hold no conversation. Merge Into and a tab that continues on a
 * provider with no converter both build their context here.
 */
export function buildInjectedContext(
	logs: LogEntry[],
	options: {
		header: string;
		/** Provider that produced the logs; Grok text is redacted like its export. */
		sourceAgentType?: ToolType;
		target: Session;
		targetTab: AITab | undefined;
		/** The provider the target tab runs on, when it is not the tab's own. */
		targetProvider?: ToolType;
	}
): string | undefined {
	const budget = resolveInjectionBudget(options.target, options.targetTab, options.targetProvider);
	const injected = formatLogsForContextInjection(logs, {
		sourceAgentType: options.sourceAgentType,
		maxTokens: budget.maxTokens,
	});
	if (!injected.text) return undefined;
	return [options.header, ...describeOmissions(injected, budget), injected.text].join('\n\n');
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

export interface FormatLogsOptions {
	/**
	 * Include `source: 'thinking'` entries in the output, labeled as `THINKING:`.
	 * Defaults to false - thinking blocks can be verbose and most exports want
	 * just the user/assistant dialogue.
	 */
	includeThinking?: boolean;
}

/**
 * Convert log entries to a simple text format for clipboard copying.
 *
 * By default only user messages and AI responses are included. Pass
 * `{ includeThinking: true }` to also include reasoning blocks - the HTML
 * export already includes them, so this option lets clipboard/gist match.
 *
 * @param logs - Array of log entries to convert
 * @param options - Optional inclusion flags
 * @returns Plain text with USER/ASSISTANT/THINKING labels
 *
 * @example
 * const text = formatLogsForClipboard(tab.logs);
 * // Returns:
 * // USER:
 * // How do I implement feature X?
 * //
 * // ASSISTANT:
 * // To implement feature X, you should...
 */
export function formatLogsForClipboard(logs: LogEntry[], options: FormatLogsOptions = {}): string {
	const { includeThinking = false } = options;
	const sections: string[] = [];
	const storedContext = isGrokContextExport(logs);

	for (const log of logs) {
		// Skip empty entries
		if (!log.text || log.text.trim() === '') {
			continue;
		}

		// Context exports include source/missing-content notices and tool evidence.
		// Reasoning remains opt-in even if the extractor was asked to retain it.
		if (storedContext) {
			if (log.source === 'thinking' && !includeThinking) {
				sections.push('SYSTEM:\n[Reasoning text omitted by clipboard visibility policy]');
			} else {
				sections.push(`${getSourceHeader(log.source).toUpperCase()}:\n${log.text}`);
			}
			continue;
		}

		// Only include user messages and AI responses
		// AI responses can be 'ai' or 'stdout' depending on the agent
		if (log.source === 'user') {
			sections.push(`USER:\n${log.text}`);
		} else if (log.source === 'ai' || log.source === 'stdout') {
			sections.push(`ASSISTANT:\n${log.text}`);
		} else if (log.source === 'thinking' && includeThinking) {
			sections.push(`THINKING:\n${log.text}`);
		}
		// Skip: tool, system, stderr, error (and thinking when not opted in)
	}

	const result = sections.join('\n\n');
	return storedContext ? redactSecrets(result).text : result;
}

/**
 * Whether a log array contains any reasoning/thinking entries with non-empty text.
 * Used to decide whether to surface the "Include reasoning" toggle in export UIs.
 */
export function hasThinkingEntries(logs: LogEntry[] | undefined | null): boolean {
	if (!logs) return false;
	for (const log of logs) {
		if (log.source === 'thinking' && log.text && log.text.trim() !== '') {
			return true;
		}
	}
	return false;
}

/**
 * Get a summary of context sources for display purposes.
 *
 * @param contexts - Array of context sources
 * @returns Object with summary statistics
 */
export function getContextSummary(contexts: ContextSource[]): {
	totalSources: number;
	totalLogs: number;
	estimatedTokens: number;
	byAgent: Record<string, number>;
} {
	const byAgent: Record<string, number> = {};
	let totalLogs = 0;

	for (const context of contexts) {
		totalLogs += (context.logs ?? []).length;
		byAgent[context.agentType] = (byAgent[context.agentType] || 0) + 1;
	}

	return {
		totalSources: contexts.length,
		totalLogs,
		estimatedTokens: calculateTotalTokens(contexts),
		byAgent,
	};
}
