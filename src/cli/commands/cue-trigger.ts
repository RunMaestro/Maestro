// Cue trigger command - manually trigger a Cue subscription by name

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { withMaestroClient } from '../services/maestro-client';
import { MaestroNotRunningError } from '../services/maestro-not-running';
import { submitCueTrigger } from '../services/cue-trigger-inbox';
import { isCueEngineLockOwnedBy, readCueEngineLock } from '../../main/cue/cue-engine-lock';
import { readCliServerInfo } from '../../shared/cli-server-discovery';
import { DEFAULT_CUE_SETTINGS, type CueSettings } from '../../shared/cue/contracts';
import { cueTriggerOriginFromEnv } from '../../shared/cue/trigger-origin';
import { triggerGroupKey } from '../../shared/cue/trigger-group-key';
import {
	computeOwnershipWarning,
	selectOwnershipCandidates,
} from '../../main/cue/cue-session-state';
import type { CueSubscriptionPolicyInput } from '../../main/cue/policy/cue-policy-service';
import {
	errorFrameMessage,
	exitIfMaestroNotRunning,
	failCommand,
} from '../services/session-command';
import { ExitCode, exitWith, exitCodeForError } from '../exit-codes';
import { applyDataDirOption, requireDataDirOrExit } from '../services/data-dir-option';
import { readLiveSessions } from '../services/storage';
import {
	enforceConfigPolicyWithInlineFlags,
	type InlineCuePolicyOptions,
} from '../services/cue-policy-cli';

export interface CueTriggerOptions extends InlineCuePolicyOptions {
	prompt?: string;
	json?: boolean;
	sourceAgentId?: string;
	/** Explicit data directory; decides which engine lock and inbox (or desktop discovery file) is used. */
	dataDir?: string;
}

interface LoadedRootConfig {
	settings?: Record<string, unknown>;
	subscriptions: CueSubscriptionPolicyInput[];
}

interface MatchedLocalSubscription {
	ownerSessionId: string;
	projectRoot: string;
	settings?: Record<string, unknown>;
	subscription: CueSubscriptionPolicyInput;
}

function readRawCueConfigForRoot(projectRoot: string): LoadedRootConfig | null {
	const candidates = [
		path.join(projectRoot, '.maestro', 'cue.yaml'),
		path.join(projectRoot, 'maestro-cue.yaml'),
	];
	for (const filePath of candidates) {
		if (!fs.existsSync(filePath)) continue;
		try {
			const parsed = yaml.load(fs.readFileSync(filePath, 'utf8'));
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
			const doc = parsed as { settings?: Record<string, unknown>; subscriptions?: unknown };
			const subscriptions = Array.isArray(doc.subscriptions)
				? (doc.subscriptions.filter(
						(sub): sub is CueSubscriptionPolicyInput =>
							Boolean(sub) && typeof sub === 'object' && !Array.isArray(sub)
					) as CueSubscriptionPolicyInput[])
				: [];
			return { settings: doc.settings, subscriptions };
		} catch {
			// Ignore malformed YAML here; the engine will report parse errors.
			return null;
		}
	}
	return null;
}

/**
 * Mirror `CueEngine.triggerSubscription` selection rules exactly:
 * - Only non-terminal sessions with a readable cue config participate in ownership.
 * - Unowned subscriptions belong only to the root's config owner (`!ownershipWarning`).
 * - Subscriptions with `agent_id` belong only to that session.
 * - Disabled subscriptions (`enabled === false`) are skipped.
 * - Anchor resolves by exact `name`, then `pipeline_name` (excluding `agent.completed`).
 * - When the anchor triggers a sibling group (`!promptOverride`), every sibling that
 *   will be dispatched is returned for policy checking.
 */
