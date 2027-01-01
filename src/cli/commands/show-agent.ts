// Show agent command
// Displays detailed information about a specific agent including history and usage stats.
// A `peer:agent` target (Federation) reads the agent from that peer's host instead, in the same
// shape: its History is the host's (with the project's shared History), the same entries the
// desktop's mirrored History column shows. The local id of an agent that moved to a host keeps its
// settings from here and reads its History from that host too, where its turns are recorded.
//
// A hosted agent (a `peer:agent` target, or a local agent lifted onto its host) also gets a
// `federation` block: where each setting lives and what waits on it, the facts the Edit Agent
// badges draw (`readAgentFederation()`).

import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { HistoryEntry, SessionInfo } from '../../shared/types';
import { withLocalHistoryOfHosted } from '../../shared/history';
import { agentGroupLookup } from '../../shared/groupHierarchy';
import {
	getSessionById,
	readHistory,
	readGroups,
	readAgentConfigValue,
	readPrimaryAgentId,
	readSessions,
	readSettingValue,
} from '../services/storage';
import { readHarnessTierDefaults, readLocalModelEndpoints } from '../services/local-model-settings';
import {
	hostEnvironmentNote,
	isSecretEnvKey,
	maskEnvValue,
	resolveAgentEnvironment,
	resolveHostedAgentEnvironment,
} from '../../shared/agentEnvironment';
import { gatewayEnvVarsFor } from '../../shared/local-models/gateway';
import { isTokenProxyRetrievalOn } from '../../shared/local-models/token-proxy';
import { formatAgentDetail, formatError, formatWarning } from '../output/formatter';
import { parseAutoDriveSettings } from '../../shared/autoDrive';
import { resolveCodexTransport } from '../../shared/codexTransport';
import {
	formatRunOnSpec,
	parseRunOnTarget,
	runOnTargetLabel,
} from '../../shared/local-models/run-on';
import {
	formatBackgroundRequestsSpec,
	parseBackgroundRequests,
} from '../../shared/local-models/background-requests';
import { agentTierRows, tierHarnessProblem, tierRowRecord } from '../../shared/modelTiers';
import { describePeerConfiguration, PEER_GRANT_FIELDS } from '../../shared/peerAgents';
import { failCommand } from '../services/session-command';
import { readAgentSessionSettings } from '../services/agent-settings';
import {
	PeerResolveError,
	hostCallError,
	peerErrorCode,
	readFromHost,
	routeAgentTarget,
	type HostedRead,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import { ExitCode } from '../exit-codes';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { hostEnvUnknown } from '../../shared/maestro-lib/agents/lift-settings-sync';
import { readAgentFederation, type AgentFederationReport } from '../services/federation-fields';
import { isRemoteBrowserTunnelOn, runsOnAnotherMachine } from '../../shared/browserTunnel';
import { listCodexModelDaybreakSupport } from '../../shared/codexCyberAccess';
import { describeAgentCodexModelIssue, readAgentCodexAccess } from '../services/codex-access';

interface ShowAgentOptions {
	json?: boolean;
	/** Print secret environment values in full instead of masked. */
	showSecrets?: boolean;
}

/** A record of environment variables, or undefined when a store holds something else. */
function asEnvRecord(value: unknown): Record<string, string> | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const entries = Object.entries(value).filter(
		(entry): entry is [string, string] => typeof entry[1] === 'string'
	);
	return Object.fromEntries(entries);
}

/**
 * A record with its secret values masked, the way the desktop's environment
 * table shows them: a credential's tail is enough to tell two keys apart and
 * not enough to use.
 */
function maskSecrets(
	vars: Record<string, string> | undefined,
	showSecrets: boolean | undefined
): Record<string, string> | null {
	if (!vars) return null;
	if (showSecrets) return vars;
	return Object.fromEntries(
		Object.entries(vars).map(([key, value]) => [
			key,
			isSecretEnvKey(key) ? maskEnvValue(value, key) : value,
		])
	);
}

/** What the host of an agent that moved answered. */
interface HostAnswer {
	hostAgentId: string;
	entries: HistoryEntry[];
	/** The agent's own variables on the host; absent when the host does not report them. */
	env?: { vars?: Record<string, string>; withheld: string[] };
}

/** The History entry fields the stats and the recent rows read. */
type StatsEntry = Pick<
	HistoryEntry,
	'id' | 'type' | 'timestamp' | 'summary' | 'success' | 'elapsedTimeMs' | 'usageStats' | 'hostname'
>;

