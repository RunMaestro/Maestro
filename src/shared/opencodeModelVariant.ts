/**
 * OpenCode's model variants, which are how it takes a reasoning effort.
 *
 * OpenCode 2.x has no effort flag. The level is part of the model reference:
 * `--model provider/model#variant`. Each model lists its own variants, and a
 * turn that names one its model does not list fails ("Variant unavailable for
 * ..."), so the levels on offer always belong to one model, never to the agent.
 */

const VARIANT_SEPARATOR = '#';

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
