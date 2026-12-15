/**
 * Declarative domain-command WebSocket handlers.
 *
 * Consolidates the 9 validated single-verb command forwarders (snooze, closed tabs,
 * recall, message pins, account switching, auto-run steering, diff review, windows,
 * and throughput gauge) built on `createDomainCommandHandler`.
 */

import { parseAccountCommandRequest } from '../../../../shared/agentAccountCommands';
import { parseSteeringCommandRequest } from '../../../../shared/autoRunSteeringCommands';
import { parseProgrammeCommandRequest } from '../../../../shared/autoRunProgrammeCommands';
import { parseClosedTabCommandRequest } from '../../../../shared/closedTabCommands';
import { parseDiffReviewCommandRequest } from '../../../../shared/diffReviewCommands';
import { parseMessagePinCommandRequest } from '../../../../shared/messagePinCommands';
import {
	MESSAGE_DELETE_COMMAND,
	MESSAGE_DELETE_RESULT,
	parseMessageDeleteRequest,
} from '../../../../shared/messageDeletion';
import { parseRecallCommandRequest } from '../../../../shared/recallCommands';
import { parseSnoozeCommandRequest } from '../../../../shared/snoozeCommands';
import { parseThroughputGaugeCommandRequest } from '../../../../shared/throughputGaugeCommands';
import { parseWindowCommandRequest } from '../../../../shared/windowCommands';
import {
	NAVIGATE_COMMAND,
	NAVIGATE_COMMAND_RESULT,
	parseNavigateRequest,
} from '../../../../shared/interfaceNavigation';
import { createDomainCommandHandler, type MessageHandlerFn } from './shared';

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
		notConfiguredError: 'Recall is not configured',
		errorLabel: 'Recall',
		getSessionId: (request) => (request.action === 'open' ? request.agentId : undefined),
		logLine: (request) =>
			request.action === 'search'
				? `[Web] Received recall_command: action=search, agents=${request.agentIds?.length ?? 'all'}, limit=${request.limit ?? '-'}`
				: `[Web] Received recall_command: action=open, session=${request.agentId}, tab=${request.tabId}`,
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
