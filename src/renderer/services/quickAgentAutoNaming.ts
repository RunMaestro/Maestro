/**
 * quickAgentAutoNaming - non-blocking background AI naming & folder rename
 * for agents created from the quick prompt dialog.
 *
 * The agent starts executing its initial prompt immediately (0ms wait). In
 * parallel, an ephemeral read-only/no-tools AI turn chooses the best concise
 * agent name and clean workspace folder slug:
 * - Agent name updates live in the sidebar/header as soon as AI responds
 *   (unless the user already manually renamed the agent).
 * - Working directory is renamed on disk cleanly once the session is idle
 *   (immediately if idle, or as soon as the first turn finishes if busy) so
 *   an active turn's absolute file paths are never pulled out from under it.
 */

import { PLAYBOOKS_DIR } from '../../shared/maestro-paths';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';
import { logger } from '../utils/logger';

export interface QuickWorkspaceAutoNameOptions {
	baseWorkingFolder: string;
	autoName: boolean;
	autoFolder: boolean;
}

export interface RequestQuickAgentAutoNamingParams {
	sessionId: string;
	initialName: string;
	initialWorkingDir: string;
	prompt: string;
	agentType: string;
	baseWorkingFolder: string;
	autoName: boolean;
	autoFolder: boolean;
}

function normalizePath(dir: string): string {
	return dir
		.trim()
		.replace(/[/\\]+$/, '')
		.toLowerCase();
}

async function applyDirectoryRenameWhenSafe(params: {
	sessionId: string;
	initialWorkingDir: string;
	targetDir: string;
}): Promise<void> {
	const { sessionId, initialWorkingDir, targetDir } = params;
	const live = selectSessionById(sessionId)(useSessionStore.getState());
	if (!live) return;
	// Respect any manual working-dir change the user made in the meantime.
	if (normalizePath(live.cwd) !== normalizePath(initialWorkingDir)) return;
	if (normalizePath(targetDir) === normalizePath(initialWorkingDir)) return;

	// Never overwrite an already-existing directory on disk during a rename.
	if (window.maestro?.fs?.stat) {
		try {
			const existing = await window.maestro.fs.stat(targetDir);
			if (existing) return;
		} catch {
			// Target does not exist yet - safe to rename.
		}
	}

	if (!window.maestro?.fs?.rename) return;
	try {
		await window.maestro.fs.rename(initialWorkingDir, targetDir);
	} catch (error) {
		logger.warn(
			`[QuickAgentAutoNaming] Could not rename workspace ${initialWorkingDir} -> ${targetDir}`,
			undefined,
			error
		);
		return;
	}

	useSessionStore.getState().setSessions((prev) =>
		prev.map((s) =>
			s.id === sessionId && normalizePath(s.cwd) === normalizePath(initialWorkingDir)
				? {
						...s,
						cwd: targetDir,
						fullPath: targetDir,
						projectRoot: targetDir,
						shellCwd:
							s.shellCwd && normalizePath(s.shellCwd) === normalizePath(initialWorkingDir)
								? targetDir
								: s.shellCwd,
						autoRunFolderPath: `${targetDir}/${PLAYBOOKS_DIR}`,
					}
				: s
		)
	);
}

/**
 * Fire-and-forget background AI workspace naming & safe deferred folder rename.
 */
export function requestQuickAgentAutoNaming(params: RequestQuickAgentAutoNamingParams): void {
	const {
		sessionId,
		initialName,
		initialWorkingDir,
		prompt,
		agentType,
		baseWorkingFolder,
		autoName,
		autoFolder,
	} = params;

	if ((!autoName && !autoFolder) || !prompt.trim()) return;
	if (typeof window.maestro?.tabNaming?.suggestAgentWorkspace !== 'function') return;

	const existingSessions = useSessionStore
		.getState()
		.sessions.filter((s) => s.id !== sessionId)
		.map((s) => ({ name: s.name, cwd: s.cwd }));

	void window.maestro.tabNaming
		.suggestAgentWorkspace({
			prompt,
			agentType,
			baseWorkingFolder,
			existingSessions,
		})
		.then((suggestion) => {
			if (!suggestion || suggestion.source !== 'ai') return;

			const live = selectSessionById(sessionId)(useSessionStore.getState());
			if (!live) return;

			// 1. Update agent name immediately if user has not manually renamed it.
			if (autoName && suggestion.name?.trim() && live.name === initialName) {
				const nextName = suggestion.name.trim();
				const collision = useSessionStore
					.getState()
					.sessions.some(
						(s) => s.id !== sessionId && s.name.trim().toLowerCase() === nextName.toLowerCase()
					);
				if (!collision) {
					useSessionStore
						.getState()
						.setSessions((prev) =>
							prev.map((s) =>
								s.id === sessionId && s.name === initialName ? { ...s, name: nextName } : s
							)
						);
				}
			}

			// 2. Rename auto-created working directory cleanly once the session is idle.
			if (
				autoFolder &&
				!suggestion.matchedExisting &&
				suggestion.workingDir?.trim() &&
				normalizePath(suggestion.workingDir) !== normalizePath(initialWorkingDir)
			) {
				const targetDir = suggestion.workingDir.trim();
				const current = selectSessionById(sessionId)(useSessionStore.getState());
				if (!current) return;

				if (current.state !== 'busy') {
					void applyDirectoryRenameWhenSafe({ sessionId, initialWorkingDir, targetDir });
					return;
				}

				// Session is currently running its first turn - wait until it goes idle
				// so absolute file paths referenced mid-turn stay valid.
				const unsubscribe = useSessionStore.subscribe((state) => {
					const updated = selectSessionById(sessionId)(state);
					if (!updated) {
						unsubscribe();
						return;
					}
					if (updated.state !== 'busy') {
						unsubscribe();
						void applyDirectoryRenameWhenSafe({ sessionId, initialWorkingDir, targetDir });
					}
				});
			}
		})
		.catch((error) => {
			logger.warn('[QuickAgentAutoNaming] Background AI workspace naming failed', undefined, error);
		});
}