/** Totals over an agent's History: the same for a local agent and a peer's. */
function historyStats(history: readonly StatsEntry[]) {
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let totalCacheReadTokens = 0;
	let totalCacheCreationTokens = 0;
	let totalCost = 0;
	let totalElapsedMs = 0;
	let successCount = 0;
	let failureCount = 0;
	for (const entry of history) {
		if (entry.usageStats) {
			totalInputTokens += entry.usageStats.inputTokens || 0;
			totalOutputTokens += entry.usageStats.outputTokens || 0;
			totalCacheReadTokens += entry.usageStats.cacheReadInputTokens || 0;
			totalCacheCreationTokens += entry.usageStats.cacheCreationInputTokens || 0;
			totalCost += entry.usageStats.totalCostUsd || 0;
		}
		if (entry.elapsedTimeMs) totalElapsedMs += entry.elapsedTimeMs;
		if (entry.success === true) successCount++;
		else if (entry.success === false) failureCount++;
	}
	return {
		historyEntries: history.length,
		successCount,
		failureCount,
		totalInputTokens,
		totalOutputTokens,
		totalCacheReadTokens,
		totalCacheCreationTokens,
		totalCost,
		totalElapsedMs,
	};
}

/** The newest 10 entries as `show agent` lists them; `hostname` names another machine's work. */
function recentHistoryRows(history: readonly StatsEntry[]) {
	return [...history]
		.sort((a, b) => b.timestamp - a.timestamp)
		.slice(0, 10)
		.map((entry) => ({
			id: entry.id,
			type: entry.type,
			timestamp: entry.timestamp,
			summary: entry.summary,
			success: entry.success,
			elapsedTimeMs: entry.elapsedTimeMs,
			cost: entry.usageStats?.totalCostUsd,
			...(entry.hostname ? { hostname: entry.hostname } : {}),
		}));
}

export function showAgent(agentId: string, options: ShowAgentOptions): void | Promise<void> {
	const route = routeAgentTarget(agentId);
	if (route.kind === 'peer') return showPeerAgent(route.target, options);
	let agent: SessionInfo | undefined;
	try {
		agent = getSessionById(agentId);
	} catch {
		// Reported by the read below.
	}
	const hosted =
		agent &&
		readFromHost(agent, async ({ client, agent: hostAgent, peer }) => {
			const listed = await client.history.list(hostAgent.id);
			if (!listed.ok) throw hostCallError(peer, listed.error);
			return {
				hostAgentId: hostAgent.id,
				entries: listed.value,
				...(hostEnvUnknown(client.connection.host()?.kind, hostAgent)
					? {}
					: {
							env: {
								vars: asEnvRecord(hostAgent.customEnvVars),
								withheld: hostAgent.customEnvVarsWithheld ?? [],
							},
						}),
			};
		});
	if (hosted) return hosted.then((host) => showLocalAgent(agentId, options, host));
	return showLocalAgent(agentId, options);
}

