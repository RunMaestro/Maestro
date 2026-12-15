/**
 * YAML loader façade for Maestro Cue configuration files.
 *
 * Public entrypoints stay here for compatibility while parsing/validation/watching
 * are implemented in responsibility-focused config modules.
 */

import * as yaml from 'js-yaml';
import type { CueConfig } from './cue-types';
import { readCueConfigFile, watchCueConfigFile } from './config/cue-config-repository';
import {
	materializeCueConfig,
	normalizeSettings,
	parseCueConfigDocument,
	type CueHealthWarning,
} from './config/cue-config-normalizer';
import {
	partitionValidSubscriptions,
	validateCueConfigDocument,
	validateSettings,
} from './config/cue-config-validator';

export { resolveCueConfigPath } from './config/cue-config-repository';

/**
 * Structured result of {@link loadCueConfigDetailed}. Distinguishes the four
 * outcomes (missing file / unparseable YAML / schema-invalid / valid) and
 * carries non-fatal warnings (e.g. unresolved prompt_file references) so the
 * caller can surface them to the user.
 */
export type LoadCueConfigDetailedResult = (
	| {
			ok: true;
			config: CueConfig;
			warnings: string[];
			/** Warning positions and execution targets; paused subscriptions remain log-only. */
			healthWarnings?: CueHealthWarning[];
	  }
	| { ok: false; reason: 'missing' }
	| { ok: false; reason: 'parse-error'; message: string }
	| { ok: false; reason: 'invalid'; errors: string[] }
) & {
	file?: ReturnType<typeof readCueConfigFile>;
	/** Readable settings survive schema-invalid subscriptions for error ownership. */
	settings?: CueConfig['settings'];
};

/**
 * Loads, validates, and materializes the Cue config for a project root.
 *
 * Returns a structured result so callers can distinguish "no config", a YAML
 * parse error, a schema-invalid config, and a valid config (with optional
 * non-fatal warnings such as unresolved prompt_file references).
 *
 * Prefer this over the legacy {@link loadCueConfig} when you need to surface
 * load failures to the user.
 */
