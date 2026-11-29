/**
 * phaseGenerator.ts
 *
 * Service for generating Auto Run documents based on the wizard's
 * project discovery conversation. Creates actionable task lists organized
 * into phases, with Phase 1 designed to be completable without user input.
 */

import type { ToolType, ProcessConfig } from '../../../types';
import type { WizardMessage, GeneratedDocument } from '../WizardContext';
import { GROK_WIZARD_GENERATION_ARGS, readGrokWizardOutput } from '../../../utils/grokWizard';
import {
	substituteTemplateVariables,
	type TemplateContext,
} from '../../../utils/templateVariables';
import { createGenericErrorMessage } from './wizardErrorDetection';
import type { AdditionalDirectory } from '../../../../shared/types';
import { formatAdditionalDirectoriesForPrompt } from '../../../../shared/additionalDirectories';
import { resolveWizardReadableDirectories, wizardReadableDirectories } from './wizardPrompts';

let cachedPhaseGenDocPrompt: string | null = null;
let phaseGeneratorPromptsLoaded = false;

export async function loadPhaseGeneratorPrompts(force = false): Promise<void> {
	if (phaseGeneratorPromptsLoaded && !force) return;

	const result = await window.maestro.prompts.get('wizard-document-generation');
	if (!result.success) {
		throw new Error(`Failed to load wizard-document-generation prompt: ${result.error}`);
	}
	cachedPhaseGenDocPrompt = result.content!;
	phaseGeneratorPromptsLoaded = true;
}

function getWizardDocumentGenerationPrompt(): string {
	if (!phaseGeneratorPromptsLoaded || cachedPhaseGenDocPrompt === null) {
		return '';
	}
	return cachedPhaseGenDocPrompt;
}

/**
 * Configuration for document generation
 */
export interface GenerationConfig extends Pick<
	ProcessConfig,
	'sessionCustomPath' | 'sessionCustomArgs' | 'sessionCustomEnvVars' | 'sessionCustomEffort'
> {
	/** Agent type to use for generation */
	agentType: ToolType;
	/** Working directory for the agent */
	directoryPath: string;
	/** Project name from wizard */
	projectName: string;
	/** Full conversation history from project discovery */
	conversationHistory: WizardMessage[];
	/** Optional subfolder within Auto Run Docs (e.g., "Initiation") */
	subfolder?: string;
	/**
	 * Model to write the playbook with, overriding the agent's configured model
	 * for this run. Undefined leaves the agent's configuration in charge.
	 */
	model?: string;
	/** SSH remote configuration (for remote execution) */
	sshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** The Claude token source picked for the new agent, so a TUI pick plans through maestro-p */
	claudeTokenSource?: ClaudeTokenSourceFields;
	/** Native protocol selection for document-generation turns. */
	harnessControlMode?: import('../../../../shared/maestro-lib/providers/native-control').HarnessControlMode;
	/** Extra folders granted on the Directory screen ("Add Different Folder") */
	additionalDirectories?: AdditionalDirectory[];
}

/**
 * Result of document generation
 */
export interface GenerationResult {
	/** Whether generation was successful */
	success: boolean;
	/** Generated documents (if successful) */
	documents?: GeneratedDocument[];
	/** Error message (if failed) */
	error?: string;
	/** Raw agent output (for debugging) */
	rawOutput?: string;
	/** Whether documents were read from disk (already saved, no need to save again) */
	documentsFromDisk?: boolean;
}

/**
 * Info about a file being created
 */
export interface CreatedFileInfo {
	filename: string;
	size: number;
	path: string;
	timestamp: number;
	/** Brief description extracted from file content (first paragraph after title) */
	description?: string;
	/** Number of tasks (unchecked checkboxes) in the document */
	taskCount?: number;
}

/**
 * Extract a brief description from markdown content
 * Looks for the first paragraph after the title heading
 */
function extractDescription(content: string): string | undefined {
	// Split into lines and find content after the first heading
	const lines = content.split('\n');
	let foundHeading = false;
	const descriptionLines: string[] = [];

	for (const line of lines) {
		const trimmed = line.trim();

		// Skip empty lines before we find the heading
		if (!foundHeading) {
			if (trimmed.startsWith('# ')) {
				foundHeading = true;
			}
			continue;
		}

		// Skip empty lines after heading
		if (trimmed === '' && descriptionLines.length === 0) {
			continue;
		}

		// Stop at next heading or task section
		if (trimmed.startsWith('#') || trimmed.startsWith('- [')) {
			break;
		}

		// Collect description lines (stop at empty line if we have content)
		if (trimmed === '' && descriptionLines.length > 0) {
			break;
		}

		descriptionLines.push(trimmed);
	}

	const description = descriptionLines.join(' ').trim();

	// Truncate if too long
	if (description.length > 150) {
		return description.substring(0, 147) + '...';
	}

	return description || undefined;
}

/**
 * Callbacks for generation progress
 */
export interface GenerationCallbacks {
	/** Called when generation starts */
	onStart?: () => void;
	/** Called with progress updates */
	onProgress?: (message: string) => void;
	/** Called with output chunks (for streaming display) */
	onChunk?: (chunk: string) => void;
	/** Called when a file is created/saved */
	onFileCreated?: (file: CreatedFileInfo) => void;
	/** Called when generation completes */
	onComplete?: (result: GenerationResult) => void;
	/** Called on error */
	onError?: (error: string) => void;
	/** Called when activity occurs (data chunk or file change) - allows external timeout reset */
	onActivity?: () => void;
}

/**
 * Parsed document from agent output
 */
interface ParsedDocument {
	filename: string;
	content: string;
	phase: number;
}

import { PLAYBOOKS_DIR } from '../../../../shared/maestro-paths';
import { logger } from '../../../utils/logger';
import {
	createPlaybookDocumentEmitter,
	parseGeneratedDocuments as parseCompleteDocuments,
} from '../../../services/inlineWizardDocumentGeneration';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../../../shared/claudeTokenMode';

/**
 * Sanitize a filename to prevent path traversal attacks.
 * Removes path separators, directory traversal sequences, and other dangerous characters.
 *
 * @param filename - The raw filename from AI-generated output
 * @returns A safe filename with dangerous characters removed
 */
export function sanitizeFilename(filename: string): string {
	return (
		filename
			// Remove path separators (both Unix and Windows)
			.replace(/[\/\\]/g, '-')
			// Remove directory traversal sequences
			.replace(/\.\./g, '')
			// Remove null bytes and control characters
			.replace(/[\x00-\x1f\x7f]/g, '')
			// Remove leading dots (hidden files / relative paths)
			.replace(/^\.+/, '')
			// Remove leading/trailing whitespace
			.trim() ||
		// Ensure we have something left, default to 'document' if empty
		'document'
	);
}

