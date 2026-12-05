/**
 * The human-readable form of a provider translation report, for every verb that plans or applies
 * one (`update-agent --provider`, `tab translate`). One printer, so a plan reads the same whichever
 * verb produced it.
 */

import type { TranslationReport } from '../../shared/maestro-lib/translation/types';
import { formatTranslationRecordCounts } from '../../shared/maestro-lib/translation/context-window';
import { formatError } from '../output/formatter';

export function printTranslationReport(report: TranslationReport): void {
	if (report.plan) {
		console.log(
			`Provider migration: ${report.plan.source.provider} -> ${report.plan.destination.provider}; ${report.result?.state ?? report.plan.status}; ${report.plan.verification}`
		);
		if (report.plan.id) console.log(`  Plan: ${report.plan.id}`);
		console.log(
			`  ${report.plan.tabs.length} conversations; ${report.plan.counts.records} records; ${report.plan.counts.artifacts} artifacts`
		);
		console.log(`  Translated now: ${report.plan.tabs.length}`);
		for (const tab of report.plan.tabs)
			console.log(`  ${tab.tabId}: ${formatTranslationRecordCounts(tab)}`);
		console.log(`  Translated on next use: ${report.plan.deferredTabs?.length ?? 0}`);
		for (const tab of report.plan.deferredTabs ?? []) console.log(`  ${tab.id}`);
		for (const limitation of report.plan.limitations.filter((l) => l.severity !== 'info'))
			console.log(`  [${limitation.severity}] ${limitation.code}: ${limitation.message}`);
		const notes = report.plan.limitations.filter((l) => l.severity === 'info');
		if (notes.length) {
			console.log('Notes:');
			for (const note of notes) console.log(`  ${note.code}: ${note.message}`);
		}
	}
	if (report.error) console.error(formatError(report.error));
}