/** `host` is what the host of an agent that moved answered; its History joins the one here. */
function showLocalAgent(
	agentId: string,
	options: ShowAgentOptions,
	host?: HostedRead<HostAnswer>
): void | Promise<void> {
	try {
		const agent = getSessionById(agentId);

		if (!agent) {
			throw new Error(`Agent not found: ${agentId}`);
		}

		// The group's name, and whether it (or its parent) is hidden from the Left Bar
		const { groupName, groupHidden } = agentGroupLookup(readGroups())(agent.groupId);

		// Get history entries for this agent
		const localHistory = readHistory(undefined, agent.id);
		const history =
			host && 'value' in host
				? withLocalHistoryOfHosted(host.value.entries, localHistory, host.value.hostAgentId)
				: localHistory;
		const codexAccess = readAgentCodexAccess(agent);

		// Where the agent's model runs (the Models tab's model source picker). An agent
		// with no stored target runs on its provider's model, which is a value, not
		// an unset field. A stored target that cannot be read is reported as it is
		// stored, with the reason: every launch of that agent is refused for it.
		const runOn = parseRunOnTarget(agent.runOn);
		const runOnSource = runOn.ok && runOn.target.type === 'source' ? runOn.target : undefined;
		const endpoints = readLocalModelEndpoints();

		// Where a low, medium or high task of this agent launches (the Models tab's
		// Tiers block), each with the layer the value comes from: the agent's own
		// target, the harness default, or the built-in table. It is the resolution
		// a launch runs, so a tier a launch would refuse carries the refusal. Empty
		// for a harness that cannot be told which model to run.
		const tiers = tierHarnessProblem(agent.toolType)
			? []
			: agentTierRows(
					{
						toolType: agent.toolType,
						tierTargets: agent.tierTargets,
						runOn: agent.runOn,
						customModel: agent.customModel,
					},
					readHarnessTierDefaults()
				).map((row) => tierRowRecord(row, endpoints));

		// Where the token proxy sends this agent's side requests. No stored target
		// is a value (`none`: every request goes to the provider). A stored value
		// that cannot be read fails every background request, and is reported so.
		const background = parseBackgroundRequests(agent.backgroundRequests);
		const backgroundTarget = background.ok ? background.backgroundRequests?.target : undefined;

		// The peer roster (the Peers tab): the stored rows and grants, and the team
		// they resolve to. The agent list is read only for an agent that has peer
		// configuration, the same guard the prompt builders use.
		const hasPeerConfig =
			!!agent.peerAgents?.length || PEER_GRANT_FIELDS.some((field) => !!agent[field]);
		const peers = describePeerConfiguration(
			agent,
			hasPeerConfig ? readSessions() : [],
			hasPeerConfig ? readGroups() : []
		);

		// What the agent is spawned with, and the layer each value came from: the
		// Edit Agent dialog's "Show environment" table, from the same resolver.
		// The agent's own variables REPLACE the provider-level set. A host runs a
		// hosted agent's turns with its own layers, so only the agent's own record
		// is listed: the host's copy of it, or the copy here when the host did not say.
		const hostEnv = host && 'value' in host ? host.value.env : undefined;
		const hostedEnv = host
			? resolveHostedAgentEnvironment(hostEnv ? hostEnv.vars : agent.customEnvVars)
			: undefined;
		const effectiveEnv = (
			hostedEnv?.vars ??
			resolveAgentEnvironment({
				global: asEnvRecord(readSettingValue('shellEnvVars')),
				agent: asEnvRecord(readAgentConfigValue(agent.toolType, 'customEnvVars')),
				session: agent.customEnvVars,
				gateway: gatewayEnvVarsFor(agent.toolType, agent.gatewayUrl),
			})
		).map((entry) => ({
			...entry,
			value:
				options.showSecrets || !isSecretEnvKey(entry.key)
					? entry.value
					: maskEnvValue(entry.value, entry.key),
			secret: isSecretEnvKey(entry.key),
		}));
		const output = {
			id: agent.id,
			name: agent.name,
			toolType: agent.toolType,
			sessionKind: agent.sessionKind ?? 'agent',
			// Only an agent on another machine has a tunnel to switch.
			...(runsOnAnotherMachine(agent) ? { browserTunnel: isRemoteBrowserTunnelOn(agent) } : {}),
			archived: typeof agent.archivedAt === 'number',
			...(typeof agent.archivedAt === 'number' ? { archivedAt: agent.archivedAt } : {}),
			cwd: agent.cwd,
			projectRoot: agent.projectRoot,
			groupId: agent.groupId,
			groupName: groupName ?? undefined,
			groupHidden,
			autoRunFolderPath: agent.autoRunFolderPath,
			// Where this agent's worktrees go (Git menu -> Configure Worktrees).
			// Null when unset; `create-worktree` then picks the desktop default.
			worktreeBasePath: agent.worktreeConfig?.basePath ?? null,
			// Whether this is the Primary Agent (Settings > General > Primary Agent).
			primary: agent.id === readPrimaryAgentId(),
			// Editable per-agent settings (the Edit Agent modal fields) so callers
			// can read the full config without parsing raw store files.
			...readAgentSessionSettings(agent),
			nudgeMessage: agent.nudgeMessage ?? null,
			autoDrive: parseAutoDriveSettings(agent.autoDrive) ?? null,
			peerDescription: agent.peerDescription ?? null,
			newSessionMessage: agent.newSessionMessage ?? null,
			customPath: agent.customPath ?? null,
			customArgs: agent.customArgs ?? null,
			// Secret values are masked unless `--show-secrets` is passed, as the
			// desktop masks them until the eye is clicked.
			customEnvVars: maskSecrets(agent.customEnvVars, options.showSecrets),
			// Variables switched off in the editor (`update-agent --env-park`).
			parkedEnvVars: maskSecrets(agent.customEnvVarsDisabled, options.showSecrets),
			// Every variable the agent is spawned with: `source` is the layer that
			// set it (global, agent, session, gateway) and `shadowedBy` the layers
			// it overrode.
			effectiveEnv,
			// Null when `effectiveEnv` is complete. For a hosted agent: the layers its
			// host adds from its own settings (`hostLayers`), which are not in the list,
			// and the secret names the host holds without their values (`withheld`).
			effectiveEnvPartial:
				host && hostedEnv
					? {
							host: host.peer,
							hostLayers: hostedEnv.hostLayers,
							withheld: hostEnv?.withheld ?? [],
							note: hostEnvironmentNote(host.peer, hostedEnv.hostLayers),
						}
					: null,
			// Local Models gateway (settable with `update-agent --gateway-url`).
			gatewayUrl: agent.gatewayUrl ?? null,
			// How the Maestro token proxy carries this agent's requests when the
			// gateway points at it (settable with `update-agent --proxy-mode`).
			// Null means the default, passthrough.
			tokenProxyMode: agent.tokenProxyMode ?? null,
			// Retrieval (settable with `update-agent --proxy-retrieval on|off`).
			// True is the default. It has effect only while the proxy compresses.
			tokenProxyRetrieval: isTokenProxyRetrievalOn(agent.tokenProxyRetrieval),
			// Model source (settable with `update-agent --model-source` / `--model-source-context`).
			// `runOnSpec` is the spelling `--model-source` takes, so a read can be written
			// back; `runOnLabel` is the target as the desktop names it.
			runOn: runOn.ok ? runOn.target : (agent.runOn ?? null),
			runOnSpec: runOn.ok ? formatRunOnSpec(runOn.target) : null,
			runOnLabel: runOnSource ? runOnTargetLabel(runOnSource, endpoints) : null,
			runOnProblem: runOn.ok ? null : runOn.error,
			// Tier targets (settable with `update-agent --tier <tier>=<target>`).
			// `spec` is the spelling `--tier` takes; `source` is the layer that
			// answered: agent, harness-default, built-in, or null for not mapped.
			tiers,
			// Background requests (settable with `update-agent --background-requests`).
			backgroundRequests: background.ok
				? (background.backgroundRequests ?? null)
				: (agent.backgroundRequests ?? null),
			backgroundRequestsSpec: background.ok
				? formatBackgroundRequestsSpec(background.backgroundRequests)
				: null,
			backgroundRequestsLabel: backgroundTarget
				? runOnTargetLabel(backgroundTarget, endpoints)
				: null,
			backgroundRequestsProblem: background.ok ? null : background.error,
			// Peer agents (settable with `update-agent --peer`, `--peer-note`,
			// `--remove-peer`, `--group-peers`, `--worktree-peers`, `--all-peers`). `rows`
			// and the three grants are what is stored; `roster` is who the agent can reach now,
			// each with the grant (`source`) that produced it.
			peers,
			// System One switch (settable with `update-agent --system-one on|off`).
			// False means the agent follows "Let agents use System One".
			systemOneOptOut: agent.systemOneOptOut === true,
			customModel: agent.customModel ?? null,
			customEffort: agent.customEffort ?? null,
			customContextWindow: agent.customContextWindow ?? null,
			// The raw stored pair behind `tokenSource`, which `readAgentSessionSettings()` resolves.
			enableMaestroP: agent.enableMaestroP ?? null,
			maestroPMode: agent.maestroPMode ?? null,
			maestroPPath: agent.maestroPPath ?? null,
			// Codex transport: the resolved value (exec | app-server) the spawner
			// reads, plus the raw stored field. Null for non-Codex agents.
			codexTransport: agent.toolType === 'codex' ? resolveCodexTransport(agent) : null,
			codexTransportStored: agent.codexTransport ?? null,
			// Full SSH execution config so onboarding/verification can confirm the
			// agent's remote, working-dir override, and history-sync state without
			// reading raw store files.
			sessionSshRemoteConfig: agent.sessionSshRemoteConfig ?? null,
			// The warning for a Codex model that is retired or does not accept the
			// agent's Daybreak program on this account (read from the local cache).
			codexModelWarning: describeAgentCodexModelIssue(agent, codexAccess),
			// Every model this agent's account offers, with its Daybreak support:
			// `{ model, daybreak, programs }[]`. Null when it cannot be read (SSH).
			codexModels: listCodexModelDaybreakSupport(codexAccess),
			// Where a hosted agent runs, and whether `stats` and `recentHistory` have its host's
			// turns ('host') or only what this machine recorded ('local', with why).
			...(host
				? {
						hostedOn: host.peer,
						historySource: 'value' in host ? 'host' : 'local',
						...('error' in host ? { hostError: host.error } : {}),
					}
				: {}),
			stats: historyStats(history),
			recentHistory: recentHistoryRows(history),
		};

		const print = (shown: typeof output & { federation?: AgentFederationReport }) => {
			if (options.json) {
				console.log(JSON.stringify(shown, null, 2));
				return;
			}
			console.log(formatAgentDetail(shown));
			if (host && 'error' in host) {
				console.error(
					formatWarning(
						`This agent runs on "${host.peer}", which could not be read: ${host.error} The stats and history above are only what this machine recorded.`
					)
				);
			}
		};
		// A lifted agent's settings live on its host now: say where each one is kept.
		const lifted = readLiftedTo(agent.liftedTo);
		if (lifted) {
			return readAgentFederation(lifted.peer, lifted.agentId).then((federation) =>
				print({ ...output, federation })
			);
		}
		print(output);
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		failCommand(message, options.json);
	}
}

