/**
 * BlockView schema - the composable, agent-authored "block tree" that the
 * BlockView engine renders into theme-styled UI. This is the vocabulary an agent
 * uses to architect a data view: it chooses *what* to show and *how it's
 * arranged* (layout), but never *how it looks* (the app owns all styling via the
 * theme + a fixed set of semantic options). No agent-authored CSS, ever.
 *
 * The tree has three families:
 * - **layout** blocks (`row`, `column`, `grid`, `group`, `tabs`) nest `children`
 *   and arrange them in 2D with a mandated spacing scale.
 * - **content** blocks (`stat`, `bars`, `text`, `table`, ...) are leaves that
 *   render one widget/primitive.
 * - **field** blocks ask the user for a value. They draw only inside a form host
 *   (an agent modal); a surface with nowhere to send an answer skips them.
 *
 * Any block may carry `when`, which shows it only while a field holds a value.
 *
 * It lives in `shared/` because the CLI and the main process check a spec
 * (`lintBlockSpec()`) before the renderer draws it.
 *
 * Specs arrive as agent-authored JSON over the CLI/bridge, so every field is
 * optional at the type level and validated leniently at render time - a
 * malformed block is skipped, never crashes the view.
 */

/** Semantic color names an agent may pick. Mapped to theme colors at render. */
export type BlockColor = 'accent' | 'success' | 'warning' | 'error' | 'neutral' | 'orange';

/** Mandated spacing scale (px). Agents pick a name, not a pixel value. */
export type BlockGap = 'none' | 'sm' | 'md' | 'lg';

/** Cross-axis alignment for row/column layout. */
export type BlockAlign = 'start' | 'center' | 'end' | 'stretch';

/** A key/value row for the `keyValue` block. */
export interface KeyValueItem {
	label: string;
	value: string;
	color?: BlockColor;
}

/** Input types a `field` block may ask for. There is deliberately no password type. */
export const BLOCK_FIELD_TYPES = [
	'text',
	'textarea',
	'number',
	'slider',
	'select',
	'choice',
	'multi',
	'toggle',
	'date',
] as const;
export type BlockFieldType = (typeof BLOCK_FIELD_TYPES)[number];

/** What a field holds, and what the agent gets back for it. */
export type BlockFieldValue = string | number | boolean | string[] | null;
export type BlockFormValues = Record<string, BlockFieldValue>;

export interface BlockFieldOption {
	value: string;
	label: string;
	description?: string;
}

/** One question to the user. `name` is the key of its answer. */
export interface FieldBlock {
	kind: 'field';
	name?: string;
	type?: BlockFieldType;
	label?: string;
	help?: string;
	placeholder?: string;
	required?: boolean;
	/** The starting value. */
	value?: BlockFieldValue;
	/** For `select`, `choice` and `multi`. A bare string is both value and label. */
	options?: Array<string | BlockFieldOption>;
	/** For `number` and `slider`. */
	min?: number;
	max?: number;
	step?: number;
	/** Unit drawn after a slider's value ("ms", "%"). */
	suffix?: string;
	/** For `textarea`. */
	rows?: number;
}

/**
 * Show a block only while the field `field` matches. With no `is`, any
 * non-empty value matches; an array matches any of its members.
 */
export interface BlockCondition {
	field: string;
	is?: string | number | boolean | Array<string | number | boolean>;
}

export interface StepSpec {
	title: string;
	text?: string;
	status?: 'done' | 'active' | 'todo' | 'error';
}

export interface TabSpec {
	label: string;
	children?: Block[];
}

/**
 * One node in a block tree. Discriminated by `kind`. Layout kinds carry
 * `children`; content kinds carry their own data. Kept loose (all data fields
 * optional) because it's agent-authored JSON validated at render time.
 */
export type Block = BlockNode & { when?: BlockCondition };

type BlockNode =
	// ---- layout containers -------------------------------------------------
	| { kind: 'row'; gap?: BlockGap; align?: BlockAlign; wrap?: boolean; children?: Block[] }
	| { kind: 'column'; gap?: BlockGap; align?: BlockAlign; children?: Block[] }
	| {
			kind: 'grid';
			columns?: number;
			minColumnWidth?: number;
			gap?: BlockGap;
			children?: Block[];
	  }
	| { kind: 'group'; title?: string; color?: BlockColor; children?: Block[] }
	| { kind: 'tabs'; tabs?: TabSpec[] }
	// ---- input -------------------------------------------------------------
	| FieldBlock
	// ---- content leaves ----------------------------------------------------
	| { kind: 'heading'; text?: string; level?: 1 | 2 | 3 }
	| { kind: 'text'; content?: string }
	| { kind: 'code'; code?: string; language?: string; filename?: string }
	| { kind: 'divider' }
	| { kind: 'badge'; text?: string; color?: BlockColor }
	| { kind: 'callout'; text?: string; title?: string; color?: BlockColor }
	| { kind: 'steps'; items?: StepSpec[] }
	| { kind: 'progress'; value?: number; max?: number; label?: string; color?: BlockColor }
	| { kind: 'keyValue'; items?: KeyValueItem[] }
	| { kind: 'table'; columns?: string[]; rows?: string[][] }
	| {
			kind: 'stat';
			label?: string;
			value?: number;
			displayValue?: string;
			caption?: string;
			color?: BlockColor;
			trend?: number[];
	  }
	| { kind: 'stats'; cards?: StatSpec[]; minColumnWidth?: number }
	| { kind: 'section'; title?: string; text?: string }
	| { kind: 'bars'; data?: BarSpec[]; topN?: number; emptyLabel?: string }
	| { kind: 'donut'; slices?: DonutSpec[]; size?: number }
	| { kind: 'successFailure'; successCount?: number; failureCount?: number }
	| { kind: 'sparkline'; data?: number[]; color?: BlockColor; height?: number };

