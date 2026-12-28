/**
 * PermissionPrompt - app-wide modal for standard-mode tool permission requests:
 * Claude Code over the relay bridge, and Grok ACP 'session/request_permission'
 * through the relay's in-process consent session. The prompt names the provider
 * of the agent the request came from.
 *
 * Mounted once near the app root (alongside CenterFlash). It:
 *   - subscribes to `window.maestro.process.onPermissionRequest` and enqueues
 *     each request into permissionRequestStore,
 *   - drops a session's pending requests when its process exits,
 *   - renders the head-of-queue request with Allow / Deny actions. In Studio the asking thread
 *     draws its own request, so this only announces the ones off screen and asks for those no
 *     thread can show.
 *
 * Answering sends the decision back through the relay
 * (`respondPermission`), which unblocks the awaiting Claude tool call.
 * Escape denies (fail-safe: the agent gets a clear "no", never a hang).
 */

import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldQuestion, Check, X, MessagesSquare } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { usePermissionRequestStore } from '../../stores/permissionRequestStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { describeAction, threadOfRequest } from './describeRequest';
import { QuestionPrompt } from './QuestionPrompt';
import { StudioRequest } from './StudioRequest';
import { StudioRequestNotices } from './StudioRequestNotices';
import { useSessionStore } from '../../stores/sessionStore';
import { getBaseSessionId } from '../../utils/sessionIdParser';
import { scopeSessionsToOwningWindow } from '../../utils/windowTargets';
import { getAgentDisplayName } from '../../../shared/agentMetadata';

interface PermissionPromptProps {
	theme: Theme;
}

