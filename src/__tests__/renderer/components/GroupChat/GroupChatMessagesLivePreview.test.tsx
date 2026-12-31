import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { GroupChatMessages } from '../../../../renderer/components/GroupChatMessages';
import {
	noteSkippedParticipantLiveOutput,
	useGroupChatStore,
} from '../../../../renderer/stores/groupChatStore';
import { MODERATOR_LIVE_OUTPUT_NAME } from '../../../../shared/group-chat-types';
import { resetStore } from '../../../helpers/resetStores';
import { mockTheme } from '../../../helpers/mockTheme';

describe('GroupChatMessages inline live stream preview', () => {
	beforeEach(() => {
		resetStore(useGroupChatStore);
	});

	afterEach(() => {
		resetStore(useGroupChatStore);
	});

	it('parses raw Claude JSONL participant output into readable progress without leaking raw JSON', () => {
		const rawJsonl = [
			JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/src/auth.ts' } },
						{ type: 'text', text: 'Verified token expiry logic and updated tests.' },
					],
				},
			}),
		].join('\n');

		act(() => {
			useGroupChatStore.setState({
				participantStates: new Map([['Backend', 'working']]),
				participantLiveOutput: new Map([['chat-1:Backend', rawJsonl]]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText('Working: @Backend...')).toBeTruthy();
		expect(screen.getByText(/Verified token expiry logic and updated tests\./)).toBeTruthy();
		expect(screen.queryByText(/"type":"assistant"/)).toBeNull();
	});

	it('parses moderator JSONL output and strips !autorun directive lines without dropping surrounding text', () => {
		const moderatorJsonl = [
			JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{
							type: 'text',
							text: 'Dispatching checks now.\n!autorun @Backend:verify.md\nWaiting for results.',
						},
					],
				},
			}),
		].join('\n');

		act(() => {
			useGroupChatStore.setState({
				participantLiveOutput: new Map([[`chat-1:${MODERATOR_LIVE_OUTPUT_NAME}`, moderatorJsonl]]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="moderator-thinking"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText('Moderator is thinking...')).toBeTruthy();
		expect(screen.getByText(/Dispatching checks now\./)).toBeTruthy();
		expect(screen.getByText(/Waiting for results\./)).toBeTruthy();
		expect(screen.queryByText(/!autorun/)).toBeNull();
		expect(screen.queryByText(/"type":"assistant"/)).toBeNull();
	});

	it('hides incomplete !autorun command prefixes while streaming', () => {
		const partialJsonl = JSON.stringify({
			type: 'assistant',
			message: {
				content: [{ type: 'text', text: 'Preparing launch...\n!autorun @' }],
			},
		});

		act(() => {
			useGroupChatStore.setState({
				participantLiveOutput: new Map([[`chat-1:${MODERATOR_LIVE_OUTPUT_NAME}`, partialJsonl]]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="moderator-thinking"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText(/Preparing launch\.\.\./)).toBeTruthy();
		expect(screen.queryByText(/!autorun/)).toBeNull();
	});

	it('excludes internal thinking blocks and Bash tool calls from inline previews and supports Codex JSONL', () => {
		const moderatorJsonl = [
			JSON.stringify({
				type: 'assistant',
				message: {
					content: [
						{ type: 'thinking', thinking: 'SECRET_INTERNAL_REASONING' },
						{
							type: 'tool_use',
							name: 'Bash',
							input: { command: 'curl -H "Authorization: secret"' },
						},
						{ type: 'text', text: 'Checking status now.\n!autor' },
					],
				},
			}),
		].join('\n');

		act(() => {
			useGroupChatStore.setState({
				participantLiveOutput: new Map([[`chat-1:${MODERATOR_LIVE_OUTPUT_NAME}`, moderatorJsonl]]),
			});
		});

		const { unmount } = render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="moderator-thinking"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
				moderatorOnly={true}
			/>
		);

		expect(screen.getByText(/Checking status now\./)).toBeTruthy();
		expect(screen.queryByText(/SECRET_INTERNAL_REASONING/)).toBeNull();
		expect(screen.queryByText(/Authorization: secret/)).toBeNull();
		expect(screen.queryByText(/!autor/)).toBeNull();
		unmount();

		const codexJsonl = JSON.stringify({
			type: 'item.completed',
			item: { type: 'agent_message', text: 'Codex review complete.' },
		});
		act(() => {
			useGroupChatStore.setState({
				participantStates: new Map([['Frontend', 'working']]),
				participantLiveOutput: new Map([['chat-1:Frontend', codexJsonl]]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText(/Codex review complete\./)).toBeTruthy();
	});

	it('discards oversized (>50KB) incomplete JSONL records without leaking fragments and shows the latest tail of long replies', () => {
		const bigToolResult =
			'{"type":"user","message":{"content":[{"type":"tool_result","content":"SECRET_CREDENTIAL_' +
			'x'.repeat(55000);
		act(() => {
			useGroupChatStore.getState().appendParticipantLiveOutput('chat-1:Backend', bigToolResult);
			useGroupChatStore
				.getState()
				.appendParticipantLiveOutput('chat-1:Backend', 'MORE_SECRET"}]}}\n');
			useGroupChatStore.setState({
				participantStates: new Map([['Backend', 'working']]),
			});
		});

		const { unmount } = render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);
		expect(screen.queryByText(/SECRET_CREDENTIAL/)).toBeNull();
		expect(screen.queryByText(/MORE_SECRET/)).toBeNull();
		unmount();

		const longReply = `${'A'.repeat(2500)} LATEST_PROGRESS_MARKER_999`;
		const longJsonl = JSON.stringify({
			type: 'assistant',
			message: { content: [{ type: 'text', text: longReply }] },
		});
		act(() => {
			useGroupChatStore.setState({
				participantLiveOutput: new Map([['chat-1:Backend', longJsonl]]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);
		expect(screen.getByText(/LATEST_PROGRESS_MARKER_999/)).toBeTruthy();
	});

	it('discards partial mid-JSONL fragments after switching into a chat mid-record', () => {
		// Stream starts while another chat is active (no trailing newline yet)
		noteSkippedParticipantLiveOutput(
			'chat-1:Backend',
			'{"type":"user","message":{"content":[{"type":"tool_result","content":"HIDDEN_TOOL_'
		);

		act(() => {
			useGroupChatStore
				.getState()
				.appendParticipantLiveOutput(
					'chat-1:Backend',
					'RESULT_FRAGMENT"}]}}\n{"type":"assistant","message":{"content":[{"type":"text","text":"Clean resumed progress."}]}}\n'
				);
			useGroupChatStore.setState({
				participantStates: new Map([['Backend', 'working']]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText(/Clean resumed progress\./)).toBeTruthy();
		expect(screen.queryByText(/RESULT_FRAGMENT/)).toBeNull();
	});

	it('drops an incomplete stored JSONL prefix when its ending arrives while the chat is inactive', () => {
		// Active chat receives only the opening prefix of a JSONL line
		act(() => {
			useGroupChatStore
				.getState()
				.appendParticipantLiveOutput('chat-1:Backend', '{"type":"assistant","message":');
		});

		// User switches away and the remainder arrives ending with a newline
		noteSkippedParticipantLiveOutput(
			'chat-1:Backend',
			'{"content":[{"type":"text","text":"missed while away"}]}}\n'
		);

		// User switches back and a fresh JSONL record arrives
		act(() => {
			useGroupChatStore
				.getState()
				.appendParticipantLiveOutput(
					'chat-1:Backend',
					'{"type":"assistant","message":{"content":[{"type":"text","text":"Fresh progress after return."}]}}\n'
				);
			useGroupChatStore.setState({
				participantStates: new Map([['Backend', 'working']]),
			});
		});

		render(
			<GroupChatMessages
				theme={mockTheme}
				chatId="chat-1"
				messages={[]}
				participants={[]}
				state="agent-working"
				moderatorName="Moderator"
				moderatorAgentId="claude-code"
			/>
		);

		expect(screen.getByText(/Fresh progress after return\./)).toBeTruthy();
	});
});