export function loadCueConfigDetailed(projectRoot: string): LoadCueConfigDetailedResult {
	const file = readCueConfigFile(projectRoot);
	if (!file) {
		return { ok: false, reason: 'missing', file: null };
	}

	let parsed: unknown;
	try {
		parsed = yaml.load(file.raw);
	} catch (err) {
		return {
			file,
			ok: false,
			reason: 'parse-error',
			message: err instanceof Error ? err.message : String(err),
		};
	}

	if (!parsed || typeof parsed !== 'object') {
		return {
			file,
			ok: false,
			reason: 'parse-error',
			message: 'Cue config root must be a YAML mapping',
		};
	}

	// Lenient partition: config-level errors (missing subscriptions array, bad
	// settings) are still fatal, but per-subscription errors only drop that one
	// subscription. A single malformed subscription must not block valid
	// pipelines belonging to other agents that share the same project root.
	const partitioned = partitionValidSubscriptions(parsed, { lenientLegacySettings: true });
	if (partitioned.configErrors.length > 0) {
		const rawSettings = (parsed as Record<string, unknown>).settings;
		// Only readable ownership may replace the last known owner. Validate
		// the block shape and owner with the canonical settings validator;
		// unrelated invalid settings must not hide an otherwise valid owner.
		const ownershipSettings =
			rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)
				? { owner_agent_id: (rawSettings as Record<string, unknown>).owner_agent_id }
				: rawSettings;
		return {
			ok: false,
			reason: 'invalid',
			errors: partitioned.configErrors,
			file,
			settings:
				rawSettings !== undefined && validateSettings(ownershipSettings).length === 0
					? normalizeSettings(rawSettings as Record<string, unknown> | undefined)
					: undefined,
		};
	}

	const document = parseCueConfigDocument(file.raw, projectRoot);
	if (!document) {
		// Should be unreachable since the config-level shape passed, but guard defensively.
		return {
			file,
			ok: false,
			reason: 'parse-error',
			message: 'Cue config could not be normalized',
		};
	}

	// Map raw-YAML subscription indices (used by the validator) to their
	// position in document.subscriptions, which is the normalized array.
	// parseCueConfigDocument silently skips raw entries that aren't objects
	// (e.g. `- "string-not-an-object"`), so the two arrays' indices drift -
	// filtering the normalized array using raw-index errors would drop the
	// wrong subscriptions. Build a translation table from the raw array.
	const rawSubs = (parsed as Record<string, unknown>).subscriptions as unknown[];
	const rawToNormalized = new Map<number, number>();
	let normIdx = 0;
	for (let i = 0; i < rawSubs.length; i++) {
		const entry = rawSubs[i];
		if (entry && typeof entry === 'object') {
			rawToNormalized.set(i, normIdx);
			normIdx++;
		}
	}

	const skippedNormalizedIndices = new Set<number>();
	for (const entry of partitioned.subscriptionErrors) {
		const norm = rawToNormalized.get(entry.index);
		if (norm !== undefined) skippedNormalizedIndices.add(norm);
	}

	const filteredDocument =
		skippedNormalizedIndices.size === 0
			? document
			: {
					...document,
					subscriptions: document.subscriptions.filter(
						(_, idx) => !skippedNormalizedIndices.has(idx)
					),
				};

	const materialized = materializeCueConfig(filteredDocument);

	// Surface skipped subscriptions and legacy settings fallbacks as warnings so
	// the user sees what was adjusted and can update the YAML, while valid
	// subscriptions continue loading.
	const warnings = [...materialized.warnings];
	const healthWarnings = [...materialized.healthWarnings];
	for (const settingsWarning of partitioned.settingsWarnings) {
		warnings.push(settingsWarning);
		healthWarnings.push({
			warningIndex: warnings.length - 1,
		});
	}
	for (const entry of partitioned.subscriptionErrors) {
		const detail = entry.errors.join('; ');
		const message = `Skipped invalid subscription at index ${entry.index} - ${detail}`;
		warnings.push(message);
		if ((rawSubs[entry.index] as Record<string, unknown> | null)?.enabled !== false) {
			const normalizedIndex = rawToNormalized.get(entry.index);
			healthWarnings.push({
				warningIndex: warnings.length - 1,
				agentId:
					normalizedIndex === undefined
						? undefined
						: document.subscriptions[normalizedIndex].agent_id,
			});
		}
	}

	return { ok: true, config: materialized.config, warnings, healthWarnings, file };
}

/**
 * Loads and parses a cue config file from the given project root.
 * Checks .maestro/cue.yaml first, then falls back to maestro-cue.yaml.
 * Returns null if neither file exists, or on parse / validation failure.
 *
 * Legacy entry point: prefer {@link loadCueConfigDetailed} when you need
 * to know *why* a config failed to load (parse error vs invalid vs missing)
 * or when you need to surface materialization warnings.
 */
export function loadCueConfig(projectRoot: string): CueConfig | null {
	const file = readCueConfigFile(projectRoot);
	if (!file) {
		return null;
	}

	const document = parseCueConfigDocument(file.raw, projectRoot);
	if (!document) {
		return null;
	}

	return materializeCueConfig(document).config;
}

/**
 * Watches a maestro-cue.yaml file for changes. Returns a cleanup function.
 * Calls onChange when the file is created, modified, or deleted.
 * Debounces by 1 second.
 */
export function watchCueYaml(
	projectRoot: string,
	onChange: () => void,
	opts?: Parameters<typeof watchCueConfigFile>[2]
): () => void {
	return watchCueConfigFile(projectRoot, onChange, opts);
}

/**
 * Validates a CueConfig-shaped object. Returns validation result with error messages.
 */
export function validateCueConfig(config: unknown): { valid: boolean; errors: string[] } {
	return validateCueConfigDocument(config);
}

// findAncestorCueConfigRoot{,s} were removed when Cue moved to the
// per-agent-cwd model. Each session now reads only its own cue.yaml at
// `<session.cwd>/.maestro/cue.yaml`; cross-agent pipelines are stitched at
// runtime via `agent_id` references in `source_session_ids` / `fan_out_ids`,
// not via parent-directory inheritance. Worktrees that previously inherited
// a parent's cue.yaml must now create their own. See `pipelinesToYamlByOwnerCwd`
// for the writer side of this contract.