function findLocalCueSubscriptionsToTrigger(
	subscriptionName: string,
	promptOverride?: string
): { anchor: MatchedLocalSubscription; toDispatch: MatchedLocalSubscription[] } | null {
	let sessions: ReturnType<typeof readLiveSessions>;
	try {
		sessions = readLiveSessions();
	} catch {
		return null;
	}

	const configCache = new Map<string, LoadedRootConfig | null>();
	const getConfig = (projectRoot: string): LoadedRootConfig | null => {
		if (!configCache.has(projectRoot)) {
			configCache.set(projectRoot, readRawCueConfigForRoot(projectRoot));
		}
		return configCache.get(projectRoot) ?? null;
	};

	const eligibleSessions = selectOwnershipCandidates(
		sessions.filter((s): s is typeof s & { projectRoot: string } => Boolean(s.projectRoot)),
		(root) => getConfig(root) !== null
	);

	const ownedSubs: MatchedLocalSubscription[] = [];
	for (const session of eligibleSessions) {
		const loaded = getConfig(session.projectRoot);
		if (!loaded) continue;
		const sameRootCandidates = eligibleSessions.filter(
			(s) => s.projectRoot === session.projectRoot
		);
		const ownershipWarning = computeOwnershipWarning({
			session,
			candidates: sameRootCandidates,
			config: {
				settings: {
					...DEFAULT_CUE_SETTINGS,
					...(loaded.settings as Partial<CueSettings> | undefined),
				},
			},
			configFromAncestor: false,
		});
		for (const sub of loaded.subscriptions) {
			const subAgentId =
				typeof (sub as { agent_id?: unknown }).agent_id === 'string'
					? (sub as { agent_id: string }).agent_id
					: undefined;
			if (subAgentId && subAgentId !== session.id) continue;
			if (ownershipWarning && !subAgentId) continue;
			if ((sub as { enabled?: unknown }).enabled === false) continue;
			ownedSubs.push({
				ownerSessionId: session.id,
				projectRoot: session.projectRoot,
				settings: loaded.settings,
				subscription: sub,
			});
		}
	}

	let anchor = ownedSubs.find((x) => x.subscription.name === subscriptionName);
	if (!anchor) {
		anchor = ownedSubs.find(
			(x) =>
				x.subscription.pipeline_name === subscriptionName &&
				x.subscription.event !== 'agent.completed'
		);
	}
	if (!anchor) return null;

	const shouldFireGroup =
		anchor.subscription.event !== 'agent.completed' &&
		Boolean(anchor.subscription.pipeline_name) &&
		!promptOverride;

	let toDispatch: MatchedLocalSubscription[];
	if (shouldFireGroup) {
		const anchorKey = triggerGroupKey(
			anchor.subscription as unknown as Parameters<typeof triggerGroupKey>[0]
		);
		toDispatch = ownedSubs.filter(
			(x) =>
				x.subscription.pipeline_name === anchor!.subscription.pipeline_name &&
				x.subscription.event !== 'agent.completed' &&
				triggerGroupKey(x.subscription as unknown as Parameters<typeof triggerGroupKey>[0]) ===
					anchorKey
		);
	} else {
		toDispatch = [anchor];
	}

	return { anchor, toDispatch };
}

