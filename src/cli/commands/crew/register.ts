/**
 * Lightweight, zero-heavy-import Commander registration for `maestro-cli crew`.
 *
 * `src/cli/index.ts` imports ONLY this module so non-crew CLI invocations never
 * eagerly load Crew handlers; each subcommand dynamically imports its handler
 * module (`./stage`, `./roster`, `./control`, `./exports`, `./models`, `./admin`)
 * on invocation.
 */

import type { Command } from 'commander';
import {
	CREW_MODEL_BOARD_CEREMONIES,
	CREW_MODEL_EFFORTS,
	CREW_MODEL_MCP_MODES,
	CREW_MODEL_PROMPT_WEIGHTS,
	CREW_MODEL_VERIFIER_PROVIDERS,
} from '../../../shared/crew/constants';
import type { EncoreFeatureDefaults } from '../../../shared/encoreFeatureDefaults';
import { encoreCommand } from '../../utils/encore-gate';
import {
	registerSubcommands,
	withDataDir,
	withJson,
	type CommandOptionSpec,
	type SubcommandGroupDefaults,
} from '../../utils/register';

const loaders = {
	stage: () => import('./stage'),
	roster: () => import('./roster'),
	control: () => import('./control'),
	exports: () => import('./exports'),
	models: () => import('./models'),
	admin: () => import('./admin'),
};

function lazy<G extends keyof typeof loaders>(
	group: G,
	fn: keyof Awaited<ReturnType<(typeof loaders)[G]>>,
	...bound: unknown[]
) {
	return async (...args: unknown[]) => {
		const mod = (await loaders[group]()) as Record<PropertyKey, (...a: unknown[]) => Promise<void>>;
		return mod[fn](...bound, ...args);
	};
}

function addScopeOptions(cmd: Command): Command {
	return cmd
		.option('--workspace <id>', 'Scope to a specific workspace ID, agent name, or local path')
		.option('--all-workspaces', 'Include telemetry across all workspaces')
		.option('--sanitized', 'Redact workspace names/codenames with DLP verification stamp');
}

const SCOPED: SubcommandGroupDefaults = {
	afterOptions: addScopeOptions,
	dataDir: true,
	json: true,
};
const BASE: SubcommandGroupDefaults = { dataDir: true, json: true };
const JSON_STRUCTURED: SubcommandGroupDefaults = { dataDir: true, json: 'Output structured JSON' };

const ANALYTICS_OPTS: readonly CommandOptionSpec[] = [
	['--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y | all', '1m'],
	['--mode <mode>', 'Window mode: rolling | calendar', 'rolling'],
	['--enclave <id>', 'Restrict query to a specific regulated enclave compartment'],
];

const EXPORT_COMMON_OPTS: readonly CommandOptionSpec[] = [
	['--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y', '1q'],
	['--mode <mode>', 'Window mode: rolling | calendar', 'rolling'],
	['--output <path>', 'Output file path (resolved via resolveCliPath)'],
];

/**
 * Register the entire `maestro-cli crew` command tree behind `encoreCommand()`.
 * Hidden from `--help`, `reference`, and `completions` while `encoreFeatures.crew` is off.
 */
