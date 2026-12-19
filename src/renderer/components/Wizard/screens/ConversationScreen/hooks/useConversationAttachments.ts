import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToolType } from '../../../../../types';
import { useAgentCapabilities } from '../../../../../hooks/agent/useAgentCapabilities';
import { generateId } from '../../../../../utils/ids';
import {
	isSamePromptAttachment,
	readPromptAttachment,
	type StagedPromptAttachment,
} from '../../../../../utils/promptAttachments';
import { logger } from '../../../../../utils/logger';
import type { WizardSessionSshRemoteConfig } from '../../../WizardContext';

interface UseConversationAttachmentsParams {
	selectedAgent: ToolType | null;
	sessionSshRemoteConfig?: WizardSessionSshRemoteConfig;
}

export interface ConversationAttachments {
	attachments: StagedPromptAttachment[];
	/** Why the last file(s) could not be attached, shown under the chips. */
	notice: string | null;
	/** True when the provider takes images natively. */
	canAttachImages: boolean;
	/**
	 * True while picked, pasted or dropped files are still being read. Send is
	 * held until they land, so a message never goes out without files the user
	 * attached to it (and they never turn up on the NEXT message instead).
	 */
	isReadingAttachments: boolean;
	addFiles: (files: readonly File[]) => Promise<void>;
	removeAttachment: (id: string) => void;
	clearAttachments: () => void;
	/**
	 * Put the files of a message that never reached the agent back, ahead of
	 * anything staged since (a file staged both ways is kept once).
	 */
	restoreAttachments: (restored: StagedPromptAttachment[]) => void;
}

/**
 * Files staged in the wizard composer until the next message goes out.
 *
 * Every file is read the moment it is picked, pasted or dropped (see
 * `readPromptAttachment` for what becomes inline text, an image, or a path),
 * so a refusal - a binary file for a remote agent, say - is said right away,
 * inline, rather than at send time or in a toast the user may have turned off.
 */
export function useConversationAttachments({
	selectedAgent,
	sessionSshRemoteConfig,
}: UseConversationAttachmentsParams): ConversationAttachments {
	const [attachments, setAttachments] = useState<StagedPromptAttachment[]>([]);
	const [notice, setNotice] = useState<string | null>(null);
	const [pendingReads, setPendingReads] = useState(0);
	const { hasCapability, loading: capabilitiesLoading } = useAgentCapabilities(selectedAgent);
	// The wizard always starts a fresh provider session per message, so the
	// new-session capability is the one that applies (never the resume one).
	const canAttachImages = hasCapability('supportsImageInput');
	const remote = !!sessionSshRemoteConfig?.enabled;

	// A file is classified once, when it is read, so it must not be read
	// against the "no images" placeholder the capabilities start from: a PNG
	// would become a path (or, for an SSH agent, a refusal) for a provider that
	// takes images. Reads wait here until the real capabilities are in.
	const capabilitiesRef = useRef({ loading: capabilitiesLoading, canAttachImages });
	const capabilityWaitersRef = useRef<Array<() => void>>([]);
	useEffect(() => {
		capabilitiesRef.current = { loading: capabilitiesLoading, canAttachImages };
		if (capabilitiesLoading) return;
		const waiters = capabilityWaitersRef.current;
		capabilityWaitersRef.current = [];
		for (const resolve of waiters) resolve();
	}, [capabilitiesLoading, canAttachImages]);
	const capabilitiesSettled = useCallback(
		(): Promise<{ canAttachImages: boolean }> =>
			capabilitiesRef.current.loading
				? new Promise((resolve) => {
						capabilityWaitersRef.current.push(() => resolve(capabilitiesRef.current));
					})
				: Promise.resolve(capabilitiesRef.current),
		[]
	);

	const addFiles = useCallback(
		async (files: readonly File[]) => {
			if (files.length === 0) return;
			setPendingReads((n) => n + 1);
			try {
				const capabilities = await capabilitiesSettled();
				const refusals: string[] = [];
				const read: StagedPromptAttachment[] = [];
				for (const file of files) {
					try {
						const result = await readPromptAttachment(file, {
							remote,
							canAttachImages: capabilities.canAttachImages,
						});
						if (result.ok) read.push({ ...result.attachment, id: generateId() });
						else refusals.push(result.reason);
					} catch (error) {
						logger.warn('Failed to read a wizard attachment:', undefined, error);
						refusals.push(`${file.name || 'A file'} could not be read.`);
					}
				}
				setNotice(refusals.length > 0 ? refusals.join(' ') : null);
				if (read.length === 0) return;
				setAttachments((prev) => {
					const next = [...prev];
					for (const candidate of read) {
						if (!next.some((existing) => isSamePromptAttachment(existing, candidate))) {
							next.push(candidate);
						}
					}
					return next;
				});
			} finally {
				setPendingReads((n) => n - 1);
			}
		},
		[remote, capabilitiesSettled]
	);

	const removeAttachment = useCallback((id: string) => {
		setAttachments((prev) => prev.filter((a) => a.id !== id));
	}, []);

	const clearAttachments = useCallback(() => {
		setAttachments([]);
		setNotice(null);
	}, []);

	const restoreAttachments = useCallback((restored: StagedPromptAttachment[]) => {
		if (restored.length === 0) return;
		setAttachments((prev) => [
			...restored,
			...prev.filter((later) => !restored.some((r) => isSamePromptAttachment(r, later))),
		]);
	}, []);

	return {
		attachments,
		notice,
		canAttachImages,
		isReadingAttachments: pendingReads > 0,
		addFiles,
		removeAttachment,
		clearAttachments,
		restoreAttachments,
	};
}
