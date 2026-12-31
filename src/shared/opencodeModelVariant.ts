/**
 * OpenCode's model variants, which are how it takes a reasoning effort.
 *
 * Each model lists its own variants, and a turn that names one its model does
 * not list can fail ("Variant unavailable for ..." on 2.x), so the levels on
 * offer always belong to one model, never to the agent.
 *
 * How a turn names the level depends on the installed version, and each form is
 * an error on the other line:
 * - 2.x reads it from the model reference: `--model provider/model#variant`.
 * - 1.x (since 1.1.1) has its own flag: `--variant high`.
 */

const VARIANT_SEPARATOR = '#';

/** The 1.x option that names a variant. */
export const OPENCODE_VARIANT_FLAG = '--variant';

/** How the installed OpenCode takes a level: in the model reference, or by its own flag. */
export type OpenCodeEffortForm = 'model' | 'flag';

/** What the OpenCode a turn will run on can do with an effort level. */
export interface OpenCodeEffortSupport {
	form: OpenCodeEffortForm;
	/** The levels a model lists; `undefined` when the catalogue does not know the model. */
	levelsFor: (modelRef: string) => string[] | undefined;
}

/** Split `provider/model#variant` into its model and, when it has one, its variant. */
export function splitOpenCodeVariant(modelRef: string): { model: string; variant?: string } {
	const at = modelRef.indexOf(VARIANT_SEPARATOR);
	if (at === -1) return { model: modelRef };
	const variant = modelRef.slice(at + 1);
	return { model: modelRef.slice(0, at), ...(variant ? { variant } : {}) };
}

/** The reference that runs `modelRef` at `variant`, replacing a variant it already names. */
export function withOpenCodeVariant(modelRef: string, variant: string): string {
	return `${splitOpenCodeVariant(modelRef).model}${VARIANT_SEPARATOR}${variant}`;
}

/** The args that run `modelRef` at `effort`, in the form the installed version reads. */
export function openCodeModelEffortArgs(
	modelRef: string,
	effort: string,
	form: OpenCodeEffortForm
): string[] {
	return form === 'model'
		? ['--model', withOpenCodeVariant(modelRef, effort)]
		: ['--model', splitOpenCodeVariant(modelRef).model, OPENCODE_VARIANT_FLAG, effort];
}

/**
 * The form an OpenCode version takes a level in, from its `--version` output.
 * `null` means it has none (before 1.1.1) or the version cannot be read.
 */
export function openCodeEffortForm(versionOutput: string): OpenCodeEffortForm | null {
	const match = versionOutput.match(/(\d+)\.(\d+)\.(\d+)/);
	if (!match) return null;
	const [major, minor, patch] = match.slice(1).map(Number);
	if (major >= 2) return 'model';
	return major === 1 && (minor > 1 || (minor === 1 && patch >= 1)) ? 'flag' : null;
}

/** Whether a provider's effort levels depend on the model the turn runs. */
export function hasPerModelEffort(toolType: string | undefined): boolean {
	return toolType === 'opencode';
}

/**
 * The variants of one model in the output of `opencode api GET /api/model`.
 * `undefined` means the catalogue does not list the model: a service that is
 * still loading its providers answers with a partial list, so that is "not
 * known yet" and must not be remembered as "has none".
 */
export function readOpenCodeModelVariants(
	catalogue: unknown,
	modelRef: string
): string[] | undefined {
	const entries = (catalogue as { data?: unknown } | null)?.data;
	if (!Array.isArray(entries)) return undefined;
	const { model } = splitOpenCodeVariant(modelRef);
	const entry = entries.find((m) => m && `${m.providerID}/${m.id}` === model);
	if (!entry) return undefined;
	if (!Array.isArray(entry.variants)) return [];
	return entry.variants
		.map((variant: { id?: unknown } | null) => variant?.id)
		.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * The variants of every model in the output of 1.x's `opencode models --verbose`:
 * a `provider/model` line, then that model as indented JSON with its variants as
 * an object keyed by level.
 */
export function parseOpenCodeVerboseModels(output: string): Map<string, string[]> {
	const models = new Map<string, string[]>();
	for (const [, model, json] of output
		.replace(/\r\n/g, '\n')
		.matchAll(/^(\S+\/\S+)\n(\{\n[\s\S]*?\n\})$/gm)) {
		const { variants } = JSON.parse(json) as { variants?: Record<string, unknown> | null };
		models.set(model, Object.keys(variants ?? {}));
	}
	return models;
}
