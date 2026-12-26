import { useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Session, Theme } from '../../types';
import {
	usePermissionRequestStore,
	type PermissionRequestUI,
} from '../../stores/permissionRequestStore';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { formatTimestamp, getBasename, isAbsolutePath } from '../../../shared/formatters';
import { RELAY_DECISION_TIMEOUT_MS } from '../../../shared/pendingPermissions';
import { rateRisk } from '../../../shared/pianola/pianola-risk';
import { revealHiddenCharacters } from '../../../shared/stringUtils';
import { isPathAtOrUnderRoot } from '../../../shared/worktreePaths';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { isImeComposing } from '../../utils/ime';
import { parseSessionId } from '../../utils/sessionIdParser';
import { ToolDetailSurface } from '../TerminalOutput/components/ToolDetailViews';
import { classifyTool, type ToolArchetype } from '../TerminalOutput/utils/toolPresentation';
import { describeAction } from './describeRequest';
import { QuestionPrompt } from './QuestionPrompt';

/**
 * How long Allow ignores a press after the request appears. One request can replace another under
 * the pointer, so the second half of a double click must not approve a command nobody read.
 */
const READ_BEFORE_ALLOW_MS = 600;

interface StudioRequestProps {
	theme: Theme;
	request: PermissionRequestUI;
	/** The agent asking; absent when it is already gone. */
	session: (Pick<Session, 'toolType' | 'cwd'> & { name?: string }) | undefined;
	/** Requests of the same thread waiting behind this one. */
	waitingBehind?: number;
	/** Name the thread too: the request is drawn away from it. */
	showThread?: boolean;
	/** Put the focus on Deny. Only a dialog does: inline, focus stays where the person types. */
	focusDeny?: boolean;
}

/**
 * One request from an agent, with what a person needs to answer it: who asks, where it runs, the
 * exact command or change, and how far Allow reaches. Allow always means this once; the provider
 * offers no wider answer that could be held to a stated reach.
 */
export function StudioRequest({
	theme,
	request,
	session,
	waitingBehind = 0,
	showThread,
	focusDeny,
}: StudioRequestProps) {
	const respond = usePermissionRequestStore((s) => s.respond);
	const [shownAt] = useState(() => performance.now());
	const [instead, setInstead] = useState('');
	const agentName = session ? getAgentDisplayName(session.toolType) : 'The agent';
	const archetype = classifyTool(request.toolName, request.input);
	const isQuestion = request.kind === 'question' && !!request.questions?.length;
	const isCommand = archetype === 'bash';
	const isChange = archetype === 'edit' || archetype === 'write';
	// Claude reads the text of a refusal. Grok's protocol only carries the choice.
	const takesNote = session?.toolType === 'claude-code';
	const note = instead.trim();
	const risk = isQuestion ? null : requestRisk(request, isChange, session?.cwd);

	const deny = () =>
		respond(request.requestId, {
			behavior: 'deny',
			message: note
				? `Denied by the user, who said to do this instead: ${note}`
				: 'Denied by user.',
		});
	const allow = () => {
		if (performance.now() - shownAt < READ_BEFORE_ALLOW_MS) return;
		respond(request.requestId, { behavior: 'allow' });
	};

	const title = isQuestion
		? `${agentName} has a question`
		: isCommand
			? `${agentName} wants to run a command`
			: isChange
				? `${agentName} wants to change a file`
				: `${agentName} wants to use ${request.toolName}`;
	const deadline =
		`No answer by ${formatTimestamp(request.createdAt + RELAY_DECISION_TIMEOUT_MS, 'time')} counts as ${isQuestion ? 'skipped' : 'Deny'}.` +
		(waitingBehind > 0 ? ` ${waitingBehind} more waiting.` : '');
	const folder = session?.cwd ? getBasename(session.cwd) : '';
	const place = [showThread && session?.name, folder && `in ${folder}`].filter(Boolean).join(', ');

	return (
		<div data-studio-request-body style={{ color: theme.colors.textMain }}>
			<div data-studio-request-head>
				<span
					data-studio-waiting-dot
					style={{ backgroundColor: theme.colors.warning }}
					aria-hidden="true"
				/>
				<h2>{title}</h2>
				<span title={session?.cwd}>{place}</span>
			</div>
			{isQuestion ? (
				<QuestionPrompt
					theme={theme}
					questions={request.questions!}
					onSubmit={(message) => respond(request.requestId, { behavior: 'deny', message })}
					footer={
						<>
							<p data-studio-request-reach>{deadline}</p>
							<button
								type="button"
								onClick={() =>
									respond(request.requestId, {
										behavior: 'deny',
										message: 'User dismissed the question without answering.',
									})
								}
							>
								Skip
							</button>
						</>
					}
				/>
			) : (
				<>
					<RequestedAction theme={theme} request={request} archetype={archetype} />
					{risk && (
						<p data-studio-request-risk style={{ color: theme.colors.warning }}>
							<AlertTriangle size={15} aria-hidden="true" />
							{risk}
						</p>
					)}
					<p data-studio-request-reach>Allow covers this request only. {deadline}</p>
					<div data-studio-request-actions>
						{takesNote && (
							<input
								type="text"
								value={instead}
								onChange={(e) => setInstead(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === 'Enter' && !isImeComposing(e) && note) deny();
								}}
								placeholder={`Tell ${agentName} what to do instead`}
								aria-label={`Tell ${agentName} what to do instead`}
							/>
						)}
						<button type="button" autoFocus={focusDeny} onClick={deny}>
							{note ? 'Deny and send' : 'Deny'}
						</button>
						<button
							type="button"
							// A risky action is not the one to reach for: both answers weigh the same.
							data-primary={!risk || undefined}
							onClick={allow}
							// A key held down since before the button had focus is not an answer.
							onKeyDown={(e) => {
								if (e.repeat) e.preventDefault();
							}}
							style={
								risk
									? { color: theme.colors.textMain }
									: {
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}
							}
						>
							Allow once
						</button>
					</div>
				</>
			)}
		</div>
	);
}

