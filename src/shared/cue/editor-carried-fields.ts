/**
 * Which subscription fields the pipeline editor's graph does not show, and so
 * must carry through a save untouched.
 *
 * A save rewrites the whole cue.yaml from the graph, so a field missing from
 * both the graph and this table is deleted from the user's file. That is how a
 * paused subscription used to come back on. The table is exhaustive on purpose:
 * a new `CueSubscription` field fails the type check until someone places it.
 */

import type { CueSubscription } from './contracts';

type FieldHome =
	/** A node, an edge or the graph's shape holds it. */
	| 'graph'
	/** Nothing in the graph shows it: carried on the edge. */
	| 'carried'
	/** Trigger config on a trigger; a chain link has no trigger node, so carried there. */
	| 'trigger';

const FIELD_HOME: Record<keyof CueSubscription, FieldHome> = {
	name: 'graph',
	event: 'graph',
	enabled: 'carried',
	prompt: 'graph',
	output_prompt: 'graph',
	action: 'graph',
	command: 'graph',
	notify: 'graph',
	auto_run: 'graph',
	agent_id: 'graph',
	plugin: 'graph',
	interval_minutes: 'graph',
	schedule_times: 'graph',
	schedule_days: 'graph',
	fire_at: 'graph',
	grace_minutes: 'graph',
	self_destruct_on_failure: 'graph',
	away_minutes: 'graph',
	settle_minutes: 'graph',
	min_sleep_minutes: 'graph',
	idle_minutes: 'graph',
	watch: 'graph',
	repo: 'graph',
	poll_minutes: 'graph',
	gh_state: 'graph',
	gh_label_target: 'graph',
	gh_labels: 'graph',
	retrigger_on_comments: 'graph',
	max_notifications: 'graph',
	webhook: 'graph',
	gate: 'trigger',
	gate_on_unavailable: 'trigger',
	screen_injection: 'trigger',
	injection_threshold: 'trigger',
	on_battery: 'trigger',
	source_session: 'graph',
	source_session_ids: 'graph',
	source_sub: 'graph',
	fan_out: 'graph',
	fan_out_ids: 'graph',
	fan_out_prompts: 'graph',
	fan_out_prompt_files: 'graph',
	fan_out_node_keys: 'graph',
	target_node_key: 'graph',
	fan_in_timeout_minutes: 'graph',
	fan_in_timeout_on_fail: 'graph',
	include_output_from: 'graph',
	forward_output_from: 'graph',
	tier: 'graph',
	model: 'graph',
	effort: 'graph',
	permission_mode: 'graph',
	cli_output: 'graph',
	pipeline_color: 'graph',
	pipeline_name: 'graph',
	label: 'trigger',
	filter: 'trigger',
	shell_arg_mode: 'carried',
	source_output_max_chars: 'carried',
	max_output_chars: 'carried',
	webhook_body_max_chars: 'carried',
	cli_send_timeout_ms: 'carried',
	file_debounce_ms: 'carried',
	debounce_ms: 'carried',
	watch_ignore: 'carried',
	self_edit_cooldown_ms: 'carried',
	allow_self_retrigger: 'carried',
	max_runs_per_hour: 'carried',
};

/** The carried fields of one subscription. `enabled` is present only when it is paused. */
export type CueCarriedFields = Partial<CueSubscription>;

/** The set fields of `sub` that the editor's graph does not show. */
export function carriedFieldsOf(sub: Partial<CueSubscription>): CueCarriedFields {
	const isChainLink = sub.event === 'agent.completed';
	return Object.fromEntries(
		Object.entries(sub).filter(([key, value]) => {
			if (value === undefined) return false;
			if (key === 'enabled') return value === false;
			const home = FIELD_HOME[key as keyof CueSubscription];
			return home === 'carried' || (home === 'trigger' && isChainLink);
		})
	);
}
