import { canonicalJson } from '../canonicalJson';
/**
 * Stable identity key for "subscriptions that represent one visual trigger."
 *
 * The pipeline-editor serializer emits fan-out to mixed or command targets as
 * multiple parallel subscriptions that each re-carry the full trigger event
 * config. Three places need the same notion of "same trigger" and must agree:
 *
 *  - `yamlToPipeline.ts` collapses matching subs onto one trigger node on load.
 *  - `cue-engine.ts` fires every sibling sub when the user clicks Play, so a
 *    manual run matches what a scheduled tick would do.
 *  - `agentRunNowPlan()` (CueModal/cueModalUtils.ts) picks one representative per group for an agent's Run Now.
 *
 * They previously carried three hand-mirrored copies of this function, and the
 * two runtime copies had already drifted from the editor's (missing the
 * re-trigger fields), which let a manual Play fire subs a real tick would not
 * have grouped. One implementation, imported everywhere, removes that class of
 * bug: any divergence in event-specific config still yields a distinct key, so
 * genuinely independent triggers stay independent.
 */

import type { CueSubscription } from './contracts';

export function triggerGroupKey(sub: CueSubscription): string {
	// Sort filter keys so two subs whose filter objects differ only in key
	// insertion order (hand-written YAML or library-reordered round-trips)
	// still collapse to the same visual trigger.
	const filter = sub.filter
		? Object.keys(sub.filter)
				.sort()
				.reduce<Record<string, unknown>>((acc, k) => {
					acc[k] = (sub.filter as Record<string, unknown>)[k];
					return acc;
				}, {})
		: null;
	return canonicalJson({
		event: sub.event,
		plugin: sub.plugin ?? null,
		schedule_times: sub.schedule_times ?? null,
		schedule_days: sub.schedule_days ?? null,
		interval_minutes: sub.interval_minutes ?? null,
		// `time.once` timing. Two one-shots with the same label but different
		// instants are independent triggers and must not collapse onto one
		// node; the matched `-prompt` / `-notify` pair a scheduled task emits
		// shares one instant and correctly stays a single visual trigger.
		fire_at: sub.fire_at ?? null,
		watch: sub.watch ?? null,
		// `autorun.completed` triggers differ by the agent they wait on. Scoped to
		// that event: on `agent.completed` the source is a chain edge, not trigger
		// config, and must not change which subs share a visual trigger.
		autorun_source:
			sub.event === 'autorun.completed'
				? { names: sub.source_session ?? null, ids: sub.source_session_ids ?? null }
				: null,
		repo: sub.repo ?? null,
		poll_minutes: sub.poll_minutes ?? null,
		gh_state: sub.gh_state ?? null,
		gh_label_target: sub.gh_label_target ?? null,
		gh_labels: sub.gh_labels ?? null,
		retrigger_on_comments: sub.retrigger_on_comments ?? null,
		max_notifications: sub.max_notifications ?? null,
		away_minutes: sub.away_minutes ?? null,
		// 0 is the runtime default and is never written to YAML, so an explicit 0
		// and an omitted value are the same trigger.
		settle_minutes: sub.settle_minutes ? sub.settle_minutes : null,
		min_sleep_minutes: sub.min_sleep_minutes ?? null,
		idle_minutes: sub.idle_minutes ?? null,
		// Without the webhook block, two `webhook.received` subs on different
		// paths (or different secrets) collapse into one visual trigger, and the
		// next save rewrites both to whichever config won - silently breaking a
		// working endpoint.
		webhook_path: sub.webhook?.path ?? null,
		webhook_secret: sub.webhook?.secret ?? null,
		webhook_secret_env: sub.webhook?.secret_env ?? null,
		webhook_signature_header: sub.webhook?.signature_header ?? null,
		label: sub.label ?? null,
		filter,
	});
}
