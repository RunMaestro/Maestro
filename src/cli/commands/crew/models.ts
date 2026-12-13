/**
 * Crew Model Efficacy analytics & harness profile override CLI handlers (CREW-ME-02).
 */

import {
	CREW_MODEL_BOARD_CEREMONIES,
	CREW_MODEL_EFFORTS,
	CREW_MODEL_MCP_MODES,
	CREW_MODEL_PROMPT_WEIGHTS,
	CREW_MODEL_VERIFIER_PROVIDERS,
	isCrewModelBoardCeremony,
	isCrewModelEffort,
	isCrewModelMcpMode,
	isCrewModelPromptWeight,
	isCrewModelVerifierProvider,
	isValidCrewModelKey,
	MAX_MODEL_CUSTOM_GUIDANCE_CHARS,
} from '../../../shared/crew/constants';
import type {
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelProfileConfig,
	CrewModelProfileMutationReceipt,
} from '../../../shared/crew/types';
import {
	callCrew,
	callScopedCrew,
	emitJsonIfRequested,
	failUsage,
	parseAnalyticsHorizon,
	parseCrewIntOption,
	parseOptionalEnum,
	printCrewTable,
	scopeParams,
	type CrewBaseOptions,
	type CrewCommonOptions,
} from './common';

function normalizeModelEfficacyLens(
	raw: string | undefined,
	options: { json?: boolean }
): CrewModelEfficacyLens {
	if (!raw) return 'domain';
	const key = raw.trim().toLowerCase();
	if (key === 'domain') return 'domain';
	if (key === 'taskshape' || key === 'task-shape' || key === 'task_shape') return 'taskShape';
	failUsage(`Invalid --lens "${raw}". Use domain or taskShape.`, options);
}

function formatModelSpeedMs(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '--';
	const sec = ms / 1000;
	return sec >= 120 ? `${(sec / 60).toFixed(1)}m` : `${Math.round(sec)}s`;
}

function parseModelKeyOrFail(modelKey: string, options: { json?: boolean }): string {
	const cleanKey = modelKey.trim().toLowerCase();
	if (!isValidCrewModelKey(cleanKey)) {
		failUsage(
			`Invalid model key "${modelKey}". Expected lowercase alphanumeric/._:/- identifier (1..64 chars).`,
			options
		);
	}
	return cleanKey;
}

export async function crewModelsSummary(
	options: CrewCommonOptions & {
		lens?: string;
		horizon?: string;
		splitVersions?: boolean;
		enclave?: string;
	}
): Promise<void> {
	const lens = normalizeModelEfficacyLens(options.lens, options);
	const horizon = parseAnalyticsHorizon(options.horizon ?? 'all', options);
	const report = await callScopedCrew<CrewModelEfficacyReport>('modelEfficacy', options, (ws) => ({
		lens,
		horizon,
		groupVersions: options.splitVersions !== true,
		...scopeParams(ws, { ...options, includeAllFlag: true }),
	}));
	if (emitJsonIfRequested(options, report)) return;

	const headerParts = [
		report.lens,
		`horizon=${report.horizon}`,
		`scope=${report.workspaceScope}`,
		`versions=${report.groupVersions ? 'grouped' : 'split'}`,
		`runs=${report.totalRuns}`,
		...((report.liveRunCount ?? 0) > 0 ? [`live=${report.liveRunCount}`] : []),
		...((report.inProgressRunCount ?? 0) > 0 ? [`in_progress=${report.inProgressRunCount}`] : []),
		`models=${report.modelsTracked}`,
	];
	console.log(`Crew Model Efficacy (${headerParts.join(', ')})`);
	if (report.enclaveNotice) console.log(`Notice: ${report.enclaveNotice}`);
	if (report.byModel.length === 0)
		return console.log('No model efficacy runs recorded for this scope/horizon.');

	printCrewTable(
		['Model', 'Runs', 'Verified Pass %', 'Median Speed', 'Cost/Pass', 'Good At', 'Weak At'],
		report.byModel.map((m) => {
			const active = m.overall.inProgressCount ?? 0;
			const activeOnly = m.overall.n === 0 && active > 0;
			return [
				m.key,
				activeOnly
					? `LIVE (${active} active)`
					: active > 0
						? `${m.overall.n} (+${active} active)`
						: String(m.overall.n),
				activeOnly
					? 'in progress'
					: `${Math.round(m.overall.passRate)}% (${m.overall.passes}/${m.overall.n})`,
				formatModelSpeedMs(m.overall.medianMs),
				m.overall.costPerPass !== null ? `$${m.overall.costPerPass.toFixed(2)}` : '--',
				m.strengths
					.slice(0, 2)
					.map((s) => `${s.bucketShort} (${s.score})`)
					.join(', ') || '--',
				m.weaknesses
					.slice(0, 2)
					.map((w) => `${w.bucketShort} (${w.score})`)
					.join(', ') || '--',
			];
		})
	);

	if (report.recommendations.length > 0) {
		console.log(`\nTuning Recommendations (${report.recommendations.length}):`);
		for (const rec of report.recommendations)
			console.log(`- ${rec.modelId} [${rec.taskType}] (n=${rec.sampleN}): ${rec.evidence}`);
	}
	if (report.warnings.length > 0) {
		console.log('\nWarnings:');
		for (const warning of report.warnings) console.log(`- ${warning}`);
	}
}

