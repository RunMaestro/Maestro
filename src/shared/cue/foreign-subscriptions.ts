/**
 * Foreign Cue subscriptions: entries in a cue.yaml that belong to an agent on
 * ANOTHER install.
 *
 * One repository can be an agent on several machines (a synced vault, a git
 * checkout on two Macs). Its `.maestro/cue.yaml` then carries subscriptions
 * whose `agent_id` names an agent that exists only on the other machine. Those
 * subscriptions are valid there and meaningless here. This install must:
 *
 *   - never fire them (the engine already skips an `agent_id` it cannot match),
 *   - never show them as editable pipelines,
 *   - never rewrite, drop, or delete them, nor the prompt files they reference.
 *
 * Every writer that rewrites or deletes a cue.yaml on behalf of the pipeline
 * editor or the engine routes through {@link partitionForeignSubscriptions}
 * so the "is this ours?" rule lives in one place.
 */

/** The fields that decide which agent a subscription belongs to. */
interface SubscriptionOwnership {
	agent_id?: unknown;
	source_session_ids?: unknown;
}

function asOwnership(sub: unknown): SubscriptionOwnership | null {
	return sub && typeof sub === 'object' ? (sub as SubscriptionOwnership) : null;
}

function idList(value: unknown): string[] {
	if (typeof value === 'string') return value.length > 0 ? [value] : [];
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
	}
	return [];
}

/**
 * True when `sub` belongs to an agent this install does not know.
 *
 * - An `agent_id` decides it: foreign when that id is not a local agent.
 * - With no `agent_id` (a legacy, unowned sub), the upstream ids decide it:
 *   foreign when it names `source_session_ids` and none of them is local.
 * - Anything else is local, including a legacy sub with no ids at all, which
 *   every agent at the root shares.
 */
export function isForeignSubscription(sub: unknown, knownAgentIds: ReadonlySet<string>): boolean {
	const record = asOwnership(sub);
	if (!record) return false;
	if (typeof record.agent_id === 'string' && record.agent_id.length > 0) {
		return !knownAgentIds.has(record.agent_id);
	}
	const upstream = idList(record.source_session_ids);
	return upstream.length > 0 && !upstream.some((id) => knownAgentIds.has(id));
}

/** Split subscriptions into the ones this install owns and the foreign ones,
 *  keeping each side in file order. */
export function partitionForeignSubscriptions<T>(
	subscriptions: readonly T[],
	knownAgentIds: ReadonlySet<string>
): { local: T[]; foreign: T[] } {
	const local: T[] = [];
	const foreign: T[] = [];
	for (const sub of subscriptions) {
		(isForeignSubscription(sub, knownAgentIds) ? foreign : local).push(sub);
	}
	return { local, foreign };
}

/**
 * Every project-relative prompt file the subscriptions reference
 * (`prompt_file`, `output_prompt_file`, each `fan_out_prompt_files` entry).
 * This is the keep-set for prompt pruning: a file in it must survive.
 * Absolute paths are skipped; they live outside `.maestro/prompts/`.
 */
export function collectPromptFileRefs(subscriptions: Iterable<unknown>): Set<string> {
	const refs = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value !== 'string' || value.length === 0) return;
		if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(value)) return;
		refs.add(value);
	};
	for (const sub of subscriptions) {
		if (!sub || typeof sub !== 'object') continue;
		const record = sub as Record<string, unknown>;
		add(record.prompt_file);
		add(record.output_prompt_file);
		if (Array.isArray(record.fan_out_prompt_files)) {
			for (const entry of record.fan_out_prompt_files) add(entry);
		}
	}
	return refs;
}
