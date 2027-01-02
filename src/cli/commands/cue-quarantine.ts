/**
 * `maestro-cli cue quarantine` (alias `cue susfactor`, its first name) - the
 * events a screen stopped: list them, allow one once, dismiss one, and read
 * which screen is in force. The CLI half of Dashboard > Waiting for you.
 *
 * Both detectors share it: the local prompt-injection screen and the optional
 * 0DIN SusFactor check. The storage and wire names still say SusFactor, which
 * is what an older app or CLI on the other end expects.
 */

import type { CueQuarantineDetector, CueSusFactorBlock } from '../../main/cue/cue-db';
import type {
	CueSusFactorActionResult,
	CueSusFactorListFilter,
} from '../../main/cue/policy/cue-policy-runtime';
import { formatCueInjectionScore } from '../../shared/cue/injection-screen';
import { summarizeCueScreen, type CueScreenStatus } from '../../shared/cue/screen-status';
import { ExitCode } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import {
	callCueBridge,
	callCuePolicyBackend,
	failUsage,
	runCueAction,
} from '../services/cue-policy-cli';

export interface CueQuarantineListOptions {
	session?: string;
	subscription?: string;
	all?: boolean;
	limit?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CueQuarantineAllowOptions {
	reason?: string;
	dispatch?: boolean;
	dataDir?: string;
	json?: boolean;
}

export interface CueQuarantineDismissOptions {
	reason?: string;
	dataDir?: string;
	json?: boolean;
}

const DETECTOR_NAMES: Record<CueQuarantineDetector, string> = {
	'injection-screen': 'local',
	susfactor: 'SusFactor',
};

/** `maestro-cli cue quarantine list [--session <id>] [--subscription <name>] [--all] [--limit <n>] [--json]` */
export async function cueQuarantineList(options: CueQuarantineListOptions): Promise<void> {
	const filter: CueSusFactorListFilter = {};
	if (options.session) filter.sessionId = options.session;
	if (options.subscription) filter.subscriptionName = options.subscription;
	if (!options.all) {
		filter.allowed = false;
		filter.dismissed = false;
	}
	if (options.limit !== undefined) {
		const n = Number(options.limit);
		if (!Number.isInteger(n) || n <= 0) {
			failUsage(`Invalid --limit "${options.limit}"`, options);
		}
		filter.limit = n;
	}

	await runCueAction(
		options,
		() =>
			callCuePolicyBackend<CueSusFactorBlock[]>(
				'cue_susfactor_list',
				{ filter },
				async ({ susFactor }) => susFactor.listBlocks(filter),
				{ dataDir: options.dataDir, json: options.json }
			),
		{
			json: (blocks, via) => ({ ok: true, via, count: blocks.length, blocks }),
			text: (blocks) => {
				if (blocks.length === 0) {
					console.log('No quarantined events.');
					return;
				}
				const rows = blocks.map((b) => [
					b.subscriptionId,
					b.subscriptionName,
					b.contentHash.slice(0, 16),
					DETECTOR_NAMES[b.detector],
					b.score === null ? '-' : formatCueInjectionScore(b.score),
					b.allowed ? 'allowed' : b.dismissed ? 'dismissed' : b.outcome,
					new Date(b.blockedAt).toISOString(),
				]);
				console.log(
					formatTextTable(
						['SUBSCRIPTION ID', 'SUBSCRIPTION', 'HASH', 'SCREEN', 'SCORE', 'STATUS', 'CREATED'],
						rows
					)
				);
			},
		}
	);
}

async function runQuarantineAction(
	kind: 'allow' | 'dismiss',
	subscriptionId: string,
	contentHash: string,
	options: CueQuarantineAllowOptions
): Promise<void> {
	const input = {
		subscriptionId,
		contentHash,
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		...(kind === 'allow' && options.dispatch ? { dispatch: true } : {}),
	};
	await runCueAction(
		options,
		() =>
			callCuePolicyBackend<CueSusFactorActionResult>(
				kind === 'allow' ? 'cue_susfactor_allow' : 'cue_susfactor_dismiss',
				{ input },
				async ({ susFactor }) =>
					kind === 'allow'
						? susFactor.allowBlock({ ...input, actorSurface: 'cli-offline' })
						: susFactor.dismissBlock({ ...input, actorSurface: 'cli-offline' }),
				{ dataDir: options.dataDir, json: options.json }
			),
		{
			json: (result, via) => ({ ...result, via }),
			text: (result) => {
				if (!result.ok) {
					console.error(
						`Error: No quarantined event (${subscriptionId}, ${contentHash}) was found.`
					);
					return;
				}
				if (kind === 'allow') {
					console.log(
						`Allowed quarantined event ${contentHash.slice(0, 16)} for ${subscriptionId}${result.policyReceiptId ? ` (receipt: ${result.policyReceiptId})` : ''}${result.dispatched ? ' [dispatched]' : ''}.`
					);
				} else {
					console.log(
						`Dismissed quarantined event ${contentHash.slice(0, 16)} for ${subscriptionId}.`
					);
				}
			},
			exitCode: (result) => (result.ok ? undefined : ExitCode.GeneralError),
		}
	);
}

/** `maestro-cli cue quarantine allow <sub-id> <hash> [--reason "<text>"] [--dispatch] [--json]` */
export function cueQuarantineAllow(
	subscriptionId: string,
	contentHash: string,
	options: CueQuarantineAllowOptions
): Promise<void> {
	return runQuarantineAction('allow', subscriptionId, contentHash, options);
}

/** `maestro-cli cue quarantine dismiss <sub-id> <hash> [--reason "<text>"] [--json]` */
export function cueQuarantineDismiss(
	subscriptionId: string,
	contentHash: string,
	options: CueQuarantineDismissOptions
): Promise<void> {
	return runQuarantineAction('dismiss', subscriptionId, contentHash, options);
}

/** `maestro-cli cue quarantine status [--json]` - which screen is in force now. */
export async function cueQuarantineStatus(options: { json?: boolean }): Promise<void> {
	await runCueAction(
		options,
		async () => ({
			data: await callCueBridge<CueScreenStatus>(
				'cue_screen_status',
				{},
				{ fallbackError: 'The Cue screen status could not be read' }
			),
			via: 'app' as const,
		}),
		{
			json: (status, via) => ({ ok: true, via, ...status }),
			text: (status) => {
				const summary = summarizeCueScreen(status);
				console.log(`Outside events: ${summary.value}`);
				console.log(`  ${summary.note}`);
			},
		}
	);
}