/**
 * Generation timeout in milliseconds (20 minutes - large codebases need time for exploration)
 */
const GENERATION_TIMEOUT = 1200000;

/**
 * Debug log entry for wizard troubleshooting
 */
export interface WizardDebugLogEntry {
	timestamp: number;
	type: 'info' | 'warn' | 'error' | 'data' | 'file' | 'timeout' | 'spawn' | 'exit';
	message: string;
	data?: Record<string, unknown>;
}

/**
 * Debug log collector for wizard generation
 * Collects detailed logs that can be downloaded for troubleshooting
 */
class WizardDebugLogger {
	private logs: WizardDebugLogEntry[] = [];
	private maxLogs = 10000; // Prevent memory issues
	private startTime: number = 0;
	private configSnapshot: Record<string, unknown> = {};

	/**
	 * Start a new generation session
	 */
	startSession(config: GenerationConfig): void {
		this.logs = [];
		this.startTime = Date.now();
		this.configSnapshot = {
			agentType: config.agentType,
			directoryPath: config.directoryPath,
			projectName: config.projectName,
			conversationHistoryLength: config.conversationHistory.length,
			conversationHistoryPreview: config.conversationHistory.slice(0, 3).map((m) => ({
				role: m.role,
				contentLength: m.content.length,
				preview: m.content.slice(0, 100),
			})),
		};
		this.log('info', 'Generation session started', this.configSnapshot);
	}

	/**
	 * Add a log entry
	 */
	log(type: WizardDebugLogEntry['type'], message: string, data?: Record<string, unknown>): void {
		if (this.logs.length >= this.maxLogs) {
			// Remove oldest entries to make room
			this.logs = this.logs.slice(-Math.floor(this.maxLogs * 0.9));
		}

		this.logs.push({
			timestamp: Date.now(),
			type,
			message,
			data,
		});
	}

	/**
	 * Get elapsed time since session start
	 */
	getElapsedMs(): number {
		return Date.now() - this.startTime;
	}

	/**
	 * Export logs as a downloadable JSON blob
	 */
	exportLogs(): {
		sessionInfo: Record<string, unknown>;
		logs: WizardDebugLogEntry[];
		summary: Record<string, unknown>;
	} {
		const summary = {
			totalLogs: this.logs.length,
			elapsedMs: this.getElapsedMs(),
			logsByType: this.logs.reduce(
				(acc, log) => {
					acc[log.type] = (acc[log.type] || 0) + 1;
					return acc;
				},
				{} as Record<string, number>
			),
			dataChunksReceived: this.logs.filter((l) => l.type === 'data').length,
			filesDetected: this.logs.filter((l) => l.type === 'file').length,
			errors: this.logs.filter((l) => l.type === 'error').map((l) => l.message),
		};

		return {
			sessionInfo: {
				...this.configSnapshot,
				startTime: this.startTime,
				exportTime: Date.now(),
				userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
				platform: typeof navigator !== 'undefined' ? navigator.platform : 'unknown',
			},
			logs: this.logs,
			summary,
		};
	}