type ModelProfileSetOptions = CrewBaseOptions & {
	promptWeight?: string;
	preferSingleBelow?: string;
	boardCeremony?: string;
	mcpTools?: string;
	verifierRatio?: string;
	preferredVerifier?: string;
	maxSlices?: string;
	effort?: string;
	customGuidance?: string;
};

export async function crewModelsProfileSet(
	modelKey: string,
	options: ModelProfileSetOptions
): Promise<void> {
	const cleanKey = parseModelKeyOrFail(modelKey, options);
	const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {};

	const setEnum = <K extends keyof typeof patch>(
		raw: string | undefined,
		guard: (v: string) => v is NonNullable<(typeof patch)[K]> & string,
		flag: string,
		allowed: readonly string[],
		field: K
	) => {
		const val = parseOptionalEnum(raw, guard, flag, allowed.join(', '), options);
		if (val !== undefined) patch[field] = val;
	};
	const setInt = (
		raw: string | undefined,
		flag: string,
		min: number,
		max: number,
		field: 'preferSingleBelowSlices' | 'verifierRatio' | 'maxSlicesPerWave'
	) => {
		const val = parseCrewIntOption(raw, flag, options, { min, max });
		if (val !== undefined) patch[field] = val;
	};

	setEnum(
		options.promptWeight,
		isCrewModelPromptWeight,
		'--prompt-weight',
		CREW_MODEL_PROMPT_WEIGHTS,
		'promptWeight'
	);
	setInt(options.preferSingleBelow, '--prefer-single-below', 0, 12, 'preferSingleBelowSlices');
	setEnum(
		options.boardCeremony,
		isCrewModelBoardCeremony,
		'--board-ceremony',
		CREW_MODEL_BOARD_CEREMONIES,
		'boardCeremony'
	);
	setEnum(options.mcpTools, isCrewModelMcpMode, '--mcp-tools', CREW_MODEL_MCP_MODES, 'mcpTools');
	setInt(options.verifierRatio, '--verifier-ratio', 1, 8, 'verifierRatio');
	setEnum(
		options.preferredVerifier,
		isCrewModelVerifierProvider,
		'--preferred-verifier',
		CREW_MODEL_VERIFIER_PROVIDERS,
		'preferredVerifierProvider'
	);
	setInt(options.maxSlices, '--max-slices', 1, 16, 'maxSlicesPerWave');

	if (options.effort !== undefined) {
		const effortRaw = options.effort.trim().toLowerCase();
		if (effortRaw === 'none' || effortRaw === 'null' || effortRaw === '') patch.effort = null;
		else if (isCrewModelEffort(effortRaw)) patch.effort = effortRaw;
		else
			failUsage(
				`Invalid --effort "${options.effort}". Use ${CREW_MODEL_EFFORTS.join(', ')}, or none.`,
				options
			);
	}
	if (options.customGuidance !== undefined) {
		if (options.customGuidance.length > MAX_MODEL_CUSTOM_GUIDANCE_CHARS) {
			failUsage(
				`--custom-guidance exceeds ${MAX_MODEL_CUSTOM_GUIDANCE_CHARS} character limit.`,
				options
			);
		}
		patch.customGuidance = options.customGuidance;
	}
	if (Object.keys(patch).length === 0) {
		failUsage(
			'Specify at least one profile field (--prompt-weight, --prefer-single-below, --board-ceremony, --mcp-tools, --verifier-ratio, --preferred-verifier, --max-slices, --effort, or --custom-guidance).',
			options
		);
	}

	const receipt = await callCrew<CrewModelProfileMutationReceipt>(
		'modelProfileUpdate',
		{ modelKey: cleanKey, patch },
		options
	);
	if (emitJsonIfRequested(options, receipt)) return;
	console.log(
		`Updated model profile "${receipt.modelKey}" (updatedAt=${receipt.updatedAt}): ${JSON.stringify(patch)}`
	);
}

export async function crewModelsProfileReset(
	modelKey: string,
	options: CrewBaseOptions
): Promise<void> {
	const cleanKey = parseModelKeyOrFail(modelKey, options);
	const receipt = await callCrew<CrewModelProfileMutationReceipt>(
		'modelProfileReset',
		{ modelKey: cleanKey },
		options
	);
	if (emitJsonIfRequested(options, receipt)) return;
	console.log(
		receipt.removed
			? `Reset custom model profile "${receipt.modelKey}" back to defaults.`
			: `No custom model profile existed for "${receipt.modelKey}" (already at defaults).`
	);
}