/** Stat datum inside a `stats` grid (semantic color rather than raw hex). */
export interface StatSpec {
	label: string;
	value: number;
	displayValue?: string;
	caption?: string;
	color?: BlockColor;
	trend?: number[];
}

/** Bar datum for the `bars` block. */
export interface BarSpec {
	label: string;
	value: number;
	color?: BlockColor;
}

/** Slice datum for the `donut` block. */
export interface DonutSpec {
	label: string;
	value: number;
	color?: BlockColor;
}

/** A whole view: either a bare block array or `{ blocks: [...] }`. */
export type BlockSpec = Block[] | { blocks?: Block[] };

/** Every block kind, for the lint. The `satisfies` fails when a kind is missing. */
const BLOCK_KINDS = {
	row: true,
	column: true,
	grid: true,
	group: true,
	tabs: true,
	field: true,
	heading: true,
	text: true,
	code: true,
	divider: true,
	badge: true,
	callout: true,
	steps: true,
	progress: true,
	keyValue: true,
	table: true,
	stat: true,
	stats: true,
	section: true,
	bars: true,
	donut: true,
	successFailure: true,
	sparkline: true,
} as const satisfies Record<Block['kind'], true>;

/** Nesting past this depth is a mistake, and a guard against a runaway spec. */
const MAX_BLOCK_DEPTH = 16;