export function registerCrewCommands(
	program: Command,
	encoreFlags: EncoreFeatureDefaults
): Command {
	const crewCmd = encoreCommand(program, 'crew', 'crew', encoreFlags).description(
		'Maestro Crew: live FlashMob UML diagrams, audited persona dossiers, spotlights, banter, and One-Click Setup'
	);

	registerSubcommands(
		crewCmd,
		[
			{
				name: 'status',
				description: 'Show Crew plugin status, setup readiness, and VV totals',
				options: [
					['--remote <peer-id>', 'Inspect read-only hosted Crew mirror status for a remote peer'],
				],
				action: lazy('stage', 'crewStatus'),
			},
			{
				name: 'roster',
				description: 'List Crew personas with hired/benched and live engagement status',
				options: [
					['--installed-only', 'Show only locally installed personas'],
					['--squad <squad>', 'Filter by squad name'],
				],
				action: lazy('roster', 'crewRoster'),
			},
			{
				name: 'highlight <persona>',
				description: 'Show or refresh 5-horizon CIS contribution spotlights for a persona',
				options: [
					['--horizon <horizon>', 'Horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y'],
					['--mode <mode>', 'Window mode: rolling | calendar'],
					['--refresh', 'Force recomputation of the selected horizon'],
					['--ai', 'Request opt-in fail-closed zero-tool AI polish when refreshing'],
				],
				action: lazy('roster', 'crewHighlight'),
			},
			{
				name: 'pin-highlight <persona> <horizon> <candidate-id>',
				description: 'Pin a spotlight candidate ID (or "clear" to unpin; never alters VV)',
				options: [['--mode <mode>', 'Window mode: rolling | calendar']],
				action: lazy('roster', 'crewPinHighlight'),
			},
			{
				name: 'tasks',
				description: 'List discovered Crew / FlashMob task sessions',
				options: [
					['--active-only', 'Show only non-completed tasks'],
					['--limit <n>', 'Maximum tasks to return (1..200)'],
				],
				action: lazy('stage', 'crewTasks'),
			},
			{
				name: 'diagram <task-id>',
				description: 'Project or export a task UML diagram (sequence or activity view)',
				options: [
					['--view <view>', 'Diagram view: sequence | activity (default: activity)'],
					['--at-step <n>', 'Replay diagram state at step index <n>'],
					['--format <format>', 'Output format: json | mermaid | svg (default: mermaid)'],
					['-o, --output <path>', 'Write diagram output to a file path (no dialogs)'],
				],
				action: lazy('stage', 'crewDiagram'),
			},
			{
				name: 'hire <persona>',
				description: 'Hire a Crew persona onto the active roster',
				action: lazy('roster', 'crewHireOrBench', 'hire'),
			},
			{
				name: 'bench <persona>',
				description: 'Bench a Crew persona on the active roster',
				action: lazy('roster', 'crewHireOrBench', 'bench'),
			},
			{
				name: 'alter-ego <persona> <variant>',
				description: 'Switch a persona to one of its registered alter-egos',
				action: lazy('roster', 'crewAlterEgo'),
			},
			{
				name: 'nickname <persona> <name>',
				description: 'Set a persona nickname (or "clear" to remove it)',
				action: lazy('roster', 'crewNickname'),
			},
			{
				name: 'kudos <persona> <note>',
				description: 'Record non-VV manager kudos and optional stamp for a persona',
				options: [
					['--stamp <stamp>', 'Optional manager stamp: mvp|needs-coffee|on-watch|promoted'],
					['--task <id>', 'Optional task ID to link kudos for reward reinforcement'],
					['--task-title <title>', 'Optional human-readable title of the rewarded task'],
				],
				action: lazy('roster', 'crewKudos'),
			},
			{
				name: 'banter <persona>',
				description: 'Trigger an in-character playful banter interaction (INV-CREW-FUN-01)',
				options: [
					[
						'--kind <kind>',
						'Banter kind: poke | roast | hype | pip | watercooler (default: poke, or watercooler with --message)',
					],
					['--target <persona>', 'Optional second persona for cross-banter'],
					['--message <text>', 'Optional user message for interactive Watercooler banter chat'],
					['--ai', 'Request opt-in fail-closed AI-spiced banter when enabled'],
				],
				action: lazy('roster', 'crewBanter'),
			},
			{
				name: 'watercooler',
				description: 'Show recent Crew watercooler banter history',
				options: [
					['--persona <persona>', 'Filter history to one persona'],
					['--limit <n>', 'Maximum banter entries to display'],
				],
				action: lazy('roster', 'crewWatercooler'),
			},
			{
				name: 'banter-level [level]',
				description: 'Get or set banter level: off | playful | unhinged-lite',
				options: [['--persona <persona>', 'Target a single persona instead of the global default']],
				action: lazy('roster', 'crewBanterLevel'),
			},
			{
				name: 'chaos-drill',
				description: 'Run the ephemeral adversarial security self-test against the Crew pipeline',
				action: lazy('admin', 'crewChaosDrill'),
			},
			{
				name: 'refresh',
				description: 'Force a fresh Crew snapshot across ledger, workspaces, and Maestro stats',
				action: lazy('stage', 'crewRefresh'),
			},
			{
				name: 'draft',
				description:
					'Compute a pre-flight squad draft, relative token weight, and [CREW-DRAFT] preamble',
				options: [
					[
						'--preset <id>',
						'Squad preset: auto|founding-5|core-build|fast-spike|security-red-team|ops|growth|all|custom',
					],
					['--personas <csv>', 'Comma-separated persona slugs (1..8)'],
					[
						'--verify <mode>',
						'Verification mode: none|single_verifier|cross_family_verifier|full_3_gate_flashmob',
					],
					['--waves <n>', 'Expected wave count (1..5)'],
					['--autonomy <level>', 'Autonomy level: autopilot|critical-only|strategic|boardroom'],
					['--mode <mode>', 'Target mode: composer | autorun', 'composer'],
				],
				action: lazy('control', 'crewDraft'),
			},
			{
				name: 'meter',
				description: 'Show live [crew-meter] token burn projections and Watchdog alerts',
				options: [
					['--watch', 'Stream periodic meter snapshots until interrupted'],
					['--interval <ms>', 'Polling interval in ms when --watch is set (default: 2000)'],
					['--persona <slug>', 'Filter meters and alerts to one persona'],
					['--include-acknowledged', 'Include acknowledged Watchdog alerts'],
				],
				action: lazy('control', 'crewMeter'),
			},
			{
				name: 'diff-attribution',
				description: 'Resolve per-file Crew attribution for a git diff (<= 200 files)',
				options: [
					['--ref <rev>', 'Git ref or commit range to inspect'],
					['--files <csv>', 'Comma-separated repo-relative file paths to attribute'],
				],
				action: lazy('stage', 'crewDiffAttribution'),
			},
			{
				name: 'trophies <persona>',
				description: 'Show the 5 canonical receipt-backed personal milestones for a persona',
				options: [['--enclave <id>', 'Restrict query to a specific regulated enclave compartment']],
				action: lazy('stage', 'crewTrophies'),
			},
			{
				name: 'standup',
				description: 'Generate a $0 deterministic Shift Handoff / Crew Standup digest',
				options: [
					['--days <n>', 'Lookback window in days (1-30, default: 7)'],
					['--ai-polish', 'Opt-in fail-closed zero-tool AI polish (requires noToolsArgs)'],
					['--enclave <id>', 'Restrict query to a specific regulated enclave compartment'],
				],
				action: lazy('exports', 'crewStandup'),
			},
			{
				name: 'export-playbook <task-id>',
				description:
					'Export a completed passing Crew DAG as a Draft Auto Run Markdown playbook (never auto-runs)',
				options: [
					['--output <path>', 'Output file path (resolved via resolveCliPath)'],
					['--name <name>', 'Optional Draft playbook display name'],
					['--dry-run', 'Preview generated playbook files without writing to disk'],
				],
				action: lazy('exports', 'crewExportPlaybook'),
			},
		],
		SCOPED
	);

	const dossierCmd = withJson(
		withDataDir(
			addScopeOptions(
				crewCmd
					.command('dossier [persona]')
					.description('Inspect an audited persona dossier with 5-horizon contribution spotlights')
					.option(
						'--horizon <horizon>',
						'Focus horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y'
					)
					.option('--mode <mode>', 'Window mode: rolling | calendar')
			)
		)
	).action(lazy('roster', 'crewDossier'));

	registerSubcommands(
		dossierCmd,
		[
			{
				name: 'export <persona>',
				description: 'Export a persona dossier to Markdown or JSON without UI dialogs',
				options: [
					{
						flags: '-o, --output <path>',
						description: 'Output file path (resolved against shell cwd)',
						required: true,
					},
					['--format <format>', 'Output format: md | json'],
					['--horizon <horizon>', 'Focus horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y'],
					['--mode <mode>', 'Window mode: rolling | calendar'],
					['--include-banter', 'Append non-audited banter/kudos section (INV-CREW-FUN-01)'],
				],
				action: async (p, o) =>
					(await loaders.roster()).crewDossierExport(p, { ...dossierCmd.opts(), ...o }),
			},
		],
		SCOPED
	);

	registerSubcommands(
		crewCmd.command('settings').description('Read or update Maestro Crew plugin settings'),
		[
			{
				name: 'get',
				description: 'Read current Crew plugin settings',
				action: lazy('admin', 'crewSettingsGet'),
			},
			{
				name: 'set <key> <value>',
				description:
					'Update one mutable Crew plugin setting (for rigor/autonomy posture, use `crew posture set`)',
				action: lazy('admin', 'crewSettingsSet'),
			},
		],
		BASE
	);

	registerSubcommands(
		crewCmd
			.command('setup')
			.description('Check readiness, install, update, and validate local Crew & harnesses'),
		[
			{
				name: 'status',
				description: 'Run a fast read-only readiness probe listing any missing Crew components',
				action: lazy('admin', 'crewSetupStatus'),
			},
			{
				name: 'install',
				description: 'Install CrewFlashMob, personas, and harness sync (use --dry-run to preview)',
				options: [
					[
						'--preset <preset>',
						'Persona preset: all|founding-5|executive|build|ops|growth|custom',
						'all',
					],
					['--persona <csv>', 'Comma-separated persona IDs to install'],
					['--harness <csv>', 'Comma-separated harness IDs to sync'],
					['--all-harnesses', 'Sync all supported local harnesses'],
					['--antigravity-mode <mode>', 'Antigravity mode: skills (1x) | agents (4x)', 'skills'],
					['--repos-dir <path>', 'Target directory for CrewFlashMob checkout'],
					['--dry-run', 'Preview target repos, personas, and paths without mutating disk'],
				],
				action: lazy('admin', 'crewSetupInstall'),
			},
			{
				name: 'update',
				description: 'Fast-forward update local CrewFlashMob checkout and re-sync harnesses',
				options: [
					['--harness <csv>', 'Comma-separated harness IDs to re-sync'],
					['--all-harnesses', 'Re-sync all supported local harnesses'],
					['--antigravity-mode <mode>', 'Antigravity mode: skills (1x) | agents (4x)'],
					['--repos-dir <path>', 'Target directory for CrewFlashMob checkout'],
					['--dry-run', 'Preview update without mutating disk'],
				],
				action: lazy('admin', 'crewSetupUpdate'),
			},
			{
				name: 'validate',
				description: 'Run doctor, status, plan smoke check, and Maestro chaos-drill',
				action: lazy('admin', 'crewSetupValidate'),
			},
			{
				name: 'cancel',
				description: 'Cancel an in-flight Crew setup installation or update',
				action: lazy('admin', 'crewSetupCancel'),
			},
		],
		BASE
	);

	registerSubcommands(
		crewCmd
			.command('pushback')
			.description('List and resolve [CREW-PUSHBACK] decision cards (SafeGate hard-blocks locked)'),
		[
			{
				name: 'list',
				description: 'List open (or all) Crew pushback decision cards',
				options: [['--include-resolved', 'Include previously resolved pushbacks']],
				action: lazy('control', 'crewPushbackList'),
			},
			{
				name: 'approve <id>',
				description: 'Approve a Crew pushback decision card',
				options: [
					['--persona <slug>', 'Persona slug that raised the pushback'],
					['--reason <text>', 'Optional approval note (<= 500 chars)'],
				],
				action: lazy('control', 'crewPushbackResolve', 'approve'),
			},
			{
				name: 'override <id>',
				description: 'Override a non-SafeGate pushback decision card (requires --reason)',
				options: [
					{
						flags: '--reason <text>',
						description: 'Mandatory override rationale (<= 500 chars)',
						required: true,
					},
					['--persona <slug>', 'Persona slug that raised the pushback'],
				],
				action: lazy('control', 'crewPushbackResolve', 'override'),
			},
			{
				name: 'guidance <id>',
				description: 'Provide human guidance for a Crew pushback decision card (requires --reason)',
				options: [
					{
						flags: '--reason <text>',
						description: 'Mandatory guidance text (<= 500 chars)',
						required: true,
					},
					['--persona <slug>', 'Persona slug that raised the pushback'],
				],
				action: lazy('control', 'crewPushbackResolve', 'guidance'),
			},
		],
		SCOPED
	);

	registerSubcommands(
		crewCmd
			.command('posture')
			.description('Inspect or update editable Crew Rigor & Autonomy posture overrides'),
		[
			{
				name: 'get',
				description: 'Read effective workspace Rigor & Autonomy posture',
				options: [['--persona <slug>', 'Inspect overrides including a specific persona']],
				action: lazy('control', 'crewPostureGet'),
			},
			{
				name: 'set',
				description: 'Persist workspace or per-persona Rigor/Autonomy overrides in Maestro cache',
				options: [
					['--rigor <level>', 'Rigor level: off | lite | full | paranoid'],
					[
						'--autonomy <level>',
						'Autonomy level: autopilot | critical-only | strategic | boardroom',
					],
					['--persona <slug>', 'Scope rigor override to one persona'],
					['--clear', 'Clear override and inherit default posture'],
				],
				action: lazy('control', 'crewPostureSet'),
			},
		],
		SCOPED
	);

	registerSubcommands(
		crewCmd.command('watchdog').description('Manage Crew anomaly Watchdog alerts'),
		[
			{
				name: 'ack <alert-id>',
				description: 'Acknowledge/snooze a Watchdog alert for the rest of its active run',
				options: [
					['--persona <slug>', 'Optional persona slug associated with the alert'],
					['--run <key>', 'Optional run or slice key associated with the alert'],
				],
				action: lazy('control', 'crewWatchdogAck'),
			},
		],
		SCOPED
	);

	registerSubcommands(
		crewCmd
			.command('federation')
			.description('Inspect read-only hosted Crew mirrors across federated SSH peers'),
		[
			{
				name: 'peers',
				description: 'List federated remote peers with hosted Crew mirror status',
				action: lazy('stage', 'crewFederationPeers'),
			},
		],
		BASE
	);

	registerSubcommands(
		crewCmd
			.command('analytics')
			.description('$0 local Crew analytics (Cost-to-VV Quadrant & Team Chemistry Matrix)'),
		[
			{
				name: 'quadrant',
				description: 'Compute the Cost-to-VV Efficiency Quadrant scatter report',
				options: ANALYTICS_OPTS,
				action: lazy('stage', 'crewAnalyticsQuadrant'),
			},
			{
				name: 'chemistry',
				description: 'Compute the Writer x Verifier Team Chemistry & Friction Matrix',
				options: ANALYTICS_OPTS,
				action: lazy('stage', 'crewAnalyticsChemistry'),
			},
		],
		SCOPED
	);

	registerSubcommands(
		crewCmd
			.command('export')
			.description('Export sanitized Crew Executive Impact Reviews and Yearbook Cards'),
		[
			{
				name: 'review',
				description: 'Export a strictly audited Executive Impact Review (md or json)',
				options: [
					...EXPORT_COMMON_OPTS,
					['--format <format>', 'Output format: md | json', 'md'],
					['--enclave <id>', 'Restrict query to a specific regulated enclave compartment'],
				],
				configure: addScopeOptions,
				action: lazy('exports', 'crewExportReview'),
			},
			{
				name: 'yearbook',
				description: 'Export a Crew Yearbook Card (md, svg, or json; defaults to --sanitized)',
				options: [
					...EXPORT_COMMON_OPTS,
					['--format <format>', 'Output format: md | svg | json', 'md'],
					[
						'--sanitized',
						'Redact project names, IDs, and secrets with REDACTION VERIFIED (default)',
					],
					['--unsanitized', 'Include raw workspace/effort names for internal local review'],
					['--no-blooper', 'Omit the Watercooler Non-VV Blooper Award section'],
					['--theme <polarity>', 'SVG theme polarity: dark | light', 'dark'],
					['--workspace <id>', 'Scope to a specific workspace ID, agent name, or local path'],
					['--all-workspaces', 'Include telemetry across all workspaces'],
					['--enclave <id>', 'Restrict query to a specific regulated enclave compartment'],
				],
				json: 'Output structured JSON receipt to stdout',
				action: lazy('exports', 'crewExportYearbook'),
			},
		],
		BASE
	);

	registerSubcommands(
		crewCmd
			.command('packs')
			.description('List and manage explicit opt-in for Tier-0 Crew persona flavor packs'),
		[
			{
				name: 'list',
				description:
					'List installed Tier-0 Crew persona flavor packs with provenance and opt-in status',
				action: lazy('admin', 'crewPacksList'),
			},
			{
				name: 'opt-in <pack-id>',
				description: 'Explicitly opt in a Tier-0 community Crew persona flavor pack',
				action: lazy('admin', 'crewPackOptIn'),
			},
			{
				name: 'opt-out <pack-id>',
				description: 'Opt out a Tier-0 community Crew persona flavor pack',
				action: lazy('admin', 'crewPackOptOut'),
			},
		],
		JSON_STRUCTURED
	);

	registerSubcommands(
		crewCmd
			.command('models')
			.description(
				'Inspect $0 local Model Efficacy analytics and manage harness profile overrides'
			),
		[
			{
				name: 'summary',
				commandOptions: { isDefault: true },
				description:
					'Show per-model Strengths, Weaknesses, Verified Pass %, Median Speed, Cost/Pass & Tuning',
				options: [
					['--lens <lens>', 'Grouping lens: domain | taskShape', 'domain'],
					['--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y | all', 'all'],
					['--split-versions', 'Split rows by model version instead of grouping versions'],
					['--enclave <id>', 'Restrict query to a specific regulated enclave compartment'],
				],
				configure: addScopeOptions,
				action: lazy('models', 'crewModelsSummary'),
			},
			{
				name: 'profile-set <model-key>',
				description:
					'Atomically update a harness tuning override in $CREW_CONFIG_DIR/model-profiles.json',
				options: [
					['--prompt-weight <weight>', `Prompt weight: ${CREW_MODEL_PROMPT_WEIGHTS.join(' | ')}`],
					['--prefer-single-below <n>', 'Prefer single-agent below slice count (integer 0..12)'],
					[
						'--board-ceremony <mode>',
						`Board ceremony mode: ${CREW_MODEL_BOARD_CEREMONIES.join(' | ')}`,
					],
					['--mcp-tools <mode>', `MCP tool mode: ${CREW_MODEL_MCP_MODES.join(' | ')}`],
					['--verifier-ratio <n>', 'Verifier-to-worker ratio (integer 1..8)'],
					[
						'--preferred-verifier <provider>',
						`Preferred verifier provider: ${CREW_MODEL_VERIFIER_PROVIDERS.join(' | ')}`,
					],
					['--max-slices <n>', 'Max slices per wave (integer 1..16)'],
					['--effort <level>', `Reasoning effort: ${CREW_MODEL_EFFORTS.join(' | ')} | none`],
					['--custom-guidance <text>', 'Optional custom guidance note (<= 240 chars)'],
				],
				json: 'Output structured JSON',
				action: lazy('models', 'crewModelsProfileSet'),
			},
			{
				name: 'profile-reset <model-key>',
				description:
					'Atomically remove a custom harness tuning override from $CREW_CONFIG_DIR/model-profiles.json',
				json: 'Output structured JSON',
				action: lazy('models', 'crewModelsProfileReset'),
			},
		],
		BASE
	);

	return crewCmd;
}
