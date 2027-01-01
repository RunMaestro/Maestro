/**
 * inlineWizardDocumentGeneration.ts
 *
 * Service for generating Auto Run documents during inline wizard mode.
 * This service handles constructing the generation prompt, spawning the AI agent,
 * parsing document markers from the response, and saving documents to disk.
 *
 * Reuses patterns from the onboarding wizard's phaseGenerator.ts but adapted
 * for the inline wizard's stateless service approach.
 */

import type { ToolType } from '../types';
import type {
	InlineGeneratedDocument,
	InlineWizardMessage,
} from '../hooks/batch/inlineWizard/types';
import type { ExistingDocument } from '../utils/existingDocsDetector';
import { logger } from '../utils/logger';
import { subscribeToAgentActivity } from './agentLiveness';
import { substituteTemplateVariables, type TemplateContext } from '../utils/templateVariables';
import { readGrokWizardOutput, GROK_WIZARD_GENERATION_ARGS } from '../utils/grokWizard';
import {
	wizardHasOwnCommand,
	wizardProviderLabel,
	wizardTurnAccess,
	wizardTurnNamesAccess,
} from '../utils/wizardTurn';

import {
	runHostedUnattendedTurn,
	runsOnFederationHost,
	stopHostedUnattendedTurn,
} from './hostedUnattendedTurn';
import { getPrompt, loadPromptIds } from './promptCache';
import {
	GENERATION_TIMEOUT,
	sanitizeFilename,
	countTasks,
	parseGeneratedDocuments,
	splitIntoPhases,
	extractResultFromStreamJson,
	readDocumentsFromDisk,
	reconcileGrokDocuments,
	buildWizardGenerationArgs,
	createPlaybookDocumentEmitter,
	type ParsedDocument,
	type PlaybookDocumentEmitter,
	type PlaybookDocumentEmitterOptions,
} from './wizardDocumentUtils';

export {
	sanitizeFilename,
	countTasks,
	parseGeneratedDocuments,
	splitIntoPhases,
	createPlaybookDocumentEmitter,
	type PlaybookDocumentEmitter,
	type PlaybookDocumentEmitterOptions,
};

const INLINE_WIZARD_DOC_GEN_PROMPT_IDS = [
	'wizard-document-generation',
	'wizard-inline-iterate-generation',
] as const;

export async function loadInlineWizardDocGenPrompts(force = false): Promise<void> {
	await loadPromptIds(INLINE_WIZARD_DOC_GEN_PROMPT_IDS, force);
}

function getWizardDocumentGenerationPrompt(): string {
	return getPrompt('wizard-document-generation');
}

function getWizardInlineIterateGenerationPrompt(): string {
	return getPrompt('wizard-inline-iterate-generation');
}
import { deriveSshRemoteId } from '../components/Wizard/services/phaseGenerator';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../shared/claudeTokenMode';
import { buildCrewPlaybookGenerationAddendum } from '../../shared/crew/crewPlaybookPrompt';

/**
 * Extract displayable text from streaming JSON chunks.
 * Parses Claude's stream-json format and extracts text from content_block_delta
 * events and assistant messages.
 *
 * @param chunk - Raw JSON chunk from the streaming output
 * @param agentType - Type of agent to determine parsing strategy
 * @returns Extracted text to display, or empty string if no text found
 */
export function extractDisplayTextFromChunk(chunk: string, agentType: ToolType): string {
	if (agentType === 'grok') return readGrokWizardOutput(chunk, false).text;
	// Split into lines in case multiple JSON objects are in one chunk
	const lines = chunk.split('\n').filter((line) => line.trim());
	const textParts: string[] = [];

	for (const line of lines) {
		try {
			const msg = JSON.parse(line);

			// Claude Code stream-json format
			if (agentType === 'claude-code') {
				// content_block_delta contains streaming text
				if (msg.type === 'content_block_delta' && msg.delta?.text) {
					textParts.push(msg.delta.text);
				}
				// assistant message chunks
				else if (msg.type === 'assistant' && msg.message?.content) {
					for (const block of msg.message.content) {
						if (block.type === 'text' && block.text) {
							textParts.push(block.text);
						}
					}
				}
			}

			// OpenCode format
			else if (agentType === 'opencode' || agentType === 'kilo') {
				if (msg.type === 'text' && msg.part?.text) {
					textParts.push(msg.part.text);
				}
			}

			// Codex format
			else if (agentType === 'codex') {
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
			}
		} catch {
			// Ignore non-JSON lines or parse errors
		}
	}

	return textParts.join('');
}

/**
 * Callbacks for document generation progress.
 */
export interface DocumentGenerationCallbacks {
	/** Called when generation starts */
	onStart?: () => void;
	/** Called with progress updates */
	onProgress?: (message: string) => void;
	/** Called with output chunks (for streaming display) */
	onChunk?: (chunk: string) => void;
	/** Called when a single document is complete and saved */
	onDocumentComplete?: (doc: InlineGeneratedDocument) => void;
	/** Called when all documents are complete */
	onComplete?: (documents: InlineGeneratedDocument[]) => void;
	/** Called on error */
	onError?: (error: string) => void;
}

