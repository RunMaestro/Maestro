import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioRunPicker } from '../../../../../renderer/components/InputArea/components/StudioRunPicker';
import { useAgentStore } from '../../../../../renderer/stores/agentStore';
import {
	consumePendingProviderHandoff,
	peekPendingProviderHandoff,
	restorePendingProviderHandoff,
	settleInFlightProviderHandoff,
	takePendingProviderHandoff,
	useSessionStore,
} from '../../../../../renderer/stores/sessionStore';
import { useStudioThreadsStore } from '../../../../../renderer/stores/studioThreadsStore';
import {
	clearRemoteProviderCache,
	detectAgentsForSshRemote,
	inlineProviderSwitchBlocker,
	switchSessionProviderInline,
} from '../../../../../renderer/services/studioProviderSwitch';
import { groupConversationsByProject } from '../../../../../renderer/utils/studioThreads';
import { prependProviderHandoff } from '../../../../../shared/maestro-lib/turns/prompt';
import { mockTheme } from '../../../../helpers/mockTheme';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import type { Session } from '../../../../../renderer/types';

let studioEnabled = true;

vi.mock('../../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: vi.fn((selector) => selector({ encoreFeatures: { studio: studioEnabled } })),
	selectStudioEnabled: (s: { encoreFeatures: { studio?: boolean } }) =>
		s.encoreFeatures.studio === true,
}));

const SOURCE_SPEC = 'ollama/deepseek';
const pickSource = vi.fn();
vi.mock('../../../../../renderer/components/shared/ModelSourceDetails', () => ({
	useModelSourceMenu: () => ({
		groups: [{ label: 'Ollama', options: [{ value: SOURCE_SPEC, label: 'deepseek' }] }],
		selectedSpec: SOURCE_SPEC,
		onSelect: pickSource,
		loading: false,
	}),
}));

function makeSession(overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: 'thread-1',
		sessionKind: 'conversation',
		name: 'New thread',
		cwd: '/repo',
		fullPath: '/repo',
		projectRoot: '/repo',
		createdAt: 1000,
		port: 3001,
		shellCwd: '/repo',
		aiTabs: [
			createMockAITab({
				agentSessionId: 'claude-sess-1',
				logs: [
					{ id: 'u1', timestamp: 1, source: 'user', text: 'Investigate flaky test' },
					{ id: 'a1', timestamp: 2, source: 'stdout', text: 'It races on startup.' },
				],
				createdAt: 1000,
			}),
		],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		isGitRepo: true,
		...overrides,
	});
}

const Picker = (props: Partial<React.ComponentProps<typeof StudioRunPicker>>) => (
	<StudioRunPicker
		theme={mockTheme}
		offersModel={false}
		availableModels={[]}
		availableEfforts={[]}
		{...props}
	/>
);
const trigger = () => screen.getByRole('button', { name: /^Claude Code .*Change$/ });

