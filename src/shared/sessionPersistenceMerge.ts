import { canonicalJson } from './canonicalJson';

// Persistence deltas are based on the snapshot this client actually observed.
// A stale full-session flush must not erase a peer's tabs, transcript or queue.
type RecordData = Record<string, any>;

/**
 * Zero-allocation structural equality matching JSON.stringify semantics (treats missing
 * keys and undefined-valued object keys identically, compares arrays in order, and falls
 * back to JSON.stringify only for non-plain objects with custom toJSON serialization).
 */
function deepEqualJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
		// Match JSON.stringify: NaN === NaN -> both serialize to null, undefined === undefined handled above
		return Number.isNaN(a) && Number.isNaN(b);
	}
	const aArr = Array.isArray(a);
	const bArr = Array.isArray(b);
	if (aArr !== bArr) return false;
	if (aArr && bArr) {
		const len = (a as unknown[]).length;
		if (len !== (b as unknown[]).length) return false;
		for (let i = 0; i < len; i++) {
			const av = (a as unknown[])[i];
			const bv = (b as unknown[])[i];
			// JSON.stringify turns undefined/function/symbol array elements into null
			const aNullish =
				av === undefined || typeof av === 'function' || typeof av === 'symbol' ? null : av;
			const bNullish =
				bv === undefined || typeof bv === 'function' || typeof bv === 'symbol' ? null : bv;
			if (!deepEqualJson(aNullish, bNullish)) return false;
		}
		return true;
	}
	const protoA = Object.getPrototypeOf(a);
	const protoB = Object.getPrototypeOf(b);
	if (
		(protoA !== Object.prototype && protoA !== null) ||
		(protoB !== Object.prototype && protoB !== null)
	) {
		if (a instanceof Date && b instanceof Date) {
			return Object.is(a.getTime(), b.getTime());
		}
		try {
			const serializedA = JSON.stringify(a);
			const serializedB = JSON.stringify(b);
			if (serializedA === undefined || serializedB === undefined) {
				return serializedA === serializedB;
			}
			return canonicalJson(JSON.parse(serializedA)) === canonicalJson(JSON.parse(serializedB));
		} catch {
			return false;
		}
	}
	const objA = a as RecordData;
	const objB = b as RecordData;
	const keysA = Object.keys(objA);
	const keysB = Object.keys(objB);
	let definedA = 0;
	for (let i = 0; i < keysA.length; i++) {
		const k = keysA[i];
		const v = objA[k];
		if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
		definedA++;
		const bv = objB[k];
		if (bv === undefined || typeof bv === 'function' || typeof bv === 'symbol') return false;
		if (!deepEqualJson(v, bv)) return false;
	}
	let definedB = 0;
	for (let i = 0; i < keysB.length; i++) {
		const v = objB[keysB[i]];
		if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
		definedB++;
	}
	return definedA === definedB;
}

export function samePersistedValue(a: unknown, b: unknown): boolean {
	return deepEqualJson(a, b);
}

const same = (a: unknown, b: unknown): boolean => deepEqualJson(a, b);

export const SPARSE_ROW_MARKER = '__sparseRow' as const;

const TAB_COLLECTION_KEYS = new Set([
	'aiTabs',
	'terminalTabs',
	'filePreviewTabs',
	'browserTabs',
	'snoozedTabs',
]);

