/**
 * Memory Agent creation.
 *
 * Wraps the New Instance modal's create callback. When the modal was opened from the
 * "Memory Agent" tile (`NewInstanceModalData.memoryAgent`):
 *   1. `memoryKit.prepare` reserves a memory name and installs the files BEFORE the agent
 *      exists, so even an immediate first turn finds its rules and `mem`;
 *   2. the agent is created exactly as Manual Setup creates it, with the naming line
 *      already first in its New Session Message;
 *   3. `memoryKit.finish` binds the name to the created id and adds its Cue heartbeat/dream.
 * If step 3 fails, only the naming line is taken back out of the current message.
 * Any other create through this callback (a duplicate) drops a copied naming line, so a
 * copy never shares another agent's memory.
 */

import { useCallback } from 'react';
import type { NewInstanceModalProps } from '../../components/NewInstanceModal/types';
import { useModalStore } from '../../stores/modalStore';
import { updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { notifyToast } from '../../stores/notificationStore';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { ipcErrorMessage } from '../../../shared/serializeError';
import {
	combineSessionMessages,
	memoryAgentSessionMessage,
	stripMemorySessionMessage,
} from '../../../shared/memoryKit';

export { combineSessionMessages };

export type CreateSessionArgs = Parameters<NewInstanceModalProps['onCreate']>;
/** Resolves to the created agent's id, or undefined when creation was refused. */
type CreateSession = (...args: CreateSessionArgs) => Promise<string | undefined | void>;

const NEW_SESSION_MESSAGE_ARG = 4;
const SSH_REMOTE_ARG = 11;

/** True when the open New Instance modal was launched as a Memory Agent (never for a duplicate). */
export function isMemoryAgentCreate(): boolean {
	const data = useModalStore.getState().getData('newInstance');
	return data?.memoryAgent === true && !data.duplicatingSessionId;
}

function withMessage(args: CreateSessionArgs, message: string | undefined): CreateSessionArgs {
	const next = [...args] as CreateSessionArgs;
	next[NEW_SESSION_MESSAGE_ARG] = message;
	return next;
}

const failed = (name: string, reason: string) =>
	notifyToast({
		color: 'red',
		title: 'Memory Setup Failed',
		message: `${name} was created without memory: ${reason}`,
	});

export async function finishMemoryForNewAgent(
	agentId: string,
	cwd: string,
	name: string,
	memoryName: string
): Promise<void> {
	let result: Awaited<ReturnType<typeof window.maestro.memoryKit.finish>>;
	try {
		result = await window.maestro.memoryKit.finish({ cwd, memoryName, agentId });
	} catch (error) {
		logger.error('[MemoryKit] finish threw', undefined, error);
		captureException(error, { extra: { operation: 'memoryKit.finish', agentId, memoryName } });
		result = {
			success: false,
			memoryName,
			output: '',
			error: `memory setup did not finish (${ipcErrorMessage(error, 'no reply from the app')})`,
		};
	}
	if (!result.success) {
		logger.warn('[MemoryKit] finish failed', undefined, { agentId, error: result.error });
		// Remove only the line we added: keep any edit made to the message meanwhile.
		updateSessionWith(agentId, (session) => ({
			...session,
			newSessionMessage: stripMemorySessionMessage(session.newSessionMessage),
		}));
		failed(name, result.error ?? 'unknown error');
		return;
	}
	notifyToast({
		color: 'green',
		title: 'Memory Agent Ready',
		message: `${name} keeps its memory in .maestro/memory/agents/${memoryName}/ and learns as it works.`,
	});
}

export function useMemoryAgentCreate(createSession: CreateSession): CreateSession {
	return useCallback(
		async (...args: CreateSessionArgs) => {
			// A copied naming line is never kept: only a prepared memory name adds one.
			const original = stripMemorySessionMessage(args[NEW_SESSION_MESSAGE_ARG]);
			// Read the flag before anything awaits: the modal clears its data when it closes.
			if (!isMemoryAgentCreate()) return createSession(...withMessage(args, original));

			const [toolType, workingDir, name] = args;
			if (args[SSH_REMOTE_ARG]?.enabled) {
				notifyToast({
					color: 'yellow',
					title: 'Memory Not Added',
					message: `${name} runs on an SSH remote; Memory Agents are local-only for now.`,
				});
				return createSession(...withMessage(args, original));
			}

			let prepared: Awaited<ReturnType<typeof window.maestro.memoryKit.prepare>>;
			try {
				prepared = await window.maestro.memoryKit.prepare({
					cwd: workingDir,
					agentName: name,
					toolType,
				});
			} catch (error) {
				logger.error('[MemoryKit] prepare threw', undefined, error);
				captureException(error, { extra: { operation: 'memoryKit.prepare' } });
				prepared = {
					success: false,
					memoryName: '',
					output: '',
					error: `memory setup did not run (${ipcErrorMessage(error, 'no reply from the app')})`,
				};
			}
			if (!prepared.success) {
				logger.warn('[MemoryKit] prepare failed', undefined, { error: prepared.error });
				const createdId = await createSession(...withMessage(args, original));
				if (createdId) failed(name, prepared.error ?? 'unknown error');
				return createdId;
			}

			const namingLine = memoryAgentSessionMessage(prepared.memoryName);
			let createdId: string | undefined | void;
			let createError: unknown;
			try {
				createdId = await createSession(
					...withMessage(args, combineSessionMessages(namingLine, original))
				);
			} catch (error) {
				createError = error;
			}
			if (!createdId) {
				// No id is not proof the agent is absent (creation can fail after adding it), so
				// look for it: bind it if it exists, otherwise give the reserved name back.
				createdId = useSessionStore
					.getState()
					.sessions.find(
						(s) => s.cwd === workingDir && s.newSessionMessage?.startsWith(namingLine)
					)?.id;
				if (!createdId) {
					await window.maestro.memoryKit
						.release({ cwd: workingDir, memoryName: prepared.memoryName })
						.catch((error) => {
							logger.warn('[MemoryKit] release threw', undefined, error);
							captureException(error, {
								extra: { operation: 'memoryKit.release', memoryName: prepared.memoryName },
							});
						});
					if (createError) throw createError;
					return createdId;
				}
			}
			await finishMemoryForNewAgent(createdId, workingDir, name, prepared.memoryName);
			return createdId;
		},
		[createSession]
	);
}
