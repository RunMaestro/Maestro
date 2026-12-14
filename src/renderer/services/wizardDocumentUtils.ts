/**
 * wizardDocumentUtils.ts
 *
 * Shared pure utilities and disk/streaming helpers used by both the onboarding
 * wizard (`phaseGenerator.ts`) and inline wizard (`inlineWizardDocumentGeneration.ts`).
 */

import type { ToolType } from '../types';
import type { InlineGeneratedDocument } from '../hooks/batch/inlineWizard/types';
import { GROK_WIZARD_GENERATION_ARGS } from '../utils/grokWizard';
import { logger } from '../utils/logger';

/**
 * Generation timeout in milliseconds (20 minutes - large codebases need time for exploration).
 */
export const GENERATION_TIMEOUT = 1200000;

/**
 * Parsed document from agent output or disk.
 */
export interface ParsedDocument {
	filename: string;
	content: string;
	phase: number;
	/** Whether this document updates an existing file (vs creating new) */
	isUpdate?: boolean;
}

/**
 * Sanitize a filename to prevent path traversal attacks.
 * Removes path separators, directory traversal sequences, and other dangerous characters.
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
 * Count tasks (checkbox items) in document content.
 */
export function countTasks(content: string): number {
	const taskPattern = /^-\s*\[\s*[xX ]?\s*\]/gm;
	const matches = content.match(taskPattern);
	return matches ? matches.length : 0;
}

/**
 * Parse the agent's output to extract individual documents.
 *
 * Looks for document blocks with markers:
 * ---BEGIN DOCUMENT---
 * FILENAME: Phase-01-Setup.md
 * UPDATE: true  (optional - indicates this updates an existing file)
 * CONTENT:
 * [markdown content]
 * ---END DOCUMENT---
 */
export function parseGeneratedDocuments(output: string, requireComplete = false): ParsedDocument[] {
	const documents: ParsedDocument[] = [];

	const split = output.split(/---BEGIN DOCUMENT---/);
	const blocks = requireComplete ? split.slice(1) : split;

	for (const block of blocks) {
		if (requireComplete && !block.includes('---END DOCUMENT---')) {
			throw new Error('Grok returned an incomplete document block. Please regenerate the plan.');
		}
		if (!block.trim()) continue;

		// Extract filename
		const filenameMatch = block.match(/FILENAME:\s*(.+?)(?:\n|$)/);
		if (!filenameMatch) {
			if (requireComplete) throw new Error('Grok returned a document without a filename.');
			continue;
		}

		const filename = filenameMatch[1].trim();

		// Check for UPDATE marker (optional)
		const updateMatch = block.match(/UPDATE:\s*(true|false)/i);
		const isUpdate = updateMatch ? updateMatch[1].toLowerCase() === 'true' : false;

		// Extract content - everything after "CONTENT:" line
		const contentMatch = block.match(
			requireComplete
				? /CONTENT:\s*\n([\s\S]*?)(?=---END DOCUMENT---)/
				: /CONTENT:\s*\n([\s\S]*?)(?=---END DOCUMENT---|$)/
		);
		if (!contentMatch) {
			if (requireComplete) throw new Error('Grok returned a document without content.');
			continue;
		}

		let content = contentMatch[1].trim();

		// Remove any trailing ---END DOCUMENT--- marker from content
		content = content.replace(/---END DOCUMENT---\s*$/, '').trim();
		if (requireComplete && (!filename || !content)) {
			throw new Error('Grok returned an empty document.');
		}

		// Extract phase number from filename (Phase-01-..., Phase-02-..., etc.)
		const phaseMatch = filename.match(/Phase-(\d+)/i);
		const phase = phaseMatch ? parseInt(phaseMatch[1], 10) : 0;

		if (filename && content) {
			documents.push({
				filename,
				content,
				phase,
				isUpdate,
			});
		}
	}

	// Sort by phase number
	documents.sort((a, b) => a.phase - b.phase);

	return documents;
}

/**
 * Intelligent splitting of a single large document into phases.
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
			isUpdate: false,
		});

		phaseNumber++;
	}

	// If no phase sections found, treat the whole content as Phase 1
	if (documents.length === 0 && content.trim()) {
		documents.push({
			filename: 'Phase-01-Initial-Setup.md',
			content: content.trim(),
			phase: 1,
			isUpdate: false,
		});
	}

	return documents;
}

/**
 * Extract the result text from an agent's stream-json output.
 */