describe('StudioRunPicker & inline provider handoff', () => {
	beforeEach(() => {
		studioEnabled = true;
		useAgentStore.setState({
			availableAgents: [
				{ id: 'claude-code', name: 'Claude Code', command: 'claude', available: true } as any,
				{ id: 'codex', name: 'Codex', command: 'codex', available: true } as any,
				{ id: 'omp', name: 'OMP', command: 'omp', available: true } as any,
				{ id: 'terminal', name: 'Terminal', command: 'bash', available: true } as any,
			],
			agentsDetected: true,
		});
		useStudioThreadsStore.setState({ defaultCli: 'claude-code' });
	});

	it('names the agent, model and effort in one control, and only what is known', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const { rerender } = render(<Picker session={session} />);
		expect(trigger()).toHaveTextContent(/^Claude Code$/);

		rerender(
			<Picker
				session={session}
				offersModel
				currentModel="opus"
				lastReportedModel="claude-opus-4-5-20251101"
				currentEffort="high"
				availableModels={['opus']}
				availableEfforts={['', 'high']}
				onModelChange={vi.fn()}
				onEffortChange={vi.fn()}
			/>
		);
		expect(trigger()).toHaveTextContent(/^Claude CodeOpus 4\.5high$/);
	});

	it('displays provider badges separately in trigger and model dropdown for multi-provider CLIs like OMP', () => {
		const ompSession = makeSession({ toolType: 'omp' });
		useSessionStore.setState({ sessions: [ompSession], activeSessionId: ompSession.id });

		render(
			<Picker
				session={ompSession}
				offersModel
				currentModel="openai-codex/gpt-5.3-codex"
				currentEffort="high"
				availableModels={[
					'openai-codex/gpt-5.3-codex',
					'anthropic/claude-opus-4-6',
					'github-copilot/claude-opus-4-6',
				]}
				availableEfforts={['', 'high']}
				onModelChange={vi.fn()}
				onEffortChange={vi.fn()}
			/>
		);

		const ompTrigger = screen.getByRole('button', { name: /^Oh My Pi .*Change$/ });
		expect(ompTrigger.querySelector('[data-studio-run-provider]')).toHaveTextContent(
			'openai-codex'
		);
		expect(ompTrigger.querySelector('[data-studio-run-model]')).toHaveTextContent('gpt-5.3-codex');
		expect(ompTrigger.querySelector('[data-studio-run-effort]')).toHaveTextContent('high');

		fireEvent.click(ompTrigger);
		const providerBadges = Array.from(
			document.querySelectorAll('[data-studio-model-provider]')
		).map((el) => el.textContent);
		expect(providerBadges).toEqual(['openai-codex', 'anthropic', 'github-copilot']);
	});

	it('disambiguates dated models whose friendly names collide within the same provider', () => {
		const ompSession = makeSession({ toolType: 'omp' });
		useSessionStore.setState({ sessions: [ompSession], activeSessionId: ompSession.id });

		render(
			<Picker
				session={ompSession}
				offersModel
				currentModel="anthropic/claude-haiku-4-5-20251001"
				availableModels={[
					'anthropic/claude-haiku-4-5',
					'anthropic/claude-haiku-4-5-20251001',
					'anthropic/claude-opus-4-6',
				]}
				availableEfforts={['', 'high']}
				onModelChange={vi.fn()}
				onEffortChange={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByRole('button', { name: /^Oh My Pi .*Change$/ }));
		const labels = Array.from(document.querySelectorAll('[data-studio-model-name]')).map(
			(el) => el.textContent
		);
		expect(labels).toContain('claude-haiku-4-5');
		expect(labels).toContain('claude-haiku-4-5-20251001');
		expect(labels).toContain('Opus 4.6');
	});

	it('names the model source in force, and a provider model in its panel ends it', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		const onModelChange = vi.fn();
		const onSourceChange = vi.fn();
		render(
			<Picker
				session={session}
				offersModel
				currentModel="opus"
				runOn="deepseek on Ollama"
				modelSources={{
					toolType: 'claude-code',
					value: { type: 'source', endpointId: 'ep-ollama', model: 'deepseek' },
					onChange: onSourceChange,
				}}
				availableModels={['opus', 'sonnet']}
				onModelChange={onModelChange}
			/>
		);
		expect(trigger()).toHaveTextContent(/^Claude Codedeepseek on Ollama$/);

		fireEvent.click(trigger());
		const chosen = screen.getAllByRole('menuitemradio', { checked: true });
		expect(chosen.map((row) => row.textContent)).toEqual(['deepseek']);
		fireEvent.click(chosen[0]);
		expect(pickSource).toHaveBeenCalledWith(SOURCE_SPEC);
		expect(onSourceChange).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole('menuitemradio', { name: /Sonnet/ }));
		expect(onModelChange).toHaveBeenCalledWith('sonnet');
		expect(onSourceChange).toHaveBeenCalledWith({ type: 'provider' });
	});

	it('switches CLI mid-thread, parks the outgoing session, and queues typed pendingProviderHandoff without touching pendingMergedContext', () => {
		const session = makeSession({
			aiTabs: [
				{
					id: 'tab-1',
					agentSessionId: 'claude-sess-1',
					name: null,
					starred: false,
					pendingMergedContext: 'User merged summary must stay intact',
					logs: [
						{ id: 'u1', timestamp: 1, source: 'user', text: 'Investigate flaky test' },
						{ id: 'a1', timestamp: 2, source: 'stdout', text: 'It races on startup.' },
					],
					inputValue: '',
					stagedImages: [],
					createdAt: 1000,
					state: 'idle',
				},
			],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		render(<Picker session={session} />);

		fireEvent.click(trigger());
		expect(screen.getByRole('dialog', { name: 'What answers next' })).toBeInTheDocument();
		expect(screen.queryByText('Terminal')).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole('radio', { name: /Codex/i }));

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.toolType).toBe('codex');
		expect(updated.aiTabs[0].providerSessions?.['claude-code']?.agentSessionId).toBe(
			'claude-sess-1'
		);
		expect(updated.aiTabs[0].providerSessions?.['claude-code']?.parkedAtLogId).toBe('a1');
		expect(updated.aiTabs[0].providerSessions?.['claude-code']?.parkedAtTimestamp).toBe(2);
		expect(updated.aiTabs[0].agentSessionId).toBeNull();
		expect(updated.aiTabs[0].pendingMergedContext).toBe('User merged summary must stay intact');
		expect(updated.aiTabs[0].pendingProviderHandoff?.fromProvider).toBe('claude-code');
		expect(updated.aiTabs[0].pendingProviderHandoff?.toProvider).toBe('codex');
		expect(updated.aiTabs[0].pendingProviderHandoff?.context).toContain('Investigate flaky test');
		expect(updated.aiTabs[0].logs).toHaveLength(2);
	});

	it('preserves original fromProvider across A -> B -> C and only hands off intervening turns on A -> B -> A', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		// A (Claude) -> B (Codex)
		switchSessionProviderInline(session.id, 'codex');
		let current = useSessionStore.getState().sessions[0];
		expect(current.aiTabs[0].pendingProviderHandoff?.fromProvider).toBe('claude-code');
		expect(current.aiTabs[0].pendingProviderHandoff?.toProvider).toBe('codex');

		// B (Codex) -> C (OMP) before sending: keeps original fromProvider='claude-code'
		switchSessionProviderInline(session.id, 'omp');
		current = useSessionStore.getState().sessions[0];
		expect(current.aiTabs[0].pendingProviderHandoff?.fromProvider).toBe('claude-code');
		expect(current.aiTabs[0].pendingProviderHandoff?.toProvider).toBe('omp');

		// Simulate a turn sent under OMP, then switch back to Claude (A)
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id !== session.id
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t) => ({
								...t,
								pendingProviderHandoff: undefined,
								logs: [
									...t.logs,
									{ id: 'u2', timestamp: 3, source: 'user', text: 'OMP added a guard' },
									{ id: 'a2', timestamp: 4, source: 'stdout', text: 'Guard added in auth.ts' },
								],
							})),
						}
			)
		);
		switchSessionProviderInline(session.id, 'claude-code');
		current = useSessionStore.getState().sessions[0];
		// Claude resumed its parked session, and only gets the intervening OMP turns in handoff
		expect(current.aiTabs[0].agentSessionId).toBe('claude-sess-1');
		expect(current.aiTabs[0].pendingProviderHandoff?.context).toContain('OMP added a guard');
		expect(current.aiTabs[0].pendingProviderHandoff?.context).not.toContain(
			'Investigate flaky test'
		);
	});

	it('claims pendingProviderHandoff only for matching destination and restores on spawn failure', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		switchSessionProviderInline(session.id, 'codex');

		// Matching provider consumes it
		const matched = takePendingProviderHandoff(session.id, 'tab-1', 'codex', 'Hello');
		expect(matched.claimed?.toProvider).toBe('codex');
		expect(matched.prompt).toContain('Investigate flaky test');
		expect(matched.prompt).toContain('Hello');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff).toBeUndefined();

		// Restoring after spawn error puts it back
		restorePendingProviderHandoff(session.id, 'tab-1', matched.claimed);
		expect(
			useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff?.toProvider
		).toBe('codex');

		// Mismatched provider leaves the pending handoff intact instead of wiping it
		const mismatched = takePendingProviderHandoff(session.id, 'tab-1', 'claude-code', 'Hello');
		expect(mismatched.claimed).toBeUndefined();
		expect(mismatched.prompt).toBe('Hello');
		expect(
			useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff?.toProvider
		).toBe('codex');

		// If a turn fails after spawn before receiving an agentSessionId, settling restores the handoff
		takePendingProviderHandoff(session.id, 'tab-1', 'codex', 'Hello again');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff).toBeUndefined();
		settleInFlightProviderHandoff(session.id, 'tab-1', false);
		expect(
			useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff?.toProvider
		).toBe('codex');
	});

	it('does not advance parked boundary on an empty visit and falls back to timestamp if parkedAtLogId was trimmed', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		// A (Claude) -> B (Codex)
		switchSessionProviderInline(session.id, 'codex');
		// Simulate a turn on Codex
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id !== session.id
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t) => ({
								...t,
								agentSessionId: 'codex-sess-1',
								pendingProviderHandoff: undefined,
								logs: [
									...t.logs,
									{ id: 'u2', timestamp: 10, source: 'user', text: 'Codex fixed the race' },
									{ id: 'a2', timestamp: 11, source: 'stdout', text: 'Race is fixed.' },
								],
							})),
						}
			)
		);

		// Visit A (Claude) WITHOUT sending, then switch away to B (Codex), then return to A (Claude)
		switchSessionProviderInline(session.id, 'claude-code');
		switchSessionProviderInline(session.id, 'codex');
		// Simulate persistence trimming away Claude's parkedAtLogId ('a1') while keeping newer logs
		useSessionStore.getState().setSessions((prev) =>
			prev.map((s) =>
				s.id !== session.id
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t) => ({
								...t,
								logs: t.logs.filter((l) => l.id !== 'u1' && l.id !== 'a1'),
							})),
						}
			)
		);
		switchSessionProviderInline(session.id, 'claude-code');
		const current = useSessionStore.getState().sessions[0];
		expect(current.aiTabs[0].pendingProviderHandoff?.context).toContain('Codex fixed the race');
	});

	it('rejects inline CLI switching at the service boundary for terminal sessions', () => {
		const terminalSession = makeSession({
			id: 'term-1',
			toolType: 'terminal',
		});
		useSessionStore.setState({ sessions: [terminalSession], activeSessionId: terminalSession.id });
		const res = switchSessionProviderInline('term-1', 'codex');
		expect(res.switched).toBe(false);
		expect(res.blockedReason).toBeTruthy();
		expect(useSessionStore.getState().sessions[0].toolType).toBe('terminal');
	});

	it('disables switching while a turn is busy', () => {
		const busy = makeSession({ state: 'busy' });
		useSessionStore.setState({ sessions: [busy], activeSessionId: busy.id });

		render(<Picker session={busy} />);

		fireEvent.click(trigger());
		expect(screen.getByRole('radio', { name: /Codex/i })).toBeDisabled();
	});

	it('lets the user star another CLI as default without switching the active thread', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		render(<Picker session={session} />);

		fireEvent.click(trigger());
		fireEvent.click(screen.getByRole('button', { name: /Set Codex as default CLI/i }));

		expect(useStudioThreadsStore.getState().defaultCli).toBe('codex');
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
	});

	it('blocks inline CLI switching for hosted agents in both service and pill', () => {
		const hosted = makeSession({
			id: 'hosted-1',
			liftedTo: { peer: 'peer-1', agentId: 'a-1', at: 1000 },
		});
		useSessionStore.setState({ sessions: [hosted], activeSessionId: hosted.id });

		const res = switchSessionProviderInline(hosted.id, 'codex');
		expect(res.switched).toBe(false);
		expect(res.blockedReason).toMatch(/host machine/i);
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');

		render(<Picker session={hosted} />);
		fireEvent.click(trigger());
		expect(screen.getByRole('radio', { name: /Codex/i })).toBeDisabled();
	});

	it('peeks and consumes pendingProviderHandoff cleanly for managed queue dispatch', () => {
		const session = makeSession({
			aiTabs: [
				{
					...makeSession().aiTabs[0],
					agentSessionId: 'claude-sess-1',
					logs: [{ id: 'u1', timestamp: 1000, source: 'user', text: 'Check logs' }],
				},
			],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		switchSessionProviderInline(session.id, 'codex');

		const peeked = peekPendingProviderHandoff(session.id, 'tab-1', 'codex', 'Continue');
		expect(peeked.claimed).toBeDefined();
		expect(peeked.prompt).toContain('Check logs');
		// Peek leaves handoff persisted so main-process intent verification sees the exact same prompt
		const persisted = useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff;
		expect(persisted).toBeDefined();
		expect(prependProviderHandoff('Continue', persisted, 'codex')).toBe(peeked.prompt);

		consumePendingProviderHandoff(session.id, 'tab-1', peeked.claimed);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].pendingProviderHandoff).toBeUndefined();
	});

	it('separates local, SSH, and hosted conversation project groups sharing a folder path', () => {
		const localThread = makeSession({ id: 'loc-1', cwd: '/srv/app', projectRoot: '/srv/app' });
		const sshThread = makeSession({
			id: 'ssh-1',
			cwd: '/srv/app',
			projectRoot: '/srv/app',
			sshRemoteId: 'prod-box',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'prod-box' },
		});
		const hostedThread = makeSession({
			id: 'host-1',
			cwd: '/srv/app',
			projectRoot: '/srv/app',
			liftedTo: { peer: 'peer-1', agentId: 'a-2', at: 1000 },
		});

		const groups = groupConversationsByProject([localThread, sshThread, hostedThread], []);
		expect(groups).toHaveLength(3);
		const localGroup = groups.find((g) => !g.sshRemoteId && !g.hostedHostId);
		const sshGroup = groups.find((g) => g.sshRemoteId === 'prod-box');
		const hostedGroup = groups.find((g) => g.hostedHostId === 'peer-1');
		expect(localGroup?.canCreateQuickThread).toBe(true);
		expect(sshGroup?.canCreateQuickThread).toBe(true);
		expect(hostedGroup?.canCreateQuickThread).toBe(false);
	});

	it('blocks inline switching while a closed orphaned tab is busy or has queued work', () => {
		const busyOrphan = makeSession({
			orphanedThinkingTabs: [{ ...makeSession().aiTabs[0], id: 'orphan-1', state: 'busy' }],
		});
		expect(inlineProviderSwitchBlocker(busyOrphan)).toContain('Wait for the current reply');

		const queuedOrphan = makeSession({
			orphanedThinkingTabs: [{ ...makeSession().aiTabs[0], id: 'orphan-2', state: 'idle' }],
			executionQueue: [
				{
					id: 'q-1',
					type: 'message',
					text: 'Follow up',
					tabId: 'orphan-2',
					timestamp: 1000,
				},
			],
		});
		expect(inlineProviderSwitchBlocker(queuedOrphan)).toContain('closed tabs');
	});

	it('deduplicates in-flight SSH scans and does not restart detection while streaming updates session', async () => {
		clearRemoteProviderCache();
		let resolveDetect!: (agents: any[]) => void;
		const detectMock = vi.fn(
			() =>
				new Promise<any[]>((resolve) => {
					resolveDetect = resolve;
				})
		);
		const prevMaestro = (window as any).maestro;
		(window as any).maestro = {
			...prevMaestro,
			agents: { ...(prevMaestro?.agents ?? {}), detect: detectMock },
		};
		try {
			const p1 = detectAgentsForSshRemote('ssh-box-1');
			const p2 = detectAgentsForSshRemote('ssh-box-1');
			expect(detectMock).toHaveBeenCalledTimes(1);

			const sshSession = makeSession({
				sshRemoteId: 'ssh-box-1',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'ssh-box-1' },
			});
			const { rerender } = render(<Picker session={sshSession} />);
			// Streaming creates a new session object with updated logs on the same SSH host.
			rerender(
				<Picker
					session={{
						...sshSession,
						aiTabs: [
							{
								...sshSession.aiTabs[0],
								logs: [
									...sshSession.aiTabs[0].logs,
									{ id: 's1', timestamp: 9, source: 'stdout', text: 'chunk' },
								],
							},
						],
					}}
				/>
			);
			expect(detectMock).toHaveBeenCalledTimes(1);

			resolveDetect([{ id: 'codex', name: 'Codex', available: true }]);
			await expect(p1).resolves.toHaveLength(1);
			await expect(p2).resolves.toHaveLength(1);
		} finally {
			(window as any).maestro = prevMaestro;
			clearRemoteProviderCache();
		}
	});
});
