/**
 * Crew standup digest, playbook export, Executive Impact Review, and Yearbook CLI handlers.
 */

import {
	CREW_REVIEW_EXPORT_FORMATS,
	CREW_YEARBOOK_EXPORT_FORMATS,
} from '../../../shared/crew/constants';
import type {
	CrewExecutiveReview,
	CrewExecutiveReviewFormat,
	CrewPlaybookExportReceipt,
	CrewStandupDigest,
	CrewYearbookCard,
	CrewYearbookFormat,
} from '../../../shared/crew/types';
import { ExitCode } from '../../exit-codes';
import { resolveCliPath } from '../../utils/parse';
import {
	callScopedCrew,
	emitJsonIfRequested,
	failCrew,
	parseCrewIntOption,
	parseOptionalEnum,
	parseWindowMode,
	parseYearbookHorizon,
	scopeParams,
	writeExportFile,
	type CrewCommonOptions,
} from './common';

function finishRenderedExport<T extends { renderedContent: string }>(
	payload: T,
	outputFlag: string | undefined,
	options: { json?: boolean },
	formatWrittenLine: (outputPath: string) => string
): void {
	const outputPath = outputFlag ? writeExportFile(outputFlag, payload.renderedContent) : null;
	if (emitJsonIfRequested(options, outputPath ? { ...payload, outputPath } : payload)) return;
	console.log(outputPath ? formatWrittenLine(outputPath) : payload.renderedContent.trimEnd());
}

export async function crewStandup(
	options: CrewCommonOptions & { days?: string; aiPolish?: boolean; enclave?: string }
): Promise<void> {
	const days = parseCrewIntOption(options.days, '--days', options, { min: 1, max: 30 });
	const digest = await callScopedCrew<CrewStandupDigest>('standupDigest', options, (ws) => ({
		...(days !== undefined ? { days } : {}),
		aiPolish: options.aiPolish === true,
		...scopeParams(ws, { ...options, includeAllFlag: true }),
		sanitized: options.sanitized === true,
	}));
	if (emitJsonIfRequested(options, digest)) return;

	console.log(digest.markdown.trimEnd());
	if (digest.aiFallbackReason) console.log(`\nNote: ${digest.aiFallbackReason}`);
}

export async function crewExportPlaybook(
	taskId: string,
	options: CrewCommonOptions & { output?: string; name?: string; dryRun?: boolean }
): Promise<void> {
	const resolvedOutput = options.output ? resolveCliPath(options.output) : undefined;
	const receipt = await callScopedCrew<CrewPlaybookExportReceipt>(
		'exportPlaybook',
		options,
		() => ({
			taskId: taskId.trim(),
			...(resolvedOutput ? { outputPath: resolvedOutput } : {}),
			...(options.name ? { playbookName: options.name.trim() } : {}),
			dryRun: options.dryRun === true,
			sanitized: options.sanitized === true,
		})
	);

	if (!receipt.ok) {
		failCrew(receipt.error ?? 'Failed to export Crew DAG playbook', options, ExitCode.GeneralError);
	}
	if (emitJsonIfRequested(options, receipt)) return;

	console.log(
		`Draft Playbook "${receipt.playbookName}" (${receipt.totalTasks} tasks across ${receipt.writtenFiles.length} file${receipt.writtenFiles.length === 1 ? '' : 's'})`
	);
	console.log(`Notice: ${receipt.untrustedBanner} (Draft only - never auto-run).`);
	if (resolvedOutput) {
		console.log(`Output: ${resolvedOutput}${receipt.dryRun ? ' (dry-run, not written)' : ''}`);
	} else {
		for (const file of receipt.writtenFiles) {
			console.log(
				`\n--- ${file.relativePath} (${file.taskCount} tasks) ---\n${file.previewMarkdown}`
			);
		}
	}
}

export async function crewExportReview(
	options: CrewCommonOptions & {
		horizon?: string;
		format?: string;
		mode?: string;
		output?: string;
		enclave?: string;
	}
): Promise<void> {
	const horizon = parseYearbookHorizon(options.horizon, options);
	const windowMode = parseWindowMode(options.mode, options);
	const format =
		parseOptionalEnum(
			options.format,
			(v): v is CrewExecutiveReviewFormat =>
				(CREW_REVIEW_EXPORT_FORMATS as readonly string[]).includes(v),
			'--format',
			`one of: ${CREW_REVIEW_EXPORT_FORMATS.join(', ')}`,
			options
		) ?? 'md';

	const review = await callScopedCrew<CrewExecutiveReview>('exportReview', options, (ws) => ({
		horizon,
		windowMode,
		format,
		...scopeParams(ws, { ...options, includeAllFlag: true }),
		sanitized: options.sanitized === true,
	}));
	finishRenderedExport(
		review,
		options.output,
		options,
		(out) => `Wrote Crew Executive Impact Review (${review.horizon}, ${review.format}) to ${out}`
	);
}

export async function crewExportYearbook(
	options: CrewCommonOptions & {
		horizon?: string;
		format?: string;
		mode?: string;
		output?: string;
		unsanitized?: boolean;
		blooper?: boolean;
		theme?: string;
		enclave?: string;
	}
): Promise<void> {
	const horizon = parseYearbookHorizon(options.horizon, options);
	const windowMode = parseWindowMode(options.mode, options);
	const format =
		parseOptionalEnum(
			options.format,
			(v): v is CrewYearbookFormat =>
				(CREW_YEARBOOK_EXPORT_FORMATS as readonly string[]).includes(v),
			'--format',
			`one of: ${CREW_YEARBOOK_EXPORT_FORMATS.join(', ')}`,
			options
		) ?? 'md';
	const themePolarity =
		parseOptionalEnum(
			options.theme,
			(v): v is 'dark' | 'light' => v === 'dark' || v === 'light',
			'--theme',
			'dark or light',
			options
		) ?? 'dark';
	// Privacy invariant: Yearbook defaults to sanitized=true unless --unsanitized is passed.
	const sanitized = !(options.unsanitized === true && options.sanitized !== true);

	const card = await callScopedCrew<CrewYearbookCard>('exportYearbook', options, (ws) => ({
		horizon,
		windowMode,
		format,
		includeBlooper: options.blooper !== false,
		themePolarity,
		...scopeParams(ws, { ...options, includeAllFlag: true }),
		sanitized,
	}));
	finishRenderedExport(
		card,
		options.output,
		options,
		(out) =>
			`Wrote Crew Yearbook (${card.horizon}, ${card.format}, sanitized=${card.sanitized}) to ${out}`
	);
}
