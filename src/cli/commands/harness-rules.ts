// Harness rules command - the signed Claude TUI dialog fixes the app downloads
// from runmaestro.ai (see src/main/harness-rules/harness-rules-service.ts and
// docs/agent-guides/HARNESS-RULES.md).
//
//   status   the setting, whether updates run and why, the pack in force, the
//            rules applied for the installed Claude Code, the last check
//   check    check for a newer pack now, then report
//   enable   turn harness rule updates on (the Settings toggle)
//   disable  turn them off; the stored pack is deleted

import { withMaestroClient } from '../services/maestro-client';
import { formatError, formatSuccess, colorize } from '../output/formatter';
import { formatRelativeTime } from '../../shared/formatters';
import {
	harnessRulesInactiveText,
	type HarnessRulesCheckOutcome,
	type HarnessRulesFetchResult,
	type HarnessRulesStatus,
} from '../../shared/harness-rules/status';

/** A check fetches two small files with a 20 s budget each. */
const CHECK_TIMEOUT_MS = 60 * 1000;

export type HarnessRulesAction = 'status' | 'check' | 'enable' | 'disable';

interface HarnessRulesOptions {
	json?: boolean;
}

function fail(message: string, json?: boolean): never {
	if (json) console.log(JSON.stringify({ success: false, error: message }));
	else console.error(formatError(message));
	process.exit(1);
}

function describeFetch(fetch: HarnessRulesFetchResult): string {
	const serial = fetch.serial === null ? 'built-in rules' : `pack #${fetch.serial}`;
	const detail = fetch.detail ? ` (${fetch.detail})` : '';
	return `${fetch.outcome}${detail}, ${serial} in force, ${formatRelativeTime(fetch.at)}${fetch.forced ? ', forced' : ''}`;
}

function printStatus(status: HarnessRulesStatus): void {
	console.log(`Setting:   ${status.setting ? 'on' : 'off'}`);
	console.log(
		`Updates:   ${status.effective.active ? colorize('green', 'running') : harnessRulesInactiveText(status.effective.reason)}`
	);
	if (status.pack) {
		console.log(
			`Pack:      #${status.pack.serial} (key ${status.pack.keyId}), issued ${status.pack.issuedAt}, expires ${status.pack.expiresAt}`
		);
	} else {
		console.log(
			`Pack:      none in force, built-in rules only${status.packProblem ? ` (stored pack: ${status.packProblem})` : ''}`
		);
	}
	console.log(`Claude:    ${status.claudeVersion ?? 'unknown'}`);
	const downloaded = new Set(status.downloadedRuleIds);
	console.log(
		`Rules:     ${status.ruleIds.map((id) => (downloaded.has(id) ? `${id} (downloaded)` : id)).join(', ')}`
	);
	console.log(`Last check: ${status.lastFetch ? describeFetch(status.lastFetch) : 'never'}`);
	if (status.nextCheckAt) {
		console.log(`Next check: ${new Date(status.nextCheckAt).toLocaleString()}`);
	}
}

async function send<T>(
	message: Record<string, unknown> & { type: string },
	responseType: string,
	timeoutMs?: number
): Promise<T> {
	return withMaestroClient((client) =>
		client.sendCommand<T & { type: string }>(message, responseType, timeoutMs)
	);
}

export async function harnessRules(
	action: HarnessRulesAction,
	options: HarnessRulesOptions
): Promise<void> {
	type Reply = {
		success: boolean;
		error?: string;
		status?: HarnessRulesStatus;
		outcome?: HarnessRulesCheckOutcome;
	};
	let reply: Reply;
	try {
		if (action === 'status') {
			reply = await send<Reply>({ type: 'harness_rules_status' }, 'harness_rules_status_result');
		} else if (action === 'check') {
			reply = await send<Reply>(
				{ type: 'harness_rules_check' },
				'harness_rules_check_result',
				CHECK_TIMEOUT_MS
			);
		} else {
			reply = await send<Reply>(
				{ type: 'harness_rules_set_enabled', enabled: action === 'enable' },
				'harness_rules_set_enabled_result'
			);
		}
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), options.json);
	}
	if (!reply.success) fail(reply.error || `harness-rules ${action} failed`, options.json);

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				...(reply.outcome ? { outcome: reply.outcome } : {}),
				...(reply.status ? { status: reply.status } : {}),
			})
		);
	} else {
		if (action === 'enable' || action === 'disable') {
			console.log(
				formatSuccess(`Harness rule updates turned ${action === 'enable' ? 'on' : 'off'}`)
			);
		}
		if (reply.outcome) {
			console.log(
				reply.outcome.ran
					? `Check: ${describeFetch(reply.outcome.result)}`
					: `Did not check: ${reply.outcome.reason}`
			);
			console.log('');
		}
		if (reply.status) printStatus(reply.status);
	}
	// A check that was refused or failed exits 2, so a script can tell it from a CLI error.
	if (
		action === 'check' &&
		reply.outcome &&
		(!reply.outcome.ran ||
			reply.outcome.result.outcome === 'error' ||
			reply.outcome.result.outcome === 'rejected')
	) {
		process.exit(2);
	}
}