export async function cueTrigger(
	subscriptionName: string,
	options: CueTriggerOptions
): Promise<void> {
	// Before the lock read below: the lock, the inbox and the desktop's
	// discovery file all live in the data directory. Only an EXPLICIT path is
	// checked for existence; without one, an absent desktop app keeps
	// reporting itself as MAESTRO_NOT_RUNNING (exit 3), as it always has.
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
	const matched = findLocalCueSubscriptionsToTrigger(subscriptionName, options.prompt);
	if (matched) {
		// Group matched subscriptions by projectRoot so each root's settings and
		// checked subscriptions are evaluated together before firing.
		const byRoot = new Map<
			string,
			{ settings?: Record<string, unknown>; subscriptions: CueSubscriptionPolicyInput[] }
		>();
		for (const item of matched.toDispatch) {
			const group = byRoot.get(item.projectRoot);
			if (group) {
				group.subscriptions.push(item.subscription);
			} else {
				byRoot.set(item.projectRoot, {
					settings: item.settings,
					subscriptions: [item.subscription],
				});
			}
		}
		for (const [projectRoot, group] of byRoot) {
			await enforceConfigPolicyWithInlineFlags(
				{
					config: {
						settings: group.settings,
						subscriptions: group.subscriptions,
					},
					projectRoot,
					chokePoint: 'config-load',
				},
				options
			);
		}
	}
	// Pin the exact subscription name that passed the CLI policy gate (e.g. when
	// the user triggered via pipeline_name fallback) so the engine resolves the
	// same anchor subscription.
	const targetSubscriptionName = matched?.anchor.subscription.name ?? subscriptionName;
	try {
		// Whoever holds the engine lock is the engine that will run it. A
		// standalone runner has no WebSocket, so it is reached through its
		// trigger inbox instead (see cue-trigger-inbox.ts). The exception is the
		// standalone engine inside `maestro-cli host`, which the client reaches
		// anyway: the host answers, so a shutdown drain (which stops the inbox)
		// is refused with its reason instead of timing out. "The host's own
		// engine" is decided by the lock token the host publishes, never by pid:
		// two containers on one data directory both run as pid 1.
		const viaInbox = () =>
			submitCueTrigger({
				subscriptionName: targetSubscriptionName,
				prompt: options.prompt,
				sourceAgentId: options.sourceAgentId,
			});
		const viaHost = () =>
			withMaestroClient(async (client) => {
				return client.sendCommand<{
					type: string;
					success: boolean;
					/** The run waits until this computer is back on power. */
					waitingForPower?: boolean;
					subscriptionName: string;
					error?: string;
				}>(
					{
						type: 'trigger_cue_subscription',
						subscriptionName: targetSubscriptionName,
						prompt: options.prompt,
						sourceAgentId: options.sourceAgentId,
						// A trigger from inside a Cue run follows the Save battery setting.
						// Only this path carries it: the standalone engine never waits.
						startedByCue: cueTriggerOriginFromEnv(process.env),
					},
					'trigger_cue_subscription_result'
				);
			});
		const lock = readCueEngineLock();
		let result: Awaited<ReturnType<typeof viaInbox>> | Awaited<ReturnType<typeof viaHost>>;
		if (lock?.mode !== 'standalone') {
			result = await viaHost();
		} else if (!isCueEngineLockOwnedBy(lock, readCliServerInfo()?.cueLockToken)) {
			result = await viaInbox();
		} else {
			try {
				result = await viaHost();
			} catch (error) {
				// The host's engine holds the lock, but its connection never opened
				// from here: a caller that shares the data directory and not the
				// host's network (another container) dials its own loopback. The
				// request was never sent, so the inbox, which that engine also
				// reads, cannot run the trigger twice. Anything after the
				// connection opened (a refusal, a timeout, a dropped socket) is the
				// host's answer and is reported as it is.
				if (!(error instanceof MaestroNotRunningError)) throw error;
				if (!options.json) {
					console.error(
						'Sent through the Cue trigger inbox: the host that runs this Cue engine could not be reached from here.'
					);
				}
				result = await viaInbox();
			}
		}

		// A refusal with a reason (a headless host not running Cue says why and
		// what to do), not a subscription that was not found.
		const frameError = errorFrameMessage(result);
		if (frameError) failCommand(frameError, options.json);

		const waitingForPower = 'waitingForPower' in result && result.waitingForPower === true;
		if (options.json) {
			console.log(
				JSON.stringify({
					type: 'trigger_result',
					success: result.success,
					...(waitingForPower ? { waitingForPower } : {}),
					subscriptionName,
					...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
					...(options.sourceAgentId !== undefined ? { sourceAgentId: options.sourceAgentId } : {}),
					...(result.error ? { error: result.error } : {}),
				})
			);
			if (!result.success) {
				process.exitCode = ExitCode.GeneralError;
			}
		} else if (result.success) {
			console.log(
				`Triggered Cue subscription "${subscriptionName}"${options.prompt ? ' with custom prompt' : ''}${
					waitingForPower
						? '. It waits for power: this computer is on battery, and a Cue run started it'
						: ''
				}`
			);
		} else {
			console.error(
				`Subscription "${subscriptionName}" not found or could not be triggered${
					result.error ? `: ${result.error}` : ''
				}`
			);
			exitWith(ExitCode.GeneralError);
		}
	} catch (error) {
		exitIfMaestroNotRunning(error, { json: options.json, jsonExtra: { type: 'error' } });
		if (options.json) {
			console.log(
				JSON.stringify({
					type: 'error',
					error: error instanceof Error ? error.message : String(error),
				})
			);
		} else {
			console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		}
		exitWith(exitCodeForError(error));
	}
}