function PermissionPromptInner({ theme }: PermissionPromptProps) {
	const enqueue = usePermissionRequestStore((s) => s.enqueue);
	const respond = usePermissionRequestStore((s) => s.respond);
	const retainPending = usePermissionRequestStore((s) => s.retainPending);
	const clearSession = usePermissionRequestStore((s) => s.clearSession);
	const queue = usePermissionRequestStore((s) => s.queue);
	const studio = useSettingsStore(selectStudioEnabled);
	const [openedId, setOpenedId] = useState<string | null>(null);
	// Studio asks inside the thread (`StudioRequestDock`). A dialog is left for a request no
	// thread of this window shows (only the main window is sent the request itself), and for one
	// opened from its notice while another dialog covers the thread.
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const studioDialogId = useSessionStore((s) =>
		studio
			? queue.find(
					(r) =>
						r.requestId === openedId ||
						!threadOfRequest(r, scopeSessionsToOwningWindow(s.sessions, ownsSession))
				)?.requestId
			: undefined
	);
	const request = studio ? queue.find((r) => r.requestId === studioDialogId) : queue[0];
	// The request carries the spawn id; its agent says which provider is asking.
	const requestSessionId = request?.sessionId;
	const requestAgent = useSessionStore((s) => {
		if (!requestSessionId) return undefined;
		const baseId = getBaseSessionId(requestSessionId);
		return s.sessions.find((agent) => agent.id === baseId);
	});
	const agentName = requestAgent ? getAgentDisplayName(requestAgent.toolType) : 'The agent';

	// Wire the IPC listeners once.
	useEffect(() => {
		let version = -1;
		const offPending = window.maestro?.process?.onPendingPermissionsChanged?.((snapshot) => {
			if (snapshot.version <= version || !snapshot.requestIds) return;
			version = snapshot.version;
			retainPending(snapshot.requestIds);
		});
		const offRequest = window.maestro?.process?.onPermissionRequest?.((req) => enqueue(req));
		const offExit = window.maestro?.process?.onExit?.((sessionId: string) =>
			clearSession(sessionId)
		);
		return () => {
			offRequest?.();
			offPending?.();
			offExit?.();
		};
	}, [enqueue, clearSession, retainPending]);

	const isOpen = !!request;
	const isQuestion = !!request && request.kind === 'question' && !!request.questions?.length;

	const onDeny = () => {
		if (request) {
			respond(request.requestId, { behavior: 'deny', message: 'Denied by user.' });
		}
	};
	const onAllow = () => {
		if (request) {
			respond(request.requestId, { behavior: 'allow' });
		}
	};
	// Dismissing a question (Escape) still delivers a message the model reads:
	// answers travel back over the deny channel, so an unanswered question is a
	// deny with a "dismissed" note rather than a hang.
	const onDismissQuestion = () => {
		if (request) {
			respond(request.requestId, {
				behavior: 'deny',
				message: 'User dismissed the question without answering.',
			});
		}
	};
	const onAnswerQuestion = (message: string) => {
		if (request) {
			respond(request.requestId, { behavior: 'deny', message });
		}
	};

	const dialogRef = useRef<HTMLDivElement>(null);

	// Escape denies/dismisses (fail-safe). Registered only while a request is shown.
	useModalLayer(
		MODAL_PRIORITIES.PERMISSION_PROMPT,
		'Permission request',
		isQuestion ? onDismissQuestion : onDeny,
		{
			enabled: isOpen,
			containerRef: dialogRef,
		}
	);

	if (studio) {
		return (
			<>
				<StudioRequestNotices dialogRequestId={studioDialogId} onOpenDialog={setOpenedId} />
				{request &&
					createPortal(
						<div
							className="fixed inset-0 flex items-center justify-center"
							// Opened over whatever dialog covers the thread (the tallest sits at 10002).
							style={{ backgroundColor: 'rgba(0,0,0,0.45)', zIndex: 10003 }}
						>
							<div
								ref={dialogRef}
								role="dialog"
								aria-label={isQuestion ? `Question from ${agentName}` : 'Permission request'}
								data-studio-request
								style={{ backgroundColor: theme.colors.bgSidebar }}
							>
								<StudioRequest
									key={request.requestId}
									theme={theme}
									request={request}
									session={requestAgent}
									showThread
									focusDeny
								/>
							</div>
						</div>,
						document.body
					)}
			</>
		);
	}

	if (!request) {
		return null;
	}

	if (isQuestion && request.questions) {
		return createPortal(
			<div
				className="fixed inset-0 z-[1008] flex items-center justify-center select-none"
				style={{ backgroundColor: 'rgba(0,0,0,0.45)' }}
			>
				<div
					ref={dialogRef}
					role="dialog"
					aria-label={`Question from ${agentName}`}
					className="w-[560px] max-w-[90vw] rounded-xl shadow-2xl border p-5"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					<div className="flex items-center gap-2 mb-3">
						<MessagesSquare className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<h2 className="text-sm font-semibold">{agentName} has a question</h2>
					</div>
					<QuestionPrompt
						key={request.requestId}
						theme={theme}
						questions={request.questions}
						onSubmit={onAnswerQuestion}
					/>
				</div>
			</div>,
			document.body
		);
	}

	const action = describeAction(request);

	return createPortal(
		<div
			className="fixed inset-0 z-[1008] flex items-center justify-center select-none"
			style={{ backgroundColor: 'rgba(0,0,0,0.45)' }}
		>
			<div
				ref={dialogRef}
				role="dialog"
				aria-label="Permission request"
				className="w-[520px] max-w-[90vw] rounded-xl shadow-2xl border p-5"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
			>
				<div className="flex items-center gap-2 mb-3">
					<ShieldQuestion className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<h2 className="text-sm font-semibold">Permission required</h2>
				</div>
				<p className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
					{agentName}
					{requestAgent && (
						<>
							{' in '}
							<span className="font-semibold" style={{ color: theme.colors.textMain }}>
								{requestAgent.name}
							</span>
						</>
					)}{' '}
					wants to use{' '}
					<span className="font-semibold" style={{ color: theme.colors.textMain }}>
						{request.toolName}
					</span>
					.
				</p>
				<pre
					className="text-xs rounded-md p-3 mb-4 overflow-auto max-h-48 select-text whitespace-pre-wrap break-words"
					style={{
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textMain,
						border: `1px solid ${theme.colors.border}`,
					}}
				>
					{action}
				</pre>
				<div className="flex justify-end gap-2">
					{/* Deny is the default-focused action: this is a fail-safe prompt, so a
					    stray Enter/Space must NOT approve a potentially destructive tool
					    call. Matches the Escape-denies behavior above. */}
					<button
						onClick={onDeny}
						autoFocus
						className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md cursor-pointer transition-colors"
						style={{
							backgroundColor: 'transparent',
							color: theme.colors.error,
							border: `1px solid ${theme.colors.error}60`,
						}}
					>
						<X className="w-3.5 h-3.5" />
						Deny
					</button>
					<button
						onClick={onAllow}
						className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-md cursor-pointer transition-colors"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
							border: `1px solid ${theme.colors.accent}`,
						}}
					>
						<Check className="w-3.5 h-3.5" />
						Allow
					</button>
				</div>
			</div>
		</div>,
		document.body
	);
}

export const PermissionPrompt = memo(PermissionPromptInner);
