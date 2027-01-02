/**
 * Declarative domain-command WebSocket handlers.
 *
 * Consolidates the validated single-verb command forwarders (snooze, closed tabs,
 * recall, message pins, drafts, chat shell commands, account switching, auto-run
 * steering, diff review, windows, and throughput gauge) built on
 * `createDomainCommandHandler`.
 */

import {
	AGENT_ERROR_CLEAR_COMMAND,
	AGENT_ERROR_CLEAR_RESULT,
	parseAgentErrorClearRequest,
} from '../../../../shared/agentErrorClear';
import { parseAccountCommandRequest } from '../../../../shared/agentAccountCommands';
import { parseSteeringCommandRequest } from '../../../../shared/autoRunSteeringCommands';
import { parseProgrammeCommandRequest } from '../../../../shared/autoRunProgrammeCommands';
import { parseAchievementCardCommandRequest } from '../../../../shared/achievementCardCommands';
import { parseAutoDriveFilterCommandRequest } from '../../../../shared/autoDriveFilterCommand';
import { parseClosedTabCommandRequest } from '../../../../shared/closedTabCommands';
import { parseDiffReviewCommandRequest } from '../../../../shared/diffReviewCommands';
import { parseDraftCommandRequest } from '../../../../shared/draftCommands';
import { parseChatShellCommandRequest } from '../../../../shared/chatShellCommands';
import { parseDeclinedStepCommandRequest } from '../../../../shared/declinedStepCommands';
import { parseMessagePinCommandRequest } from '../../../../shared/messagePinCommands';
import {
	MESSAGE_DELETE_COMMAND,
	MESSAGE_DELETE_RESULT,
	parseMessageDeleteRequest,
} from '../../../../shared/messageDeletion';
import { parseRecallCommandRequest } from '../../../../shared/recallCommands';
import {
	SESSION_REFRESH_COMMAND,
	SESSION_REFRESH_RESULT,
	parseSessionRefreshRequest,
} from '../../../../shared/sessionRefresh';
import { parseSnoozeCommandRequest } from '../../../../shared/snoozeCommands';
import { parseThroughputGaugeCommandRequest } from '../../../../shared/throughputGaugeCommands';
import { parseWindowCommandRequest } from '../../../../shared/windowCommands';
import {
	NAVIGATE_COMMAND,
	NAVIGATE_CLI_ONLY_ACTIONS,
	NAVIGATE_COMMAND_RESULT,
	parseNavigateRequest,
} from '../../../../shared/interfaceNavigation';
import { createDomainCommandHandler, type MessageHandlerFn } from './shared';

const handleDraftCommand = createDomainCommandHandler({
	resultType: 'draft_command_result',
	parse: parseDraftCommandRequest,
	callbackKey: 'draftCommand',
	notConfiguredError: 'Drafts are not configured',
	errorLabel: 'Draft',
	getSessionId: (request) => request.sessionId,
	logLine: (request) =>
		`[Web] Received draft_command: action=${request.action}, session=${request.sessionId ?? 'all'}, tabs=${request.all ? 'all' : (request.tabIds?.length ?? 0)}`,
});

