/**
 * Converts existing YAML/subscriptions back into visual pipeline graph state.
 *
 * Reverses the pipelineToYaml conversion: groups subscriptions by pipeline name,
 * reconstructs trigger/agent nodes and edges, and auto-layouts the graph.
 */

import type {
	CuePipeline,
	PipelineNode,
	PipelineEdge,
	TriggerNodeData,
	AgentNodeData,
	CommandNodeData,
	CueEventType,
	EdgeMode,
	ErrorNodeData,
} from '../../../../shared/cue-pipeline-types';
import {
	cueCommandToCommandNodeFields,
	getNextPipelineColor,
} from '../../../../shared/cue-pipeline-types';
import {
	triggerGroupKey,
	type CueAction,
	type CueCommand,
	type CueNotifyConfig,
	type CueSubscription,
} from '../../../../shared/cue';
import { applyWebhookToTriggerConfig } from './webhookTriggerConfig';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { carriedFieldsOf } from '../../../../shared/cue/editor-carried-fields';
import { cueTurnSettingsOf } from '../../../../shared/cue/turn-settings';
import type { EffortLevel, ModelTier } from '../../../../shared/modelTiers';

/** Minimal graph session input - compatible with both local and cue-types CueGraphSession */
interface GraphSessionInput {
	sessionId: string;
	sessionName: string;
	toolType: string;
	subscriptions: Array<{
		name: string;
		event: string;
		enabled: boolean;
		prompt?: string;
		output_prompt?: string;
		interval_minutes?: number;
		schedule_times?: string[];
		schedule_days?: string[];
		watch?: string;
		source_session?: string | string[];
		fan_out?: string[];
		fan_out_ids?: string[];
		fan_out_prompts?: string[];
		filter?: Record<string, string | number | boolean>;
		repo?: string;
		poll_minutes?: number;
		agent_id?: string;
		label?: string;
		fan_in_timeout_minutes?: number;
		fan_in_timeout_on_fail?: 'break' | 'continue';
		include_output_from?: string[];
		forward_output_from?: string[];
		cli_output?: { target: string };
		// Mirrors CueAction rather than re-listing it: a re-declared union here
		// silently rejects every CueSubscription the moment a new action lands.
		action?: CueAction;
		command?: CueCommand;
		notify?: CueNotifyConfig;
		fire_at?: string;
		grace_minutes?: number;
		self_destruct_on_failure?: boolean;
		target_node_key?: string;
		fan_out_node_keys?: string[];
		tier?: ModelTier;
		model?: string;
		effort?: EffortLevel;
		permission_mode?: import('../../../../shared/cue/policy-contracts').CuePermissionMode;
	}>;
}

/** Minimal session info needed for pipeline reconstruction */
interface PipelineSessionInfo {
	id: string;
	name: string;
	toolType: string;
}

/** Layout constants for auto-positioning nodes */
const LAYOUT = {
	triggerX: 100,
	firstAgentX: 400,
	stepSpacing: 300,
	verticalSpacing: 150,
	baseY: 200,
} as const;

/**
 * Extracts the base pipeline name by stripping `-chain-N`, `-fanin`,
 * `-cmd-<id>`, and `-cli-out` suffixes. Command nodes auto-named via the
 * editor's drop handler follow `<pipeline>-cmd-<base36>` and legacy
 * `cli_output` migrations synthesize `<pipeline>-cli-out` - both normalize
 * back to their parent so round-tripping keeps them grouped. User-renamed
 * command nodes end up in their own pipeline group on reload (acceptable;
 * renaming signals intent).
 */
function getBasePipelineName(subscriptionName: string): string {
	return subscriptionName
		.replace(/-chain-\d+$/, '')
		.replace(/-fanin$/, '')
		.replace(/-cmd-[a-z0-9]+$/i, '')
		.replace(/-cli-out$/, '');
}

/**
 * Returns the pipeline grouping key for a subscription - the explicit
 * `pipeline_name` field when present, otherwise the legacy base-name
 * derived from the subscription-name suffix convention.
 */
export function getPipelineKey(sub: CueSubscription): string {
	if (typeof sub.pipeline_name === 'string' && sub.pipeline_name.length > 0) {
		return sub.pipeline_name;
	}
	return getBasePipelineName(sub.name);
}

/**
 * Groups subscriptions by their owning pipeline, using the explicit
 * `pipeline_name` field when present and falling back to stripping the
 * subscription-name suffix convention (`-chain-N`, `-fanin`) for legacy
 * YAML. Explicit `pipeline_name` makes editing a single subscription's
 * `name` safe - it no longer splits the pipeline or orphans its chains.
 *
 * Maintains insertion order within each group.
 */
function groupSubscriptionsByPipeline(
	subscriptions: CueSubscription[]
): Map<string, CueSubscription[]> {
	const groups = new Map<string, CueSubscription[]>();

	for (const sub of subscriptions) {
		const key = getPipelineKey(sub);
		const group = groups.get(key) ?? [];
		group.push(sub);
		groups.set(key, group);
	}

	return groups;
}

/**
 * Determines if a subscription is the initial trigger (not an agent.completed chain link).
 */
/**
 * Creates an error-type PipelineNode that renders as a visible unresolved
 * placeholder on the canvas. See ErrorNode.tsx for the rendered component
 * and cue-pipeline-types for the data shape.
 */
function createErrorNode(
	nodeId: string,
	data: ErrorNodeData,
	position: { x: number; y: number }
): PipelineNode {
	return {
		id: nodeId,
		type: 'error',
		position,
		data,
	};
}

/**
 * One resolved chain-source position. A position is either `resolved`
 * (maps to an existing session) or `unresolved` (no ID match, no name
 * match - the upstream agent was deleted and must be surfaced as an
 * error node rather than silently dropped).
 */
interface ResolvedChainSource {
	kind: 'resolved' | 'unresolved';
	/** Session name when resolved. */
	sessionName?: string;
	/** The stable ID from YAML when resolution was attempted by ID. */
	unresolvedId?: string;
	/** The legacy name from YAML when resolution was attempted by name. */
	unresolvedName?: string;
}

/**
 * Resolves chain-source positions with ID-first precedence and surfaces
 * unresolved positions as explicit `unresolved` entries. This is what
 * lets the loader emit an error node instead of silently falling back to
 * the wrong agent (the "two agents swapped" bug vector).
 */
function resolveChainSourcePositions(
	sub: CueSubscription,
	sessions: PipelineSessionInfo[]
): ResolvedChainSource[] {
	const ids = Array.isArray(sub.source_session_ids)
		? sub.source_session_ids
		: sub.source_session_ids
			? [sub.source_session_ids]
			: [];
	const names = Array.isArray(sub.source_session)
		? sub.source_session
		: sub.source_session
			? [sub.source_session]
			: [];

	const positions = Math.max(ids.length, names.length);
	const resolved: ResolvedChainSource[] = [];
	for (let i = 0; i < positions; i++) {
		const id = ids[i];
		const legacyName = names[i];
		const hasId = typeof id === 'string' && id.length > 0;
		const hasName = typeof legacyName === 'string' && legacyName.length > 0;

		// When an ID was written, it is authoritative. If the ID doesn't match
		// any live session we MUST surface the position as unresolved and never
		// fall through to name-based resolution - that would be the "silent
		// identity swap" failure mode. Example: agent `uuid-A "Deploy"` deleted,
		// a NEW agent `uuid-B "Deploy"` recreated with the same visible name.
		// Name-match would happily rewire the chain to the new agent, hiding
		// the fact that the user's original reference is gone.
		if (hasId) {
			const matched = sessions.find((s) => s.id === id);
			if (matched) {
				resolved.push({ kind: 'resolved', sessionName: matched.name });
				continue;
			}
			resolved.push({
				kind: 'unresolved',
				unresolvedId: id,
				unresolvedName: hasName ? legacyName : undefined,
			});
			continue;
		}
		if (hasName) {
			const matchedByName = sessions.find((s) => s.name === legacyName);
			if (matchedByName) {
				resolved.push({ kind: 'resolved', sessionName: matchedByName.name });
				continue;
			}
			// Legacy YAML with name only and no matching live session: emit
			// the name so the downstream code creates a placeholder agent
			// node. This is backwards compat for pre-source_session_ids YAML
			// - without an ID we have no stable way to distinguish "stale
			// name" from "the agent still named this". Placeholder renders
			// as a normal agent node; the user sees the name and can fix it.
			resolved.push({ kind: 'resolved', sessionName: legacyName });
			continue;
		}
		// Neither ID nor name present → hard unresolved.
		resolved.push({
			kind: 'unresolved',
			unresolvedId: id,
			unresolvedName: legacyName,
		});
	}
	return resolved;
}

