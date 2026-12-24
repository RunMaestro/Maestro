/**
 * The rows of the model and effort console's model wheel (`ModelEffortModal`)
 * and of the composer's model menu (`ModelEffortPills`): the provider's own models first, then every model a Local Models source
 * serves, grouped by source, in the order the composer's model menu lists them.
 *
 * A row is addressed by an id that says which kind it is, because a provider
 * model id and a source spec share one text space (`glm-5.3:cloud` is a valid
 * name for either). The wheel keeps the id of the row the user picked, so a
 * list that grows while the sources answer never moves the selection.
 */

/** One source's models, as `useModelSourceMenu` lists them. */
export interface ModelWheelSourceGroup {
	label: string;
	options: readonly { value: string; label: string }[];
}

export interface ModelWheelEntry {
	id: string;
	/** What the row shows. */
	label: string;
	/** The source this row runs on, or undefined for a provider model. */
	sourceLabel?: string;
}

/** What a wheel id addresses: a provider model (`''` is the agent default) or a source spec. */
export type ModelWheelTarget = { kind: 'model'; model: string } | { kind: 'source'; spec: string };

const MODEL_PREFIX = 'model:';
const SOURCE_PREFIX = 'source:';

export function providerWheelEntryId(model: string): string {
	return `${MODEL_PREFIX}${model}`;
}

export function sourceWheelEntryId(spec: string): string {
	return `${SOURCE_PREFIX}${spec}`;
}

export function parseModelWheelEntryId(id: string): ModelWheelTarget {
	return id.startsWith(SOURCE_PREFIX)
		? { kind: 'source', spec: id.slice(SOURCE_PREFIX.length) }
		: { kind: 'model', model: id.slice(MODEL_PREFIX.length) };
}

/**
 * The wheel's rows. `providerLabel` turns a provider model id into its row text
 * (the console passes `modelChoiceLabel`, with `''` as the default row).
 */
export function buildModelWheelEntries(
	models: readonly string[],
	sourceGroups: readonly ModelWheelSourceGroup[],
	providerLabel: (model: string) => string
): ModelWheelEntry[] {
	const entries: ModelWheelEntry[] = models.map((model) => ({
		id: providerWheelEntryId(model),
		label: providerLabel(model),
	}));
	for (const group of sourceGroups) {
		for (const option of group.options) {
			entries.push({
				id: sourceWheelEntryId(option.value),
				label: option.label,
				sourceLabel: group.label,
			});
		}
	}
	return entries;
}

/**
 * The text a row is matched against. The default row is labeled '(default)' but
 * matches on 'default', so typing 'd' reaches it. A source row also carries its
 * source's name, so 'olla' finds every Ollama model the way the composer's
 * filter does.
 */
function typeaheadText(entry: ModelWheelEntry): string {
	const label = entry.id === providerWheelEntryId('') ? 'default' : entry.label;
	return (entry.sourceLabel ? `${label} ${entry.sourceLabel}` : label).toLowerCase();
}

/**
 * Index of the first row matching `query`, searching forward from `from` and
 * wrapping.
 *
 * The search starts at `from` rather than at 0 so that repeating a letter walks
 * through every row beginning with it instead of pinning to the first one -
 * which is what makes 'o', 'o' step opus -> opus[1m]. Falls back to a substring
 * match so a provider-qualified id ('github-copilot/claude-sonnet-4.5') is still
 * reachable by typing the model's own name, and a source model by its source.
 */
export function findModelWheelTypeahead(
	entries: readonly ModelWheelEntry[],
	query: string,
	from: number
): number {
	if (!query) return -1;
	const count = entries.length;
	for (const test of [
		(text: string) => text.startsWith(query),
		(text: string) => text.includes(query),
	]) {
		for (let step = 0; step < count; step++) {
			const index = (from + step) % count;
			if (test(typeaheadText(entries[index]))) return index;
		}
	}
	return -1;
}

/**
 * What Enter means for text typed in a model filter with no row highlighted, as
 * a row id. `entries` are the rows the filter left.
 *
 * Text is a provider model id unless only a source lists a match: sent to the
 * provider, 'deep' for an Ollama DeepSeek would name a model it does not have.
 * One provider match is taken for the text; several are not a choice, and the
 * text can be an alias the provider knows ('opus').
 */
export function typedModelTarget(typed: string, entries: readonly ModelWheelEntry[]): string {
	const exact = providerWheelEntryId(typed);
	if (entries.some((entry) => entry.id === exact)) return exact;
	const provider = entries.filter((entry) => entry.sourceLabel === undefined);
	if (provider.length === 0) return entries[0]?.id ?? exact;
	return provider.length === 1 && provider[0].id !== providerWheelEntryId('')
		? provider[0].id
		: exact;
}
