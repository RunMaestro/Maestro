/**
 * Serialize a large `{ key: [...items] }` JSON document, re-serializing only
 * the items that changed since the last write.
 *
 * The store files this serves (`maestro-sessions.json`, the agent-runs ledger)
 * are multi-megabyte arrays rewritten in full on the Electron main thread, and
 * between two writes almost every element is unchanged. Each element's JSON is
 * memoized by OBJECT IDENTITY, so a writer that updates entries immutably (new
 * object for a changed entry, same object for an untouched one) pays only for
 * what changed.
 *
 * Contract for callers: an object, once serialized here, must never be mutated
 * in place. A mutated object keeps its stale memo. Replace it instead.
 *
 * Plain module, no Electron or Node imports, so the CLI bundle can use it too.
 */

/**
 * Memoized JSON for one array element, keyed by the element object itself.
 *
 * Keyed by reference rather than by id on purpose: an id-keyed cache would go
 * stale the moment an entry changed, and would need every mutator to
 * invalidate it. Reference identity gets that for free - a changed entry is a
 * different object, so it simply misses. A WeakMap also lets removed entries
 * fall out with no bookkeeping.
 */
const serializedByValue = new WeakMap<object, string>();

/** Indent every line of `json` after the first by `depth` tabs. */
function indentJson(json: string, depth: number): string {
	if (depth <= 0) return json;
	const pad = '\t'.repeat(depth);
	return json.split('\n').join(`\n${pad}`);
}

/**
 * Depth every memoized array element is rendered at. The memo below stores the
 * ALREADY-INDENTED string, so it is only valid for this one depth - re-indenting
 * a cache hit was most of what the memo was supposed to save. A field trace put
 * `indentJson` at 75ms of main-process CPU, roughly twice `serializeWithMemoizedArray`
 * itself, because every write re-ran a split/join over every unchanged session.
 */
const MEMOIZED_ELEMENT_DEPTH = 2;

/** Wrapper text lengths {@link renderAtDepth} slices off, per depth. */
const wrapperLengths = new Map<number, { prefix: number; suffix: number }>();

function wrapperLengthsFor(depth: number): { prefix: number; suffix: number } {
	let lengths = wrapperLengths.get(depth);
	if (!lengths) {
		// Opening: `[` `\n` and k tabs for k = 1..depth. Closing: `\n`, k tabs and
		// `]` for k = depth-1..0.
		let prefix = 0;
		let suffix = 0;
		for (let k = 1; k <= depth; k++) prefix += 2 + k;
		for (let k = 0; k < depth; k++) suffix += 2 + k;
		lengths = { prefix, suffix };
		wrapperLengths.set(depth, lengths);
	}
	return lengths;
}

/**
 * `value` as `JSON.stringify(document, undefined, '\t')` writes it `depth`
 * levels inside an array: every line after the first indented by `depth` tabs.
 *
 * One stringify of the value nested `depth` arrays deep, with the wrapper text
 * sliced off. Stringifying at depth 0 and re-indenting with a split/join walked
 * the whole text twice more and allocated an array of every line: a field trace
 * on a 80 MB sessions store put that re-indent at 147 ms of main-process CPU in
 * 79 s, plus the garbage it left behind. A value JSON.stringify omits
 * (`undefined`, a function) renders as `null`, as it does in an array slot.
 */
function renderAtDepth(value: unknown, depth: number): string {
	let wrapped: unknown = value;
	for (let i = 0; i < depth; i++) wrapped = [wrapped];
	const json = JSON.stringify(wrapped, undefined, '\t');
	const { prefix, suffix } = wrapperLengthsFor(depth);
	return json.slice(prefix, json.length - suffix);
}

/** Render one array element at {@link MEMOIZED_ELEMENT_DEPTH}, with no memo. */
function renderElement(value: unknown): string {
	return renderAtDepth(value, MEMOIZED_ELEMENT_DEPTH);
}

/**
 * Serialize one array element at {@link MEMOIZED_ELEMENT_DEPTH}, reusing the
 * memo when the object is unchanged.
 *
 * Returns the indented text, ready to concatenate - not the raw
 * `JSON.stringify` output.
 */
function serializeElement(value: unknown): string {
	// Only objects can be WeakMap keys. Primitives are cheap anyway.
	if (typeof value !== 'object' || value === null) return renderElement(value);
	const cached = serializedByValue.get(value);
	if (cached !== undefined) return cached;
	const text = renderElement(value);
	serializedByValue.set(value, text);
	return text;
}