/**
 * Extracts the first valid hex color (`#RRGGBB`) from a pipeline's
 * subscriptions' `pipeline_color` fields. Returns `undefined` when no
 * subscription carries a valid color so callers can fall back to
 * palette-order derivation. Malformed values (non-hex strings, wrong
 * length) are ignored so a typo in the YAML never corrupts the palette.
 */
function firstValidPipelineColor(subs: CueSubscription[]): string | undefined {
	const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
	for (const sub of subs) {
		const candidate = sub.pipeline_color;
		if (typeof candidate === 'string' && HEX_COLOR.test(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function isInitialTrigger(sub: CueSubscription): boolean {
	if (sub.event !== 'agent.completed') return true;

	// agent.completed subscriptions without a source_session from the naming convention
	// are still initial triggers if they're the first in their group
	return false;
}

/**
 * Maps a CueSubscription's event type to trigger node config fields.
 */
function extractTriggerConfig(sub: CueSubscription): TriggerNodeData['config'] {
	const config: TriggerNodeData['config'] = {};
	// Valid on every event, whether or not its panel shows a filter.
	if (sub.filter != null) config.filter = sub.filter;

	// The gate applies to every event type, so it is read outside the switch.
	// Both fields are part of `triggerGroupKey`, which is what keeps two subs
	// with different gates from collapsing onto this one node.
	if (sub.gate != null) config.gate = sub.gate;
	if (sub.gate_on_unavailable != null) config.gate_on_unavailable = sub.gate_on_unavailable;
	// The injection screen is read the same way, and is in `triggerGroupKey`
	// for the same reason.
	if (sub.screen_injection != null) config.screen_injection = sub.screen_injection;
	if (sub.on_battery != null) config.on_battery = sub.on_battery;
	if (sub.injection_threshold != null) config.injection_threshold = sub.injection_threshold;

	switch (sub.event as CueEventType) {
		case 'plugin.event':
			config.plugin = sub.plugin;
			break;
		case 'time.heartbeat':
			if (sub.interval_minutes != null) config.interval_minutes = sub.interval_minutes;
			break;
		case 'time.scheduled':
			if (sub.schedule_times != null) config.schedule_times = sub.schedule_times;
			if (sub.schedule_days != null) config.schedule_days = sub.schedule_days as string[];
			break;
		case 'time.once':
			// The editor has no one-shot config UI yet, so these are pure
			// carry-through: read here, re-emitted verbatim by
			// `applyTriggerEventConfig`. Dropping `fire_at` would strand the
			// subscription with no instant to fire at.
			if (sub.fire_at != null) config.fire_at = sub.fire_at;
			if (sub.grace_minutes != null) config.grace_minutes = sub.grace_minutes;
			if (sub.self_destruct_on_failure != null)
				config.self_destruct_on_failure = sub.self_destruct_on_failure;
			break;
		case 'file.changed':
			if (sub.watch != null) config.watch = sub.watch;
			break;
		case 'github.pull_request':
		case 'github.issue':
			if (sub.repo != null) config.repo = sub.repo;
			if (sub.gh_state != null) config.gh_state = sub.gh_state;
			if (sub.poll_minutes != null) config.poll_minutes = sub.poll_minutes;
			if (sub.retrigger_on_comments === true) config.retrigger_on_comments = true;
			if (sub.max_notifications != null) config.max_notifications = sub.max_notifications;
			applyWebhookToTriggerConfig(sub.webhook, config);
			break;
		case 'github.label':
			if (sub.repo != null) config.repo = sub.repo;
			if (sub.gh_state != null) config.gh_state = sub.gh_state;
			if (sub.poll_minutes != null) config.poll_minutes = sub.poll_minutes;
			if (sub.gh_label_target != null) config.gh_label_target = sub.gh_label_target;
			if (sub.gh_labels != null) config.gh_labels = sub.gh_labels;
			applyWebhookToTriggerConfig(sub.webhook, config);
			break;
		case 'task.pending':
			if (sub.watch != null) config.watch = sub.watch;
			if (sub.poll_minutes != null) config.poll_minutes = sub.poll_minutes;
			break;
		case 'presence.return':
		case 'presence.leave':
			if (sub.away_minutes != null) config.away_minutes = sub.away_minutes;
			if (sub.settle_minutes != null) config.settle_minutes = sub.settle_minutes;
			break;
		case 'autorun.completed':
			if (sub.source_session != null) config.source_session = sub.source_session;
			if (sub.source_session_ids != null) config.source_session_ids = sub.source_session_ids;
			break;
		case 'system.wake':
			if (sub.min_sleep_minutes != null) config.min_sleep_minutes = sub.min_sleep_minutes;
			if (sub.filter != null) config.filter = sub.filter;
			break;
		case 'agent.idle':
			if (sub.idle_minutes != null) config.idle_minutes = sub.idle_minutes;
			if (sub.filter != null) config.filter = sub.filter;
			break;
		case 'webhook.received':
			applyWebhookToTriggerConfig(sub.webhook, config);
			break;
	}

	return config;
}

/**
 * What an edge remembers of the subscription it was loaded from, so a save
 * writes the same subscription back: its name, and every field the graph does
 * not show.
 */
function edgeIdentityOf(sub: CueSubscription): Pick<PipelineEdge, 'subscriptionName' | 'carried'> {
	const carried = carriedFieldsOf(sub);
	return {
		subscriptionName: sub.name,
		...(Object.keys(carried).length > 0 ? { carried } : {}),
	};
}

/**
 * The work of an `action: notify` / `action: autorun` subscription, which lives
 * on the edge, or undefined for one that runs a prompt. Neither spawns the
 * agent with a prompt, so there is none to carry and the validator must not
 * demand one.
 */
function edgeActionOf(sub: CueSubscription): Pick<PipelineEdge, 'notify' | 'autoRun'> | undefined {
	if (sub.action === 'notify') return { notify: sub.notify ?? {} };
	if (sub.action === 'autorun') return { autoRun: sub.auto_run ?? { documents: [] } };
	return undefined;
}

/**
 * Generates a human-readable label for a trigger event type.
 */
function triggerLabel(eventType: CueEventType): string {
	switch (eventType) {
		case 'time.heartbeat':
			return 'Heartbeat';
		case 'time.scheduled':
			return 'Scheduled';
		case 'time.once':
			return 'One-Time';
		case 'file.changed':
			return 'File Change';
		case 'github.pull_request':
			return 'Pull Request';
		case 'github.issue':
			return 'Issue';
		case 'github.label':
			return 'Label Added';
		case 'task.pending':
			return 'Task Pending';
		case 'agent.completed':
			return 'Agent Done';
		case 'autorun.completed':
			return 'Auto Run Done';
		case 'cli.trigger':
			return 'CLI Trigger';
		case 'presence.return':
			return 'User Returns';
		case 'presence.leave':
			return 'User Leaves';
		case 'power.battery':
			return 'On Battery';
		case 'power.ac':
			return 'Plugged In';
		case 'system.wake':
			return 'Computer Wakes';
		case 'agent.idle':
			return 'Agent Idle';
		case 'webhook.received':
			return 'Webhook';
		default:
			return 'Trigger';
	}
}

/**
 * Finds or creates an agent node.
 *
 * Resolution precedence:
 *   1. When `nodeKey` is provided and `nodeKeyToNode` already has it, return
 *      the existing node - this is the explicit fan-in case (multiple
 *      subscriptions sharing the same visual target node).
 *   2. When `nodeKey` is provided and no entry exists yet, create a fresh
 *      node and register it under the key. Two subscriptions targeting the
 *      same `agent_id` but carrying *different* keys end up as two distinct
 *      visual nodes - the round-trip behavior the editor relies on after
 *      the user dropped the same agent onto the canvas twice.
 *   3. When `nodeKey` is absent (legacy YAML written before the field
 *      existed), fall back to dedup-by-sessionName so older pipelines keep
 *      loading without surprise behavior changes.
 *
 * `forceNew` is the legacy-path escape hatch for chains where the same
 * agent appears at multiple positions (e.g. A → B → A) - under the legacy
 * path it forces a new node even when sessionName already maps to one.
 * Ignored when `nodeKey` resolves a hit (the user explicitly asked for one
 * shared node).
 */
function getOrCreateAgentNode(
	sessionName: string,
	sessions: PipelineSessionInfo[],
	nodeMap: Map<string, PipelineNode>,
	position: { x: number; y: number },
	forceNew?: boolean,
	nodeKey?: string,
	nodeKeyToNode?: Map<string, PipelineNode>,
	sub?: CueSubscription,
	runByNodeId?: Map<string, string>
): PipelineNode {
	const permissionMode = sub?.permission_mode;
	// One node holds one model, effort and output prompt. A notify or Auto Run
	// edge uses none of them, so it fits any node and settles nothing.
	const run =
		sub && !edgeActionOf(sub)
			? canonicalJson({ ...cueTurnSettingsOf(sub), output_prompt: sub.output_prompt || null })
			: undefined;
	const canReuse = (node: PipelineNode): boolean => {
		if (node.type !== 'agent') return false;
		if ((node.data as AgentNodeData).permissionMode !== permissionMode) return false;
		const settled = runByNodeId?.get(node.id);
		return run === undefined || settled === undefined || settled === run;
	};
	const settle = (node: PipelineNode): PipelineNode => {
		if (run !== undefined) runByNodeId?.set(node.id, run);
		return node;
	};

	if (nodeKey && nodeKeyToNode) {
		const existing = nodeKeyToNode.get(nodeKey);
		if (existing && canReuse(existing)) return settle(existing);
	}

	// Legacy dedup-by-sessionName path. Skip when we have an explicit key -
	// the key-based path above is authoritative; falling through here for
	// keyed subs would re-merge them by sessionName and re-introduce the
	// "two trigger subs collapse into one node" bug we're fixing.
	// Also keep separate nodes when two legacy subscriptions target the same
	// session with different permission modes so opening and saving never
	// elevates a readonly subscription to full access, and with different run
	// settings so one's model is never written onto the other.
	if (!forceNew && !nodeKey) {
		for (const [, node] of nodeMap) {
			if (canReuse(node) && (node.data as AgentNodeData).sessionName === sessionName) {
				return settle(node);
			}
		}
	}

	const session = sessions.find((s) => s.name === sessionName);
	const nodeId = `agent-${sessionName}-${nodeMap.size}`;
	const canBindNodeKey = Boolean(nodeKey && (!nodeKeyToNode || !nodeKeyToNode.has(nodeKey)));

	const node: PipelineNode = {
		id: nodeId,
		type: 'agent',
		position,
		data: {
			sessionId: session?.id ?? sessionName,
			sessionName,
			toolType: session?.toolType ?? 'claude-code',
			...(canBindNodeKey && nodeKey ? { nodeKey } : {}),
			...(permissionMode ? { permissionMode } : {}),
		} as AgentNodeData,
	};

	nodeMap.set(nodeId, node);
	if (canBindNodeKey && nodeKey && nodeKeyToNode) nodeKeyToNode.set(nodeKey, node);
	return settle(node);
}

/**
 * Create a fresh command node for a subscription. Resolves the owning session
 * from `agent_id` (preferred) or the first graph-session that owns the
 * subscription (`_ownerSessions[0]`).
 *
 * `commandFromCliOutput` is the inline override used when migrating legacy
 * `cli_output: { target }` fields - we synthesize a `mode: 'cli'` command
 * locally rather than reading `sub.command`.
 */
function createCommandNode(
	sub: CueSubscription,
	sessions: PipelineSessionInfo[],
	nodeMap: Map<string, PipelineNode>,
	position: { x: number; y: number },
	commandFromCliOutput?: CueCommand,
	nodeKey?: string,
	nodeKeyToNode?: Map<string, PipelineNode>
): PipelineNode {
	// Same precedence as the agent path: when an explicit `nodeKey` already
	// maps to a command node, return it (multiple subs sharing one visual
	// command node - explicit user-drawn fan-in onto a command). Otherwise
	// create fresh and register under the key.
	if (nodeKey && nodeKeyToNode) {
		const existing = nodeKeyToNode.get(nodeKey);
		if (existing && existing.type === 'command') return existing;
	}

	const owners = (sub as CueSubscription & { _ownerSessions?: string[] })._ownerSessions ?? [];
	let owningSession: PipelineSessionInfo | undefined;
	if (sub.agent_id) owningSession = sessions.find((s) => s.id === sub.agent_id);
	if (!owningSession && owners[0]) {
		owningSession = sessions.find((s) => s.name === owners[0]);
	}
	if (!owningSession) owningSession = sessions[0];

	const cmd = commandFromCliOutput ?? sub.command;
	const fields = cmd ? cueCommandToCommandNodeFields(cmd) : { mode: 'shell' as const };
	const data: CommandNodeData = {
		name: sub.name,
		owningSessionId: owningSession?.id ?? sub.agent_id ?? '',
		owningSessionName: owningSession?.name ?? owners[0] ?? 'Unknown',
		...fields,
		...(nodeKey ? { nodeKey } : {}),
	};
	const nodeId = `command-${sub.name}-${nodeMap.size}`;
	const node: PipelineNode = {
		id: nodeId,
		type: 'command',
		position,
		data,
	};
	nodeMap.set(nodeId, node);
	if (nodeKey && nodeKeyToNode) nodeKeyToNode.set(nodeKey, node);
	return node;
}

/**
 * A chain link that fans out, as one link per target. The graph draws a chain
 * link into one agent, so a `fan_out` on it would lose every other target. The
 * first link keeps the name, which downstream `source_sub` references use.
 */
function expandChainFanOut(
	sub: CueSubscription,
	sessions: PipelineSessionInfo[]
): CueSubscription[] {
	if (isInitialTrigger(sub) || !sub.fan_out?.length) return [sub];
	const { fan_out, fan_out_ids, fan_out_prompts, fan_out_node_keys, ...link } = sub;
	return fan_out.map((target, i) => ({
		...link,
		name: i === 0 ? sub.name : `${sub.name}-${i + 1}`,
		// An unknown name stays as the id, so it shows as a missing agent.
		agent_id: fan_out_ids?.[i] ?? sessions.find((s) => s.name === target)?.id ?? target,
		prompt: fan_out_prompts?.[i] ?? sub.prompt,
		target_node_key: fan_out_node_keys?.[i],
	}));
}

/**
 * Converts CueSubscription objects back into visual CuePipeline structures.
 *
 * Groups subscriptions by name prefix, reconstructs trigger and agent nodes,
 * creates edges for chains/fan-out/fan-in, and auto-layouts the graph.
 */
export function subscriptionsToPipelines(
	subscriptions: CueSubscription[],
	sessions: PipelineSessionInfo[]
): CuePipeline[] {
	const groups = groupSubscriptionsByPipeline(subscriptions);
	const pipelines: CuePipeline[] = [];

	for (const [baseName, groupSubs] of groups) {
		const subs = groupSubs.flatMap((sub) => expandChainFanOut(sub, sessions));
		const nodeMap = new Map<string, PipelineNode>();
		const edges: PipelineEdge[] = [];

		// Sort deterministically so the reconstructed graph doesn't depend on
		// YAML write order:
		//   1. Initial triggers first (so agents exist before their chain
		//      consumers try to reference them).
		//   2. Within chain subs, topologically sort by `source_sub` so a
		//      chain that references another chain comes AFTER its source.
		//      Chain index is only a TIE-BREAKER for ready subs and for the
		//      cycle-fallback path - it does NOT reliably encode dependency
		//      order. Example: chain-2 fan-in with source_sub=[chain-1,
		//      chain-4] must come after chain-4 (index 4 > 2) so that
		//      chain-2's source lookup finds chain-4's already-registered
		//      target node in subNameToNode. Without that ordering, the
		//      source lookup falls back to session-name resolution and
		//      invents a premature agent node - and when chain-4 later
		//      creates its own keyed target, the canvas ends up with a
		//      disconnected phantom agent next to the real one.
		//   3. Break ties on subscription name for total determinism.
		// Without this, re-saving YAML in a different order used to visually
		// swap agents that shared a session name - the "two agents swapped"
		// bug vector that ID-based `sessionToNode` keying (below) also guards
		// against.
		// Fan-in subscriptions terminate a pipeline (they collect from many
		// upstream sources and converge on a single target). `pipelineToYaml`
		// emits fan-in subs with the `-chain-N` suffix, but legacy / hand-
		// written YAML may use the `-fanin` suffix convention instead. Under
		// that legacy convention, `getChainIndex` returns 0 for `-fanin` names
		// (no `-chain-N` suffix to parse), which would place them BEFORE
		// `-chain-1` in the sort - reversing the intended flow. Treat any
		// `-fanin` suffix as a very high chain index so fan-in always sorts
		// last among non-initial subs.
		const isLegacyFanIn = (name: string) => /-fanin$/.test(name);
		const chainPriority = (name: string): number =>
			isLegacyFanIn(name) ? Number.MAX_SAFE_INTEGER : getChainIndex(name);
		const tieBreak = (a: CueSubscription, b: CueSubscription): number => {
			const aIdx = chainPriority(a.name);
			const bIdx = chainPriority(b.name);
			if (aIdx !== bIdx) return aIdx - bIdx;
			return a.name.localeCompare(b.name);
		};

		const initialTriggerSubs: CueSubscription[] = [];
		const chainSubsForSort: CueSubscription[] = [];
		for (const sub of subs) {
			if (isInitialTrigger(sub)) initialTriggerSubs.push(sub);
			else chainSubsForSort.push(sub);
		}
		initialTriggerSubs.sort(tieBreak);

		// Kahn's algorithm over chain subs, prioritising lowest chain index
		// among ready candidates so the chain-index intuition still wins
		// when it doesn't violate a real source_sub dependency. Only chain
		// subs participate in the topology - initial-trigger subs (including
		// command-action triggers) have already been added in the previous
		// step and their `subNameToNode` entries are created by the trigger
		// branch below before any chain sub runs.
		const chainSubNames = new Set(chainSubsForSort.map((s) => s.name));
		const chainByName = new Map(chainSubsForSort.map((s) => [s.name, s]));
		const refsOf = (sub: CueSubscription): string[] => {
			const raw = Array.isArray(sub.source_sub)
				? sub.source_sub
				: sub.source_sub
					? [sub.source_sub]
					: [];
			return raw.filter((r): r is string => typeof r === 'string' && chainSubNames.has(r));
		};
		const indegree = new Map<string, number>();
		const dependents = new Map<string, string[]>();
		for (const sub of chainSubsForSort) {
			indegree.set(sub.name, refsOf(sub).length);
		}
		for (const sub of chainSubsForSort) {
			for (const ref of refsOf(sub)) {
				const list = dependents.get(ref) ?? [];
				list.push(sub.name);
				dependents.set(ref, list);
			}
		}
		const ready: string[] = chainSubsForSort
			.filter((s) => (indegree.get(s.name) ?? 0) === 0)
			.map((s) => s.name);
		const orderedChainSubs: CueSubscription[] = [];
		const consumed = new Set<string>();
		while (ready.length > 0) {
			// Pick the ready candidate with the lowest tie-break ranking.
			let bestIdx = 0;
			for (let i = 1; i < ready.length; i++) {
				if (tieBreak(chainByName.get(ready[i])!, chainByName.get(ready[bestIdx])!) < 0) {
					bestIdx = i;
				}
			}
			const [name] = ready.splice(bestIdx, 1);
			consumed.add(name);
			orderedChainSubs.push(chainByName.get(name)!);
			for (const dep of dependents.get(name) ?? []) {
				const next = (indegree.get(dep) ?? 0) - 1;
				indegree.set(dep, next);
				if (next === 0) ready.push(dep);
			}
		}
		// Cycle fallback: if any chain sub never reached indegree=0 (the
		// YAML contains a self-referential source_sub loop), append the
		// remaining subs in tie-break order so they still render - the
		// loader stays lossy-but-visible instead of silently dropping them.
		if (consumed.size < chainSubsForSort.length) {
			const leftovers = chainSubsForSort.filter((s) => !consumed.has(s.name));
			leftovers.sort(tieBreak);
			orderedChainSubs.push(...leftovers);
		}

		const sorted: CueSubscription[] = [...initialTriggerSubs, ...orderedChainSubs];
		const knownSubNames = new Set(sorted.map((s) => s.name));

		let triggerCount = 0;
		let columnIndex = 0;
		// Track which column each session name appears in for layout
		const sessionColumn = new Map<string, number>();
		const sessionRow = new Map<string, number>();
		let edgeCount = 0;

		// Track the agent node for each session name for deduplication
		const sessionToNode = new Map<string, PipelineNode>();
		// Map subscription `target_node_key` (or fan-out per-position key) to
		// the visual node that key identifies. When multiple subs carry the
		// same key, all of them point at one shared visual node - explicit
		// fan-in. When their keys differ, each gets its own node even if
		// they share an agent_id. Absent keys (legacy YAML) bypass this map
		// and fall through to the `sessionToNode` legacy dedup.
		const nodeKeyToNode = new Map<string, PipelineNode>();
		// The model, effort and output prompt each agent node already stands for.
		const runByNodeId = new Map<string, string>();
		// Map YAML subscription name → the work node (agent or command) that
		// subscription produces. Used by chain-sub source resolution to
		// locate a specific upstream by its `source_sub` name instead of by
		// session name. Critical for the `Cmd(owner=S) → Agent(S)` shape:
		// the command node and its downstream agent share a session, so
		// session-name lookup alone cannot tell them apart - it either
		// picks the wrong node or silently invents a duplicate agent. The
		// sub-name reference is unambiguous.
		const subNameToNode = new Map<string, PipelineNode>();
		// Group parallel branch subs (same event config, emitted by the
		// serializer's per-branch path) back under one visual trigger node.
		// Keyed by `triggerGroupKey(sub)` so any divergence in event-specific
		// config produces a fresh trigger instead of collapsing intentionally
		// independent triggers.
		const triggerIdByKey = new Map<string, string>();
		// Count of direct targets already attached to each shared trigger,
		// used to stagger target Y-positions vertically so parallel branches
		// render as a visible fan-out rather than stacking on top of each
		// other.
		const branchCountForTrigger = new Map<string, number>();

		for (const sub of sorted) {
			if (isInitialTrigger(sub)) {
				const groupKey = triggerGroupKey(sub);
				const existingTriggerId = triggerIdByKey.get(groupKey);

				let triggerId: string;
				if (existingTriggerId) {
					// Reuse the existing trigger node for this branch - we'll
					// append a new outgoing edge to its additional target
					// below. Don't increment triggerCount; the visual trigger
					// count tracks unique trigger nodes, not branches.
					triggerId = existingTriggerId;
				} else {
					triggerId = `trigger-${triggerCount}`;
					triggerCount++;
					triggerIdByKey.set(groupKey, triggerId);

					const triggerNode: PipelineNode = {
						id: triggerId,
						type: 'trigger',
						position: {
							x: LAYOUT.triggerX,
							y: LAYOUT.baseY + (triggerCount - 1) * LAYOUT.verticalSpacing,
						},
						data: {
							eventType: sub.event as CueEventType,
							label: triggerLabel(sub.event as CueEventType),
							customLabel: sub.label || undefined,
							config: extractTriggerConfig(sub),
							// Bind this visual trigger node to its owning YAML
							// subscription so the Play button fires the right sub
							// in multi-trigger pipelines. Without this, every Play
							// button in the pipeline fired the first sub only (the
							// one named exactly `pipeline.name`), making chain
							// triggers - including GitHub PR/Issue polls - unreachable
							// from the UI.
							subscriptionName: sub.name,
						} as TriggerNodeData,
					};
					nodeMap.set(triggerId, triggerNode);
				}
				// Row index within this trigger's fan-out (0 for first target,
				// incremented per subsequent branch sub that reuses the
				// trigger). Used for target Y-positioning below. Read-then-
				// increment so each branch gets a distinct row.
				const branchRow = branchCountForTrigger.get(triggerId) ?? 0;
				branchCountForTrigger.set(triggerId, branchRow + 1);
				columnIndex = 1;

				// Anchor the trigger's downstream agent positions to the
				// trigger's own Y rather than to a constant baseY. Two
				// distinct triggers each producing a single-target agent
				// would otherwise both compute y = baseY + 0*spacing and
				// the agents would stack pixel-perfect on top of each
				// other (rendering as a single node visually even though
				// the model has two distinct nodes - the "(2)" instance
				// label is the only hint).
				const ownerTriggerNode = nodeMap.get(triggerId);
				const triggerY = ownerTriggerNode?.position.y ?? LAYOUT.baseY;

				if (sub.fan_out && sub.fan_out.length > 0) {
					// Fan-out: trigger connects to multiple agents.
					// Prefer `fan_out_ids[i]` over `fan_out[i]` when present so
					// a renamed agent still resolves to its current display
					// name (and renders under the new name in the editor).
					// Falls back to the legacy name-only path otherwise.
					const fanOutIds = sub.fan_out_ids;
					const fanOutNodeKeys = sub.fan_out_node_keys;
					for (let i = 0; i < sub.fan_out.length; i++) {
						const idAtPos = fanOutIds?.[i];
						const sessionFromId = idAtPos ? sessions.find((s) => s.id === idAtPos) : undefined;
						const sessionName = sessionFromId?.name ?? sub.fan_out[i];
						const pos = {
							x: LAYOUT.firstAgentX,
							y: triggerY + i * LAYOUT.verticalSpacing,
						};

						const agentNode = getOrCreateAgentNode(
							sessionName,
							sessions,
							nodeMap,
							pos,
							false,
							fanOutNodeKeys?.[i],
							nodeKeyToNode,
							sub,
							runByNodeId
						);
						sessionToNode.set(sessionName, agentNode);
						sessionColumn.set(sessionName, 1);
						sessionRow.set(sessionName, i);

						// Apply per-agent prompt from fan_out_prompts, fallback to shared prompt
						const perAgentPrompt = sub.fan_out_prompts?.[i];
						const agentPrompt = perAgentPrompt ?? sub.prompt;
						if (agentPrompt) {
							(agentNode.data as AgentNodeData).inputPrompt = agentPrompt;
						}
						if (i === 0 && sub.output_prompt) {
							(agentNode.data as AgentNodeData).outputPrompt = sub.output_prompt;
						}
						// A fan-out sub's one model choice belongs to every target.
						Object.assign(agentNode.data, cueTurnSettingsOf(sub));
						if (sub.permission_mode) {
							(agentNode.data as AgentNodeData).permissionMode = sub.permission_mode;
						}

						// Store per-edge prompt when fan_out_prompts differ from shared prompt
						const edgePrompt =
							perAgentPrompt !== undefined && perAgentPrompt !== sub.prompt
								? perAgentPrompt
								: undefined;
						edges.push({
							id: `edge-${edgeCount++}`,
							source: triggerId,
							target: agentNode.id,
							mode: 'pass' as EdgeMode,
							...edgeIdentityOf(sub),
							...(edgePrompt ? { prompt: edgePrompt } : {}),
						});
					}
				} else if (sub.action === 'command') {
					// Trigger → command node (no agent). Use the per-trigger
					// branch row so parallel branches off a shared trigger
					// (per-branch command fan-out) stagger vertically rather
					// than stacking on top of each other.
					const pos = {
						x: LAYOUT.firstAgentX,
						y: triggerY + branchRow * LAYOUT.verticalSpacing,
					};
					const commandNode = createCommandNode(
						sub,
						sessions,
						nodeMap,
						pos,
						undefined,
						sub.target_node_key,
						nodeKeyToNode
					);
					sessionColumn.set(commandNode.id, 1);
					sessionRow.set(commandNode.id, branchRow);
					subNameToNode.set(sub.name, commandNode);
					edges.push({
						id: `edge-${edgeCount++}`,
						source: triggerId,
						target: commandNode.id,
						mode: 'pass' as EdgeMode,
						...edgeIdentityOf(sub),
					});
				} else {
					// Single target - infer target from subscription context.
					// If `agent_id` is explicitly set but points at a session
					// that no longer exists, surface it as an error node
					// rather than letting `findTargetSession`'s heuristic chain
					// pick a different agent (the silent-swap failure mode).
					const targetAgentIdMissing =
						typeof sub.agent_id === 'string' &&
						sub.agent_id.length > 0 &&
						!sessions.some((s) => s.id === sub.agent_id);
					const targetSessionName = targetAgentIdMissing
						? null
						: findTargetSession(sub, subs, sessions);

					const pos = {
						x: LAYOUT.firstAgentX,
						y: triggerY + branchRow * LAYOUT.verticalSpacing,
					};

					if (!targetSessionName) {
						const errorNodeId = `error-target-${sub.name}`;
						const errorNode = createErrorNode(
							errorNodeId,
							{
								reason: 'missing-target',
								subscriptionName: sub.name,
								unresolvedId: sub.agent_id,
								message: targetAgentIdMissing
									? `Target agent (id ${sub.agent_id}) no longer exists.`
									: 'Target agent for this trigger could not be resolved.',
							},
							pos
						);
						nodeMap.set(errorNodeId, errorNode);
						edges.push({
							id: `edge-${edgeCount++}`,
							source: triggerId,
							target: errorNodeId,
							mode: 'pass' as EdgeMode,
							...edgeIdentityOf(sub),
							prompt: sub.prompt || undefined,
						});
						continue;
					}

					const agentNode = getOrCreateAgentNode(
						targetSessionName,
						sessions,
						nodeMap,
						pos,
						false,
						sub.target_node_key,
						nodeKeyToNode,
						sub,
						runByNodeId
					);
					sessionToNode.set(targetSessionName, agentNode);
					subNameToNode.set(sub.name, agentNode);
					sessionColumn.set(targetSessionName, 1);
					sessionRow.set(targetSessionName, branchRow);

					if (sub.output_prompt) {
						(agentNode.data as AgentNodeData).outputPrompt = sub.output_prompt;
					}
					if (!edgeActionOf(sub)) Object.assign(agentNode.data, cueTurnSettingsOf(sub));
					if (sub.permission_mode) {
						(agentNode.data as AgentNodeData).permissionMode = sub.permission_mode;
					}

					// `edge.prompt` is the single source of truth for every
					// trigger→agent edge. Always emit the subscription's prompt
					// onto the edge so it survives the single→multi-trigger
					// transition without any fallback to `agentData.inputPrompt`
					// (which used to leak the first trigger's prompt onto every
					// subsequent trigger feeding the same agent).
					//
					// The exceptions are `action: notify` and `action: autorun`,
					// which render as a prompt-LESS edge carrying their own payload.
					edges.push({
						id: `edge-${edgeCount++}`,
						source: triggerId,
						target: agentNode.id,
						mode: 'pass' as EdgeMode,
						...edgeIdentityOf(sub),
						...(edgeActionOf(sub) ?? { prompt: sub.prompt || undefined }),
					});

					// edge.prompt is the single source of truth for trigger→agent
					// prompts. AgentConfigPanel reads/writes edge.prompt directly
					// for both single-trigger (main textarea) and multi-trigger
					// (EdgePromptRow) cases. Mirroring onto the node's
					// `inputPrompt` caused silent stale saves: the textarea
					// wrote inputPrompt while `pipelineToYaml` read edge.prompt
					// first, so user edits were dropped. `inputPrompt` is now
					// reserved for chain agents (no incoming trigger edge) where
					// the chain-subscription load path populates it elsewhere.
					(agentNode.data as AgentNodeData).inputPrompt = undefined;
				}
			} else {
				// Chain subscription (agent.completed): connect source to target.
				columnIndex++;
				const sourcePositions = resolveChainSourcePositions(sub, sessions);
				// `source_sub` carries explicit upstream subscription names,
				// one per source position. Used below to resolve the source
				// to the exact node that sub produced (command vs agent vs
				// chain-agent) - session-name lookup alone cannot tell a
				// command node apart from an agent that shares its session.
				const sourceSubNames: (string | undefined)[] = Array.isArray(sub.source_sub)
					? sub.source_sub
					: sub.source_sub
						? [sub.source_sub]
						: [];

				// Command-node chain target: create a command node and edges from
				// each source. Skip the agent-target branch entirely.
				if (sub.action === 'command') {
					const targetCol = columnIndex;
					const existingRows = [...sessionColumn.entries()].filter(
						([, col]) => col === targetCol
					).length;
					const pos = {
						x: LAYOUT.firstAgentX + (targetCol - 1) * LAYOUT.stepSpacing,
						y: LAYOUT.baseY + existingRows * LAYOUT.verticalSpacing,
					};
					const commandNode = createCommandNode(
						sub,
						sessions,
						nodeMap,
						pos,
						undefined,
						sub.target_node_key,
						nodeKeyToNode
					);
					sessionColumn.set(commandNode.id, targetCol);
					sessionRow.set(commandNode.id, existingRows);
					subNameToNode.set(sub.name, commandNode);

					// Resolve each source position to an agent node (when the source
					// session exists) or an error node (when it doesn't), matching
					// the agent-target branch behaviour so command targets get the
					// same visible-error treatment for missing upstreams.
					for (let i = 0; i < sourcePositions.length; i++) {
						const position = sourcePositions[i];
						let sourceNode: PipelineNode;
						// Prefer `source_sub`-based resolution when available.
						const subRef = sourceSubNames[i];
						const bySubRef = subRef ? subNameToNode.get(subRef) : undefined;
						if (bySubRef) {
							sourceNode = bySubRef;
						} else if (
							typeof subRef === 'string' &&
							subRef.length > 0 &&
							!knownSubNames.has(subRef)
						) {
							const errorNodeId = `error-source-sub-${sub.name}-${i}`;
							sourceNode = createErrorNode(
								errorNodeId,
								{
									reason: 'missing-source',
									subscriptionName: sub.name,
									message: `Upstream subscription "${subRef}" could not be resolved.`,
								},
								{
									x: LAYOUT.firstAgentX + (targetCol - 2) * LAYOUT.stepSpacing,
									y: LAYOUT.baseY + (existingRows + i) * LAYOUT.verticalSpacing,
								}
							);
							nodeMap.set(errorNodeId, sourceNode);
						} else if (position.kind === 'resolved' && position.sessionName) {
							sourceNode =
								sessionToNode.get(position.sessionName) ??
								getOrCreateAgentNode(position.sessionName, sessions, nodeMap, {
									x: LAYOUT.firstAgentX,
									y: LAYOUT.baseY,
								});
						} else {
							const errorNodeId = `error-source-${sub.name}-${i}`;
							sourceNode = createErrorNode(
								errorNodeId,
								{
									reason: 'missing-source',
									subscriptionName: sub.name,
									unresolvedId: position.unresolvedId,
									unresolvedName: position.unresolvedName,
									message: position.unresolvedName
										? `Upstream agent "${position.unresolvedName}" no longer exists.`
										: 'An upstream agent referenced by this chain no longer exists.',
								},
								{
									x: LAYOUT.firstAgentX + (targetCol - 2) * LAYOUT.stepSpacing,
									y: LAYOUT.baseY + (existingRows + i) * LAYOUT.verticalSpacing,
								}
							);
							nodeMap.set(errorNodeId, sourceNode);
						}
						edges.push({
							id: `edge-${edgeCount++}`,
							source: sourceNode.id,
							target: commandNode.id,
							mode: 'pass' as EdgeMode,
							...edgeIdentityOf(sub),
						});
					}
					continue;
				}

				// Check whether the target `agent_id` explicitly points at a
				// session that no longer exists. If so, emit a target-side
				// error node below instead of falling through `findTargetSession`'s
				// heuristic chain (which could silently pick the wrong agent
				// and manifest as the "two agents swapped" bug).
				const targetAgentIdMissing =
					typeof sub.agent_id === 'string' &&
					sub.agent_id.length > 0 &&
					!sessions.some((s) => s.id === sub.agent_id);

				const targetSessionName = targetAgentIdMissing
					? null
					: findTargetSession(sub, subs, sessions);

				const targetCol = columnIndex;
				const existingRows = [...sessionColumn.entries()].filter(
					([, col]) => col === targetCol
				).length;

				const pos = {
					x: LAYOUT.firstAgentX + (targetCol - 1) * LAYOUT.stepSpacing,
					y: LAYOUT.baseY + existingRows * LAYOUT.verticalSpacing,
				};

				// Resolve source nodes BEFORE creating the target node (existing
				// ordering contract: source/target may share a name, so target
				// must not overwrite sessionToNode before sources are resolved).
				// For each source position, prefer `source_sub` → subNameToNode
				// lookup (needed to route Cmd → Agent edges correctly when cmd
				// and agent share a session); otherwise fall back to resolved
				// session name; otherwise emit a visible error node so the
				// user sees which upstream is missing.
				const resolvedSources: PipelineNode[] = [];
				for (let i = 0; i < sourcePositions.length; i++) {
					const position = sourcePositions[i];
					const subRef = sourceSubNames[i];
					const bySubRef = subRef ? subNameToNode.get(subRef) : undefined;
					if (bySubRef) {
						resolvedSources.push(bySubRef);
					} else if (
						typeof subRef === 'string' &&
						subRef.length > 0 &&
						!knownSubNames.has(subRef)
					) {
						const errorNodeId = `error-source-sub-${sub.name}-${i}`;
						const errorNode = createErrorNode(
							errorNodeId,
							{
								reason: 'missing-source',
								subscriptionName: sub.name,
								message: `Upstream subscription "${subRef}" could not be resolved.`,
							},
							{
								x: LAYOUT.firstAgentX + (targetCol - 2) * LAYOUT.stepSpacing,
								y: LAYOUT.baseY + (existingRows + i) * LAYOUT.verticalSpacing,
							}
						);
						nodeMap.set(errorNodeId, errorNode);
						resolvedSources.push(errorNode);
					} else if (position.kind === 'resolved' && position.sessionName) {
						const sourceNode =
							sessionToNode.get(position.sessionName) ??
							getOrCreateAgentNode(position.sessionName, sessions, nodeMap, {
								x: LAYOUT.firstAgentX,
								y: LAYOUT.baseY,
							});
						resolvedSources.push(sourceNode);
					} else {
						const errorNodeId = `error-source-${sub.name}-${i}`;
						const errorNode = createErrorNode(
							errorNodeId,
							{
								reason: 'missing-source',
								subscriptionName: sub.name,
								unresolvedId: position.unresolvedId,
								unresolvedName: position.unresolvedName,
								message: position.unresolvedName
									? `Upstream agent "${position.unresolvedName}" no longer exists.`
									: 'An upstream agent referenced by this chain no longer exists.',
							},
							{
								x: LAYOUT.firstAgentX + (targetCol - 2) * LAYOUT.stepSpacing,
								y: LAYOUT.baseY + (existingRows + i) * LAYOUT.verticalSpacing,
							}
						);
						nodeMap.set(errorNodeId, errorNode);
						resolvedSources.push(errorNode);
					}
				}

				// Target is unresolved → emit a target-side error node and continue.
				if (!targetSessionName) {
					const errorNodeId = `error-target-${sub.name}`;
					const errorNode = createErrorNode(
						errorNodeId,
						{
							reason: 'missing-target',
							subscriptionName: sub.name,
							unresolvedId: sub.agent_id,
							message: targetAgentIdMissing
								? `Target agent (id ${sub.agent_id}) no longer exists.`
								: 'Target agent for this chain could not be resolved.',
						},
						pos
					);
					nodeMap.set(errorNodeId, errorNode);
					for (const sourceNode of resolvedSources) {
						edges.push({
							id: `edge-${edgeCount++}`,
							source: sourceNode.id,
							target: errorNodeId,
							mode: 'pass' as EdgeMode,
						});
					}
					continue;
				}

				// Force a new node when this session already appeared earlier in the chain
				// (e.g. A → B → A). Reusing the earlier node would create a back-edge
				// instead of rendering the second occurrence as a distinct node.
				// `forceNew` is ignored when `target_node_key` resolves to an
				// existing node - the user explicitly asked for fan-in onto
				// that shared node, which trumps the back-edge heuristic.
				const alreadyInChain = sessionToNode.has(targetSessionName);
				const targetNode = getOrCreateAgentNode(
					targetSessionName,
					sessions,
					nodeMap,
					pos,
					alreadyInChain,
					sub.target_node_key,
					nodeKeyToNode,
					sub,
					runByNodeId
				);
				sessionToNode.set(targetSessionName, targetNode);
				subNameToNode.set(sub.name, targetNode);
				sessionColumn.set(targetSessionName, targetCol);
				sessionRow.set(targetSessionName, existingRows);

				if (sub.prompt && !edgeActionOf(sub)) {
					// Strip auto-injected {{CUE_SOURCE_OUTPUT}} prefix to prevent accumulation on round-trip
					const AUTO_PREFIX = '{{CUE_SOURCE_OUTPUT}}\n\n';
					const BARE_TOKEN = '{{CUE_SOURCE_OUTPUT}}';
					let strippedPrompt = sub.prompt;
					if (strippedPrompt.startsWith(AUTO_PREFIX)) {
						strippedPrompt = strippedPrompt.slice(AUTO_PREFIX.length);
					} else if (strippedPrompt === BARE_TOKEN) {
						strippedPrompt = '';
					}
					(targetNode.data as AgentNodeData).inputPrompt = strippedPrompt || undefined;
				}
				if (sub.output_prompt) {
					(targetNode.data as AgentNodeData).outputPrompt = sub.output_prompt;
				}
				if (!edgeActionOf(sub)) Object.assign(targetNode.data, cueTurnSettingsOf(sub));
				if (sub.permission_mode) {
					(targetNode.data as AgentNodeData).permissionMode = sub.permission_mode;
				}
				// Fan-in timeout settings
				if (typeof sub.fan_in_timeout_minutes === 'number') {
					(targetNode.data as AgentNodeData).fanInTimeoutMinutes = sub.fan_in_timeout_minutes;
				}
				if (sub.fan_in_timeout_on_fail === 'break' || sub.fan_in_timeout_on_fail === 'continue') {
					(targetNode.data as AgentNodeData).fanInTimeoutOnFail = sub.fan_in_timeout_on_fail;
				}

				// Create edges from pre-resolved source(s) to target.
				// If include_output_from is specified, mark edges whose source is
				// NOT in the list with includeUpstreamOutput=false.
				// If forward_output_from is specified, mark matching edges with
				// forwardOutput=true.
				const includeSet = sub.include_output_from ? new Set(sub.include_output_from) : null;
				const forwardSet = sub.forward_output_from ? new Set(sub.forward_output_from) : null;
				for (const sourceNode of resolvedSources) {
					const sourceName =
						sourceNode.type === 'agent'
							? (sourceNode.data as AgentNodeData).sessionName
							: sourceNode.type === 'command'
								? (sourceNode.data as CommandNodeData).owningSessionName
								: '';
					const edge: PipelineEdge = {
						id: `edge-${edgeCount++}`,
						source: sourceNode.id,
						target: targetNode.id,
						mode: 'pass' as EdgeMode,
						...edgeIdentityOf(sub),
						...edgeActionOf(sub),
					};
					// Only set the flag when there's an explicit include list and
					// this source isn't in it - absence of the flag means "include"
					// (backward-compatible default).
					if (includeSet && !includeSet.has(sourceName)) {
						edge.includeUpstreamOutput = false;
					}
					if (forwardSet && forwardSet.has(sourceName)) {
						edge.forwardOutput = true;
					}
					edges.push(edge);
				}
			}
		}

		// Silent migration: legacy `cli_output: { target }` field on an agent's
		// subscription becomes a downstream command node (mode: cli, send) bound
		// to the same owning session. The runtime's Phase 3 path still handles
		// unmigrated YAML; saving the pipeline upgrades it to the new schema.
		for (const sub of sorted) {
			if (!sub.cli_output?.target) continue;
			// Hand-written YAML (or a half-migrated normalizer pass) may carry
			// legacy `cli_output` alongside the new `action: 'command'`. The
			// command-action node was already created in the main loop above -
			// synthesizing another one here produces a duplicate `-cli-out` node
			// on every reload. Skip the migration in that case.
			if (sub.action === 'command') continue;
			const targetSessionName = findTargetSession(sub, subs, sessions);
			const agentNode = targetSessionName ? sessionToNode.get(targetSessionName) : undefined;
			if (!agentNode) continue;
			const migratedSub: CueSubscription = {
				...sub,
				name: `${sub.name}-cli-out`,
			};
			const cmd: CueCommand = {
				mode: 'cli',
				cli: { command: 'send', target: sub.cli_output.target },
			};
			const commandNode = createCommandNode(
				migratedSub,
				sessions,
				nodeMap,
				{
					x: agentNode.position.x + LAYOUT.stepSpacing,
					y: agentNode.position.y,
				},
				cmd
			);
			edges.push({
				id: `edge-${edgeCount++}`,
				source: agentNode.id,
				target: commandNode.id,
				mode: 'pass' as EdgeMode,
			});
		}

		const pipeline: CuePipeline = {
			id: `pipeline-${baseName}`,
			name: baseName,
			// Prefer a color persisted in YAML (pipeline_color on any
			// subscription). Fall back to palette-order derivation only when no
			// valid color is stored, which happens for legacy YAML or files
			// edited by hand.
			color: firstValidPipelineColor(subs) ?? getNextPipelineColor(pipelines),
			nodes: Array.from(nodeMap.values()),
			edges,
		};

		pipelines.push(pipeline);
	}

	return pipelines;
}

/**
 * Infers the target session name for a subscription.
 *
 * For chain subscriptions, looks at which session in the available sessions list
 * is referenced by subsequent chain links as a source_session.
 * Falls back to matching by name pattern or using the first available session.
 */
function findTargetSession(
	sub: CueSubscription,
	allSubs: CueSubscription[],
	sessions: PipelineSessionInfo[]
): string | null {
	// If the subscription has an explicit agent_id, trust it - the editor writes
	// agent_id whenever the user binds a subscription to a specific session, and
	// per-project-root YAML partitioning guarantees it is never a cross-session leak.
	if (sub.agent_id) {
		const session = sessions.find((s) => s.id === sub.agent_id);
		if (session) return session.name;
		// agent_id references a session that no longer exists - fall through
		// to owner / name-based resolution below.
	}

	// If the subscription was tagged with owning sessions from getGraphData(),
	// use that to resolve the target when unambiguous.
	const owners = (sub as CueSubscription & { _ownerSessions?: string[] })._ownerSessions;
	if (owners && owners.length === 1) {
		// Single owner - this is the definitive target session.
		return owners[0];
	}
	if (owners && owners.length > 1) {
		// Multiple owners (shared project root). For chain subs with source_session,
		// the target is the owner that is NOT the source.
		const sources = Array.isArray(sub.source_session)
			? sub.source_session
			: sub.source_session
				? [sub.source_session]
				: [];
		if (sources.length > 0) {
			const nonSource = owners.find((o) => !sources.includes(o));
			if (nonSource) return nonSource;
		}
		// For initial triggers with multiple owners, fall through to chain-based
		// resolution below which checks the next chain link's source_session.
	}

	// For chain subscriptions, the target is the session that the next chain link
	// references as source_session. Use the explicit pipeline_name when present
	// so user-edited subscription names don't break chain resolution.
	const pipelineKey = getPipelineKey(sub);
	const chainIndex = getChainIndex(sub.name);

	// Find the next chain link that has this subscription's target as its source
	for (const other of allSubs) {
		if (other === sub) continue;
		const otherKey = getPipelineKey(other);
		const otherIndex = getChainIndex(other.name);

		if (otherKey === pipelineKey && otherIndex === chainIndex + 1) {
			// Prefer `source_session_ids` when present - it's the stable
			// identity anchor that survives renames, and using the name
			// here would re-introduce the silent-swap failure mode that
			// `resolveChainSourcePositions` already protects against. Look
			// up the live session by id and return its CURRENT name so the
			// caller's "return session name" contract is preserved.
			const sourceIds = Array.isArray(other.source_session_ids)
				? other.source_session_ids
				: other.source_session_ids
					? [other.source_session_ids]
					: [];
			if (sourceIds.length > 0) {
				const matched = sessions.find((s) => s.id === sourceIds[0]);
				if (matched) return matched.name;
				// Stable id didn't resolve - fall through to legacy name
				// resolution rather than silently returning a possibly-
				// stale legacy name as if it matched.
			}

			const sources = Array.isArray(other.source_session)
				? other.source_session
				: other.source_session
					? [other.source_session]
					: [];

			if (sources.length > 0) {
				return sources[0];
			}
		}
	}

	// If this is the last in the chain, try to find a session matching the pattern
	// Look for a session whose name matches or could be the target
	if (sessions.length > 0) {
		// Check if any session name appears only in this subscription context
		const usedSessions = new Set<string>();
		for (const s of allSubs) {
			if (s.fan_out) {
				for (const name of s.fan_out) usedSessions.add(name);
			}
			const sources = Array.isArray(s.source_session)
				? s.source_session
				: s.source_session
					? [s.source_session]
					: [];
			for (const name of sources) usedSessions.add(name);
		}

		// Try matching subscription base name to a session name.
		// Pipeline names often reflect the target agent (e.g., "Pedsidian" → session "Pedsidian").
		const pipelineKey = getPipelineKey(sub);
		const nameMatch = sessions.find((s) => s.name === pipelineKey);
		if (nameMatch) return nameMatch.name;

		// Prefer an owning session before scanning the global sessions list. The
		// YAML literally lives in that session's project root, so it's a far
		// stronger signal than "first session that isn't already a source" or
		// the unconditional sessions[0] fallback below - the latter would
		// otherwise display the pipeline as connected to whichever session
		// happens to be first in sessions.json (issue #912).
		if (owners && owners.length > 0) {
			const ownerNotUsed = owners.find((o) => !usedSessions.has(o));
			if (ownerNotUsed) return ownerNotUsed;
			return owners[0];
		}

		// For the initial subscription, try to find a session not already used as a source
		// This is a heuristic: the target session is typically the one the YAML belongs to
		for (const session of sessions) {
			if (!usedSessions.has(session.name)) {
				return session.name;
			}
		}

		// Fallback: use the first session
		return sessions[0].name;
	}

	// Last resort: generate a name from the pipeline key
	return `${getPipelineKey(sub)}-agent`;
}

/**
 * Extracts the chain index from a subscription name.
 * Returns 0 for the base name (no -chain- suffix).
 */
function getChainIndex(name: string): number {
	const match = name.match(/-chain-(\d+)$/);
	return match ? parseInt(match[1], 10) : 0;
}

/**
 * Convenience wrapper that extracts subscriptions from CueGraphSession data
 * and converts them into pipeline structures.
 */
export function graphSessionsToPipelines(
	graphSessions: GraphSessionInput[],
	allSessions: PipelineSessionInfo[]
): CuePipeline[] {
	// Collect all subscriptions across all graph sessions, deduplicating by name.
	// Multiple sessions sharing the same project root load the same cue.yaml,
	// so the same subscription can appear in multiple graph sessions.
	//
	// Build a map from subscription name → all graph session names that own it,
	// so pipeline reconstruction can correctly associate agents.
	const ownerMap = new Map<string, string[]>();
	for (const gs of graphSessions) {
		for (const sub of gs.subscriptions) {
			const owners = ownerMap.get(sub.name);
			if (owners) {
				owners.push(gs.sessionName);
			} else {
				ownerMap.set(sub.name, [gs.sessionName]);
			}
		}
	}

	const seen = new Set<string>();
	const allSubscriptions: CueSubscription[] = [];

	for (const gs of graphSessions) {
		for (const sub of gs.subscriptions) {
			if (seen.has(sub.name)) continue;
			seen.add(sub.name);
			const tagged = { ...sub, _ownerSessions: ownerMap.get(sub.name) ?? [] } as CueSubscription & {
				_ownerSessions: string[];
			};
			allSubscriptions.push(tagged);
		}
	}

	return subscriptionsToPipelines(allSubscriptions, allSessions);
}