/** A host tab as `show agent` lists it, so a turn started from here can be found again. */
interface PeerTabRow {
	id: string;
	name: string | null;
	state: 'idle' | 'busy';
	agentSessionId: string | null;
}

/**
 * The peer's agent in the local output shape, plus `peer` and its tabs. `history` is the host's
 * (its own entries and the project's shared History); null when the host could not serve it, and
 * `stats` is null then too.
 */
function peerAgentOutput(
	agent: AgentRecord,
	peer: string,
	groupName: string | null | undefined,
	groupHidden: boolean | null,
	history: HistoryEntry[] | null,
	showSecrets: boolean | undefined
) {
	const worktree = agent.worktreeConfig as { basePath?: string } | undefined;
	const tabs: PeerTabRow[] = (agent.aiTabs ?? []).map((tab) => ({
		id: tab.id,
		name: tab.name ?? null,
		state: tab.state === 'busy' ? 'busy' : 'idle',
		agentSessionId: tab.agentSessionId ?? null,
	}));
	return {
		id: agent.id,
		name: agent.name,
		toolType: agent.toolType,
		cwd: agent.cwd ?? '',
		projectRoot: agent.projectRoot ?? agent.cwd ?? '',
		groupId: agent.groupId,
		groupName,
		groupHidden,
		autoRunFolderPath: agent.autoRunFolderPath,
		worktreeBasePath: worktree?.basePath ?? null,
		// The Primary Agent is a setting of THIS machine; a peer's agent is never it.
		primary: false,
		// The record mirrors the persisted `Session` fields these settings are read from; every
		// one is optional and read with a null default, so a field the host did not send is unset.
		...readAgentSessionSettings(agent as unknown as SessionInfo),
		// A headless host sends its records whole, secrets included: masked as a local agent's are.
		customEnvVars: maskSecrets(asEnvRecord(agent.customEnvVars), showSecrets),
		peer,
		activeTabId: agent.activeTabId ?? null,
		tabs,
		stats: history ? historyStats(history) : null,
		recentHistory: history ? recentHistoryRows(history) : [],
	};
}

