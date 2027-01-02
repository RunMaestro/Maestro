/**
 * useCueAiChat - Manages AI assist chat for the Cue YAML editor.
 *
 * Handles agent spawning, streaming responses, message state, and cleanup.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { useSessionStore, selectSessionById } from '../../stores/sessionStore';
import { buildSpawnConfigForAgent } from '../../utils/sessionHelpers';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { cueAssistProcessId } from '../../../shared/maestro-lib/agents/hosted-launch';
import { getActiveTab } from '../../utils/tabHelpers';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { isImeComposing } from '../../utils/ime';

const AI_SYSTEM_PROMPT = `You are configuring maestro-cue.yaml for the user. Be terse. Plain text only - no markdown, no code fences, no bullet lists, no formatting.

Event types: app.startup (fires once on application start, no extra fields), time.heartbeat (interval_minutes), time.scheduled (schedule_times array, optional schedule_days), file.changed (watch glob), agent.completed (source_session, optional fan_out), autorun.completed (source_session: the agent whose Auto Run to wait for; fires once per run with status completed, stopped or failed), github.pull_request (repo owner/name, required: it never runs without one; poll_minutes), github.issue (repo owner/name, required: it never runs without one; poll_minutes), github.label (fires when a label is added to a PR or issue; optional gh_label_target: pr|issue|both, optional gh_labels array, poll_minutes, repo owner/name, required: it never runs without one), task.pending (watch glob, poll_minutes), system.wake (this computer wakes from sleep; optional min_sleep_minutes default 1), agent.idle (the owning agent has no turn, Auto Run, queued message or Cue run; optional idle_minutes default 1), presence.return (the user comes back to the machine after being away; optional away_minutes default 10, optional settle_minutes default 0 = fire immediately), presence.leave (the user has been away from the machine away_minutes; optional away_minutes default 10), power.battery (this computer switched to battery and stayed on it for two minutes; no extra fields; never give it on_battery, which is refused), power.ac (this computer is back on mains power and stayed on it for two minutes; no extra fields).

Optional filter block on any subscription: AND'd conditions on payload fields. Operators: exact string, "!value" negation, ">N"/"<N" numeric, glob patterns, boolean.

YAML structure:
subscriptions:
  - name: "descriptive name"
    event: <type>
    <type-specific fields>
    filter: {field: value}  # optional
    prompt: path/to/prompt.md
    enabled: true
settings:
  timeout_minutes: 30
  timeout_on_fail: break | continue
  max_concurrent: 1
  max_concurrent_commands: <1-10>  # optional - gives action: command runs their own concurrency lane so agent prompts cannot delay them. Omit to share max_concurrent.
  queue_size: 10
  owner_agent_id: <agent id or name>  # optional - recommended when >1 agent shares this projectRoot, so unowned subscriptions fire once on a named agent instead of whichever happens to be first in the session list. If unset with >1 agent, the runtime deterministically picks the first-in-list as a fallback. Subs with explicit agent_id keep fanning out regardless.

Multi-agent patterns: Startup (app.startup), Heartbeat (time.heartbeat), Scheduled (time.scheduled), File Enrichment (file.changed), Research Swarm (fan_out + fan-in), Sequential Chain (agent.completed chain), Debate (fan_out to opposing + fan-in to moderator), PR Review (github.pull_request), Issue Triage (github.issue), Label Routing (github.label), Task Queue (task.pending).

Edit the file directly using your tools. After editing, summarize what you changed in 1-2 short sentences. If you need clarification, ask briefly.`;

export interface ChatMessage {
	role: 'user' | 'assistant';
	text: string;
}

interface UseCueAiChatOptions {
	sessionId: string;
	projectRoot: string;
	isOpen: boolean;
	onYamlRefresh: () => void;
}

export function useCueAiChat({
	sessionId,
	projectRoot,
	isOpen,
	onYamlRefresh,
}: UseCueAiChatOptions) {
	const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
	const [chatInput, setChatInput] = useState('');
	const [chatBusy, setChatBusy] = useState(false);
	const agentSessionIdRef = useRef<string | null>(null);
	const spawnSessionIdRef = useRef<string>(cueAssistProcessId(sessionId, Date.now()));
	const aiCleanupRef = useRef<(() => void)[]>([]);
	const aiResponseRef = useRef('');
	const chatEndRef = useRef<HTMLDivElement>(null);

	const session = useSessionStore(selectSessionById(sessionId));

	// Reset chat state when modal opens - clean up stale listeners first
	useEffect(() => {
		if (isOpen) {
			aiCleanupRef.current.forEach((fn) => fn());
			aiCleanupRef.current = [];
			setChatMessages([]);
			setChatInput('');
			setChatBusy(false);
			agentSessionIdRef.current = null;
			spawnSessionIdRef.current = cueAssistProcessId(sessionId, Date.now());
		}
	}, [isOpen, sessionId]);

	// Cleanup AI assist listeners on unmount
	useEffect(() => {
		return () => {
			aiCleanupRef.current.forEach((fn) => fn());
			aiCleanupRef.current = [];
		};
	}, []);

	// Auto-scroll chat to bottom
	useEffect(() => {
		chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
	}, [chatMessages, chatBusy]);

	const handleChatSend = useCallback(async () => {
		const text = chatInput.trim();
		if (!text || !session || chatBusy) return;

		setChatInput('');
		setChatMessages((prev) => [...prev, { role: 'user', text }]);
		setChatBusy(true);
		aiResponseRef.current = '';

		const isFirstMessage = chatMessages.length === 0;
		const yamlPath = `${projectRoot}/.maestro/cue.yaml`;

		// First message gets system prompt + file path; follow-ups are just the user text
		const prompt = isFirstMessage
			? `${AI_SYSTEM_PROMPT}\n\nThe config file is at: ${yamlPath}\n\n${text}`
			: text;

		let errorReported = false;
		try {
			const appendSystemPrompt = await prepareMaestroSystemPrompt({
				session,
			});

			// The assist runs under the permission mode the person set on the agent's
			// active tab, resolved by the one rule the toolbar pill and the composer use;
			// never left implicit (a spawn with no mode plans `standard`). It has no tab of
			// its own, so a mode that needs a per-request prompt (Grok `standard`) has
			// nowhere to ask and is refused by the host rather than auto-approved.
			const permissionMode = resolveTabPermissionMode(getActiveTab(session));
			const spawnConfig = await buildSpawnConfigForAgent({
				sessionId: spawnSessionIdRef.current,
				toolType: session.toolType,
				cwd: projectRoot,
				prompt,
				appendSystemPrompt,
				permissionMode,
				readOnlyMode: permissionMode === 'readonly',
				agentSessionId: agentSessionIdRef.current ?? undefined,
				sessionCustomPath: session.customPath,
				sessionCustomArgs: session.customArgs,
				sessionAdditionalDirectories: session.additionalDirectories,
				sessionCustomEnvVars: session.customEnvVars,
				sessionCustomModel: session.customModel,
				sessionCyberAccessProgram: session.cyberAccessProgram,
				sessionCustomContextWindow: session.customContextWindow,
				sessionSshRemoteConfig: session.sessionSshRemoteConfig,
			});

			if (!spawnConfig) {
				setChatMessages((prev) => [
					...prev,
					{ role: 'assistant', text: 'Agent not available. Is the agent installed?' },
				]);
				setChatBusy(false);
				return;
			}

			// Register listeners before spawning
			const cleanupData = window.maestro.process.onData((sid: string, data: string) => {
				if (sid === spawnSessionIdRef.current) {
					aiResponseRef.current += data;
				}
			});
			aiCleanupRef.current.push(cleanupData);

			const cleanupSessionId = window.maestro.process.onSessionId(
				(sid: string, capturedId: string) => {
					if (sid === spawnSessionIdRef.current) {
						agentSessionIdRef.current = capturedId;
					}
				}
			);
			aiCleanupRef.current.push(cleanupSessionId);

			// Snapshot-and-clear pattern prevents double cleanup if both onExit and onAgentError fire
			const runCleanup = () => {
				const fns = aiCleanupRef.current;
				aiCleanupRef.current = [];
				fns.forEach((fn) => fn());
			};

			const cleanupExit = window.maestro.process.onExit((sid: string) => {
				if (sid === spawnSessionIdRef.current) {
					runCleanup();

					const response = aiResponseRef.current.trim() || 'Done.';
					setChatMessages((prev) => [...prev, { role: 'assistant', text: response }]);
					setChatBusy(false);

					// Refresh YAML from disk to pick up agent changes
					onYamlRefresh();
				}
			});
			aiCleanupRef.current.push(cleanupExit);

			const cleanupError = window.maestro.process.onAgentError(
				(sid: string, error: { message: string }) => {
					if (sid === spawnSessionIdRef.current) {
						errorReported = true;
						const msg = error.message || 'Agent encountered an error.';
						setChatMessages((prev) => [...prev, { role: 'assistant', text: msg }]);
						setChatBusy(false);
						runCleanup();
					}
				}
			);
			aiCleanupRef.current.push(cleanupError);

			await window.maestro.process.spawn(spawnConfig);
		} catch {
			if (!errorReported) {
				setChatMessages((prev) => [...prev, { role: 'assistant', text: 'Failed to start agent.' }]);
			}
			setChatBusy(false);
			aiCleanupRef.current.forEach((fn) => fn());
			aiCleanupRef.current = [];
		}
	}, [chatInput, session, projectRoot, chatMessages.length, chatBusy, onYamlRefresh]);

	const handleChatKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
			if (e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)) {
				e.preventDefault();
				handleChatSend();
			}
		},
		[handleChatSend]
	);

	return {
		chatMessages,
		chatInput,
		setChatInput,
		chatBusy,
		chatEndRef,
		handleChatSend,
		handleChatKeyDown,
	};
}