function isPlainRecord(value: unknown): value is RecordData {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function rowKey(row: RecordData, queueRows = false): string {
	return queueRows ? row.id : row.type ? `${row.type}:${row.id}` : row.id;
}

/** True when `row` is a sparse row delta emitted by `buildSparseSessionDeltaPair`. */
export function isSparseRow(row: unknown): row is RecordData {
	return row !== null && typeof row === 'object' && (row as RecordData)[SPARSE_ROW_MARKER] === true;
}

/** True when `rowsValue` is a non-empty array of sparse row deltas. */
export function isSparseRowArray(rowsValue: unknown): rowsValue is RecordData[] {
	return Array.isArray(rowsValue) && rowsValue.length > 0 && rowsValue.every(isSparseRow);
}

function recordHasRemotePersistedDiff(
	incoming: RecordData,
	baseline: RecordData | undefined
): boolean {
	if (!baseline) return true;
	if (incoming === baseline) return false;
	const seen = new Set<string>();
	for (const field of Object.keys(incoming)) {
		seen.add(field);
		if (
			field === 'deferredContent' ||
			field === 'admissionRelease' ||
			field === SPARSE_ROW_MARKER ||
			clientFields[field] ||
			liveFields[field]
		) {
			continue;
		}
		if (TAB_COLLECTION_KEYS.has(field)) {
			if (tabArrayHasRemotePersistedDiff(incoming[field], baseline[field])) return true;
			continue;
		}
		if (!deepEqualJson(incoming[field], baseline[field])) return true;
	}
	for (const field of Object.keys(baseline)) {
		if (seen.has(field)) continue;
		if (
			field === 'deferredContent' ||
			field === 'admissionRelease' ||
			field === SPARSE_ROW_MARKER ||
			clientFields[field] ||
			liveFields[field]
		) {
			continue;
		}
		if (TAB_COLLECTION_KEYS.has(field)) {
			if (tabArrayHasRemotePersistedDiff(incoming[field], baseline[field])) return true;
			continue;
		}
		if (!deepEqualJson(incoming[field], baseline[field])) return true;
	}
	return false;
}

function tabArrayHasRemotePersistedDiff(incoming: unknown, baseline: unknown): boolean {
	if (incoming === baseline) return false;
	if (!Array.isArray(incoming) || !Array.isArray(baseline)) {
		return !deepEqualJson(incoming, baseline);
	}
	if (incoming.length !== baseline.length) return true;
	for (let i = 0; i < incoming.length; i++) {
		const a = incoming[i];
		const b = baseline[i];
		const aIsObj = typeof a === 'object' && a !== null && !Array.isArray(a);
		const bIsObj = typeof b === 'object' && b !== null && !Array.isArray(b);
		if (aIsObj && bIsObj) {
			if (recordHasRemotePersistedDiff(a as RecordData, b as RecordData)) return true;
		} else if (!deepEqualJson(a, b)) {
			return true;
		}
	}
	return false;
}

/**
 * Returns true if `incoming` differs from `baseline` on any host-persisted field that
 * `mergeRecord(..., preserveClient=true, preserveLive=true)` would actually consider
 * (ignoring `deferredContent`, `admissionRelease`, `clientFields`, and `liveFields`
 * recursively across tab arrays). Used by web-desktop clients to avoid echoing no-op
 * `sessions:setMany` writes when only client-local or ephemeral UI fields changed.
 */
export function hasRemotePersistedDiff(
	incoming: RecordData,
	baseline: RecordData | undefined
): boolean {
	return recordHasRemotePersistedDiff(incoming, baseline);
}

function buildSparseRecordFields(
	next: RecordData,
	prev: RecordData,
	preserveKeys: readonly string[],
	markSparseRow = false
): { update: RecordData; baseline: RecordData } | null {
	if (next === prev) return null;
	const update: RecordData = {};
	const baseline: RecordData = {};
	const seen = new Set<string>(['deferredContent', SPARSE_ROW_MARKER]);
	for (const k of preserveKeys) {
		seen.add(k);
		if (next[k] !== undefined) update[k] = next[k];
		if (prev[k] !== undefined) baseline[k] = prev[k];
	}
	let hasDiff = false;
	const visitField = (field: string) => {
		const nextVal = next[field];
		const prevVal = prev[field];
		if (nextVal === prevVal) return;
		if (
			field === 'tab' &&
			isPlainRecord(nextVal) &&
			isPlainRecord(prevVal) &&
			nextVal.id === prevVal.id
		) {
			const nested = buildSparseRecordFields(
				nextVal,
				prevVal,
				nextVal.id !== undefined ? ['id'] : [],
				false
			);
			if (!nested) return;
			hasDiff = true;
			update[field] = nested.update;
			baseline[field] = nested.baseline;
			return;
		}
		if (deepEqualJson(nextVal, prevVal)) return;
		hasDiff = true;
		if (nextVal !== undefined) update[field] = nextVal;
		if (prevVal !== undefined) baseline[field] = prevVal;
	};
	for (const field of Object.keys(next)) {
		if (seen.has(field)) continue;
		seen.add(field);
		visitField(field);
	}
	for (const field of Object.keys(prev)) {
		if (seen.has(field)) continue;
		visitField(field);
	}
	if (!hasDiff) return null;
	if (markSparseRow) {
		update[SPARSE_ROW_MARKER] = true;
		baseline[SPARSE_ROW_MARKER] = true;
	}
	return { update, baseline };
}

/**
 * When a row collection keeps the exact same count, ordered keys, and unique
 * identities between `next` and `prev`, emit only the rows that changed with
 * only their changed fields (tagged with `SPARSE_ROW_MARKER`). Returns `null`
 * when row membership or order changed so callers fall back to full arrays.
 */
function buildSparseRowCollectionDelta(
	nextArr: unknown,
	prevArr: unknown
): { update: RecordData[]; baseline: RecordData[] } | null {
	if (!Array.isArray(nextArr) || !Array.isArray(prevArr)) return null;
	const len = nextArr.length;
	if (len === 0 || len !== prevArr.length) return null;
	const seenKeys = new Set<string>();
	for (let i = 0; i < len; i++) {
		const nextRow = nextArr[i];
		const prevRow = prevArr[i];
		if (
			!isPlainRecord(nextRow) ||
			!isPlainRecord(prevRow) ||
			typeof nextRow.id !== 'string' ||
			typeof prevRow.id !== 'string'
		) {
			return null;
		}
		const kNext = rowKey(nextRow);
		const kPrev = rowKey(prevRow);
		if (kNext !== kPrev || seenKeys.has(kNext)) return null;
		seenKeys.add(kNext);
	}
	const sparseUpdate: RecordData[] = [];
	const sparseBaseline: RecordData[] = [];
	for (let i = 0; i < len; i++) {
		const nextRow = nextArr[i] as RecordData;
		const prevRow = prevArr[i] as RecordData;
		if (nextRow === prevRow) continue;
		const preserve = nextRow.type !== undefined ? ['id', 'type'] : ['id'];
		const rowDelta = buildSparseRecordFields(nextRow, prevRow, preserve, true);
		if (!rowDelta) continue;
		sparseUpdate.push(rowDelta.update);
		sparseBaseline.push(rowDelta.baseline);
	}
	return { update: sparseUpdate, baseline: sparseBaseline };
}

/**
 * Build a minimal sparse `{ update, baseline }` pair containing only `id` and fields that
 * actually changed between two projected session records (`next` vs `prev`). For tab row
 * collections (`aiTabs`, `filePreviewTabs`, `browserTabs`, `terminalTabs`, `snoozedTabs`)
 * whose row count and ordered identities are unchanged, emits only changed rows with only
 * their changed fields (tagged with `SPARSE_ROW_MARKER`) so unchanged rows and heavy
 * unchanged fields like `tab.logs` stay off the wire. Returns `null` when no field differs.
 */
export function buildSparseSessionDeltaPair<T extends RecordData & { id: string }>(
	next: T,
	prev: T
): { update: T; baseline: T } | null {
	if (next === prev) return null;
	const update: RecordData = { id: next.id };
	const baseline: RecordData = { id: prev.id };
	let hasDiff = false;
	const seen = new Set<string>(['id', 'deferredContent', SPARSE_ROW_MARKER]);
	const visitField = (field: string) => {
		const nextVal = next[field];
		const prevVal = prev[field];
		if (nextVal === prevVal) return;
		if (TAB_COLLECTION_KEYS.has(field)) {
			const sparseRows = buildSparseRowCollectionDelta(nextVal, prevVal);
			if (sparseRows !== null) {
				if (sparseRows.update.length === 0) return;
				hasDiff = true;
				update[field] = sparseRows.update;
				baseline[field] = sparseRows.baseline;
				return;
			}
		}
		if (deepEqualJson(nextVal, prevVal)) return;
		hasDiff = true;
		if (nextVal !== undefined) update[field] = nextVal;
		if (prevVal !== undefined) baseline[field] = prevVal;
	};
	for (const field of Object.keys(next)) {
		if (seen.has(field)) continue;
		seen.add(field);
		visitField(field);
	}
	for (const field of Object.keys(prev)) {
		if (seen.has(field)) continue;
		visitField(field);
	}
	return hasDiff ? { update: update as T, baseline: baseline as T } : null;
}

const clientFields: Record<string, true> = {
	activeTabId: true,
	activeFileTabId: true,
	activeBrowserTabId: true,
	activeSketchTabId: true,
	activeTerminalTabId: true,
	activeGroupId: true,
	inputMode: true,
	inputValue: true,
	commandMode: true,
	stagedImages: true,
	terminalDraftInput: true,
	ptyInitialized: true,
	scrollTop: true,
	isAtBottom: true,
	hasUnread: true,
	fileExplorerScrollPos: true,
	fileExplorerExpanded: true,
	autoRunEditScrollPos: true,
	autoRunPreviewScrollPos: true,
	autoRunCursorPosition: true,
};
const liveFields: Record<string, true> = {
	state: true,
	busySource: true,
	thinkingStartTime: true,
	thinking: true,
	thinkingLogId: true,
	currentCycleTokens: true,
	currentCycleBytes: true,
	pid: true,
	agentError: true,
	agentErrorPaused: true,
	agentErrorTabId: true,
	ptyInitialized: true,
};
const rows: Record<string, true> = {
	aiTabs: true,
	logs: true,
	aiLogs: true,
	shellLogs: true,
	executionQueue: true,
	filePreviewTabs: true,
	browserTabs: true,
	sketchTabs: true,
	terminalTabs: true,
	snoozedTabs: true,
	members: true,
	unifiedTabOrder: true,
};
/**
 * Tab collections, where a removal the client observed always wins. Closing,
 * snoozing or moving a tab removes its record and its `unifiedTabOrder` ref in
 * one change. The ref is an unchanging `{ type, id }`, so its removal always
 * applied; the record often differed from the client's baseline (a newer turn,
 * a stored normalization), and "edit wins" kept it. The result was a tab with
 * no slot in the strip, which the restore repair put back as a chip on the next
 * launch: closed tabs came back (#2008).
 */
const tabRows = new Set(['aiTabs', 'filePreviewTabs', 'browserTabs', 'terminalTabs']);

// These fields describe one native slot. A provider switch must never merge a
// pin from one client with another client's native ID or parked selections.
const tabProviderFields = [
	'tabProvider',
	'agentSessionId',
	'providerSessions',
	'pendingTranslation',
	'translationDeclinedFor',
	'usageStats',
	'customModel',
	'customEffort',
	'runOn',
	'awaitingSessionId',
] as const;
const tabIdentityFields = [
	'tabProvider',
	'agentSessionId',
	'providerSessions',
	'pendingTranslation',
	'translationDeclinedFor',
] as const;

function mergeRows(
	incoming: RecordData[],
	stored: RecordData[],
	baseline: RecordData[],
	preserveClient: boolean,
	preserveLive: boolean,
	aiTabs = false,
	queueRows = false,
	removalWins = false
): RecordData[] {
	// Queue item IDs identify the operation independently of its editable type.
	// Otherwise changing the type can duplicate a held row during a merge.
	/**
	 * Key queue operations by ID even when their editable type changes. Other typed collections
	 * retain type-qualified identity to avoid collisions.
	 */
	const key = (row: RecordData): string => rowKey(row, queueRows);
	if ([...incoming, ...stored, ...baseline].some((row) => !row || typeof row.id !== 'string')) {
		return same(stored, baseline) ? incoming : stored;
	}
	const isSparseRowSet =
		!queueRows && incoming.length > 0 && incoming.every(isSparseRow) && baseline.every(isSparseRow);
	const before = new Map(baseline.map((row) => [key(row), row]));
	const next = new Map(incoming.map((row) => [key(row), row]));
	const result: RecordData[] = [];
	let anyRowChanged = false;
	for (const current of stored) {
		const id = key(current);
		const change = next.get(id);
		const base = before.get(id);
		if (change) {
			const merged = mergeRecord(
				change,
				current,
				base ?? current,
				preserveClient,
				preserveLive,
				aiTabs
			);
			if (queueRows && current.pendingAdmissionId) {
				// Reordering checks below must see the saved target and hold, even
				// when a stale client tried changing or removing them in this save.
				const restored = { ...current };
				if ('paused' in merged) restored.paused = merged.paused;
				else delete restored.paused;
				result.push(restored);
				anyRowChanged = true;
			} else {
				if (merged !== current) anyRowChanged = true;
				result.push(merged);
			}
			next.delete(id);
		} else if (
			!base ||
			(!removalWins &&
				(queueRows
					? (current.dispatchRecoveryGeneration ?? 0) > (base.dispatchRecoveryGeneration ?? 0)
					: !same(current, base)))
		) {
			// Queue removals win metadata edits, but a definite dispatch failure
			// restores a newer attempt of the same ID. An older removal cannot
			// discard that recovery. Tab collections let the removal win (see
			// `tabRows`); other collections retain edit-wins behavior.
			result.push(current);
		} else {
			anyRowChanged = true;
		}
	}
	for (const [id, change] of next) {
		// A row missing from stored but present in baseline was removed by a peer.
		if (before.has(id)) continue;
		anyRowChanged = true;
		if (
			preserveClient &&
			('inputValue' in change || (!preserveLive && 'ptyInitialized' in change))
		) {
			const addition = { ...change };
			delete addition[SPARSE_ROW_MARKER];
			if ('inputValue' in change) {
				addition.inputValue = '';
				addition.commandMode = undefined;
				addition.stagedImages = [];
			}
			// A persisted client-created terminal is not proof of a host PTY.
			if (!preserveLive) delete addition.ptyInitialized;
			result.push(addition);
		} else if (SPARSE_ROW_MARKER in change) {
			const addition = { ...change };
			delete addition[SPARSE_ROW_MARKER];
			result.push(addition);
		} else result.push(change);
	}
	if (isSparseRowSet) {
		return anyRowChanged || result.length !== stored.length ? result : stored;
	}
	// Respect this client's drag order/insertion positions only if the host has
	// not independently reordered the observed rows. Peer-only rows keep their
	// existing slots; removed rows are never revived by a stale drag operation.
	const storedIds = new Set(stored.map(key));
	const baselineOrder = baseline.filter((row) => storedIds.has(key(row))).map(key);
	const storedOrder = stored.filter((row) => before.has(key(row))).map(key);
	if (same(storedOrder, baselineOrder)) {
		const merged = new Map(result.map((row) => [key(row), row]));
		const incomingIds = new Set(incoming.map(key));
		const ordered = incoming
			.map((row) => merged.get(key(row)))
			.filter((row): row is RecordData => row !== undefined);
		let index = 0;
		const reordered = result.map((row) => (incomingIds.has(key(row)) ? ordered[index++] : row));
		if (queueRows) {
			// A client may have started dragging before another client installed a
			// technical hold. Preserve each held tab's existing relative order across
			// the rebase, even when the hold was absent from the client's baseline.
			const positions = new Map(reordered.map((row, position) => [key(row), position]));
			for (let heldIndex = 0; heldIndex < result.length; heldIndex++) {
				const held = result[heldIndex];
				if (!held.pendingAdmissionId) continue;
				const newHeldIndex = positions.get(key(held))!;
				if (
					result.some((row, oldIndex) => {
						const newIndex = positions.get(key(row))!;
						const wasBefore = oldIndex < heldIndex;
						const isBefore = newIndex < newHeldIndex;
						return row.tabId === held.tabId && wasBefore !== isBefore;
					})
				)
					return result;
			}
		}
		return reordered;
	}
	return result;
}

/**
 * Merge changed fields against a baseline while retaining concurrent stored values on
 * conflict. Exclude host-owned admission state and optionally client/live fields,
 * recursively merging supported row collections and tab records.
 */
function mergeRecord(
	incoming: RecordData,
	stored: RecordData,
	baseline: RecordData,
	preserveClient: boolean,
	preserveLive: boolean,
	aiTab = false
): RecordData {
	let result: RecordData | undefined;
	const ensureResult = () => (result ??= { ...stored });
	// A sparse row carries only the fields that changed: a slot field absent from
	// both sides was not touched by this client, so it reads as the stored value
	// (not as a value another client changed, nor as one this client cleared).
	const sparse = aiTab && incoming[SPARSE_ROW_MARKER] === true;
	const untouched = (field: string) => sparse && !(field in incoming) && !(field in baseline);
	const incomingOf = (field: string) => (untouched(field) ? stored[field] : incoming[field]);
	const baselineOf = (field: string) => (untouched(field) ? stored[field] : baseline[field]);
	const slotChanged =
		aiTab &&
		tabIdentityFields.some(
			(field) =>
				!same(incomingOf(field), baselineOf(field)) || !same(stored[field], baselineOf(field))
		);
	if (slotChanged && tabProviderFields.every((field) => same(stored[field], baselineOf(field)))) {
		for (const field of tabProviderFields) {
			const change = incomingOf(field);
			if (change === undefined) {
				if (field in stored) delete ensureResult()[field];
			} else if (change !== stored[field]) {
				ensureResult()[field] = change;
			}
		}
	}
	for (const field of new Set([...Object.keys(incoming), ...Object.keys(baseline)])) {
		if (
			field === 'deferredContent' ||
			(slotChanged && (tabProviderFields as readonly string[]).includes(field)) ||
			field === 'admissionRelease' ||
			field === SPARSE_ROW_MARKER ||
			(preserveClient && clientFields[field]) ||
			(preserveLive && liveFields[field])
		)
			continue;
		const change = incoming[field];
		const current = stored[field];
		const before = baseline[field];
		if (same(change, before)) continue;
		if (rows[field] && Array.isArray(change)) {
			const mergedField = mergeRows(
				change,
				Array.isArray(current) ? current : [],
				Array.isArray(before) ? before : [],
				preserveClient,
				preserveLive,
				field === 'aiTabs',
				field === 'executionQueue',
				tabRows.has(field)
			);
			if (mergedField !== current) ensureResult()[field] = mergedField;
		} else if (field === 'tab' && change && current && before) {
			const mergedTab = mergeRecord(
				change,
				current,
				before,
				preserveClient,
				preserveLive,
				incoming.type === 'ai'
			);
			if (mergedTab !== current) ensureResult()[field] = mergedTab;
		} else if (same(current, before)) {
			if (change === undefined) {
				if (field in stored) delete ensureResult()[field];
			} else if (change !== current) {
				ensureResult()[field] = change;
			}
		}
	}
	return result ?? stored;
}

/** Apply only observed session changes; conflicts retain the newer stored value. */
export function mergeSessionPersistenceChanges<T extends RecordData>(
	incoming: T,
	stored: T | undefined,
	baseline: T | undefined,
	preserveClient = false,
	preserveLive = false,
	remoteQueue = false
): T {
	let result =
		!stored || !baseline
			? incoming
			: (mergeRecord(incoming, stored, baseline, preserveClient, preserveLive) as T);
	// When merging a sparse delta against `stored` and neither `incoming` nor
	// `baseline` mentions `executionQueue`, `result.executionQueue` is untouched
	// from `stored` (already holding host admission/hold state) - skip cloning.
	const queueUntouchedFromStored =
		stored !== undefined &&
		baseline !== undefined &&
		!('executionQueue' in incoming) &&
		!('executionQueue' in baseline);
	if (queueUntouchedFromStored || !Array.isArray(result.executionQueue)) return result;
	if (Array.isArray(result.executionQueue)) {
		const storedRows = new Map(
			(Array.isArray(stored?.executionQueue) ? stored.executionQueue : [])
				.filter((item: RecordData) => item && typeof item.id === 'string')
				.map((item: RecordData) => [item.id, item])
		);
		result = {
			...result,
			executionQueue: result.executionQueue.map((item: RecordData) => {
				if (!item || typeof item.id !== 'string') return item;
				const saved = storedRows.get(item.id) as RecordData | undefined;
				const copy = { ...item };
				if (saved?.admissionRelease) copy.admissionRelease = saved.admissionRelease;
				else delete copy.admissionRelease;
				return copy;
			}),
		};
	}
	if (Array.isArray(result.executionQueue) && Array.isArray(stored?.executionQueue)) {
		// A renderer save cannot change a held operation or release its host hold.
		// User pause remains independent; the host-authorized drain must clear the
		// technical hold through a separate boundary.
		// Removing the whole row remains a queue cancellation.
		const held = new Map(
			stored.executionQueue
				.filter((item: RecordData) => item?.pendingAdmissionId && typeof item.id === 'string')
				.map((item: RecordData) => [item.id, item])
		);
		result = {
			...result,
			executionQueue: result.executionQueue.map((item: RecordData) => {
				if (!item || typeof item.id !== 'string') return item;
				const saved = held.get(item.id) as RecordData | undefined;
				if (!saved) return item;
				const restored = { ...saved };
				if ('paused' in item) restored.paused = item.paused;
				else delete restored.paused;
				return restored;
			}),
		};
	}
	if (!remoteQueue || !Array.isArray(result.executionQueue)) return result;
	// Remote persistence may retain an unchanged Host-observed human turn, but
	// cannot create one or reuse its origin after changing the queued operation.
	const current = new Map(
		(Array.isArray(stored?.executionQueue) ? stored.executionQueue : []).map((item: RecordData) => [
			item.id,
			item,
		])
	);
	return {
		...result,
		executionQueue: result.executionQueue.map((item: RecordData) =>
			same(item, current.get(item.id)) ? item : { ...item, querySource: 'auto' }
		),
	};
}