async function showPeerAgent(target: PeerTarget, options: ShowAgentOptions): Promise<void> {
	try {
		const output = await withPeerAgent(target, async ({ agent, client, peer }) => {
			// The group is a label only: a host that cannot list its groups still shows the agent,
			// with `groupName` and `groupHidden` null (unknown). An ungrouped agent omits `groupName`.
			let groupName: string | null | undefined;
			let groupHidden: boolean | null = false;
			if (agent.groupId) {
				const groups = await client.groups.list();
				if (groups.ok) {
					const info = agentGroupLookup(groups.value)(agent.groupId);
					groupName = info.groupName ?? undefined;
					groupHidden = info.groupHidden;
				} else {
					groupName = null;
					groupHidden = null;
				}
			}
			// A host too old to serve History still shows the agent, with `stats: null`.
			const history = await client.history.list(agent.id);
			return peerAgentOutput(
				agent,
				peer,
				groupName,
				groupHidden,
				history.ok ? history.value : null,
				options.showSecrets
			);
		});
		const federation = await readAgentFederation(output.peer, output.id);
		const shown = { ...output, federation };
		if (options.json) {
			console.log(JSON.stringify(shown, null, 2));
		} else {
			console.log(formatAgentDetail(shown));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		const peerError = error instanceof PeerResolveError ? error : undefined;
		if (options.json) {
			console.error(
				JSON.stringify({
					error: message,
					...(peerError ? { code: peerErrorCode(peerError.code), peer: peerError.peer } : {}),
				})
			);
		} else {
			console.error(formatError(message));
		}
		process.exit(peerError?.exitCode ?? ExitCode.GeneralError);
	}
}