	/**
	 * Download logs as a JSON file
	 */
	downloadLogs(): void {
		const data = this.exportLogs();
		const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `wizard-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		URL.revokeObjectURL(url);
	}

	/**
	 * Get the current logs (for display or analysis)
	 */
	getLogs(): WizardDebugLogEntry[] {
		return [...this.logs];
	}

	/**
	 * Clear all logs
	 */
	clear(): void {
		this.logs = [];
		this.startTime = 0;
		this.configSnapshot = {};
	}
}

// Singleton debug logger instance
export const wizardDebugLogger = new WizardDebugLogger();

/**
 * Generate the system prompt for document generation
 *
 * This prompt instructs the agent to:
 * - Create multiple Auto Run documents
 * - Make Phase 1 achievable without user input
 * - Make Phase 1 deliver a working prototype
 * - Use checkbox task format
 * - Name files as Phase-XX-Description.md
 */
export function generateDocumentGenerationPrompt(config: GenerationConfig): string {
	const { projectName, directoryPath, conversationHistory, subfolder, additionalDirectories } =
		config;
	const projectDisplay = projectName || 'this project';

	// Build conversation summary
	const conversationSummary = conversationHistory
		.filter((msg) => msg.role === 'user' || msg.role === 'assistant')
		.map((msg) => {
			const prefix = msg.role === 'user' ? 'User' : 'Assistant';
			return `${prefix}: ${msg.content}`;
		})
		.join('\n\n');

	// Build the full Auto Run folder path (including subfolder if specified)
	const autoRunFolderPath = subfolder ? `${PLAYBOOKS_DIR}/${subfolder}` : PLAYBOOKS_DIR;

	// First, handle wizard-specific variables that have different semantics
	// from the central template system. We do this BEFORE the central function
	// so they take precedence over central defaults.
	let prompt = getWizardDocumentGenerationPrompt()
		.replace(/\{\{PROJECT_NAME\}\}/gi, projectDisplay)
		.replace(/\{\{DIRECTORY_PATH\}\}/gi, directoryPath)
		.replace(/\{\{AUTO_RUN_FOLDER_NAME\}\}/gi, autoRunFolderPath)
		.replace(/\{\{CONVERSATION_SUMMARY\}\}/gi, conversationSummary);

	// Build template context for remaining variables (date/time, etc.)
	const templateContext: TemplateContext = {
		session: {
			id: 'wizard-gen',
			name: projectDisplay,
			toolType: config.agentType,
			cwd: directoryPath,
			fullPath: directoryPath,
		},
	};

	// Substitute any remaining template variables using the central function
	prompt = substituteTemplateVariables(prompt, templateContext);

	// The plan was discussed against these folders; keep them readable here too.
	const additionalDirsSection = formatAdditionalDirectoriesForPrompt(
		wizardReadableDirectories(additionalDirectories)
	);
	if (additionalDirsSection) {
		prompt += `\n\n${additionalDirsSection}\n`;
	}

	return prompt;
}

/**
 * Parse the agent's output to extract individual documents
 */
export function parseGeneratedDocuments(output: string): ParsedDocument[] {
	const documents: ParsedDocument[] = [];

	// Pattern to match document blocks
	const docPattern =
		/---BEGIN DOCUMENT---\s*\nFILENAME:\s*(.+?)\s*\nCONTENT:\s*\n([\s\S]*?)(?=---END DOCUMENT---|$)/g;

	let match;
	while ((match = docPattern.exec(output)) !== null) {
		const filename = match[1].trim();
		let content = match[2].trim();

		// Remove any trailing ---END DOCUMENT--- marker from content
		content = content.replace(/---END DOCUMENT---\s*$/, '').trim();

		// Extract phase number from filename (Phase-01-..., Phase-02-..., etc.)
		const phaseMatch = filename.match(/Phase-(\d+)/i);
		const phase = phaseMatch ? parseInt(phaseMatch[1], 10) : 0;

		if (filename && content) {
			documents.push({
				filename,
				content,
				phase,
			});
		}
	}

	// Sort by phase number
	documents.sort((a, b) => a.phase - b.phase);

	return documents;
}

/**
 * Count tasks in a document
 */
export function countTasks(content: string): number {
	const taskPattern = /^-\s*\[\s*[xX ]?\s*\]/gm;
	const matches = content.match(taskPattern);
	return matches ? matches.length : 0;
}

/**
 * Validate that generated documents have proper structure
 */
export function validateDocuments(documents: ParsedDocument[]): {
	valid: boolean;
	errors: string[];
} {
	const errors: string[] = [];

	if (documents.length === 0) {
		errors.push('No documents were generated');
		return { valid: false, errors };
	}

	// Check each document
	for (const doc of documents) {
		const taskCount = countTasks(doc.content);

		if (taskCount === 0) {
			errors.push(`${doc.filename} has no tasks (checkbox items)`);
		}

		// Check for required structure
		if (!doc.content.includes('# Phase')) {
			errors.push(`${doc.filename} is missing a phase header`);
		}

		if (!doc.content.includes('## Tasks')) {
			errors.push(`${doc.filename} is missing a Tasks section`);
		}
	}

	// Ensure we have a Phase 1
	const hasPhase1 = documents.some((d) => d.phase === 1);
	if (!hasPhase1) {
		errors.push('No Phase 1 document was generated');
	}

	return {
		valid: errors.length === 0,
		errors,
	};
}

/**
 * Intelligent splitting of a single large document into phases
 *
 * If the agent generates one large document instead of multiple phases,
 * this function attempts to split it intelligently.
 */
export function splitIntoPhases(content: string): ParsedDocument[] {
	const documents: ParsedDocument[] = [];

	// Try to find phase-like sections within the content
	const phaseSectionPattern =
		/(?:^|\n)(#{1,2}\s*Phase\s*\d+[^\n]*)\n([\s\S]*?)(?=\n#{1,2}\s*Phase\s*\d+|$)/gi;

	let match;
	let phaseNumber = 1;

	while ((match = phaseSectionPattern.exec(content)) !== null) {
		const header = match[1].trim();
		const sectionContent = match[2].trim();

		// Create a proper document from this section
		const fullContent = `${header}\n\n${sectionContent}`;

		// Try to extract a description from the header
		const descMatch = header.match(/Phase\s*\d+[:\s-]*(.*)/i);
		const description =
			descMatch && descMatch[1].trim()
				? descMatch[1]
						.trim()
						.replace(/[^a-zA-Z0-9\s-]/g, '')
						.trim()
						.replace(/\s+/g, '-')
				: 'Tasks';

		documents.push({
			filename: `Phase-${String(phaseNumber).padStart(2, '0')}-${description}.md`,
			content: fullContent,
			phase: phaseNumber,
		});

		phaseNumber++;
	}

	// If no phase sections found, treat the whole content as Phase 1
	if (documents.length === 0 && content.trim()) {
		documents.push({
			filename: 'Phase-01-Initial-Setup.md',
			content: content.trim(),
			phase: 1,
		});
	}

	return documents;
}

/**
 * Extract the result from Claude's stream-json format
 */
function extractResultFromStreamJson(output: string): string | null {
	try {
		const lines = output.split('\n');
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
 * Derive SSH remote ID from config for remote file operations.
 * Returns the remote ID if SSH is enabled, otherwise undefined.
 */
export function deriveSshRemoteId(sshConfig?: {
	enabled?: boolean;
	remoteId?: string | null;
}): string | undefined {
	return sshConfig?.enabled ? (sshConfig.remoteId ?? undefined) : undefined;
}

/**
 * PhaseGenerator class
 *
 * Manages the document generation process, including:
 * - Spawning the agent with the generation prompt
 * - Parsing and validating generated documents
 * - Saving documents to the Auto Run folder
 */
class PhaseGenerator {
	private isGenerating = false;
	private outputBuffer = '';
	/** stderr for the current run: the only place a CLI that fails on startup says why (#1983). */
	private stderrBuffer = '';
	private dataListenerCleanup?: () => void;
	private exitListenerCleanup?: () => void;
	private stderrListenerCleanup?: () => void;
	private currentWatchPath?: string;
	private pollIntervalId?: ReturnType<typeof setInterval>;
	private generationAbort?: AbortController;
	private cancelRun?: () => void;

	/**
	 * Generate Auto Run documents based on the project discovery conversation
	 */
	async generateDocuments(
		config: GenerationConfig,
		callbacks?: GenerationCallbacks
	): Promise<GenerationResult> {
		if (this.isGenerating) {
			wizardDebugLogger.log('warn', 'Generation already in progress, rejecting new request');
			return {
				success: false,
				error: 'Generation already in progress',
			};
		}

		this.isGenerating = true;
		this.outputBuffer = '';
		const controller = new AbortController();
		this.generationAbort = controller;
		const { signal } = controller;
		const isGrok = config.agentType === 'grok';
		config = {
			...config,
			sessionCustomEnvVars:
				config.sessionCustomEnvVars === undefined ? undefined : { ...config.sessionCustomEnvVars },
			sshRemoteConfig: config.sshRemoteConfig ? { ...config.sshRemoteConfig } : undefined,
			claudeTokenSource: getClaudeTokenSourceFields(config.claudeTokenSource),
		};
		this.stderrBuffer = '';

		// Start debug logging session
		wizardDebugLogger.startSession(config);

		callbacks?.onStart?.();
		callbacks?.onProgress?.('Preparing to generate your Playbook...');

		try {
			// Get the agent configuration
			wizardDebugLogger.log('info', 'Fetching agent configuration', {
				agentType: config.agentType,
			});
			const cancelled = new Promise<never>((_resolve, reject) => {
				this.cancelRun = () => reject(new Error('Document generation was cancelled.'));
			});
			const agent = await Promise.race([window.maestro.agents.get(config.agentType), cancelled]);
			signal.throwIfAborted();
			this.cancelRun = undefined;
			if (config.sshRemoteConfig?.enabled && !config.sshRemoteConfig.remoteId) {
				throw new Error('Select an SSH remote before generating documents.');
			}

			// For SSH remote sessions, skip the availability check since we're executing remotely
			// The agent detector checks for binaries locally, but we need to execute on the remote host
			const isRemoteSession = config.sshRemoteConfig?.enabled && config.sshRemoteConfig?.remoteId;
			const sshRemoteId = deriveSshRemoteId(config.sshRemoteConfig);

			if (!agent) {
				wizardDebugLogger.log('error', 'Agent configuration not found', {
					agentType: config.agentType,
				});
				throw new Error(`Agent ${config.agentType} configuration not found`);
			}

			// Only check availability for local sessions
			if (!isRemoteSession && !agent.available && !(isGrok && config.sessionCustomPath?.trim())) {
				wizardDebugLogger.log('error', 'Agent not available locally', {
					agentType: config.agentType,
					agent,
				});

				// Provide helpful error message with guidance
				let errorMsg = `The ${config.agentType} agent is not available locally.`;

				if (agent?.customPath) {
					errorMsg += `\n\nThe custom path "${agent.customPath}" is not valid. The file may not exist or may not be executable.`;
					errorMsg += `\n\nTo fix this:\n1. Click "Go Back" to return to agent selection\n2. Click the settings icon on the agent tile\n3. Update the custom path or clear it to use the system PATH\n4. Click "Refresh" to re-detect the agent`;
				} else {
					errorMsg += `\n\nThe agent was not found in your system PATH.`;
					errorMsg += `\n\nTo fix this:\n1. Install ${config.agentType} on your system\n2. Or click "Go Back" and configure a custom path in the agent settings`;
				}

				throw new Error(errorMsg);
			}

			// For remote sessions, log that we're skipping the availability check
			if (isRemoteSession) {
				wizardDebugLogger.log(
					'info',
					'Executing agent on SSH remote (skipping local availability check)',
					{
						agentType: config.agentType,
						remoteId: config.sshRemoteConfig?.remoteId,
						agentCommand: agent.command,
						agentPath: agent.path,
						agentCustomPath: (agent as any).customPath,
					}
				);
			}
			wizardDebugLogger.log('info', 'Agent configuration retrieved', {
				command: agent.command,
				argsCount: agent.args?.length || 0,
			});

			// Resolve the extra folders once, so the prompt and the native grant
			// flags name the same paths.
			const runConfig: GenerationConfig = {
				...config,
				additionalDirectories: await resolveWizardReadableDirectories(
					config.additionalDirectories,
					config.sshRemoteConfig
				),
			};
			signal.throwIfAborted();

			// Generate the prompt
			const prompt = generateDocumentGenerationPrompt(runConfig);
			wizardDebugLogger.log('info', 'Document generation prompt created', {
				promptLength: prompt.length,
				promptPreview: prompt.slice(0, 200),
			});

			callbacks?.onProgress?.('Generating Auto Run Documents...');

			// Spawn the agent and wait for completion
			wizardDebugLogger.log('info', 'Starting agent run');
			const result = await this.runAgent(agent, runConfig, prompt, signal, callbacks);
			signal.throwIfAborted();

			if (!result.success) {
				wizardDebugLogger.log('error', 'Agent run failed', {
					error: result.error,
					rawOutputLength: result.rawOutput?.length || 0,
				});
				callbacks?.onError?.(result.error || 'Generation failed');
				return result;
			}

			wizardDebugLogger.log('info', 'Agent run completed successfully', {
				rawOutputLength: result.rawOutput?.length || 0,
			});

			// Parse the output
			callbacks?.onProgress?.('Parsing generated documents...');

			const rawOutput = result.rawOutput || '';
			wizardDebugLogger.log('info', 'Parsing raw output', {
				rawOutputLength: rawOutput.length,
				rawOutputPreview: rawOutput.slice(0, 500),
			});
			let documents = isGrok
				? parseCompleteDocuments(rawOutput, true)
				: parseGeneratedDocuments(rawOutput);
			let documentsFromDisk = false;

			wizardDebugLogger.log('info', 'Initial document parsing result', {
				documentsFound: documents.length,
				documentNames: documents.map((d) => d.filename),
			});

			// If no documents parsed with markers, try splitting intelligently
			if (!isGrok && documents.length === 0 && rawOutput.trim()) {
				callbacks?.onProgress?.('Processing document structure...');
				wizardDebugLogger.log('info', 'No documents parsed with markers, trying splitIntoPhases');
				documents = splitIntoPhases(rawOutput);
				wizardDebugLogger.log('info', 'splitIntoPhases result', {
					documentsFound: documents.length,
					documentNames: documents.map((d) => d.filename),
				});
			}

			// Validate that parsed documents contain actual tasks
			// If the agent wrote files directly to disk (Claude Code's normal behavior),
			// the rawOutput won't contain document content, just status messages.
			// splitIntoPhases would create a single document from that status text,
			// which wouldn't contain any valid tasks.
			const totalTasksFromParsed = documents.reduce((sum, doc) => sum + countTasks(doc.content), 0);
			const hasValidParsedDocs = documents.length > 0 && totalTasksFromParsed > 0;

			wizardDebugLogger.log('info', 'Task count from parsed documents', {
				totalTasksFromParsed,
				hasValidParsedDocs,
			});

			// Check for files on disk if:
			// 1. No documents were parsed at all, OR
			// 2. Parsed documents don't contain valid tasks (likely just status output)
			if (isGrok || !hasValidParsedDocs) {
				callbacks?.onProgress?.('Checking for documents on disk...');
				wizardDebugLogger.log('info', 'Checking for documents on disk (parsed docs invalid)');
				// Build the correct path including subfolder if specified
				const autoRunPath = config.subfolder
					? `${config.directoryPath}/${PLAYBOOKS_DIR}/${config.subfolder}`
					: `${config.directoryPath}/${PLAYBOOKS_DIR}`;
				const diskDocs = await this.readDocumentsFromDisk(autoRunPath, sshRemoteId, isGrok);
				signal.throwIfAborted();
				if (isGrok) {
					if (new Set(documents.map((doc) => doc.filename)).size !== documents.length) {
						throw new Error('Grok returned duplicate document names.');
					}
					const documentsByName = new Map(diskDocs.map((doc) => [doc.filename, doc]));
					documentsFromDisk = documents.length === 0 && diskDocs.length > 0;
					for (const doc of documents) {
						const diskDoc = documentsByName.get(doc.filename);
						if (diskDoc && diskDoc.content.trim() !== doc.content.trim()) {
							throw new Error('Grok returned conflicting disk and response documents.');
						}
						documentsByName.set(doc.filename, doc);
					}
					documents = [...documentsByName.values()].sort((a, b) => a.phase - b.phase);
					if (!documents.length) throw new Error('Grok did not produce complete task documents.');
					for (const doc of documents) {
						if (
							sanitizeFilename(doc.filename) !== doc.filename ||
							!doc.filename.endsWith('.md') ||
							countTasks(doc.content) === 0
						) {
							throw new Error(
								'Grok returned invalid or task-free documents. Please regenerate the plan.'
							);
						}
					}
				} else if (diskDocs.length > 0) {
					logger.info('[PhaseGenerator] Found documents on disk:', undefined, diskDocs.length);
					wizardDebugLogger.log('info', 'Found documents on disk', {
						count: diskDocs.length,
						documentNames: diskDocs.map((d) => d.filename),
					});
					// Prefer disk documents if they have more content/tasks
					const totalTasksFromDisk = diskDocs.reduce(
						(sum, doc) => sum + countTasks(doc.content),
						0
					);
					wizardDebugLogger.log('info', 'Task count from disk documents', { totalTasksFromDisk });
					if (totalTasksFromDisk >= totalTasksFromParsed) {
						documents = diskDocs;
						documentsFromDisk = true;
						wizardDebugLogger.log('info', 'Using documents from disk');
					}
				} else {
					wizardDebugLogger.log('warn', 'No documents found on disk');
				}
			}

			// Validate documents
			const validation = validateDocuments(documents);
			wizardDebugLogger.log('info', 'Document validation result', {
				valid: validation.valid,
				errors: validation.errors,
			});
			if (!validation.valid) {
				// Try to salvage what we can if there's at least some content
				if (documents.length > 0) {
					callbacks?.onProgress?.(
						`Note: ${validation.errors.length} validation warning(s), proceeding anyway`
					);
					wizardDebugLogger.log('warn', 'Proceeding despite validation warnings');
				} else {
					wizardDebugLogger.log('error', 'Document validation failed completely', {
						errors: validation.errors,
					});
					throw new Error(`Document validation failed: ${validation.errors.join('; ')}`);
				}
			}

			// Convert to GeneratedDocument format
			// If read from disk, set savedPath since they're already saved
			const autoRunPath = config.subfolder
				? `${config.directoryPath}/${PLAYBOOKS_DIR}/${config.subfolder}`
				: `${config.directoryPath}/${PLAYBOOKS_DIR}`;
			const generatedDocs: GeneratedDocument[] = documents.map((doc) => ({
				filename: doc.filename,
				content: doc.content,
				taskCount: countTasks(doc.content),
				savedPath: documentsFromDisk ? `${autoRunPath}/${doc.filename}` : undefined,
			}));

			callbacks?.onProgress?.(`Generated ${generatedDocs.length} Auto Run document(s)`);

			wizardDebugLogger.log('info', 'Generation completed successfully', {
				documentCount: generatedDocs.length,
				totalTasks: generatedDocs.reduce((sum, d) => sum + (d.taskCount || 0), 0),
				documentsFromDisk,
			});

			const finalResult: GenerationResult = {
				success: true,
				documents: generatedDocs,
				rawOutput,
				documentsFromDisk,
			};

			signal.throwIfAborted();
			callbacks?.onComplete?.(finalResult);
			return finalResult;
		} catch (error) {
			const errorMessage = signal.aborted
				? 'Document generation was cancelled.'
				: error instanceof Error
					? error.message
					: 'Unknown error occurred';
			wizardDebugLogger.log('error', 'Generation failed with exception', {
				errorMessage,
				errorStack: error instanceof Error ? error.stack : undefined,
				outputBufferLength: this.outputBuffer.length,
			});
			if (!signal.aborted) callbacks?.onError?.(errorMessage);
			return {
				success: false,
				error: errorMessage,
				rawOutput: signal.aborted ? undefined : this.outputBuffer,
			};
		} finally {
			if (this.generationAbort === controller) {
				// Also release run-local resources if synchronous setup threw.
				this.cancelRun?.();
				this.isGenerating = false;
				this.generationAbort = undefined;
				this.cancelRun = undefined;
				this.cleanup();
			}
		}
	}

	/**
	 * Run the agent and collect output
	 */
	private runAgent(
		agent: any,
		config: GenerationConfig,
		prompt: string,
		signal: AbortSignal,
		callbacks?: GenerationCallbacks
	): Promise<GenerationResult> {
		const sessionId = `wizard-gen-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
		const startTime = Date.now();
		const isGrok = config.agentType === 'grok';

		logger.info('[PhaseGenerator] Starting agent run:', undefined, {
			sessionId,
			agentType: config.agentType,
			cwd: config.directoryPath,
			promptLength: prompt.length,
			timeoutMs: GENERATION_TIMEOUT,
		});

		wizardDebugLogger.log('spawn', 'Starting agent run', {
			sessionId,
			agentType: config.agentType,
			cwd: config.directoryPath,
			promptLength: prompt.length,
			timeoutMs: GENERATION_TIMEOUT,
			command: agent.command,
			args: agent.args,
		});

		return new Promise<GenerationResult>((resolve) => {
			let timeoutId: ReturnType<typeof setTimeout>;
			let lastDataTime = Date.now();
			let dataChunks = 0;
			let fileWatcherCleanup: (() => void) | undefined;
			let errorListenerCleanup: (() => void) | undefined;
			let settled = false;
			let stopRequested = false;
			let providerError: string | undefined;
			let spawnAccepted = false;
			let pendingExit: GenerationResult | undefined;
			const finish = (result: GenerationResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutId);
				this.cleanup();
				fileWatcherCleanup?.();
				errorListenerCleanup?.();
				this.cancelRun = undefined;
				resolve(result);
			};
			const stopProcess = () => {
				stopRequested = true;
				void window.maestro.process
					.kill(sessionId)
					.catch((error) =>
						logger.warn('[PhaseGenerator] Failed to stop generation:', undefined, error)
					);
			};
			this.cancelRun = () => {
				finish({ success: false, error: 'Document generation was cancelled.' });
				stopProcess();
			};
			if (signal.aborted) {
				this.cancelRun();
				return;
			}

			/**
			 * Reset the inactivity timeout - called on any activity (data chunk or file change)
			 * This ensures the timeout only fires after 5 minutes of NO activity
			 */
			const resetTimeout = () => {
				if (settled) return;
				clearTimeout(timeoutId);
				lastDataTime = Date.now();

				timeoutId = setTimeout(() => {
					const elapsed = Date.now() - startTime;
					const timeSinceLastActivity = Date.now() - lastDataTime;
					logger.error('[PhaseGenerator] TIMEOUT after', undefined, [elapsed, 'ms total']);
					logger.error('[PhaseGenerator] Time since last activity:', undefined, [
						timeSinceLastActivity,
						'ms',
					]);
					logger.error('[PhaseGenerator] Total chunks received:', undefined, dataChunks);
					logger.error('[PhaseGenerator] Buffer size:', undefined, this.outputBuffer.length);
					logger.error(
						'[PhaseGenerator] Buffer preview:',
						undefined,
						this.outputBuffer.slice(-500)
					);

					wizardDebugLogger.log('timeout', 'Generation timed out after 20 minutes of inactivity', {
						elapsedMs: elapsed,
						timeSinceLastActivityMs: timeSinceLastActivity,
						totalChunks: dataChunks,
						bufferSize: this.outputBuffer.length,
						bufferPreview: this.outputBuffer.slice(-1000),
					});

					finish({
						success: false,
						error: 'Generation timed out after 20 minutes of inactivity. Please try again.',
						rawOutput: this.outputBuffer,
					});
					stopProcess();
				}, GENERATION_TIMEOUT);
			};

			// Set up data listener
			this.dataListenerCleanup = window.maestro.process.onData((sid: string, data: string) => {
				if (sid === sessionId && !settled) {
					this.outputBuffer += data;
					dataChunks++;
					callbacks?.onChunk?.(data);

					// Log every data chunk to debug logger (with truncated preview)
					wizardDebugLogger.log('data', `Received data chunk #${dataChunks}`, {
						chunkSize: data.length,
						totalBufferSize: this.outputBuffer.length,
						elapsedMs: Date.now() - startTime,
						preview: data.slice(0, 200),
					});

					// Reset timeout on activity - any data chunk means the agent is working
					resetTimeout();
					callbacks?.onActivity?.();

					// Log progress every 10 chunks
					if (dataChunks % 10 === 0) {
						logger.info('[PhaseGenerator] Progress:', undefined, {
							chunks: dataChunks,
							bufferSize: this.outputBuffer.length,
							elapsedMs: Date.now() - startTime,
							timeSinceLastData: Date.now() - lastDataTime,
						});
					}
				}
			});

			// Set up stderr listener (kept out of outputBuffer so it never reaches the parser)
			this.stderrListenerCleanup = window.maestro.process.onStderr((sid: string, data: string) => {
				if (sid === sessionId) {
					this.stderrBuffer += data;
				}
			});

			// Set up exit listener
			this.exitListenerCleanup = window.maestro.process.onExit(
				(sid: string, code: number, exitSignal?: number) => {
					if (sid === sessionId && !settled) {
						const elapsed = Date.now() - startTime;
						logger.info('[PhaseGenerator] Agent exited:', undefined, {
							sessionId,
							exitCode: code,
							elapsedMs: elapsed,
							totalChunks: dataChunks,
							bufferSize: this.outputBuffer.length,
						});

						wizardDebugLogger.log('exit', `Agent exited with code ${code}`, {
							exitCode: code,
							elapsedMs: elapsed,
							totalChunks: dataChunks,
							bufferSize: this.outputBuffer.length,
							stderrLength: this.stderrBuffer.length,
							stderrPreview: this.stderrBuffer.slice(-1000),
						});

						const grokOutput = isGrok ? readGrokWizardOutput(this.outputBuffer) : undefined;
						const error =
							providerError ||
							grokOutput?.error ||
							(isGrok && exitSignal != null ? 'Document generation was cancelled.' : undefined);
						if (code === 0 && !error) {
							// Try to extract result from stream-json format
							const extracted = isGrok
								? grokOutput!.text
								: extractResultFromStreamJson(this.outputBuffer);
							const output = isGrok ? extracted! : extracted || this.outputBuffer;

							logger.info('[PhaseGenerator] Extraction result:', undefined, {
								hadExtraction: !!extracted,
								outputLength: output.length,
							});

							wizardDebugLogger.log('info', 'Agent completed successfully', {
								hadExtraction: !!extracted,
								outputLength: output.length,
							});

							const result: GenerationResult = {
								success: true,
								rawOutput: output,
							};
							// A fast exit may precede the IPC spawn receipt. Both must succeed.
							if (isGrok && !spawnAccepted) pendingExit = result;
							else finish(result);
						} else {
							logger.error('[PhaseGenerator] Agent failed with code:', undefined, code);
							logger.error(
								'[PhaseGenerator] Output buffer preview:',
								undefined,
								this.outputBuffer.slice(0, 500)
							);

							wizardDebugLogger.log('error', `Agent failed with exit code ${code}`, {
								exitCode: code,
								bufferPreview: this.outputBuffer.slice(0, 1000),
							});

							finish({
								success: false,
								error:
									error ||
									(this.stderrBuffer.trim()
										? createGenericErrorMessage(this.stderrBuffer, code)
										: `Agent exited with code ${code}`),
								rawOutput: this.outputBuffer,
							});
						}
					}
				}
			);
			if (isGrok) {
				errorListenerCleanup = window.maestro.process.onAgentError((id, error) => {
					if (id !== sessionId || settled) return;
					providerError ??= error.message || 'Grok document generation failed.';
					finish({ success: false, error: providerError });
					stopProcess();
				});
			}

			// Set up file system watcher for Auto Run Docs folder (including subfolder if specified)
			// This detects when the agent creates files and resets the timeout
			const autoRunPath = config.subfolder
				? `${config.directoryPath}/${PLAYBOOKS_DIR}/${config.subfolder}`
				: `${config.directoryPath}/${PLAYBOOKS_DIR}`;
			wizardDebugLogger.log('info', 'Setting up file watcher', {
				autoRunPath,
				subfolder: config.subfolder,
			});

			// Extract sshRemoteId for remote sessions
			const sshRemoteId = deriveSshRemoteId(config.sshRemoteConfig);

			// Detect new playbook docs as they hit disk and dedupe across two
			// sources: the chokidar-backed file watcher (fast when it fires) and a
			// periodic disk poll (backstop for the macOS fsevents cold-start window
			// where add events get dropped on the freshly-created Initiation folder).
			// Both feed the same emitter so each doc reaches the wizard UI exactly
			// once via onFileCreated.
			const documentEmitter = createPlaybookDocumentEmitter({
				subfolderPath: autoRunPath,
				sshRemoteId,
				onEmit: (doc) => {
					if (settled || signal.aborted) return;
					callbacks?.onFileCreated?.({
						filename: doc.filename,
						size: new Blob([doc.content]).size,
						path: doc.savedPath ?? `${autoRunPath}/${doc.filename}`,
						timestamp: Date.now(),
						description: extractDescription(doc.content),
						taskCount: doc.taskCount,
					});
				},
			});

			// Start watching the folder for file changes
			this.currentWatchPath = autoRunPath;
			window.maestro.autorun
				.watchFolder(autoRunPath, sshRemoteId)
				.then((result) => {
					// cleanup releases the lease even while watchFolder is pending.
					// A late receipt must not release a retry's lease for the same path.
					if (settled) return;
					if (result.success) {
						logger.info('[PhaseGenerator] Started watching folder:', undefined, autoRunPath);
						wizardDebugLogger.log('info', 'File watcher started successfully', { autoRunPath });
						this.currentWatchPath = autoRunPath;

						// Set up file change listener
						fileWatcherCleanup = window.maestro.autorun.onFileChanged((data) => {
							if (!settled && data.folderPath === autoRunPath) {
								logger.info('[PhaseGenerator] File system activity:', undefined, [
									data.filename,
									data.eventType,
								]);
								wizardDebugLogger.log('file', `File activity: ${data.eventType}`, {
									filename: data.filename,
									eventType: data.eventType,
									folderPath: data.folderPath,
								});

								// Reset timeout on file activity
								resetTimeout();
								callbacks?.onActivity?.();

								// Route the change through the shared emitter, which reads
								// the file (with retry) and notifies onFileCreated exactly
								// once per document. The main process strips the .md
								// extension; the emitter re-adds it.
								if (data.filename && (data.eventType === 'rename' || data.eventType === 'change')) {
									documentEmitter.tryEmitFile(data.filename).catch((err) => {
										logger.warn(
											'[PhaseGenerator] Emitter error for watcher event:',
											undefined,
											err
										);
									});
								}
							}
						});
					} else {
						logger.warn('[PhaseGenerator] Could not watch folder:', undefined, result.error);
						wizardDebugLogger.log('warn', 'Could not watch folder', { error: result.error });
					}
				})
				.catch((err) => {
					logger.warn('[PhaseGenerator] Error setting up folder watcher:', undefined, err);
					wizardDebugLogger.log('warn', 'Error setting up folder watcher', { error: String(err) });
				});

			// Periodic backstop: poll the folder every 2s during generation.
			// Catches files the chokidar add event missed (macOS fsevents
			// cold-start lag on freshly-created dirs is the common culprit) so
			// in-progress docs surface to the wizard as fast as disk allows.
			const POLL_INTERVAL_MS = 2000;
			this.pollIntervalId = setInterval(() => {
				documentEmitter.pollAndEmit().catch((err) => {
					logger.warn('[PhaseGenerator] Periodic poll failed:', undefined, err);
				});
			}, POLL_INTERVAL_MS);

			// Initialize the timeout
			resetTimeout();
			wizardDebugLogger.log('info', 'Timeout initialized', { timeoutMs: GENERATION_TIMEOUT });

			// Spawn the agent using the secure IPC channel
			logger.info('[PhaseGenerator] Spawning agent...');

			// Build args for document generation
			// The agent can write files ONLY to the Auto Run folder (enforced via prompt)
			// This allows documents to stream in via file watcher as they're created
			const argsForSpawn = [...(agent.args || [])];
			if (config.agentType === 'claude-code') {
				if (!argsForSpawn.includes('--include-partial-messages')) {
					argsForSpawn.push('--include-partial-messages');
				}
				// Allow Write tool so agent can create files directly in Auto Run folder
				// The prompt strictly limits writes to the Auto Run folder only
				if (!argsForSpawn.includes('--allowedTools')) {
					argsForSpawn.push('--allowedTools', 'Read', 'Glob', 'Grep', 'LS', 'Write');
				}
			} else if (isGrok) {
				argsForSpawn.push(...GROK_WIZARD_GENERATION_ARGS);
			}

			// Use the agent's resolved path if available, falling back to command name
			// This is critical for packaged Electron apps where PATH may not include agent locations
			const commandToUse = agent.path || agent.command;

			wizardDebugLogger.log('spawn', 'Calling process.spawn', {
				sessionId,
				toolType: config.agentType,
				cwd: config.directoryPath,
				command: commandToUse,
				agentPath: agent.path,
				agentCommand: agent.command,
				argsCount: argsForSpawn.length,
				promptLength: prompt.length,
				hasRemoteSsh: !!config.sshRemoteConfig?.enabled,
				remoteId: config.sshRemoteConfig?.remoteId || null,
			});
			window.maestro.process
				.spawn({
					sessionId,
					toolType: config.agentType,
					cwd: config.directoryPath,
					command: commandToUse,
					args: argsForSpawn,
					prompt,
					// Planning model for this run (see applyAgentConfigOverrides).
					sessionCustomModel: config.model,
					sessionCustomPath: config.sessionCustomPath,
					sessionCustomArgs: config.sessionCustomArgs,
					sessionCustomEnvVars: config.sessionCustomEnvVars,
					sessionCustomEffort: config.sessionCustomEffort,
					...(isGrok ? { permissionMode: 'full' as const } : {}),
					// Pass SSH configuration for remote execution
					sessionSshRemoteConfig: config.sshRemoteConfig,
					// Native read grants for the Directory screen's extra folders,
					// already resolved by generateDocuments.
					sessionAdditionalDirectories: config.additionalDirectories,
					...getClaudeTokenSourceFields(config.claudeTokenSource),
					harnessControlMode: config.harnessControlMode,
				})
				.then((spawnResult) => {
					if (stopRequested || signal.aborted) {
						stopProcess();
						return;
					}
					if (settled) return;
					if (isGrok && !spawnResult.success) {
						finish({
							success: false,
							error: providerError || 'Grok generation launch was refused.',
						});
						return;
					}
					spawnAccepted = true;
					if (pendingExit) finish(pendingExit);
					logger.info('[PhaseGenerator] Agent spawned successfully');
					wizardDebugLogger.log('spawn', 'Agent spawned successfully', { sessionId });
				})
				.catch((error: Error) => {
					if (settled) return;
					logger.error('[PhaseGenerator] Spawn failed:', undefined, error.message);
					wizardDebugLogger.log('error', 'Spawn failed', {
						errorMessage: error.message,
						errorStack: error.stack,
					});
					finish({
						success: false,
						error: `Failed to spawn agent: ${error.message}`,
					});
				});
		});
	}

	/**
	 * Read documents from the Auto Run Docs folder on disk
	 *
	 * This is a fallback for when the agent writes files directly
	 * instead of outputting them with markers.
	 *
	 * @param autoRunPath - Full path to the Auto Run Docs folder (or subfolder)
	 * @param sshRemoteId - Optional SSH remote ID for reading from remote sessions
	 * @returns Array of parsed documents from disk
	 */
	private async readDocumentsFromDisk(
		autoRunPath: string,
		sshRemoteId?: string,
		requireComplete = false
	): Promise<ParsedDocument[]> {
		const documents: ParsedDocument[] = [];

		try {
			// List files in the Auto Run folder
			const listResult = await window.maestro.autorun.listDocs(autoRunPath, sshRemoteId);
			if (requireComplete && (!listResult.success || !Array.isArray(listResult.files))) {
				throw new Error('The generated Grok documents could not be listed completely.');
			}
			if (!listResult.success || !listResult.files) {
				return [];
			}

			// Read each .md file
			// Note: listDocs returns filenames WITHOUT the .md extension (see main/index.ts autorun:listDocs)
			// We need to add it back when reading and for the final filename
			for (const fileBaseName of listResult.files) {
				const filename = fileBaseName.endsWith('.md') ? fileBaseName : `${fileBaseName}.md`;

				const readResult = await window.maestro.autorun.readDoc(
					autoRunPath,
					fileBaseName,
					sshRemoteId
				);
				if (readResult.success && readResult.content) {
					// Extract phase number from filename
					const phaseMatch = filename.match(/Phase-(\d+)/i);
					const phase = phaseMatch ? parseInt(phaseMatch[1], 10) : 0;

					documents.push({
						filename,
						content: readResult.content,
						phase,
					});
				} else if (requireComplete) {
					throw new Error('A generated Grok document could not be read completely.');
				}
			}

			// Sort by phase number
			documents.sort((a, b) => a.phase - b.phase);

			return documents;
		} catch (error) {
			if (requireComplete) throw error;
			logger.error('[PhaseGenerator] Error reading documents from disk:', undefined, error);
			return [];
		}
	}

	/**
	 * Clean up listeners and file watcher
	 */
	private cleanup(): void {
		// Stop the periodic disk-poll backstop for document streaming
		if (this.pollIntervalId !== undefined) {
			clearInterval(this.pollIntervalId);
			this.pollIntervalId = undefined;
		}
		if (this.dataListenerCleanup) {
			this.dataListenerCleanup();
			this.dataListenerCleanup = undefined;
		}
		if (this.exitListenerCleanup) {
			this.exitListenerCleanup();
			this.exitListenerCleanup = undefined;
		}
		if (this.stderrListenerCleanup) {
			this.stderrListenerCleanup();
			this.stderrListenerCleanup = undefined;
		}
		// Stop watching the Auto Run folder
		if (this.currentWatchPath) {
			window.maestro.autorun
				.unwatchFolder(this.currentWatchPath)
				.catch((err) => logger.warn('[PhaseGenerator] Failed to unwatch folder:', undefined, err));
			this.currentWatchPath = undefined;
		}
	}

	/**
	 * Save generated documents to the Auto Run folder
	 *
	 * Creates the Auto Run Docs folder if it doesn't exist.
	 * @param directoryPath - Project directory path
	 * @param documents - Documents to save
	 * @param onFileCreated - Callback when each file is created
	 * @param subfolder - Optional subfolder within Auto Run Docs (e.g., "Initiation")
	 */
	async saveDocuments(
		directoryPath: string,
		documents: GeneratedDocument[],
		onFileCreated?: (file: CreatedFileInfo) => void,
		subfolder?: string,
		sshRemoteId?: string
	): Promise<{ success: boolean; savedPaths: string[]; error?: string; subfolderPath?: string }> {
		const baseAutoRunPath = `${directoryPath}/${PLAYBOOKS_DIR}`;
		const autoRunPath = subfolder ? `${baseAutoRunPath}/${subfolder}` : baseAutoRunPath;
		const savedPaths: string[] = [];

		try {
			// Save each document
			for (const doc of documents) {
				// Sanitize filename to prevent path traversal attacks
				const sanitized = sanitizeFilename(doc.filename);
				// Ensure filename has .md extension
				const filename = sanitized.endsWith('.md') ? sanitized : `${sanitized}.md`;

				logger.info('[PhaseGenerator] Saving document:', undefined, filename);

				// Write the document (autorun:writeDoc creates the folder if needed)
				const result = await window.maestro.autorun.writeDoc(
					autoRunPath,
					filename,
					doc.content,
					sshRemoteId
				);

				if (result.success) {
					const fullPath = `${autoRunPath}/${filename}`;
					savedPaths.push(fullPath);

					// Update the document with the saved path
					doc.savedPath = fullPath;

					// Notify about file creation
					if (onFileCreated) {
						onFileCreated({
							filename,
							size: new Blob([doc.content]).size,
							path: fullPath,
							timestamp: Date.now(),
							description: extractDescription(doc.content),
							taskCount: countTasks(doc.content),
						});
					}

					logger.info('[PhaseGenerator] Saved:', undefined, [
						fullPath,
						'size:',
						doc.content.length,
					]);
				} else {
					throw new Error(result.error || `Failed to save ${filename}`);
				}
			}

			return { success: true, savedPaths, subfolderPath: subfolder ? autoRunPath : undefined };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Failed to save documents';
			logger.error('[PhaseGenerator] Save error:', undefined, errorMessage);
			return { success: false, savedPaths, error: errorMessage };
		}
	}

	/**
	 * Get the Auto Run folder path for a directory
	 */
	getAutoRunPath(directoryPath: string): string {
		return `${directoryPath}/${PLAYBOOKS_DIR}`;
	}

	/**
	 * Check if generation is in progress
	 */
	isGenerationInProgress(): boolean {
		return this.isGenerating;
	}

	/**
	 * Abort any in-progress generation and clean up resources.
	 * Call this when the component unmounts to ensure proper cleanup.
	 */
	abort(): void {
		this.generationAbort?.abort();
		this.generationAbort = undefined;
		this.cancelRun?.();
		this.cancelRun = undefined;
		this.isGenerating = false;
		this.cleanup();
	}
}

// Export singleton instance
export const phaseGenerator = new PhaseGenerator();

// Export utility functions for use elsewhere
export const phaseGeneratorUtils = {
	generateDocumentGenerationPrompt,
	parseGeneratedDocuments,
	countTasks,
	validateDocuments,
	splitIntoPhases,
};