/**
 * UTF-8 bytes of {@link serializeElement}'s text, memoized the same way.
 *
 * A separate memo from the string one on purpose: a caller that writes bytes
 * never needs the string again, and holding both would double what a
 * multi-megabyte store keeps resident.
 */
const encodedByValue = new WeakMap<object, Uint8Array>();

const utf8 = new TextEncoder();

function encodeElement(value: unknown): Uint8Array {
	if (typeof value !== 'object' || value === null) return utf8.encode(renderElement(value));
	const cached = encodedByValue.get(value);
	if (cached !== undefined) return cached;
	const bytes = utf8.encode(renderElement(value));
	encodedByValue.set(value, bytes);
	return bytes;
}

/**
 * Walk `data` in `JSON.stringify(data, undefined, '\t')` order, handing literal
 * text to `text` and each element of `memoKey`'s array to `element`. Returns
 * false, having emitted nothing, when the shape is not one this optimization
 * understands, so the caller can fall back to a plain stringify.
 */
function walkMemoizedArray(
	data: unknown,
	memoKey: string,
	text: (chunk: string) => void,
	element: (item: unknown) => void
): boolean {
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
	const record = data as Record<string, unknown>;
	const items = record[memoKey];
	if (!Array.isArray(items)) return false;

	let first = true;
	for (const [key, value] of Object.entries(record)) {
		let plain: string | undefined;
		if (key !== memoKey) {
			plain = JSON.stringify(value, undefined, '\t');
			// A key whose value is not serializable (undefined, a function) is
			// omitted from the object entirely - same as JSON.stringify.
			if (plain === undefined) continue;
		}
		text(`${first ? '{\n' : ',\n'}\t${JSON.stringify(key)}: `);
		first = false;
		if (plain !== undefined) {
			text(indentJson(plain, 1));
		} else if (items.length === 0) {
			text('[]');
		} else {
			// Elements are already indented to MEMOIZED_ELEMENT_DEPTH, so only their
			// own leading tabs are added here.
			text('[\n');
			items.forEach((item, index) => {
				text(index === 0 ? '\t\t' : ',\n\t\t');
				element(item);
			});
			text('\n\t]');
		}
	}
	text(first ? '{}' : '\n}');
	return true;
}

/**
 * Serialize `data` exactly as `JSON.stringify(data, undefined, '\t')` would
 * (which is also conf's on-disk format), but reusing memoized JSON for the
 * elements of `memoKey`'s array.
 *
 * Falls back to a plain stringify whenever the shape is not the one this
 * optimization understands, so a surprising document is never mis-serialized.
 */
export function serializeWithMemoizedArray(data: unknown, memoKey: string): string {
	const parts: string[] = [];
	const memoized = walkMemoizedArray(
		data,
		memoKey,
		(chunk) => parts.push(chunk),
		(item) => parts.push(serializeElement(item))
	);
	return memoized ? parts.join('') : JSON.stringify(data, undefined, '\t');
}

/**
 * The UTF-8 bytes of {@link serializeWithMemoizedArray}'s output, as chunks to
 * write in order, with each element's bytes memoized by identity.
 *
 * For a store file that is too big to rebuild per write. Producing the string
 * and handing it to `fs.writeFile` still costs two passes over the WHOLE
 * document on the calling thread - the join, then Node's synchronous UTF-8
 * encode before the async write starts - even when every element was a memo
 * hit. A field trace on a 72 MB `maestro-sessions.json` put those two at
 * ~500 ms of main-process CPU in 13 s. Chunks skip both: an unchanged element
 * is its cached bytes, and only changed elements and the small text between
 * them are encoded. Pass the array straight to `fsp.writeFile`.
 *
 * Concatenating the chunks gives exactly the bytes of the string version:
 * every boundary falls between JSON tokens, never inside a surrogate pair.
 */
export function encodeWithMemoizedArray(data: unknown, memoKey: string): Uint8Array[] {
	return encodeChunks(data, memoKey, encodeElement);
}

