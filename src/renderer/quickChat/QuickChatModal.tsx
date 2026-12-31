/**
 * QuickChatModal - Quick Chat in a browser (Remote Control), which has no
 * window to float.
 *
 * It is the desktop's one chat, not a second one: the same view sends the same
 * commands to the same engine over the bridge, so the conversation, its tab,
 * and the Quick Chat settings (Daily tab mode) are shared.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import type { QuickChatSnapshot } from '../../shared/quickChat';
import {
	WEB_BRIDGE_STATE_EVENT,
	isBridgeTransportReady,
	isExpectedBridgeError,
} from '../../shared/bridgeError';
import { Modal } from '../components/ui/Modal';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useFontScale } from '../hooks/ui/useFontScale';
import { openAgentFile } from '../services/openAgentFile';
import { showAgentTab } from '../services/showAgentTab';
import type { Theme } from '../types';
import { QuickChatView } from './QuickChatView';
import type { QuickChatChrome } from './quickChatChrome';

const DEFAULT_SIZE = { width: 640, height: 720 };
const MIN_SIZE = { width: 380, height: 360 };

/**
 * The desktop only says that the chat changed, and this reads it. One read at a
 * time: on a slow link the changes that arrive during a read collapse into the
 * next one, so a long reply never queues up behind the connection.
 */
export function followRemoteSnapshot(apply: (snapshot: QuickChatSnapshot) => void): () => void {
	let live = true;
	let reading = false;
	let stale = false;
	const read = async () => {
		stale = true;
		if (reading) return;
		reading = true;
		try {
			while (stale && live) {
				stale = false;
				const snapshot = await window.maestro.quickChat.getSnapshot();
				if (live) apply(snapshot);
			}
		} catch (err) {
			// The link dropped. The view asks again when it is back (onSummoned).
			if (!isExpectedBridgeError(err)) throw err;
		} finally {
			reading = false;
		}
	};
	const off = window.maestro.quickChat.onSnapshotChanged(() => void read());
	void read();
	return () => {
		live = false;
		off();
	};
}

/** Now, and each time the link to the desktop comes back. */
function onSummoned(callback: () => void): () => void {
	const onState = () => {
		if (isBridgeTransportReady()) callback();
	};
	window.addEventListener(WEB_BRIDGE_STATE_EVENT, onState);
	onState();
	return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onState);
}

interface QuickChatModalProps {
	theme: Theme;
	onClose: () => void;
}

export function QuickChatModal({ theme, onClose }: QuickChatModalProps) {
	const [error, setError] = useState<string | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const backRef = useRef<() => boolean>(() => false);
	const fontScale = useFontScale('quickChat.fontScale');

	const showTab = useCallback(
		(agentId: string, tabId: string) => {
			if (showAgentTab(agentId, tabId)) onClose();
			else setError('That agent is not in this browser');
		},
		[onClose]
	);
	const openFile = useCallback(
		(agentId: string, filePath: string) => {
			onClose();
			openAgentFile(agentId, filePath);
		},
		[onClose]
	);
	const chrome = useMemo<QuickChatChrome>(
		() => ({
			embedded: true,
			followSnapshot: followRemoteSnapshot,
			onSummoned,
			close: onClose,
			showTab,
			openFile,
			fontScale,
			pin: null,
		}),
		[onClose, showTab, openFile, fontScale]
	);

	return (
		<Modal
			theme={theme}
			title="Quick Chat"
			priority={MODAL_PRIORITIES.QUICK_CHAT}
			onClose={onClose}
			onEscape={() => {
				if (!backRef.current()) onClose();
			}}
			showHeader={false}
			resizeKey="quick-chat"
			defaultSize={DEFAULT_SIZE}
			minSize={MIN_SIZE}
			initialFocusRef={textareaRef}
			contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
			testId="quick-chat-modal"
		>
			<QuickChatView
				chrome={chrome}
				error={error}
				onError={setError}
				textareaRef={textareaRef}
				backRef={backRef}
			/>
		</Modal>
	);
}