export const DOMAIN_COMMAND_HANDLERS: Record<string, MessageHandlerFn> = {
	snooze_command: createDomainCommandHandler({
		resultType: 'snooze_command_result',
		parse: parseSnoozeCommandRequest,
		callbackKey: 'snoozeCommand',
		notConfiguredError: 'Snooze is not configured',
		errorLabel: 'Snooze',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received snooze_command: action=${request.action}, session=${request.sessionId ?? 'all'}, target=${request.targetId ?? '-'}`,
	}),

	closed_tab_command: createDomainCommandHandler({
		resultType: 'closed_tab_command_result',
		parse: parseClosedTabCommandRequest,
		callbackKey: 'closedTabCommand',
		notConfiguredError: 'Reopening closed tabs is not configured',
		errorLabel: 'Closed-tab',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received closed_tab_command: action=${request.action}, session=${request.sessionId}, index=${request.index ?? '-'}, tab=${request.tabId ?? '-'}`,
	}),

	recall_command: createDomainCommandHandler({
		resultType: 'recall_command_result',
		parse: parseRecallCommandRequest,
		callbackKey: 'recallCommand',
		notConfiguredError: 'Search is not configured',
		errorLabel: 'Search command',
		getSessionId: (request) => ('agentId' in request ? request.agentId : undefined),
		logLine: (request) =>
			request.action === 'search'
				? `[Web] Received recall_command: action=search, agents=${request.agentIds?.length ?? 'all'}, scope=${request.scope ?? 'all'}, limit=${request.limit ?? '-'}`
				: request.action === 'recent'
					? `[Web] Received recall_command: action=recent, clear=${request.clear === true}`
					: `[Web] Received recall_command: action=${request.action}, session=${request.agentId}, tab=${request.action === 'open' ? request.tabId : request.tab}`,
	}),

	message_pin_command: createDomainCommandHandler({
		resultType: 'message_pin_command_result',
		parse: parseMessagePinCommandRequest,
		callbackKey: 'messagePinCommand',
		notConfiguredError: 'Message pins are not configured',
		errorLabel: 'Pin',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received message_pin_command: action=${request.action}, session=${request.sessionId}, tab=${request.tabId}`,
	}),

	auto_drive_filter_command: createDomainCommandHandler({
		resultType: 'auto_drive_filter_command_result',
		parse: parseAutoDriveFilterCommandRequest,
		callbackKey: 'autoDriveFilterCommand',
		notConfiguredError: 'Auto Drive filters are not configured',
		errorLabel: 'Auto Drive filter',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received auto_drive_filter_command: action=${request.action}, session=${request.sessionId}`,
	}),

	declined_step_command: createDomainCommandHandler({
		resultType: 'declined_step_command_result',
		parse: parseDeclinedStepCommandRequest,
		callbackKey: 'declinedStepCommand',
		notConfiguredError: 'Declined steps are not configured',
		errorLabel: 'Declined step',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received declined_step_command: action=${request.action}, session=${request.sessionId}, tab=${request.tabId}`,
	}),

	[MESSAGE_DELETE_COMMAND]: createDomainCommandHandler({
		resultType: MESSAGE_DELETE_RESULT,
		parse: parseMessageDeleteRequest,
		callbackKey: 'deleteMessage',
		notConfiguredError: 'Deleting messages is not configured',
		errorLabel: 'Delete',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received delete_message: session=${request.sessionId}, tab=${request.tabId}`,
	}),

	[SESSION_REFRESH_COMMAND]: createDomainCommandHandler({
		resultType: SESSION_REFRESH_RESULT,
		parse: parseSessionRefreshRequest,
		callbackKey: 'refreshSession',
		notConfiguredError: 'Refreshing sessions is not configured',
		errorLabel: 'Session',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received refresh_session: session=${request.sessionId}, tab=${request.tabId}`,
	}),

	[AGENT_ERROR_CLEAR_COMMAND]: createDomainCommandHandler({
		resultType: AGENT_ERROR_CLEAR_RESULT,
		parse: parseAgentErrorClearRequest,
		callbackKey: 'clearAgentErrors',
		notConfiguredError: 'Clearing agent errors is not configured',
		errorLabel: 'Clear-error',
		getSessionId: (request) => request.sessionId,
		logLine: (request) => `[Web] Received clear_agent_errors: session=${request.sessionId}`,
	}),

	draft_command: (ctx, client, message) => {
		if (
			message.action === 'attach' &&
			(client.cliAuthenticated !== true || client.federationPeer === true)
		) {
			ctx.send(client, {
				type: 'draft_command_result',
				requestId: message.requestId,
				success: false,
				error: 'Station attachments must come from the local Maestro CLI.',
			});
			return;
		}
		return handleDraftCommand(ctx, client, message);
	},

	// `maestro-cli dispatch --shell` / `shell`. Command text can carry secrets (tokens in
	// flags, env assignments), so only its length is logged.
	chat_shell_command: createDomainCommandHandler({
		resultType: 'chat_shell_command_result',
		parse: parseChatShellCommandRequest,
		callbackKey: 'chatShellCommand',
		notConfiguredError: 'Chat shell commands are not configured',
		errorLabel: 'Shell',
		getSessionId: (request) => request.sessionId,
		sessionNotFoundCode: 'SESSION_NOT_FOUND',
		logLine: (request) =>
			`[Web] Received chat_shell_command: action=${request.action}, session=${request.sessionId}, tab=${request.tabId ?? 'active'}, commandLength=${request.command?.length ?? 0}`,
	}),

	account_command: createDomainCommandHandler({
		resultType: 'account_command_result',
		parse: parseAccountCommandRequest,
		callbackKey: 'accountCommand',
		notConfiguredError: 'Account switching is not configured',
		errorLabel: 'Account',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received account_command: action=${request.action}, session=${request.sessionId}`,
	}),

	auto_run_steering_command: createDomainCommandHandler({
		resultType: 'auto_run_steering_command_result',
		parse: parseSteeringCommandRequest,
		callbackKey: 'autoRunSteeringCommand',
		notConfiguredError: 'Auto Run steering is not configured',
		errorLabel: 'Steering',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received auto_run_steering_command: action=${request.action}, session=${request.sessionId}`,
	}),

	auto_run_programme_command: createDomainCommandHandler({
		resultType: 'auto_run_programme_command_result',
		parse: parseProgrammeCommandRequest,
		callbackKey: 'autoRunProgrammeCommand',
		notConfiguredError: 'Auto Run programmes are not configured',
		errorLabel: 'Programme',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received auto_run_programme_command: action=${request.action}, session=${request.sessionId}`,
	}),

	achievement_card_command: createDomainCommandHandler({
		resultType: 'achievement_card_command_result',
		parse: parseAchievementCardCommandRequest,
		callbackKey: 'achievementCardCommand',
		notConfiguredError: 'The achievement card is not configured',
		errorLabel: 'Achievement card',
		logLine: (request) => `[Web] Received achievement_card_command: action=${request.action}`,
	}),

	diff_review_command: createDomainCommandHandler({
		resultType: 'diff_review_command_result',
		parse: parseDiffReviewCommandRequest,
		callbackKey: 'diffReviewCommand',
		notConfiguredError: 'Diff review is not configured',
		errorLabel: 'Diff review',
		getSessionId: (request) => request.sessionId,
		logLine: (request) =>
			`[Web] Received diff_review_command: action=${request.action}, session=${request.sessionId}`,
	}),

	window_command: createDomainCommandHandler({
		resultType: 'window_command_result',
		parse: parseWindowCommandRequest,
		callbackKey: 'windowCommand',
		notConfiguredError: 'Window commands are not configured',
		errorLabel: 'Window',
		logLine: (request) =>
			`[Web] Received window_command: action=${request.action}, target=${request.targetId ?? '-'}, to=${request.to ?? '-'}`,
	}),

	[NAVIGATE_COMMAND]: createDomainCommandHandler({
		resultType: NAVIGATE_COMMAND_RESULT,
		parse: parseNavigateRequest,
		cliOnlyActions: NAVIGATE_CLI_ONLY_ACTIONS,
		callbackKey: 'navigateCommand',
		notConfiguredError: 'Navigation is not configured',
		errorLabel: 'Navigate',
		logLine: (request) => `[Web] Received ${NAVIGATE_COMMAND}: action=${request.action}`,
	}),

	throughput_gauge_command: createDomainCommandHandler({
		resultType: 'throughput_gauge_command_result',
		parse: parseThroughputGaugeCommandRequest,
		callbackKey: 'throughputGaugeCommand',
		notConfiguredError: 'Throughput Gauge commands are not configured',
		errorLabel: 'Throughput Gauge',
		captureHandler: 'throughput_gauge_command',
		logLine: (request) =>
			`[Web] Received throughput_gauge_command: action=${request.action}${request.patch ? `, patch=${JSON.stringify(request.patch)}` : ''}`,
	}),
};