/** Normalize the two accepted spec shapes to a flat block array. */
export function toBlocks(spec: BlockSpec | null | undefined): Block[] {
	if (Array.isArray(spec)) return spec;
	return Array.isArray(spec?.blocks) ? spec.blocks : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The blocks nested directly inside `block`, whichever key its kind keeps them under. */
export function childBlocks(block: Block): Block[] {
	if (block.kind === 'tabs') {
		return (Array.isArray(block.tabs) ? block.tabs : []).flatMap((tab) =>
			Array.isArray(tab?.children) ? tab.children : []
		);
	}
	return 'children' in block && Array.isArray(block.children) ? block.children : [];
}

/** A field's options as `{ value, label }`, malformed entries dropped. */
export function fieldOptions(field: FieldBlock): BlockFieldOption[] {
	return (Array.isArray(field.options) ? field.options : []).flatMap((option) => {
		if (typeof option === 'string') return [{ value: option, label: option }];
		if (!isObject(option) || typeof option.value !== 'string') return [];
		return [{ ...option, label: typeof option.label === 'string' ? option.label : option.value }];
	});
}

function isEmptyValue(value: BlockFieldValue | undefined): boolean {
	return (
		value === undefined ||
		value === null ||
		value === false ||
		(typeof value === 'string' && value.trim() === '') ||
		(Array.isArray(value) && value.length === 0)
	);
}

/** Whether a block with this `when` is shown, given what the fields hold. */
export function conditionMet(when: BlockCondition | undefined, values: BlockFormValues): boolean {
	if (!isObject(when) || typeof when.field !== 'string') return true;
	const value = values[when.field];
	if (when.is === undefined) return !isEmptyValue(value);
	const accepted = Array.isArray(when.is) ? when.is : [when.is];
	return Array.isArray(value)
		? value.some((entry) => accepted.includes(entry))
		: value !== null && value !== undefined && accepted.includes(value);
}

/** Every named field in the tree. With `values`, only the ones on screen. */
export function collectFields(
	blocks: Block[],
	values?: BlockFormValues
): Array<FieldBlock & { name: string }> {
	return blocks.flatMap((block) => {
		if (typeof block !== 'object' || block === null) return [];
		if (values && !conditionMet(block.when, values)) return [];
		if (block.kind === 'field') {
			return typeof block.name === 'string' && block.name
				? [block as FieldBlock & { name: string }]
				: [];
		}
		return collectFields(childBlocks(block), values);
	});
}

function initialFieldValue(field: FieldBlock): BlockFieldValue {
	switch (field.type) {
		case 'toggle':
			return field.value === true;
		case 'multi':
			return Array.isArray(field.value) ? field.value.map(String) : [];
		case 'slider':
			return typeof field.value === 'number' ? field.value : (field.min ?? 0);
		case 'number':
			return typeof field.value === 'number' ? field.value : null;
		default:
			return typeof field.value === 'string' || typeof field.value === 'number'
				? String(field.value)
				: '';
	}
}

/**
 * The values a form starts with. `current` keeps what the user already entered
 * when the agent updates the spec under them.
 */
export function initialFormValues(blocks: Block[], current: BlockFormValues = {}): BlockFormValues {
	return Object.fromEntries(
		collectFields(blocks).map((field) => [
			field.name,
			field.name in current ? current[field.name] : initialFieldValue(field),
		])
	);
}

/** The answer: the values of the fields on screen, so a hidden branch is never sent. */
export function visibleFormValues(blocks: Block[], values: BlockFormValues): BlockFormValues {
	return Object.fromEntries(
		collectFields(blocks, values).map((field) => [field.name, values[field.name] ?? null])
	);
}

/** One message per field on screen that cannot be sent as it is. */
export function validateForm(blocks: Block[], values: BlockFormValues): Record<string, string> {
	const errors: Record<string, string> = {};
	for (const field of collectFields(blocks, values)) {
		const value = values[field.name];
		if (field.required && isEmptyValue(value)) {
			errors[field.name] = field.type === 'toggle' ? 'This must be on' : 'Required';
		} else if (typeof value === 'number') {
			if (typeof field.min === 'number' && value < field.min) {
				errors[field.name] = `Must be ${field.min} or more`;
			} else if (typeof field.max === 'number' && value > field.max) {
				errors[field.name] = `Must be ${field.max} or less`;
			}
		}
	}
	return errors;
}

/**
 * Everything wrong with an agent-authored spec, as sentences with a path. The
 * renderer skips a bad block without a word, which leaves the agent believing
 * it is on screen, so a surface that can refuse a spec calls this first.
 */
export function lintBlockSpec(spec: unknown): string[] {
	if (!Array.isArray(spec) && !(isObject(spec) && Array.isArray(spec.blocks))) {
		return ['The spec must be an array of blocks, or an object with a "blocks" array'];
	}
	const problems: string[] = [];
	const names = new Set<string>();
	const conditions: Array<{ path: string; field: string }> = [];

	const checkField = (block: Record<string, unknown>, path: string) => {
		if (typeof block.name !== 'string' || !block.name) {
			problems.push(`${path}: a field needs a "name"`);
		} else if (names.has(block.name)) {
			problems.push(`${path}: the field name "${block.name}" is used twice`);
		} else {
			names.add(block.name);
		}
		const type = block.type ?? 'text';
		if (!(BLOCK_FIELD_TYPES as readonly unknown[]).includes(type)) {
			problems.push(
				`${path}: unknown field type "${String(type)}" (use ${BLOCK_FIELD_TYPES.join(', ')})`
			);
		}
		if (type === 'select' || type === 'choice' || type === 'multi') {
			if (fieldOptions(block as unknown as FieldBlock).length === 0) {
				problems.push(`${path}: a ${type} field needs "options"`);
			}
		}
	};

	const visitAll = (blocks: unknown, path: string, depth: number) => {
		if (blocks === undefined) return;
		if (!Array.isArray(blocks)) {
			problems.push(`${path}: must be an array of blocks`);
			return;
		}
		blocks.forEach((block, i) => visit(block, `${path}[${i}]`, depth));
	};

	const visit = (block: unknown, path: string, depth: number) => {
		if (!isObject(block) || typeof block.kind !== 'string') {
			problems.push(`${path}: a block needs a "kind"`);
			return;
		}
		if (!Object.prototype.hasOwnProperty.call(BLOCK_KINDS, block.kind)) {
			problems.push(
				`${path}: unknown block kind "${block.kind}" (use ${Object.keys(BLOCK_KINDS).join(', ')})`
			);
			return;
		}
		if (depth >= MAX_BLOCK_DEPTH) {
			problems.push(`${path}: nested more than ${MAX_BLOCK_DEPTH} levels deep`);
			return;
		}
		if (block.when !== undefined) {
			if (isObject(block.when) && typeof block.when.field === 'string') {
				conditions.push({ path, field: block.when.field });
			} else {
				problems.push(`${path}: "when" needs a "field"`);
			}
		}
		if (block.kind === 'field') checkField(block, path);
		if (block.kind === 'tabs') {
			if (!Array.isArray(block.tabs) || block.tabs.length === 0) {
				problems.push(`${path}: a tabs block needs "tabs"`);
			} else {
				block.tabs.forEach((tab, i) => {
					const tabPath = `${path}.tabs[${i}]`;
					if (!isObject(tab) || typeof tab.label !== 'string') {
						problems.push(`${tabPath}: a tab needs a "label"`);
					} else {
						visitAll(tab.children, `${tabPath}.children`, depth + 1);
					}
				});
			}
		}
		visitAll(block.children, `${path}.children`, depth + 1);
	};

	visitAll(Array.isArray(spec) ? spec : spec.blocks, 'blocks', 0);
	for (const { path, field } of conditions) {
		if (!names.has(field)) problems.push(`${path}: "when" names no field called "${field}"`);
	}
	return problems;
}
