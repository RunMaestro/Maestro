import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { AgentErrorModal } from '../../../renderer/components/AgentErrorModal';
import { useModalHandlers } from '../../../renderer/hooks/modal/useModalHandlers';
import { registerMessageResend } from '../../../renderer/services/failedMessageRetry';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AgentError } from '../../../shared/types';
import { createMockAITab, createMockSession } from '../../helpers';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/contexts/GitStatusContext', () => ({
	useGitBranch: () => ({ getBranchInfo: () => undefined }),
	useGitDetail: () => ({ getFileDetails: () => undefined, refreshGitStatus: vi.fn() }),
	useGitFileStatus: () => ({ getFileCount: () => 0 }),
}));
vi.mock('../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

const error: AgentError = {
	type: 'agent_crashed',
	message: 'It stopped',
	recoverable: true,
	agentId: 'claude-code',
	timestamp: 5,
};
const said = (id: string, text: string) => ({ id, source: 'user' as const, text, timestamp: 1 });

describe('Try Again in the failure details, in Studio', () => {
	const resend = vi.fn();
	beforeEach(() => {
		resend.mockReset();
		registerMessageResend(resend);
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	});
	afterEach(() => {
		registerMessageResend(null);
		useModalStore.getState().closeModal('agentError');
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: false } }));
	});

	it('sends the message of the failure it shows, not of the thread that is open', () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'failed',
					agentError: error,
					agentErrorTabId: 'broken',
					aiTabs: [
						createMockAITab({ id: 'fine', logs: [said('1', 'Something else')] }),
						createMockAITab({
							id: 'broken',
							agentError: error,
							logs: [{ ...said('2', 'Rotate the keys'), typed: true }],
						}),
					],
					activeTabId: 'fine',
				}),
				createMockSession({
					id: 'open',
					aiTabs: [createMockAITab({ id: 'other', logs: [said('3', 'Delete the branch')] })],
					activeTabId: 'other',
				}),
			],
			activeSessionId: 'open',
		});
		useModalStore.getState().openModal('agentError', { sessionId: 'failed' });
		const handlers = renderHook(() => useModalHandlers({ current: null }, { current: null }));
		render(
			<AgentErrorModal
				theme={mockTheme}
				error={error}
				recoveryActions={handlers.result.current.recoveryActions}
				onDismiss={vi.fn()}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

		expect(resend).toHaveBeenCalledTimes(1);
		expect(resend).toHaveBeenCalledWith('Rotate the keys', undefined, {
			sessionId: 'failed',
			tabId: 'broken',
			typed: true,
		});
		// Not cleared here: the send may still be refused, and clears it once it is accepted.
		expect(useSessionStore.getState().sessions[0].aiTabs[1].agentError).toBe(error);
		expect(useModalStore.getState().isOpen('agentError')).toBe(false);
	});

	it('shows the failure of the open tab, though another tab failed later', () => {
		const first = { ...error, message: 'The first tab stopped', timestamp: 4 };
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'failed',
					agentError: error,
					agentErrorTabId: 'later',
					aiTabs: [
						createMockAITab({ id: 'first', agentError: first, logs: [said('1', 'Plan it')] }),
						createMockAITab({ id: 'later', agentError: error, logs: [said('2', 'Ship it')] }),
					],
					activeTabId: 'first',
				}),
			],
			activeSessionId: 'failed',
		});
		const { result } = renderHook(() => useModalHandlers({ current: null }, { current: null }));
		act(() => result.current.handleShowAgentErrorModal());
		expect(result.current.effectiveAgentError?.message).toBe('The first tab stopped');
		act(() => result.current.recoveryActions.find((a) => a.id === 'restart-agent')!.onClick());
		expect(resend).toHaveBeenCalledWith('Plan it', undefined, {
			sessionId: 'failed',
			tabId: 'first',
		});

		act(() => result.current.handleShowAgentErrorModal());
		act(() => result.current.recoveryActions.find((a) => a.id === 'new-session')!.onClick());
		const [failed] = useSessionStore.getState().sessions;
		expect(failed.aiTabs.map((tab) => tab.agentError?.message)).toEqual([
			undefined,
			'It stopped',
			undefined,
		]);
	});

	it("runs a group chat's own recovery and sends nothing", () => {
		const clear = vi.fn();
		render(
			<AgentErrorModal
				theme={mockTheme}
				error={error}
				recoveryActions={[{ id: 'retry', label: 'Try Again', primary: true, onClick: clear }]}
				onDismiss={vi.fn()}
			/>
		);
		fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
		expect(clear).toHaveBeenCalledTimes(1);
		expect(resend).not.toHaveBeenCalled();
	});
});
