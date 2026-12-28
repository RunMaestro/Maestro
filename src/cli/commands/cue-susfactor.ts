/**
 * `maestro-cli cue susfactor` - inspect, allow, and dismiss quarantined
 * 0DIN SusFactor blocks through the unified Cue policy backend (`PM-04`,
 * Post #14 Canonical Contract).
 */

import type { CueSusFactorBlock } from '../../main/cue/cue-db';
import type {
	CueSusFactorActionResult,
	CueSusFactorListFilter,
} from '../../main/cue/policy/cue-policy-runtime';
import { ExitCode } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import { callCuePolicyBackend, failUsage, runCueAction } from '../services/cue-policy-cli';

export interface CueSusFactorListOptions {
	session?: string;
	subscription?: string;
	all?: boolean;
	limit?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CueSusFactorAllowOptions {
	reason?: string;
	dispatch?: boolean;
	dataDir?: string;
	json?: boolean;
}

export interface CueSusFactorDismissOptions {
	reason?: string;
	dataDir?: string;
	json?: boolean;
}

/** `maestro-cli cue susfactor list [--session <id>] [--subscription <name>] [--all] [--limit <n>] [--json]` */
export async function cueSusFactorList(options: CueSusFactorListOptions): Promise<void> {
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
					console.log('No quarantined SusFactor blocks found.');
					return;
				}
				const rows = blocks.map((b) => [
					b.subscriptionId,
					b.subscriptionName,
					b.contentHash.slice(0, 16),
					b.score.toFixed(2),
					b.allowed ? 'allowed' : b.dismissed ? 'dismissed' : 'blocked',
					new Date(b.blockedAt).toISOString(),
				]);
				console.log(
					formatTextTable(
						['SUBSCRIPTION ID', 'SUBSCRIPTION', 'HASH', 'SCORE', 'STATUS', 'CREATED'],
						rows
					)
				);
			},
		}
	);
}

async function runSusFactorBlockAction(
	kind: 'allow' | 'dismiss',
	subscriptionId: string,
	contentHash: string,
	options: CueSusFactorAllowOptions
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
						`Error: SusFactor block (${subscriptionId}, ${contentHash}) was not found.`
					);
					return;
				}
				if (kind === 'allow') {
					console.log(
						`Allowed SusFactor block ${contentHash.slice(0, 16)} for ${subscriptionId}${result.policyReceiptId ? ` (receipt: ${result.policyReceiptId})` : ''}${result.dispatched ? ' [dispatched]' : ''}.`
					);
				} else {
					console.log(
						`Dismissed SusFactor block ${contentHash.slice(0, 16)} for ${subscriptionId}.`
					);
				}
			},
			exitCode: (result) => (result.ok ? undefined : ExitCode.GeneralError),
		}
	);
}

/** `maestro-cli cue susfactor allow <sub-id> <hash> [--reason "<text>"] [--dispatch] [--json]` */
export function cueSusFactorAllow(
	subscriptionId: string,
	contentHash: string,
	options: CueSusFactorAllowOptions
): Promise<void> {
	return runSusFactorBlockAction('allow', subscriptionId, contentHash, options);
}

/** `maestro-cli cue susfactor dismiss <sub-id> <hash> [--reason "<text>"] [--json]` */
export function cueSusFactorDismiss(
	subscriptionId: string,
	contentHash: string,
	options: CueSusFactorDismissOptions
): Promise<void> {
	return runSusFactorBlockAction('dismiss', subscriptionId, contentHash, options);
}