/** {@link encodeWithMemoizedArray} with the per-element encoder supplied. */
function encodeChunks(
	data: unknown,
	memoKey: string,
	encodeItem: (item: unknown) => Uint8Array
): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	// Runs of literal text are merged into one chunk, so the chunk count tracks
	// the element count rather than every separator.
	let pending = '';
	const memoized = walkMemoizedArray(
		data,
		memoKey,
		(chunk) => {
			pending += chunk;
		},
		(item) => {
			chunks.push(utf8.encode(pending), encodeItem(item));
			pending = '';
		}
	);
	if (!memoized) return [utf8.encode(JSON.stringify(data, undefined, '\t'))];
	chunks.push(utf8.encode(pending));
	return chunks;
}

// -- Nested memo ---------------------------------------------------------------

/** Options for {@link createMemoizedArrayEncoder}. */
export interface MemoizedArrayEncoderOptions {
	/**
	 * An array property of each element (`'aiTabs'`) whose items get a byte memo
	 * of their own, so a changed element costs only its changed items.
	 */
	nestedKey?: string;
}

/** Encodes one document per call; see {@link createMemoizedArrayEncoder}. */
export type MemoizedArrayEncoder = (data: unknown) => Uint8Array[];

/**
 * UTF-8 bytes of one nested item, rendered at {@link NESTED_ITEM_DEPTH}. Each
 * is a view into its element's bytes, never a second copy.
 */
const encodedNestedByValue = new WeakMap<object, Uint8Array>();

/** Element at depth 2, its keys at 3, the items of its nested array at 4. */
const NESTED_ITEM_DEPTH = MEMOIZED_ELEMENT_DEPTH + 2;

/**
 * Stands in for each nested item while the rest of an element is stringified.
 * The NUL is escaped to the six characters `\u0000` in the output, and the
 * nonce keeps the token from being typed by accident. Correctness does not
 * rest on either: the output is split only when it holds exactly one token per
 * item, in order, and is rendered plainly otherwise.
 */
const MARKER_NONCE = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
const MARKER_VALUE_PREFIX = `\u0000${MARKER_NONCE}:`;
const MARKER_JSON_PREFIX = `"\\u0000${MARKER_NONCE}:`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function idOf(value: unknown): string | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const id = (value as { id?: unknown }).id;
	return typeof id === 'string' ? id : undefined;
}

/**
 * True only when `JSON.stringify` renders `a` and `b` to the same text: same
 * keys in the same ORDER, same values. Order matters here where it does not in
 * a value comparison, because the answer decides whether `a`'s bytes can be
 * written for `b`. Anything that is not a plain object, array or primitive
 * answers false, which costs a render and never a wrong byte.
 */
function serializesIdentically(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!serializesIdentically(a[i], b[i])) return false;
		}
		return true;
	}
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (let i = 0; i < keysA.length; i++) {
		const key = keysA[i];
		if (key !== keysB[i] || !serializesIdentically(a[key], b[key])) return false;
	}
	return true;
}

/**
 * Like {@link encodeWithMemoizedArray}, but each element's `nestedKey` array
 * gets a byte memo of its own.
 *
 * The element memo alone pays for a WHOLE element whenever any part of it
 * changes. A sessions store element is an agent, and nearly all of an agent is
 * its tabs: a field trace on an 80 MB store (agents of 2-9 MB, up to 396 tabs)
 * spent ~1 s of main-process CPU in 79 s re-stringifying, re-encoding and
 * re-hashing whole agents whose one tab had changed.
 *
 * A changed element arrives as a new object and so do all of its items (an IPC
 * save rebuilds every object), so identity cannot find the unchanged items.
 * The encoder keeps the elements it last encoded by `id`, finds each item's
 * previous version by its own `id`, and reuses that version's bytes when
 * {@link serializesIdentically} says the two render the same. On real data
 * that comparison is ~15x cheaper than the render, encode and hash it replaces.
 *
 * Output is byte-identical to {@link encodeWithMemoizedArray}. The same
 * immutability contract applies, now to nested items too: an item mutated in
 * place keeps its stale bytes. Elements and items without a string `id`, and
 * any shape this does not recognise, are rendered whole, never guessed at.
 */
export function createMemoizedArrayEncoder(
	memoKey: string,
	options: MemoizedArrayEncoderOptions = {}
): MemoizedArrayEncoder {
	const { nestedKey } = options;
	if (nestedKey === undefined) return (data) => encodeWithMemoizedArray(data, memoKey);

	let previousById = new Map<string, object>();
	return (data) => {
		const encodedById = new Map<string, object>();
		const chunks = encodeChunks(data, memoKey, (item) => {
			const bytes = encodeElementWithNestedMemo(item, nestedKey, previousById);
			const id = idOf(item);
			if (id !== undefined) encodedById.set(id, item as object);
			return bytes;
		});
		previousById = encodedById;
		return chunks;
	};
}