export function extractResultFromStreamJson(output: string, agentType?: ToolType): string | null {
	try {
		const lines = output.split('\n');

		// For OpenCode / Kilo: concatenate all text parts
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

		// For Claude Code (and default): look for result message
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
 * Read documents from an Auto Run folder on disk.
 *
 * Fallback for when the agent writes files directly instead of outputting
 * them with markers.
 */
export async function readDocumentsFromDisk(
	autoRunFolderPath: string,
	sshRemoteId?: string,
	requireComplete = false,
	logPrefix = '[WizardDocGen]'
): Promise<ParsedDocument[]> {
	const documents: ParsedDocument[] = [];

	try {
		const listResult = await window.maestro.autorun.listDocs(autoRunFolderPath, sshRemoteId);
		if (requireComplete && (!listResult.success || !Array.isArray(listResult.files))) {
			throw new Error('The generated Grok documents could not be listed completely.');
		}
		if (!listResult.success || !listResult.files) {
			return [];
		}

		// Note: listDocs returns filenames WITHOUT the .md extension
		for (const fileBaseName of listResult.files) {
			const filename = fileBaseName.endsWith('.md') ? fileBaseName : `${fileBaseName}.md`;

			const readResult = await window.maestro.autorun.readDoc(
				autoRunFolderPath,
				fileBaseName,
				sshRemoteId
			);
			if (readResult.success && readResult.content) {
				const phaseMatch = filename.match(/Phase-(\d+)/i);
				const phase = phaseMatch ? parseInt(phaseMatch[1], 10) : 0;

				documents.push({
					filename,
					content: readResult.content,
					phase,
					isUpdate: false,
				});
			} else if (requireComplete) {
				throw new Error('A generated Grok document could not be read completely.');
			}
		}

		documents.sort((a, b) => a.phase - b.phase);

		return documents;
	} catch (error) {
		if (requireComplete) throw error;
		logger.error(`${logPrefix} Error reading documents from disk:`, undefined, error);
		return [];
	}
}

/**
 * Reconcile Grok response documents and on-disk documents, validating that
 * there are no duplicates, conflicts, unsafe filenames, or task-free documents.
 */
export function reconcileGrokDocuments(
	outputDocuments: ParsedDocument[],
	diskDocuments: ParsedDocument[]
): { documents: ParsedDocument[]; documentsFromDisk: boolean } {
	if (new Set(outputDocuments.map((doc) => doc.filename)).size !== outputDocuments.length) {
		throw new Error('Grok returned duplicate document names.');
	}

	const documentsByName = new Map(diskDocuments.map((doc) => [doc.filename, doc]));
	const documentsFromDisk = outputDocuments.length === 0 && diskDocuments.length > 0;

	for (const doc of outputDocuments) {
		const diskDoc = documentsByName.get(doc.filename);
		if (diskDoc && diskDoc.content.trim() !== doc.content.trim()) {
			throw new Error('Grok returned conflicting disk and response documents.');
		}
		documentsByName.set(doc.filename, doc);
	}

	const documents = [...documentsByName.values()].sort((a, b) => a.phase - b.phase);
	if (!documents.length) {
		throw new Error('Grok did not produce complete task documents.');
	}

	for (const doc of documents) {
		if (
			sanitizeFilename(doc.filename) !== doc.filename ||
			!doc.filename.endsWith('.md') ||
			countTasks(doc.content) === 0
		) {
			throw new Error('Grok returned invalid or task-free documents. Please regenerate the plan.');
		}
	}

	return { documents, documentsFromDisk };
}

/**
 * Build CLI args for a wizard document generation agent.
 * For Claude Code, enables partial streaming messages and the Write tool so
 * documents stream onto disk as they are created. For Grok, appends Grok
 * wizard generation flags. For other providers, returns base args untouched
 * because the main-process buildAgentArgs() appends batch/json flags.
 */
export function buildWizardGenerationArgs(agentType: string, baseArgs?: string[]): string[] {
	const args = [...(baseArgs || [])];
	if (agentType === 'claude-code') {
		if (!args.includes('--include-partial-messages')) {
			args.push('--include-partial-messages');
		}
		if (!args.includes('--allowedTools')) {
			args.push('--allowedTools', 'Read', 'Glob', 'Grep', 'LS', 'Write');
		}
		return args;
	}
	if (agentType === 'grok') {
		args.push(...GROK_WIZARD_GENERATION_ARGS);
		return args;
	}
	return args;
}

/**
 * Options for {@link createPlaybookDocumentEmitter}.
 */
export interface PlaybookDocumentEmitterOptions {
	/** Folder on disk where Phase-XX.md files land. */
	subfolderPath: string;
	/** SSH remote ID when running against a remote workspace; undefined for local. */
	sshRemoteId?: string;
	/** Called once per newly-detected, successfully-read document. */
	onEmit: (doc: InlineGeneratedDocument) => void;
	/** Retry tuning for {@link PlaybookDocumentEmitter.tryEmitFile}. Mostly for tests. */
	readRetries?: { maxAttempts: number; delayMs: number };
}

/**
 * Coordinates reading newly-detected playbook docs off disk and notifying the
 * wizard UI exactly once per file. Owns the dedup set so the chokidar
 * watcher AND a periodic disk poll can both feed it without producing
 * duplicates - the watcher catches changes fast when fsevents cooperates,
 * the poll backstops the cold-start window where add events go missing.
 */
export interface PlaybookDocumentEmitter {
	tryEmitFile: (
		filename: string,
		opts?: { maxAttempts?: number; delayMs?: number }
	) => Promise<boolean>;
	pollAndEmit: () => Promise<number>;
	getEmittedDocuments: () => InlineGeneratedDocument[];
	hasEmitted: () => boolean;
}

/**
 * Construct a {@link PlaybookDocumentEmitter}. Exposed as a factory (not a
 * class) so consumers can mock the IO surface in tests via the global
 * `window.maestro` bridge without needing to subclass anything.
 */
export function createPlaybookDocumentEmitter(
	options: PlaybookDocumentEmitterOptions
): PlaybookDocumentEmitter {
	const { subfolderPath, sshRemoteId, onEmit } = options;
	const defaultRetries = options.readRetries ?? { maxAttempts: 5, delayMs: 300 };
	const emitted = new Map<string, InlineGeneratedDocument>();

	const tryEmitFile = async (
		filename: string,
		opts: { maxAttempts?: number; delayMs?: number } = {}
	): Promise<boolean> => {
		const filenameWithExt = filename.endsWith('.md') ? filename : `${filename}.md`;
		if (emitted.has(filenameWithExt)) return false;

		const fullPath = `${subfolderPath}/${filenameWithExt}`;
		const maxAttempts = opts.maxAttempts ?? defaultRetries.maxAttempts;
		const delayMs = opts.delayMs ?? defaultRetries.delayMs;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				const content = await window.maestro.fs.readFile(fullPath, sshRemoteId);
				if (content && typeof content === 'string' && content.length > 0) {
					// Re-check in case a parallel read raced ahead while we were awaiting.
					if (emitted.has(filenameWithExt)) return false;
					const doc: InlineGeneratedDocument = {
						filename: filenameWithExt,
						content,
						taskCount: countTasks(content),
						savedPath: fullPath,
					};
					emitted.set(filenameWithExt, doc);
					onEmit(doc);
					return true;
				}
			} catch (err) {
				logger.info(
					`[PlaybookEmitter] read attempt ${attempt}/${maxAttempts} failed for ${filenameWithExt}:`,
					undefined,
					err
				);
			}
			if (attempt < maxAttempts) {
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
		}
		return false;
	};

	const pollAndEmit = async (): Promise<number> => {
		let newCount = 0;
		try {
			const listResult = await window.maestro.autorun.listDocs(subfolderPath, sshRemoteId);
			if (!listResult.success || !Array.isArray(listResult.files)) return 0;
			for (const baseName of listResult.files) {
				const filename = baseName.endsWith('.md') ? baseName : `${baseName}.md`;
				if (emitted.has(filename)) continue;
				// Short retry budget during polling - if the file isn't readable
				// within ~300ms we'll just catch it on the next poll tick.
				if (await tryEmitFile(filename, { maxAttempts: 2, delayMs: 150 })) {
					newCount++;
				}
			}
		} catch (err) {
			logger.info('[PlaybookEmitter] pollAndEmit listDocs failed:', undefined, err);
		}
		return newCount;
	};

	return {
		tryEmitFile,
		pollAndEmit,
		getEmittedDocuments: () => Array.from(emitted.values()),
		hasEmitted: () => emitted.size > 0,
	};
}