/** The command, change or input itself, with hidden characters marked. */
function RequestedAction({
	theme,
	request,
	archetype,
}: {
	theme: Theme;
	request: PermissionRequestUI;
	archetype: ToolArchetype;
}) {
	const action = revealHiddenCharacters(describeAction(request, 2));
	const purpose = request.input.description;
	return (
		<>
			<pre className="select-text scrollbar-thin" tabIndex={0} aria-label="Requested action">
				{action.text}
			</pre>
			{action.hiddenCount > 0 && (
				<p data-studio-request-risk style={{ color: theme.colors.warning }}>
					<AlertTriangle size={15} aria-hidden="true" />
					This text has hidden characters. They are marked above.
				</p>
			)}
			{(archetype === 'edit' || archetype === 'write') && (
				<div data-studio-request-change className="scrollbar-thin">
					<ToolDetailSurface
						archetype={archetype}
						toolName={request.toolName}
						input={request.input}
						output={undefined}
						status="completed"
						theme={theme}
					/>
				</div>
			)}
			{typeof purpose === 'string' && purpose && (
				<p data-studio-request-purpose className="select-text">
					{purpose}
				</p>
			)}
		</>
	);
}

/** A plain warning when the shared risk rules rate the action high, or it leaves the project. */
function requestRisk(
	request: PermissionRequestUI,
	isChange: boolean,
	cwd: string | undefined
): string | null {
	const action = describeAction(request);
	// The rules read commands; the words inside an edited file say nothing about the edit.
	if (isChange) {
		return cwd && isAbsolutePath(action) && !isPathAtOrUnderRoot(action, cwd)
			? 'This file is outside the project folder.'
			: null;
	}
	return rateRisk(action) === 'high'
		? 'High risk. This can be hard to undo or reach other people.'
		: null;
}

/** The requests of one thread's turn, oldest first. */
function useThreadRequests(sessionId: string, tabId: string | undefined): PermissionRequestUI[] {
	const queue = usePermissionRequestStore((s) => s.queue);
	return queue.filter((request) => {
		const parsed = parseSessionId(request.sessionId);
		return parsed.baseSessionId === sessionId && parsed.tabId === tabId;
	});
}

/** The request the thread waits on here, so its transcript can bring that step into view. */
export function useThreadRequestId(
	sessionId: string,
	tabId: string | undefined
): string | undefined {
	return useThreadRequests(sessionId, tabId)[0]?.requestId;
}

/**
 * The open thread's request, docked above the composer: in reach wherever the transcript is
 * scrolled, and never over the text a person needs to decide.
 */
export function StudioRequestDock({
	theme,
	session,
	tabId,
}: {
	theme: Theme;
	session: Pick<Session, 'id' | 'toolType' | 'cwd'> & { name?: string };
	tabId: string | undefined;
}) {
	const waiting = useThreadRequests(session.id, tabId);
	const requestId = waiting[0]?.requestId;
	const setInline = usePermissionRequestStore((s) => s.setInline);
	const wantsFocus = usePermissionRequestStore((s) => s.focusRequestId === requestId);
	const cardRef = useRef<HTMLElement>(null);

	// Before paint, so no notice is raised for a request this thread already shows.
	useLayoutEffect(() => {
		if (!requestId) return;
		setInline(requestId, true);
		return () => setInline(requestId, false);
	}, [requestId, setInline]);

	// The person came here from a notice: start their keyboard on the request, not on an answer.
	useLayoutEffect(() => {
		if (!requestId || !wantsFocus) return;
		cardRef.current?.focus();
		usePermissionRequestStore.setState({ focusRequestId: null });
	}, [requestId, wantsFocus]);

	// Shift+Tab from the composer reaches the request: the composer keeps Tab to itself.
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			const from = document.activeElement;
			if (e.key !== 'Tab' || !e.shiftKey || !from?.closest('[data-tour="input-area"]')) return;
			e.preventDefault();
			e.stopPropagation();
			cardRef.current?.focus();
		},
		{ enabled: !!requestId, capture: true }
	);

	if (!requestId) return null;
	return (
		<section
			ref={cardRef}
			key={requestId}
			tabIndex={-1}
			data-studio-request
			aria-label="Waiting for your answer"
			aria-keyshortcuts="Shift+Tab"
			// The app moves Tab between its panels and gives Enter to the sidebar; in here both
			// belong to the answer. Escape leaves the request open and goes back to the composer.
			onKeyDown={(e) => {
				if (e.key === 'Tab' || e.key === 'Enter' || e.key === ' ') e.stopPropagation();
				else if (e.key === 'Escape') {
					e.stopPropagation();
					document.querySelector<HTMLElement>('[data-tour="input-area"] textarea')?.focus();
				}
			}}
			style={{ backgroundColor: theme.colors.bgSidebar }}
		>
			<span className="sr-only" role="alert">
				Waiting for your answer
			</span>
			<StudioRequest
				theme={theme}
				request={waiting[0]}
				session={session}
				waitingBehind={waiting.length - 1}
			/>
		</section>
	);
}