function encodeElementWithNestedMemo(
	item: unknown,
	nestedKey: string,
	previousById: ReadonlyMap<string, object>
): Uint8Array {
	if (typeof item !== 'object' || item === null) return encodeElement(item);
	const cached = encodedByValue.get(item);
	if (cached !== undefined) return cached;
	const id = idOf(item);
	const bytes =
		renderWithNestedMemo(item, nestedKey, id === undefined ? undefined : previousById.get(id)) ??
		utf8.encode(renderElement(item));
	encodedByValue.set(item, bytes);
	return bytes;
}

/**
 * One element's bytes, built from its rendered skeleton and its nested items'
 * bytes (reused or freshly rendered). Null when the element is not a shape
 * this can split safely; the caller renders it whole.
 */
function renderWithNestedMemo(
	element: object,
	nestedKey: string,
	previous: object | undefined
): Uint8Array | null {
	if (!isPlainObject(element) || typeof element.toJSON === 'function') return null;
	// The skeleton is a spread, which writes the key back as an own enumerable
	// one: anything else would put a key in the output JSON.stringify omits.
	if (!Object.prototype.propertyIsEnumerable.call(element, nestedKey)) return null;
	const items = element[nestedKey];
	if (!Array.isArray(items) || items.length === 0) return null;

	// Every other key renders through JSON.stringify itself, so key order,
	// omitted values and escaping are its own and cannot drift.
	const skeleton = renderElement({
		...element,
		[nestedKey]: items.map((_, index) => `${MARKER_VALUE_PREFIX}${index}`),
	});
	const parts = skeleton.split(MARKER_JSON_PREFIX);
	if (parts.length !== items.length + 1) return null;
	for (let index = 0; index < items.length; index++) {
		const ordinal = `${index}"`;
		if (!parts[index + 1].startsWith(ordinal)) return null;
		parts[index + 1] = parts[index + 1].slice(ordinal.length);
	}

	const previousItems =
		previous && isPlainObject(previous) && Array.isArray(previous[nestedKey])
			? (previous[nestedKey] as unknown[])
			: undefined;
	let previousByItemId: Map<string, unknown> | undefined;
	const previousVersion = (id: string, index: number): unknown => {
		if (!previousItems) return undefined;
		// Tabs rarely move, so the same slot is the first place to look.
		if (idOf(previousItems[index]) === id) return previousItems[index];
		if (!previousByItemId) {
			previousByItemId = new Map();
			for (const candidate of previousItems) {
				const candidateId = idOf(candidate);
				if (candidateId !== undefined) previousByItemId.set(candidateId, candidate);
			}
		}
		return previousByItemId.get(id);
	};

	const textBytes = parts.map((part) => utf8.encode(part));
	const itemBytes = items.map((nested, index): Uint8Array => {
		if (typeof nested === 'object' && nested !== null) {
			const own = encodedNestedByValue.get(nested);
			if (own !== undefined) return own;
			const id = idOf(nested);
			const candidate = id === undefined ? undefined : previousVersion(id, index);
			if (typeof candidate === 'object' && candidate !== null) {
				const reused = encodedNestedByValue.get(candidate);
				if (reused !== undefined && serializesIdentically(candidate, nested)) return reused;
			}
		}
		return utf8.encode(renderAtDepth(nested, NESTED_ITEM_DEPTH));
	});

	let length = 0;
	for (const bytes of textBytes) length += bytes.length;
	for (const bytes of itemBytes) length += bytes.length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (let index = 0; index < textBytes.length; index++) {
		out.set(textBytes[index], offset);
		offset += textBytes[index].length;
		if (index === items.length) break;
		const bytes = itemBytes[index];
		out.set(bytes, offset);
		const nested = items[index];
		// A view into this element's buffer, so a superseded element's buffer is
		// freed with it instead of being pinned by the items it shared.
		if (typeof nested === 'object' && nested !== null) {
			encodedNestedByValue.set(nested, out.subarray(offset, offset + bytes.length));
		}
		offset += bytes.length;
	}
	return out;
}