/**
 * Configuration for document generation.
 */
export interface DocumentGenerationConfig {
	/** Agent type to use for generation */
	agentType: ToolType;
	/** Working directory for the agent */
	directoryPath: string;
	/** Project name from wizard */
	projectName: string;
	/** Conversation history from the wizard */
	conversationHistory: InlineWizardMessage[];
	/** Existing documents (for iterate mode) */
	existingDocuments?: ExistingDocument[];
	/** Wizard mode */
	mode: 'new' | 'iterate';
	/** Goal for iterate mode */
	goal?: string;
	/** Auto Run folder path (base path, subfolder will be created) */
	autoRunFolderPath: string;
	/** Session ID for playbook creation */
	sessionId?: string;
	/** SSH remote configuration (for remote execution) */
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Conductor profile (user's About Me from settings) */
	conductorProfile?: string;
	/** Optional callbacks */
	callbacks?: DocumentGenerationCallbacks;
	/** Custom path to agent binary (overrides agent-level) */
	sessionCustomPath?: string;
	/** Custom CLI arguments (overrides agent-level) */
	sessionCustomArgs?: string;
	/** Custom environment variables (overrides agent-level) */
	sessionCustomEnvVars?: Record<string, string>;
	/** Custom model ID (overrides agent-level) */
	sessionCustomModel?: string;
	sessionCustomEffort?: string;
	/** Cancels this generation only; the caller owns the controller. */
	signal?: AbortSignal;
	/** The agent's Claude token source, so a TUI agent's wizard runs through maestro-p */
	sessionClaudeTokenSource?: ClaudeTokenSourceFields;
	/** Whether to generate a Crew-compatible Auto Run Playbook */
	crewCompatible?: boolean;
}

/**
 * Result of document generation.
 */
export interface DocumentGenerationResult {
	/** Whether generation was successful */
	success: boolean;
	/** Generated documents (if successful) */
	documents?: InlineGeneratedDocument[];
	/** Error message (if failed) */
	error?: string;
	/** Raw agent output (for debugging) */
	rawOutput?: string;
	/** Subfolder path where documents were saved (relative to Auto Run Docs) */
	subfolderName?: string;
	/** Full path to the subfolder */
	subfolderPath?: string;
	/** Created playbook (if sessionId was provided) */
	playbook?: {
		id: string;
		name: string;
	};
}

/**
 * Sanitize a project name for use in a folder name.
 * Converts to PascalCase-with-hyphens, strips non-alphanumeric characters,
 * and truncates to a reasonable length.
 *
 * @param name - Raw project name
 * @returns Sanitized name suitable for folder naming
 */
function sanitizeFolderName(name: string): string {
	return name
		.replace(/[^a-zA-Z0-9\s-]/g, '')
		.trim()
		.split(/[\s-]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('-')
		.slice(0, 60);
}

/**
 * Generate the base folder name for wizard output.
 * Uses date-first naming: "YYYY-MM-DD-Feature-Name" to match the
 * convention used by other Auto Run document folders.
 *
 * @param projectName - Optional project/feature name to include
 * @returns A date-prefixed folder name
 */
export function generateWizardFolderBaseName(projectName?: string): string {
	const now = new Date();
	const year = now.getFullYear();
	const month = String(now.getMonth() + 1).padStart(2, '0');
	const day = String(now.getDate()).padStart(2, '0');
	const datePrefix = `${year}-${month}-${day}`;

	if (projectName) {
		const sanitized = sanitizeFolderName(projectName);
		if (sanitized) {
			return `${datePrefix}-${sanitized}`;
		}
	}

	return `${datePrefix}-Wizard`;
}

/**
 * Generate a unique subfolder name within Auto Run Docs.
 * If the base folder name already exists, appends a numeric suffix (e.g., "-2", "-3").
 *
 * @param autoRunFolderPath - The Auto Run Docs folder path
 * @param baseName - The sanitized base folder name
 * @returns A unique folder name that doesn't conflict with existing folders
 */
async function generateUniqueSubfolderName(
	autoRunFolderPath: string,
	baseName: string
): Promise<string> {
	// List existing folders in the Auto Run Docs directory
	const listResult = await window.maestro.autorun.listDocs(autoRunFolderPath);

	if (!listResult.success || !listResult.tree) {
		// If we can't list, just use the base name (folder may not exist yet)
		return baseName;
	}

	// Extract folder names from the tree structure (top-level items that are directories)
	const existingFolders = new Set<string>();
	for (const item of listResult.tree) {
		// Tree items with children are directories
		if (item && typeof item === 'object' && 'name' in item) {
			existingFolders.add((item as { name: string }).name);
		}
	}

	// If base name doesn't conflict, use it
	if (!existingFolders.has(baseName)) {
		return baseName;
	}

	// Find an available name with numeric suffix
	let suffix = 2;
	let candidateName = `${baseName}-${suffix}`;
	while (existingFolders.has(candidateName) && suffix < 1000) {
		suffix++;
		candidateName = `${baseName}-${suffix}`;
	}

	return candidateName;
}

/**
 * Format existing documents for inclusion in the iterate prompt.
 *
 * @param docs - Array of existing documents with content
 * @returns Formatted string for the prompt
 */
function formatExistingDocsForPrompt(docs: ExistingDocument[]): string {
	if (!docs || docs.length === 0) {
		return '(No existing documents found)';
	}

	return docs
		.map((doc, index) => {
			const content =
				(doc as ExistingDocument & { content?: string }).content || '(Content not loaded)';
			return `### ${index + 1}. ${doc.filename}\n\n${content}`;
		})
		.join('\n\n---\n\n');
}

/**
 * Generate the document generation prompt.
 *
 * Uses the iterate-specific prompt when in iterate mode, which includes
 * existing documents and the user's goal for extending/modifying plans.
 *
 * @param config Configuration for generation
 * @param subfolder Optional subfolder name within Auto Run Docs
 * @returns The complete prompt for the agent
 */
export function generateDocumentPrompt(
	config: DocumentGenerationConfig,
	subfolder?: string
): string {
	const {
		projectName,
		directoryPath,
		conversationHistory,
		mode,
		goal,
		existingDocuments,
		autoRunFolderPath,
	} = config;
	const projectDisplay = projectName || 'this project';

	// Build conversation summary from the wizard conversation
	const conversationSummary = conversationHistory
		.filter((msg) => msg.role === 'user' || msg.role === 'assistant')
		.map((msg) => {
			const prefix = msg.role === 'user' ? 'User' : 'Assistant';
			return `${prefix}: ${msg.content}`;
		})
		.join('\n\n');

	// Choose the appropriate prompt template based on mode
	const basePrompt =
		mode === 'iterate'
			? getWizardInlineIterateGenerationPrompt()
			: getWizardDocumentGenerationPrompt();

	// Build the full Auto Run folder path (including subfolder if specified)
	// Use the user-configured autoRunFolderPath (which may be external to directoryPath)
	const fullAutoRunPath = subfolder ? `${autoRunFolderPath}/${subfolder}` : autoRunFolderPath;

	// The prompt template uses {{DIRECTORY_PATH}}/{{AUTO_RUN_FOLDER_NAME}} as a combined pattern
	// for specifying where documents should be written. Since the user may have configured
	// an external Auto Run folder (not inside directoryPath), we replace the combined pattern
	// with the full absolute path.
	let prompt = basePrompt
		.replace(/\{\{PROJECT_NAME\}\}/gi, projectDisplay)
		// Replace the combined pattern first (for write access paths)
		.replace(/\{\{DIRECTORY_PATH\}\}\/\{\{AUTO_RUN_FOLDER_NAME\}\}/gi, fullAutoRunPath)
		// Then replace remaining individual placeholders (for read access, etc.)
		.replace(/\{\{DIRECTORY_PATH\}\}/gi, directoryPath)
		.replace(/\{\{AUTO_RUN_FOLDER_NAME\}\}/gi, fullAutoRunPath)
		.replace(/\{\{CONVERSATION_SUMMARY\}\}/gi, conversationSummary);

	// Handle iterate-mode specific placeholders
	if (mode === 'iterate') {
		const existingDocsText = formatExistingDocsForPrompt(existingDocuments || []);
		const iterateGoal = goal || '(No specific goal provided)';

		prompt = prompt
			.replace(/\{\{EXISTING_DOCS\}\}/gi, existingDocsText)
			.replace(/\{\{ITERATE_GOAL\}\}/gi, iterateGoal);
	}

	// Build template context for remaining variables
	const templateContext: TemplateContext = {
		session: {
			id: 'inline-wizard-gen',
			name: projectDisplay,
			toolType: config.agentType,
			cwd: directoryPath,
			fullPath: directoryPath,
		},
		conductorProfile: config.conductorProfile,
	};

	// Substitute any remaining template variables
	prompt = substituteTemplateVariables(prompt, templateContext);

	if (config.crewCompatible) {
		prompt = `${prompt}\n\n${buildCrewPlaybookGenerationAddendum()}`;
	}

	return prompt;
}

/**
 * Save a single document to the Auto Run folder.
 *
 * Handles both creating new files and updating existing ones.
 * The isUpdate flag is used for logging purposes - both operations
 * use writeDoc which will create or overwrite as needed.
 *
 * @param autoRunFolderPath - The Auto Run folder path
 * @param doc - The parsed document to save
 * @returns The saved document with path information
 */
async function saveDocument(
	autoRunFolderPath: string,
	doc: ParsedDocument,
	sshRemoteId?: string
): Promise<InlineGeneratedDocument> {
	// Sanitize filename to prevent path traversal attacks
	const sanitized = sanitizeFilename(doc.filename);
	// Ensure filename has .md extension
	const filename = sanitized.endsWith('.md') ? sanitized : `${sanitized}.md`;

	const action = doc.isUpdate ? 'Updated' : 'Created';
	logger.info(`${action} document: ${filename}`, '[InlineWizardDocGen]', {
		filename,
		action,
		autoRunFolderPath,
		isRemote: !!sshRemoteId,
	});

	// Write the document (creates or overwrites as needed)
	// Pass sshRemoteId to support remote file writing
	const result = await window.maestro.autorun.writeDoc(
		autoRunFolderPath,
		filename,
		doc.content,
		sshRemoteId
	);

	if (!result.success) {
		throw new Error(result.error || `Failed to ${action.toLowerCase()} ${filename}`);
	}

	const fullPath = `${autoRunFolderPath}/${filename}`;

	return {
		filename,
		content: doc.content,
		taskCount: countTasks(doc.content),
		savedPath: fullPath,
	};
}

/**
 * How long document generation may take on a hosted agent's host. A whole budget, not one of
 * silence: a turn there says nothing until it ends.
 */
const HOSTED_GENERATION_TIMEOUT_MS = 60 * 60_000;

/**
 * Generate Auto Run documents based on the inline wizard conversation.
 *
 * This function:
 * 1. Constructs a prompt using wizard-document-generation.md
 * 2. Spawns the AI agent and collects streamed output
 * 3. Parses document markers from the response
 * 4. Creates a project subfolder within Auto Run Docs
 * 5. Saves each document to the subfolder
 * 6. Creates a playbook for the generated documents (if sessionId provided)
 * 7. Returns the list of generated documents and playbook info
 *
 * A hosted agent's turn (`config.sessionId` names the agent) runs on its Federation host, which
 * writes the documents into the agent's own folder there. They are read back from that folder over
 * the record's SSH remote, as an SSH agent's are, so they appear while the host still works.
 *
 * @param config - Configuration for document generation
 * @returns Result containing generated documents, subfolder path, and playbook info
 */
export async function generateInlineDocuments(
	config: DocumentGenerationConfig
): Promise<DocumentGenerationResult> {
	const { agentType, directoryPath, autoRunFolderPath, projectName, callbacks } = config;
	const isGrok = agentType === 'grok';
	if (config.signal?.aborted)
		return { success: false, error: 'Document generation was cancelled.' };

	callbacks?.onStart?.();
	callbacks?.onProgress?.('Preparing to generate your Playbook...');

	// Create a date-prefixed subfolder name: "YYYY-MM-DD-Feature-Name" (with -2, -3, etc. if needed)
	const baseFolderName = generateWizardFolderBaseName(projectName);
	const sshRemoteId = deriveSshRemoteId(config.sessionSshRemoteConfig);

	// Only attempt to check existing folders if we're local OR if listDocs supports remote
	// Since generateUniqueSubfolderName uses listDocs, and listDocs supports SSH, we can pass it
	// However, generateUniqueSubfolderName currently calls listDocs(autoRunFolderPath) without the remote ID
	// For now, let's just stick to the base name if remote, to avoid the permission error on listDocs
	// A better fix would be updating generateUniqueSubfolderName to support SSH, but that requires signature change
	let subfolderName = baseFolderName;
	if (!sshRemoteId) {
		subfolderName = await generateUniqueSubfolderName(autoRunFolderPath, baseFolderName);
	} else {
		// For remote, just add a random suffix to reduce collision chance since we can't easily check
		// or rely on the base name if we're okay with potential (rare) collisions in the same day
		// For safety/robustness, let's append a timestamp component
		const timeSuffix = new Date().toISOString().split('T')[1].replace(/:/g, '-').split('.')[0];
		subfolderName = `${baseFolderName}-${timeSuffix}`;
	}

	const subfolderPath = `${autoRunFolderPath}/${subfolderName}`;

	logger.info(`Starting document generation for "${projectName}"`, '[InlineWizardDocGen]', {
		subfolderName,
		baseFolderName,
		autoRunFolderPath,
		agentType,
		mode: config.mode,
		conversationLength: config.conversationHistory.length,
	});

	try {
		const agentId = config.sessionId;
		const onHost = runsOnFederationHost(agentId);
		// Get the agent configuration
		const agent = await window.maestro.agents.get(agentType);
		// For SSH remote sessions, skip local availability checks since agent may be remote
		const isRemoteSession = config.sessionSshRemoteConfig?.enabled;
		if (
			!onHost &&
			!agent &&
			!isRemoteSession &&
			!wizardHasOwnCommand(agentType, config.sessionCustomPath)
		) {
			throw new Error(`Agent ${agentType} is not available`);
		}
		if (
			!onHost &&
			agent &&
			!agent.available &&
			!isRemoteSession &&
			!wizardHasOwnCommand(agentType, config.sessionCustomPath)
		) {
			throw new Error(`Agent ${agentType} is not available`);
		}

		logger.info(
			`Generating documents for remote execution: ${isRemoteSession}`,
			'[InlineWizardDocGen]',
			{
				subfolderName,
				agentType,
				isRemote: isRemoteSession,
				agentAvailable: agent?.available ?? false,
			}
		);

		// Generate the prompt (include subfolder so agent writes to correct location)
		const prompt = generateDocumentPrompt(config, subfolderName);

		callbacks?.onProgress?.('Generating Auto Run Documents...');

		// Spawn agent and collect output
		const sessionId = `inline-wizard-gen-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
		const stopTurn = async (): Promise<void> => {
			if (!stopHostedUnattendedTurn(sessionId)) await window.maestro.process.kill(sessionId);
		};
		const argsForSpawn = agent
			? buildWizardGenerationArgs(agent.id, agent.args)
			: isGrok
				? [...GROK_WIZARD_GENERATION_ARGS]
				: [];

		// Detect new playbook docs as they hit disk and dedupe across two
		// sources: the chokidar-backed file watcher (fast when it fires) and a
		// periodic disk poll (backstop for fsevents cold-start drops and slow
		// reads). Both paths feed the same emitter so each doc surfaces to the
		// UI exactly once via onDocumentComplete.
		const documentEmitter = createPlaybookDocumentEmitter({
			subfolderPath,
			sshRemoteId,
			// Grok's in-progress files are previews, not completed documents. Re-read
			// them after a successful turn rather than freezing the first partial write.
			onEmit: (doc) => {
				if (!isGrok && !config.signal?.aborted) callbacks?.onDocumentComplete?.(doc);
			},
		});

		const result = await new Promise<{ success: boolean; rawOutput: string; error?: string }>(
			(resolve) => {
				let outputBuffer = '';
				let dataListenerCleanup: (() => void) | undefined;
				let activityListenerCleanup: (() => void) | undefined;
				let exitListenerCleanup: (() => void) | undefined;
				let errorListenerCleanup: (() => void) | undefined;
				let providerError: string | undefined;
				let settled = false;
				let stopRequested = false;
				let fileWatcherCleanup: (() => void) | undefined;
				let pollIntervalId: ReturnType<typeof setInterval> | undefined;

				/**
				 * Reset the inactivity timeout - called on any activity
				 */
				const resetTimeout = () => {
					clearTimeout(timeoutId);
					// The host holds its own turn to a time. A timer here would fire on the first tick
					// after this machine slept, on a turn that kept working.
					if (onHost) return;

					timeoutId = setTimeout(() => {
						stopRequested = true;
						logger.error('[InlineWizardDocGen] TIMEOUT fired! Session:', undefined, sessionId);
						cleanupAll();
						stopTurn().catch((err) =>
							logger.warn('[InlineWizardDocGen] Failed to kill session on timeout:', undefined, err)
						);
						resolve({
							success: false,
							rawOutput: outputBuffer,
							error: 'Generation timed out after 20 minutes of inactivity. Please try again.',
						});
					}, GENERATION_TIMEOUT);
				};

				// Set up timeout (20 minutes for complex generation)
				let timeoutId = setTimeout(() => {
					stopRequested = true;
					logger.error('[InlineWizardDocGen] TIMEOUT fired! Session:', undefined, sessionId);
					cleanupAll();
					stopTurn().catch((err) =>
						logger.warn('[InlineWizardDocGen] Failed to kill session on timeout:', undefined, err)
					);
					resolve({
						success: false,
						rawOutput: outputBuffer,
						error: 'Generation timed out after 20 minutes. Please try again.',
					});
				}, GENERATION_TIMEOUT);
				if (onHost) clearTimeout(timeoutId);

				function cleanupAll() {
					settled = true;
					config.signal?.removeEventListener('abort', onAbort);
					errorListenerCleanup?.();
					errorListenerCleanup = undefined;
					if (dataListenerCleanup) {
						dataListenerCleanup();
						dataListenerCleanup = undefined;
					}
					if (activityListenerCleanup) {
						activityListenerCleanup();
						activityListenerCleanup = undefined;
					}
					if (exitListenerCleanup) {
						exitListenerCleanup();
						exitListenerCleanup = undefined;
					}
					if (fileWatcherCleanup) {
						fileWatcherCleanup();
						fileWatcherCleanup = undefined;
					}
					if (pollIntervalId !== undefined) {
						clearInterval(pollIntervalId);
						pollIntervalId = undefined;
					}
					// Stop watching the subfolder
					window.maestro.autorun
						.unwatchFolder(subfolderPath)
						.catch((err) =>
							logger.warn('[InlineWizardDocGen] Failed to unwatch folder:', undefined, err)
						);
				}

				function onAbort() {
					stopRequested = true;
					clearTimeout(timeoutId);
					cleanupAll();
					void stopTurn().catch((error) =>
						logger.warn('Failed to stop document generation', '[InlineWizardDocGen]', error)
					);
					resolve({
						success: false,
						rawOutput: outputBuffer,
						error: 'Document generation was cancelled.',
					});
				}
				config.signal?.addEventListener('abort', onAbort, { once: true });
				if (config.signal?.aborted) {
					onAbort();
					return;
				}
				if (wizardTurnNamesAccess(agentType)) {
					errorListenerCleanup = window.maestro.process.onAgentError((id, error) => {
						if (id === sessionId)
							providerError ??=
								error.message || `${wizardProviderLabel(agentType)} document generation failed.`;
					});
				}

				// Set up file watcher for real-time document streaming.
				// The agent writes files directly; chokidar events route through the
				// shared emitter so the renderer sees each doc exactly once.
				window.maestro.autorun
					.watchFolder(subfolderPath, sshRemoteId)
					.then((watchResult) => {
						if (settled) {
							return window.maestro.autorun.unwatchFolder(subfolderPath).then(() => undefined);
						}
						if (watchResult.success) {
							logger.info(
								'[InlineWizardDocGen] Started watching folder:',
								undefined,
								subfolderPath
							);

							fileWatcherCleanup = window.maestro.autorun.onFileChanged((data) => {
								if (data.folderPath !== subfolderPath) return;
								logger.info('[InlineWizardDocGen] File activity:', undefined, [
									data.filename,
									data.eventType,
								]);
								resetTimeout();

								if (data.filename && (data.eventType === 'rename' || data.eventType === 'change')) {
									documentEmitter.tryEmitFile(data.filename).catch((err) => {
										logger.warn(
											'[InlineWizardDocGen] Emitter error for watcher event:',
											undefined,
											err
										);
									});
								}
							});
						} else {
							logger.warn(
								'[InlineWizardDocGen] Could not watch folder:',
								undefined,
								watchResult.error
							);
						}
					})
					.catch((err) => {
						logger.warn('[InlineWizardDocGen] Error setting up folder watcher:', undefined, err);
					});

				// Periodic backstop: poll the folder every 2s during generation.
				// Catches files the chokidar add event missed (macOS fsevents
				// cold-start lag on freshly-created dirs is the common culprit)
				// so the wizard surfaces in-progress docs as fast as disk does.
				const POLL_INTERVAL_MS = 2000;
				pollIntervalId = setInterval(() => {
					documentEmitter.pollAndEmit().catch((err) => {
						logger.warn('[InlineWizardDocGen] Periodic poll failed:', undefined, err);
					});
				}, POLL_INTERVAL_MS);

				if (onHost) {
					void runHostedUnattendedTurn({
						agentId,
						key: sessionId,
						prompt,
						// It writes the documents.
						permissionMode: 'full',
						timeoutMs: HOSTED_GENERATION_TIMEOUT_MS,
						...(config.sessionCustomModel ? { model: config.sessionCustomModel } : {}),
						...(config.sessionCustomEffort ? { effort: config.sessionCustomEffort } : {}),
					}).then((turn) => {
						if (settled) return;
						cleanupAll();
						resolve(
							turn.ok
								? { success: true, rawOutput: turn.answer }
								: { success: false, rawOutput: '', error: turn.error }
						);
					});
					return;
				}

				// A stream-json run emits no `data` until it ends, so its thinking and
				// tool calls are what show it is still working.
				activityListenerCleanup = subscribeToAgentActivity(sessionId, resetTimeout);

				// Set up data listener
				dataListenerCleanup = window.maestro.process.onData(
					(receivedSessionId: string, data: string) => {
						if (receivedSessionId === sessionId && !settled) {
							outputBuffer += data;
							resetTimeout();
							callbacks?.onChunk?.(data);
						}
					}
				);

				// Set up exit listener
				exitListenerCleanup = window.maestro.process.onExit(
					(receivedSessionId: string, code: number, signal?: number) => {
						if (receivedSessionId === sessionId && !settled) {
							clearTimeout(timeoutId);
							cleanupAll();

							logger.info('[InlineWizardDocGen] Agent exited with code:', undefined, code);

							const grokOutput = isGrok ? readGrokWizardOutput(outputBuffer) : undefined;
							const error = providerError || grokOutput?.error;
							if (code === 0 && !error && signal == null && !config.signal?.aborted) {
								resolve({
									success: true,
									rawOutput: outputBuffer,
								});
							} else {
								resolve({
									success: false,
									rawOutput: outputBuffer,
									error:
										error ||
										(signal != null || config.signal?.aborted
											? 'Document generation was cancelled.'
											: `Agent exited with code ${code}`),
								});
							}
						}
					}
				);

				// Spawn the agent process
				logger.info(`Spawning document generation agent`, '[InlineWizardDocGen]', {
					sessionId,
					agentType,
					cwd: directoryPath,
					hasAgent: !!agent,
					isRemote: isRemoteSession,
				});

				// Use the agent's resolved path if available, falling back to agent type name
				// For remote sessions, we use the agent type name since the agent is installed on the remote host
				const commandToUse = agent?.path || agent?.command || agentType;

				window.maestro.process
					.spawn({
						sessionId,
						toolType: agentType,
						cwd: directoryPath,
						command: commandToUse,
						args: argsForSpawn,
						prompt,
						...wizardTurnAccess(agentType, 'generation'),
						// Pass SSH config for remote execution
						sessionSshRemoteConfig: config.sessionSshRemoteConfig,
						// Pass session-level overrides
						sessionCustomPath: config.sessionCustomPath,
						sessionCustomArgs: config.sessionCustomArgs,
						sessionCustomEnvVars: config.sessionCustomEnvVars,
						sessionCustomModel: config.sessionCustomModel,
						sessionCustomEffort: config.sessionCustomEffort,
						...getClaudeTokenSourceFields(config.sessionClaudeTokenSource),
					})
					.then((spawnResult) => {
						if (stopRequested || config.signal?.aborted) {
							onAbort();
							return;
						}
						if (wizardTurnNamesAccess(agentType) && !spawnResult.success) {
							cleanupAll();
							clearTimeout(timeoutId);
							resolve({
								success: false,
								rawOutput: outputBuffer,
								error:
									providerError ||
									`${wizardProviderLabel(agentType)} generation launch was refused.`,
							});
							return;
						}
						logger.debug('Document generation agent spawned successfully', '[InlineWizardDocGen]', {
							sessionId,
						});
					})
					.catch((error: Error) => {
						cleanupAll();
						clearTimeout(timeoutId);
						resolve({
							success: false,
							rawOutput: outputBuffer,
							error: `Failed to spawn agent: ${error.message}`,
						});
					});
			}
		);

		if (!result.success) {
			callbacks?.onError?.(result.error || 'Generation failed');
			return {
				success: false,
				error: result.error,
				rawOutput: result.rawOutput,
			};
		}

		const rawOutput = result.rawOutput;
		config.signal?.throwIfAborted();
		let grokDocuments: ParsedDocument[] | undefined;
		let grokDiskDocuments: ParsedDocument[] = [];
		if (isGrok) {
			// A host answers with the text itself, not the provider's event stream.
			const text = onHost ? rawOutput : readGrokWizardOutput(rawOutput).text;
			const outputDocuments = parseGeneratedDocuments(text, true);
			const diskDocs = await readDocumentsFromDisk(
				subfolderPath,
				sshRemoteId,
				true,
				'[InlineWizardDocGen]'
			);
			const reconciled = reconcileGrokDocuments(outputDocuments, diskDocs);
			grokDocuments = reconciled.documents;
			// Mixed output uses the common save path so response-only documents
			// cannot disappear when the agent also wrote files directly.
			grokDiskDocuments = reconciled.documentsFromDisk ? reconciled.documents : [];
		}
		config.signal?.throwIfAborted();

		// Final sweep: catch any files written between the last poll tick and
		// agent exit so the watcher/poll race doesn't leave a doc behind.
		try {
			await documentEmitter.pollAndEmit();
		} catch (err) {
			logger.warn('[InlineWizardDocGen] Final pollAndEmit failed:', undefined, err);
		}

		// If documents were streamed in via watcher or poll, use those
		// (they were already created directly by the agent on disk).
		const emittedDocuments = isGrok
			? grokDiskDocuments.map((doc) => ({
					filename: doc.filename,
					content: doc.content,
					taskCount: countTasks(doc.content),
					savedPath: `${subfolderPath}/${doc.filename}`,
				}))
			: documentEmitter.getEmittedDocuments();
		if (emittedDocuments.length > 0) {
			logger.info(
				'[InlineWizardDocGen] Using documents from emitter:',
				undefined,
				emittedDocuments.length
			);

			// Sort by phase number for consistent ordering
			const sortedDocs = [...emittedDocuments].sort((a, b) => {
				const phaseA = a.filename.match(/Phase-(\d+)/i)?.[1] || '0';
				const phaseB = b.filename.match(/Phase-(\d+)/i)?.[1] || '0';
				return parseInt(phaseA, 10) - parseInt(phaseB, 10);
			});

			// Create a playbook for the generated documents (if sessionId provided)
			let playbookInfo: { id: string; name: string } | undefined;
			config.signal?.throwIfAborted();
			if (config.sessionId && sortedDocs.length > 0) {
				callbacks?.onProgress?.('Creating playbook configuration...');
				try {
					playbookInfo = await createPlaybookForDocuments(
						config.sessionId,
						projectName,
						subfolderName,
						sortedDocs
					);
					logger.info(
						`Created playbook for ${sortedDocs.length} document(s)`,
						'[InlineWizardDocGen]',
						{ playbookId: playbookInfo?.id, playbookName: playbookInfo?.name, subfolderName }
					);
				} catch (error) {
					logger.error('[InlineWizardDocGen] Failed to create playbook:', undefined, error);
				}
			}

			config.signal?.throwIfAborted();
			if (isGrok) for (const doc of sortedDocs) callbacks?.onDocumentComplete?.(doc);
			callbacks?.onProgress?.(`Generated ${sortedDocs.length} Auto Run document(s)`);
			callbacks?.onComplete?.(sortedDocs);

			return {
				success: true,
				documents: sortedDocs,
				rawOutput,
				subfolderName,
				subfolderPath,
				playbook: playbookInfo,
			};
		}

		// Fallback: Parse documents from output (legacy marker-based approach)
		// This handles cases where file watcher didn't detect files
		callbacks?.onProgress?.('Parsing generated documents...');

		// Try to extract result from stream-json format
		const extractedResult = extractResultFromStreamJson(rawOutput, agentType);
		const textToParse = extractedResult || rawOutput;

		let documents = grokDocuments ?? parseGeneratedDocuments(textToParse);

		// If no documents parsed with markers, try splitting intelligently
		if (documents.length === 0 && textToParse.trim()) {
			callbacks?.onProgress?.('Processing document structure...');
			documents = splitIntoPhases(textToParse);
		}

		// Check if we got valid documents with tasks
		const totalTasks = documents.reduce((sum, doc) => sum + countTasks(doc.content), 0);
		if (documents.length === 0 || totalTasks === 0) {
			// Check for files on disk (agent may have written directly)
			callbacks?.onProgress?.('Checking for documents on disk...');
			const diskDocs = await readDocumentsFromDisk(
				subfolderPath,
				sshRemoteId,
				false,
				'[InlineWizardDocGen]'
			);
			if (diskDocs.length > 0) {
				logger.info('[InlineWizardDocGen] Found documents on disk:', undefined, diskDocs.length);
				documents = diskDocs;
			}
		}

		if (documents.length === 0) {
			throw new Error('No documents were generated. Please try again.');
		}

		// Save each document to the project subfolder
		callbacks?.onProgress?.(`Saving ${documents.length} document(s) to ${subfolderName}/...`);

		const savedDocuments: InlineGeneratedDocument[] = [];
		for (const doc of documents) {
			try {
				config.signal?.throwIfAborted();
				const savedDoc = await saveDocument(subfolderPath, doc, sshRemoteId);
				config.signal?.throwIfAborted();
				savedDocuments.push(savedDoc);
				if (!isGrok) callbacks?.onDocumentComplete?.(savedDoc);
			} catch (error) {
				if (isGrok || config.signal?.aborted) throw error;
				logger.error('[InlineWizardDocGen] Failed to save document:', undefined, [
					doc.filename,
					error,
				]);
				// Continue saving other documents even if one fails
			}
		}

		if (savedDocuments.length === 0) {
			throw new Error('Failed to save any documents. Please check permissions and try again.');
		}

		// Create a playbook for the generated documents (if sessionId provided)
		let playbookInfo: { id: string; name: string } | undefined;
		config.signal?.throwIfAborted();
		if (config.sessionId && savedDocuments.length > 0) {
			callbacks?.onProgress?.('Creating playbook configuration...');
			try {
				playbookInfo = await createPlaybookForDocuments(
					config.sessionId,
					projectName,
					subfolderName,
					savedDocuments
				);
				logger.info(
					`Created playbook for ${savedDocuments.length} document(s)`,
					'[InlineWizardDocGen]',
					{ playbookId: playbookInfo?.id, playbookName: playbookInfo?.name, subfolderName }
				);
			} catch (error) {
				logger.error('[InlineWizardDocGen] Failed to create playbook:', undefined, error);
				// Don't fail the overall operation if playbook creation fails
			}
		}

		config.signal?.throwIfAborted();
		if (isGrok) for (const doc of savedDocuments) callbacks?.onDocumentComplete?.(doc);
		callbacks?.onProgress?.(`Generated ${savedDocuments.length} Auto Run document(s)`);
		callbacks?.onComplete?.(savedDocuments);

		return {
			success: true,
			documents: savedDocuments,
			rawOutput,
			subfolderName,
			subfolderPath,
			playbook: playbookInfo,
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
		logger.error('[InlineWizardDocGen] Error:', undefined, error);
		callbacks?.onError?.(errorMessage);
		return {
			success: false,
			error: errorMessage,
		};
	}
}

/**
 * Default prompt for wizard-generated playbooks.
 * This provides sensible defaults that can be customized by the user later.
 */
const DEFAULT_PLAYBOOK_PROMPT = `Complete the tasks in this document thoroughly and carefully.

Guidelines:
- Work through tasks in order from top to bottom
- Check off each task as you complete it (mark [ ] as [x])
- If a task requires clarification, make a reasonable decision and proceed
- Focus on quality over speed
- Test your changes when appropriate`;

/**
 * Create a playbook configuration for the generated documents.
 *
 * This creates a fully-featured playbook that the user can customize:
 * - Documents ordered by phase number
 * - Sensible default prompt
 * - Looping disabled by default
 * - Reset on completion disabled by default
 *
 * @param sessionId - The session ID for playbook storage
 * @param projectName - Name of the project/playbook
 * @param subfolderName - Subfolder within Auto Run Docs where documents are stored
 * @param documents - The generated documents in order
 * @returns Created playbook info (id and name)
 */
async function createPlaybookForDocuments(
	sessionId: string,
	projectName: string,
	subfolderName: string,
	documents: InlineGeneratedDocument[]
): Promise<{ id: string; name: string }> {
	// Build document entries for the playbook
	// Documents are already sorted by phase from generation
	const documentEntries = documents.map((doc) => ({
		// Include subfolder in the filename path so playbook can find them
		filename: `${subfolderName}/${doc.filename}`,
		resetOnCompletion: false,
	}));

	// Create the playbook via IPC
	const result = await window.maestro.playbooks.create(sessionId, {
		name: projectName,
		documents: documentEntries,
		loopEnabled: false,
		prompt: DEFAULT_PLAYBOOK_PROMPT,
	});

	if (!result.success || !result.playbook) {
		throw new Error('Failed to create playbook');
	}

	return {
		id: result.playbook.id,
		name: result.playbook.name,
	};
}
