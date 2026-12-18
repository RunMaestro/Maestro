/**
 * Lightweight, zero-heavy-import Commander registration for `maestro-cli crew`.
 *
 * `src/cli/index.ts` imports ONLY this module so non-crew CLI invocations never
 * eagerly load Crew handlers; each subcommand dynamically imports its handler
 * module (`./stage`, `./roster`, `./control`, `./exports`, `./models`, `./admin`)
 * on invocation.
 */

import type { Command } from 'commander';
import type * as CrewChunk from '../chunks/crew';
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
	registerGroup,
	registerSubcommands,
	withDataDir,
	withJson,
	type OptionMap,
	type SubcommandGroupDefaults,
} from '../../utils/register';

type CrewChunkModule = typeof CrewChunk;
type CrewChunkGroup = keyof CrewChunkModule;

function createCrewLazy(loadCrewChunk: () => Promise<CrewChunkModule>) {
	return function lazy<G extends CrewChunkGroup>(
		group: G,
		fn: keyof CrewChunkModule[G],
		...bound: unknown[]
	) {
		return async (...args: unknown[]) => {
			const chunk = await loadCrewChunk();
			const mod = chunk[group] as Record<PropertyKey, (...a: unknown[]) => Promise<void>>;
			return mod[fn](...bound, ...args);
		};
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

const ANALYTICS_OPTS: OptionMap = {
	'--horizon <horizon>': ['Horizon: 1w | 1m | 1q | 1y | all', '1m'],
	'--mode <mode>': ['Window mode: rolling | calendar', 'rolling'],
	'--enclave <id>': 'Restrict query to a specific regulated enclave compartment',
};

const EXPORT_COMMON_OPTS: OptionMap = {
	'--horizon <horizon>': ['Horizon: 1w | 1m | 1q | 1y', '1q'],
	'--mode <mode>': ['Window mode: rolling | calendar', 'rolling'],
	'--output <path>': 'Output file path (resolved via resolveCliPath)',
};

/**
 * Register the entire `maestro-cli crew` command tree behind `encoreCommand()`.
 * Hidden from `--help`, `reference`, and `completions` while `encoreFeatures.crew` is off.
 */
export function registerCrewCommands(
	program: Command,
	encoreFlags: EncoreFeatureDefaults,
	loadCrewChunk: () => Promise<CrewChunkModule> = () => import('../chunks/crew')
): Command {
	const lazy = createCrewLazy(loadCrewChunk);
	const crewCmd = encoreCommand(program, 'crew', 'crew', encoreFlags).description(
		'Maestro Crew: live FlashMob UML diagrams, audited persona dossiers, spotlights, banter, and One-Click Setup'
	);

	registerSubcommands(
		crewCmd,
		{
			status: [
				'Show Crew plugin status, setup readiness, and VV totals',
				{
					'--remote <peer-id>': 'Inspect read-only hosted Crew mirror status for a remote peer',
				},
				lazy('stage', 'crewStatus'),
			],
			roster: [
				'List Crew personas with hired/benched and live engagement status',
				{
					'--installed-only': 'Show only locally installed personas',
					'--squad <squad>': 'Filter by squad name',
				},
				lazy('roster', 'crewRoster'),
			],
			'highlight <persona>': [
				'Show or refresh 5-horizon CIS contribution spotlights for a persona',
				{
					'--horizon <horizon>': 'Horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y',
					'--mode <mode>': 'Window mode: rolling | calendar',
					'--refresh': 'Force recomputation of the selected horizon',
					'--ai': 'Request opt-in fail-closed zero-tool AI polish when refreshing',
				},
				lazy('roster', 'crewHighlight'),
			],
			'pin-highlight <persona> <horizon> <candidate-id>': [
				'Pin a spotlight candidate ID (or "clear" to unpin; never alters VV)',
				{ '--mode <mode>': 'Window mode: rolling | calendar' },
				lazy('roster', 'crewPinHighlight'),
			],
			tasks: [
				'List discovered Crew / FlashMob task sessions',
				{
					'--active-only': 'Show only non-completed tasks',
					'--limit <n>': 'Maximum tasks to return (1..200)',
				},
				lazy('stage', 'crewTasks'),
			],
			'diagram <task-id>': [
				'Project or export a task UML diagram (sequence or activity view)',
				{
					'--view <view>': 'Diagram view: sequence | activity (default: activity)',
					'--at-step <n>': 'Replay diagram state at step index <n>',
					'--format <format>': 'Output format: json | mermaid | svg (default: mermaid)',
					'-o, --output <path>': 'Write diagram output to a file path (no dialogs)',
				},
				lazy('stage', 'crewDiagram'),
			],
			'hire <persona>': [
				'Hire a Crew persona onto the active roster',
				lazy('roster', 'crewHireOrBench', 'hire'),
			],
			'bench <persona>': [
				'Bench a Crew persona on the active roster',
				lazy('roster', 'crewHireOrBench', 'bench'),
			],
			'alter-ego <persona> <variant>': [
				'Switch a persona to one of its registered alter-egos',
				lazy('roster', 'crewAlterEgo'),
			],
			'nickname <persona> <name>': [
				'Set a persona nickname (or "clear" to remove it)',
				lazy('roster', 'crewNickname'),
			],
			'kudos <persona> <note>': [
				'Record non-VV manager kudos and optional stamp for a persona',
				{
					'--stamp <stamp>': 'Optional manager stamp: mvp|needs-coffee|on-watch|promoted',
					'--task <id>': 'Optional task ID to link kudos for reward reinforcement',
					'--task-title <title>': 'Optional human-readable title of the rewarded task',
				},
				lazy('roster', 'crewKudos'),
			],
			'banter <persona>': [
				'Trigger an in-character playful banter interaction (never counted in scores)',
				{
					'--kind <kind>':
						'Banter kind: poke | roast | hype | pip | watercooler (default: poke, or watercooler with --message)',
					'--target <persona>': 'Optional second persona for cross-banter',
					'--message <text>': 'Optional user message for interactive Watercooler banter chat',
					'--ai': 'Request opt-in fail-closed AI-spiced banter when enabled',
				},
				lazy('roster', 'crewBanter'),
			],
			watercooler: [
				'Show recent Crew watercooler banter history',
				{
					'--persona <persona>': 'Filter history to one persona',
					'--limit <n>': 'Maximum banter entries to display',
				},
				lazy('roster', 'crewWatercooler'),
			],
			'banter-level [level]': [
				'Get or set banter level: off | playful | unhinged-lite',
				{ '--persona <persona>': 'Target a single persona instead of the global default' },
				lazy('roster', 'crewBanterLevel'),
			],
			'chaos-drill': [
				'Run the ephemeral adversarial security self-test against the Crew pipeline',
				lazy('admin', 'crewChaosDrill'),
			],
			refresh: [
				'Force a fresh Crew snapshot across workspaces and Maestro stats',
				lazy('stage', 'crewRefresh'),
			],
			draft: [
				'Compute a pre-flight squad draft, relative token weight, and [CREW-DRAFT] preamble',
				{
					'--preset <id>':
						'Squad preset: auto|founding-5|core-build|fast-spike|security-red-team|ops|growth|all|custom',
					'--personas <csv>': 'Comma-separated persona slugs (1..8)',
					'--verify <mode>':
						'Verification mode: none|single_verifier|cross_family_verifier|full_3_gate_flashmob',
					'--waves <n>': 'Expected wave count (1..5)',
					'--autonomy <level>': 'Autonomy level: autopilot|critical-only|strategic|boardroom',
					'--mode <mode>': ['Target mode: composer | autorun', 'composer'],
				},
				lazy('control', 'crewDraft'),
			],
			meter: [
				'Show live [crew-meter] token burn projections and Watchdog alerts',
				{
					'--watch': 'Stream periodic meter snapshots until interrupted',
					'--interval <ms>': 'Polling interval in ms when --watch is set (default: 2000)',
					'--persona <slug>': 'Filter meters and alerts to one persona',
					'--include-acknowledged': 'Include acknowledged Watchdog alerts',
				},
				lazy('control', 'crewMeter'),
			],
			'diff-attribution': [
				'Resolve per-file Crew attribution for a git diff (<= 200 files)',
				{
					'--ref <rev>': 'Git ref or commit range to inspect',
					'--files <csv>': 'Comma-separated repo-relative file paths to attribute',
				},
				lazy('stage', 'crewDiffAttribution'),
			],
			'trophies <persona>': [
				'Show the receipt-backed personal milestones a persona has earned from FlashMob runs',
				{ '--enclave <id>': 'Restrict query to a specific regulated enclave compartment' },
				lazy('stage', 'crewTrophies'),
			],
			standup: [
				'Generate a $0 deterministic Shift Handoff / Crew Standup digest',
				{
					'--days <n>': 'Lookback window in days (1-30, default: 7)',
					'--ai-polish': 'Opt-in fail-closed zero-tool AI polish (requires noToolsArgs)',
					'--enclave <id>': 'Restrict query to a specific regulated enclave compartment',
				},
				lazy('exports', 'crewStandup'),
			],
			'export-playbook <task-id>': [
				'Export a completed passing Crew DAG as a Draft Auto Run Markdown playbook (never auto-runs)',
				{
					'--output <path>': 'Output file path (resolved via resolveCliPath)',
					'--name <name>': 'Optional Draft playbook display name',
					'--dry-run': 'Preview generated playbook files without writing to disk',
				},
				lazy('exports', 'crewExportPlaybook'),
			],
		},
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
		{
			'export <persona>': [
				'Export a persona dossier to Markdown or JSON without UI dialogs',
				{
					'!-o, --output <path>': 'Output file path (resolved against shell cwd)',
					'--format <format>': 'Output format: md | json',
					'--horizon <horizon>': 'Focus horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y',
					'--mode <mode>': 'Window mode: rolling | calendar',
					'--include-banter':
						'Append a banter and kudos section (for fun only, never counted in scores)',
				},
				async (p, o) =>
					(await loadCrewChunk()).roster.crewDossierExport(p, { ...dossierCmd.opts(), ...o }),
			],
		},
		SCOPED
	);

	registerGroup(
		crewCmd,
		'settings',
		'Read or update Maestro Crew plugin settings',
		{
			get: ['Read current Crew plugin settings', lazy('admin', 'crewSettingsGet')],
			'set <key> <value>': [
				'Update one mutable Crew plugin setting (for rigor/autonomy posture, use `crew posture set`)',
				lazy('admin', 'crewSettingsSet'),
			],
		},
		BASE
	);

	registerGroup(
		crewCmd,
		'flashmob-config',
		'Read or update CrewFlashMob runtime controls (turn cap, auto-update, writing style)',
		{
			get: [
				'Read turn-cap.json, auto-update.json, and user-style.json from the Crew config folder',
				lazy('admin', 'crewFlashMobConfigGet'),
			],
			'set <key> <value>': [
				'Update one CrewFlashMob runtime control (e.g. turnCap.maxCapTurns 300); unknown keys list every allowed key',
				lazy('admin', 'crewFlashMobConfigSet'),
			],
		},
		BASE
	);

	registerGroup(
		crewCmd,
		'setup',
		'Check readiness, install, update, and validate local Crew & harnesses',
		{
			status: [
				'Run a fast read-only readiness probe listing any missing Crew components',
				lazy('admin', 'crewSetupStatus'),
			],
			install: [
				'Install CrewFlashMob, personas, and harness sync (use --dry-run to preview)',
				{
					'--preset <preset>': [
						'Persona preset: all|founding-5|executive|build|ops|growth|custom',
						'all',
					],
					'--persona <csv>': 'Comma-separated persona IDs to install',
					'--harness <csv>': 'Comma-separated harness IDs to sync',
					'--all-harnesses': 'Sync all supported local harnesses',
					'--antigravity-mode <mode>': ['Antigravity mode: skills (1x) | agents (4x)', 'skills'],
					'--repos-dir <path>': 'Target directory for CrewFlashMob checkout',
					'--dry-run': 'Preview target repos, personas, and paths without mutating disk',
				},
				lazy('admin', 'crewSetupInstall'),
			],
			update: [
				'Fast-forward update local CrewFlashMob checkout and re-sync harnesses',
				{
					'--harness <csv>': 'Comma-separated harness IDs to re-sync',
					'--all-harnesses': 'Re-sync all supported local harnesses',
					'--antigravity-mode <mode>': 'Antigravity mode: skills (1x) | agents (4x)',
					'--repos-dir <path>': 'Target directory for CrewFlashMob checkout',
					'--dry-run': 'Preview update without mutating disk',
				},
				lazy('admin', 'crewSetupUpdate'),
			],
			validate: [
				'Run doctor, status, plan smoke check, and Maestro chaos-drill',
				lazy('admin', 'crewSetupValidate'),
			],
			cancel: [
				'Cancel an in-flight Crew setup installation or update',
				lazy('admin', 'crewSetupCancel'),
			],
		},
		BASE
	);

	registerGroup(
		crewCmd,
		'pushback',
		'List and resolve [CREW-PUSHBACK] decision cards (SafeGate hard-blocks locked)',
		{
			list: [
				'List open (or all) Crew pushback decision cards',
				{ '--include-resolved': 'Include previously resolved pushbacks' },
				lazy('control', 'crewPushbackList'),
			],
			'approve <id>': [
				'Approve a Crew pushback decision card',
				{
					'--persona <slug>': 'Persona slug that raised the pushback',
					'--reason <text>': 'Optional approval note (<= 500 chars)',
				},
				lazy('control', 'crewPushbackResolve', 'approve'),
			],
			'override <id>': [
				'Override a non-SafeGate pushback decision card (requires --reason)',
				{
					'!--reason <text>': 'Mandatory override rationale (<= 500 chars)',
					'--persona <slug>': 'Persona slug that raised the pushback',
				},
				lazy('control', 'crewPushbackResolve', 'override'),
			],
			'guidance <id>': [
				'Provide human guidance for a Crew pushback decision card (requires --reason)',
				{
					'!--reason <text>': 'Mandatory guidance text (<= 500 chars)',
					'--persona <slug>': 'Persona slug that raised the pushback',
				},
				lazy('control', 'crewPushbackResolve', 'guidance'),
			],
		},
		SCOPED
	);

	registerGroup(
		crewCmd,
		'posture',
		'Inspect or update editable Crew Rigor & Autonomy posture overrides',
		{
			get: [
				'Read effective workspace Rigor & Autonomy posture',
				{ '--persona <slug>': 'Inspect overrides including a specific persona' },
				lazy('control', 'crewPostureGet'),
			],
			set: [
				'Persist workspace or per-persona Rigor/Autonomy overrides in Maestro cache',
				{
					'--rigor <level>': 'Rigor level: off | lite | full | paranoid',
					'--autonomy <level>': 'Autonomy level: autopilot | critical-only | strategic | boardroom',
					'--persona <slug>': 'Scope rigor override to one persona',
					'--clear': 'Clear override and inherit default posture',
				},
				lazy('control', 'crewPostureSet'),
			],
		},
		SCOPED
	);

	registerGroup(
		crewCmd,
		'watchdog',
		'Manage Crew anomaly Watchdog alerts',
		{
			'ack <alert-id>': [
				'Acknowledge/snooze a Watchdog alert for the rest of its active run',
				{
					'--persona <slug>': 'Optional persona slug associated with the alert',
					'--run <key>': 'Optional run or slice key associated with the alert',
				},
				lazy('control', 'crewWatchdogAck'),
			],
		},
		SCOPED
	);

	registerGroup(
		crewCmd,
		'federation',
		'Inspect read-only hosted Crew mirrors across federated SSH peers',
		{
			peers: [
				'List federated remote peers with hosted Crew mirror status',
				lazy('stage', 'crewFederationPeers'),
			],
		},
		BASE
	);

	registerGroup(
		crewCmd,
		'analytics',
		'$0 local Crew analytics (Cost-to-VV Quadrant & Team Chemistry Matrix)',
		{
			quadrant: [
				'Compute the Cost-to-VV Efficiency Quadrant scatter report',
				ANALYTICS_OPTS,
				lazy('stage', 'crewAnalyticsQuadrant'),
			],
			chemistry: [
				'Compute the Writer x Verifier Team Chemistry & Friction Matrix',
				ANALYTICS_OPTS,
				lazy('stage', 'crewAnalyticsChemistry'),
			],
		},
		SCOPED
	);

	registerGroup(
		crewCmd,
		'export',
		'Export sanitized Crew Executive Impact Reviews and Yearbook Cards',
		{
			review: [
				'Export a strictly audited Executive Impact Review (md or json)',
				{
					...EXPORT_COMMON_OPTS,
					'--format <format>': ['Output format: md | json', 'md'],
					'--enclave <id>': 'Restrict query to a specific regulated enclave compartment',
				},
				lazy('exports', 'crewExportReview'),
				{ configure: addScopeOptions },
			],
			yearbook: [
				'Export a Crew Yearbook Card (md, svg, or json; defaults to --sanitized)',
				{
					...EXPORT_COMMON_OPTS,
					'--format <format>': ['Output format: md | svg | json', 'md'],
					'--sanitized': 'Redact project names, IDs, and secrets with REDACTION VERIFIED (default)',
					'--unsanitized': 'Include raw workspace/effort names for internal local review',
					'--no-blooper': 'Omit the Watercooler Non-VV Blooper Award section',
					'--theme <polarity>': ['SVG theme polarity: dark | light', 'dark'],
					'--workspace <id>': 'Scope to a specific workspace ID, agent name, or local path',
					'--all-workspaces': 'Include telemetry across all workspaces',
					'--enclave <id>': 'Restrict query to a specific regulated enclave compartment',
				},
				lazy('exports', 'crewExportYearbook'),
				{ json: 'Output structured JSON receipt to stdout' },
			],
		},
		BASE
	);

	registerGroup(
		crewCmd,
		'packs',
		'List and manage explicit opt-in for plugin-supplied Crew persona flavor packs',
		{
			list: [
				'List installed Crew persona flavor packs with provenance and opt-in status',
				lazy('admin', 'crewPacksList'),
			],
			'opt-in <pack-id>': [
				'Explicitly opt in a community Crew persona flavor pack',
				lazy('admin', 'crewPackOptIn'),
			],
			'opt-out <pack-id>': [
				'Opt out a community Crew persona flavor pack',
				lazy('admin', 'crewPackOptOut'),
			],
		},
		JSON_STRUCTURED
	);

	registerGroup(
		crewCmd,
		'models',
		'Inspect $0 local Model Efficacy analytics and manage harness profile overrides',
		{
			summary: [
				'Show per-model Strengths, Weaknesses, Verified Pass %, Median Speed, Cost/Pass & Tuning',
				{
					'--lens <lens>': ['Grouping lens: domain | taskShape', 'domain'],
					'--horizon <horizon>': ['Horizon: 1w | 1m | 1q | 1y | all', 'all'],
					'--split-versions': 'Split rows by model version instead of grouping versions',
					'--enclave <id>': 'Restrict query to a specific regulated enclave compartment',
				},
				lazy('models', 'crewModelsSummary'),
				{ commandOptions: { isDefault: true }, configure: addScopeOptions },
			],
			'profile-set <model-key>': [
				'Atomically update a harness tuning override in $CREW_CONFIG_DIR/model-profiles.json',
				{
					'--prompt-weight <weight>': `Prompt weight: ${CREW_MODEL_PROMPT_WEIGHTS.join(' | ')}`,
					'--prefer-single-below <n>': 'Prefer single-agent below slice count (integer 0..12)',
					'--board-ceremony <mode>': `Board ceremony mode: ${CREW_MODEL_BOARD_CEREMONIES.join(' | ')}`,
					'--mcp-tools <mode>': `MCP tool mode: ${CREW_MODEL_MCP_MODES.join(' | ')}`,
					'--verifier-ratio <n>': 'Verifier-to-worker ratio (integer 1..8)',
					'--preferred-verifier <provider>': `Preferred verifier provider: ${CREW_MODEL_VERIFIER_PROVIDERS.join(' | ')}`,
					'--max-slices <n>': 'Max slices per wave (integer 1..16)',
					'--effort <level>': `Reasoning effort: ${CREW_MODEL_EFFORTS.join(' | ')} | none`,
					'--custom-guidance <text>': 'Optional custom guidance note (<= 240 chars)',
				},
				lazy('models', 'crewModelsProfileSet'),
				{ json: 'Output structured JSON' },
			],
			'profile-reset <model-key>': [
				'Atomically remove a custom harness tuning override from $CREW_CONFIG_DIR/model-profiles.json',
				undefined,
				lazy('models', 'crewModelsProfileReset'),
				{ json: 'Output structured JSON' },
			],
		},
		BASE
	);

	return crewCmd;
}
