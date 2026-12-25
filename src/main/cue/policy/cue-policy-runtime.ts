/**
 * Process-scoped Cue policy runtime wiring (`INV-CUE-POL-01`).
 *
 * Strictly Electron-free so Desktop main IPC handlers, WebSocket bridge
 * handlers, standalone `cue engine start`, and offline `maestro-cli cue policy`
 * commands all share one factory and singleton registry over `CuePolicyService`.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type Database from 'better-sqlite3';
import {
	CUE_BOUNDARY_PRESETS,
	type CueActorSurface,
	type CueBoundaryPreset,
	type CuePendingEscalationSummary,
	type CueWaiverScope,
} from '../../../shared/cue/policy-contracts';
import { DEFAULT_CUE_BOUNDARY_PRESET } from '../../../shared/cue/policy-registry';
import { resolveUserDataDir } from '../../../shared/userDataDir';
import type { CueSusFactorBlock } from '../cue-db';
import {
	readInstalledCueEnterpriseCeiling,
	type ResolvedCueEnterpriseCeiling,
} from '../../enterprise/cue-policy';
import { foldPathCase, realpathThroughAncestor } from '../../utils/real-path-containment';
import {
	CuePolicyError,
	CuePolicyReceiptLedger,
	type CuePolicyReceiptLedgerOptions,
} from './cue-policy-receipt-ledger';
import {
	CuePolicyReceiptStore,
	InProcessCuePolicyReceiptStore,
	type CuePolicyReceiptBackend,
} from './cue-policy-receipt-store';
import { CuePolicyService, type CuePresetStore } from './cue-policy-service';
import type { CueEscalationGate } from './cue-escalation-gate';

export const CUE_BOUNDARY_PRESET_SETTING_KEY = 'cueBoundaryPreset';

type CueDbModule = typeof import('../cue-db');
let cueDbModulePromise: Promise<CueDbModule> | null = null;
function loadCueDb(): Promise<CueDbModule> {
	if (!cueDbModulePromise) {
		cueDbModulePromise = import('../cue-db').catch((err) => {
			cueDbModulePromise = null;
			throw err;
		});
	}
	return cueDbModulePromise;
}

export interface CueEscalationApproveInput {
	escalationId: string;
	correlationToken: string;
	scope: CueWaiverScope;
	actorSurface: CueActorSurface;
	actorId?: string;
	durationMs?: number;
	overrideValue?: unknown;
	reason?: string;
	confirmPhrase?: string;
}

export interface CueEscalationAbortInput {
	escalationId: string;
	correlationToken: string;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
}

export interface CueEscalationResolveResult {
	ok: true;
	escalationId: string;
	status: 'approved' | 'aborted';
	policyReceiptId?: string;
	waiverId?: string;
	queuedEntryId?: number;
}

/** Pluggable CP5 escalation gate interface (filled by `CueEscalationGate` in PR-3A). */
export interface CueEscalationGateAdapter {
	listPending(): Promise<CuePendingEscalationSummary[]>;
	approveEscalation(input: CueEscalationApproveInput): Promise<CueEscalationResolveResult>;
	abortEscalation(input: CueEscalationAbortInput): Promise<CueEscalationResolveResult>;
}

export interface CueSusFactorListFilter {
	sessionId?: string;
	subscriptionId?: string;
	subscriptionName?: string;
	allowed?: boolean;
	dismissed?: boolean;
	includeAllowed?: boolean;
	includeDismissed?: boolean;
	limit?: number;
}

export interface CueSusFactorAllowInput {
	subscriptionId: string;
	contentHash: string;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
	dispatch?: boolean;
}

export interface CueSusFactorDismissInput {
	subscriptionId: string;
	contentHash: string;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason?: string;
}

export interface CueSusFactorActionResult {
	ok: boolean;
	block?: CueSusFactorBlock;
	policyReceiptId?: string;
	waiverId?: string;
	dispatched?: boolean;
	error?: string;
}

/** Pluggable SusFactor quarantine adapter (extended by PR-2A composite PK + dismiss). */
export interface CueSusFactorAdapter {
	listBlocks(filter?: CueSusFactorListFilter): Promise<CueSusFactorBlock[]>;
	allowBlock(input: CueSusFactorAllowInput): Promise<CueSusFactorActionResult>;
	dismissBlock(input: CueSusFactorDismissInput): Promise<CueSusFactorActionResult>;
}

export interface CreateCuePolicyRuntimeOptions {
	dataDir?: string;
	policyKeyFilePath?: string;
	allowLocalFileFallback?: boolean;
	useWorker?: boolean;
	headless?: boolean;
	presetStore?: CuePresetStore;
	getEnterpriseCeiling?: () => ResolvedCueEnterpriseCeiling;
	getDb?: () => Database.Database | null;
	initCueDb?: boolean;
	autoInit?: boolean;
	ledgerOptions?: Partial<CuePolicyReceiptLedgerOptions>;
}

function normalizeBoundaryPreset(raw: unknown): CueBoundaryPreset {
	if (typeof raw === 'string' && (CUE_BOUNDARY_PRESETS as readonly string[]).includes(raw)) {
		return raw as CueBoundaryPreset;
	}
	return DEFAULT_CUE_BOUNDARY_PRESET;
}

/** File identity a cached preset read is valid for: any write changes one of these. */
interface SettingsFileIdentity {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

type CachedPresetRead =
	| { identity: SettingsFileIdentity; preset: CueBoundaryPreset }
	| { identity: SettingsFileIdentity; error: unknown };

/**
 * Last preset read per settings file, keyed on the file's stat identity. The
 * Cue engine asks for the preset on every agent completion and several times
 * per queue drain; the settings file can be megabytes, so re-reading and
 * re-parsing it each time blocked the main thread for seconds in total.
 */
const presetReadCache = new Map<string, CachedPresetRead>();

function sameIdentity(a: SettingsFileIdentity, b: SettingsFileIdentity): boolean {
	return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Test seam: forget every cached preset read. */
export function clearSettingsFilePresetCache(): void {
	presetReadCache.clear();
}

/**
 * File-backed `CuePresetStore` reading/writing `cueBoundaryPreset` inside
 * `<dataDir>/maestro-settings.json` (offline CLI commands, and the engine
 * before the desktop policy service exists). `getPreset()` costs one `stat`
 * while the file is unchanged.
 */
export function createSettingsFilePresetStore(dataDir: string): CuePresetStore {
	const settingsFile = path.join(dataDir, 'maestro-settings.json');
	const readObj = (): Record<string, unknown> => {
		let raw: string;
		try {
			raw = fs.readFileSync(settingsFile, 'utf8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				return {};
			}
			throw err;
		}
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error(`Invalid settings JSON in ${settingsFile}: expected a JSON object`);
		}
		return parsed as Record<string, unknown>;
	};

	return {
		getPreset(): CueBoundaryPreset {
			let stat: fs.Stats;
			try {
				stat = fs.statSync(settingsFile);
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
					presetReadCache.delete(settingsFile);
					return DEFAULT_CUE_BOUNDARY_PRESET;
				}
				throw err;
			}
			const identity: SettingsFileIdentity = {
				ino: stat.ino,
				size: stat.size,
				mtimeMs: stat.mtimeMs,
				ctimeMs: stat.ctimeMs,
			};
			const cached = presetReadCache.get(settingsFile);
			if (cached && sameIdentity(cached.identity, identity)) {
				if ('error' in cached) throw cached.error;
				return cached.preset;
			}
			// Stat before read: a write landing in between is cached under the
			// older identity, so the next call sees a mismatch and reads again.
			try {
				const preset = normalizeBoundaryPreset(readObj()[CUE_BOUNDARY_PRESET_SETTING_KEY]);
				presetReadCache.set(settingsFile, { identity, preset });
				return preset;
			} catch (err) {
				// Cache a bad file (invalid JSON, not an object) until it changes;
				// an I/O error may be transient, so the next call tries again.
				if (!(err as NodeJS.ErrnoException)?.code) {
					presetReadCache.set(settingsFile, { identity, error: err });
				}
				throw err;
			}
		},
		setPreset(preset: CueBoundaryPreset): void {
			const current = readObj();
			current[CUE_BOUNDARY_PRESET_SETTING_KEY] = preset;
			fs.mkdirSync(dataDir, { recursive: true });
			const tmp = `${settingsFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(current, null, '\t'), {
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
			});
			fs.renameSync(tmp, settingsFile);
			presetReadCache.delete(settingsFile);
		},
	};
}

/**
 * Create a `CuePresetStore` backed by an Electron/conf settings store object.
 */
export function createSettingsStorePresetAdapter(settingsStore: {
	get(key: string, defaultValue?: unknown): unknown;
	set(key: string, value: unknown): void;
}): CuePresetStore {
	return {
		getPreset(): CueBoundaryPreset {
			return normalizeBoundaryPreset(
				settingsStore.get(CUE_BOUNDARY_PRESET_SETTING_KEY, DEFAULT_CUE_BOUNDARY_PRESET)
			);
		},
		setPreset(preset: CueBoundaryPreset): void {
			settingsStore.set(CUE_BOUNDARY_PRESET_SETTING_KEY, preset);
		},
	};
}

function resolveSqliteMainDbPath(handle: Database.Database): string | null {
	try {
		const rows = handle.pragma('database_list') as Array<{ name?: string; file?: string }>;
		const main = Array.isArray(rows) ? rows.find((r) => r.name === 'main') : undefined;
		if (main && typeof main.file === 'string' && main.file.length > 0) {
			return path.resolve(main.file);
		}
	} catch {
		/* fall back to better-sqlite3 db.name */
	}
	const maybeName = (handle as unknown as { name?: unknown }).name;
	if (typeof maybeName === 'string' && maybeName.length > 0 && maybeName !== ':memory:') {
		return path.resolve(maybeName);
	}
	return null;
}

function assertDbMatchesRequestedPath(
	handle: Database.Database,
	expectedCueDbPath: string,
	requestedDataDir: string
): void {
	const openPath = resolveSqliteMainDbPath(handle);
	const expectedCanonical = foldPathCase(realpathThroughAncestor(expectedCueDbPath));
	const actualCanonical = openPath ? foldPathCase(realpathThroughAncestor(openPath)) : null;
	if (!actualCanonical || actualCanonical !== expectedCanonical) {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			`Global cue.db handle (${openPath ?? ':memory:'}) does not match requested dataDir (${requestedDataDir}); refusing cross-directory waiver mirror binding.`
		);
	}
}

/**
 * Instantiate and optionally initialize a `CuePolicyService` for a Maestro data directory.
 */
export async function createCuePolicyServiceForDataDir(
	options: CreateCuePolicyRuntimeOptions = {}
): Promise<{ service: CuePolicyService; dataDir: string; dispose: () => Promise<void> }> {
	const dataDir = path.resolve(options.dataDir ?? resolveUserDataDir());
	const baseDir = path.join(dataDir, 'policy-receipts');
	const cueDbPath = path.join(dataDir, 'cue.db');

	let boundGetDb: () => Database.Database | null;
	if (options.getDb) {
		if (options.initCueDb) {
			const cueDb = await loadCueDb();
			if (!cueDb.getCueDbHandle()) {
				cueDb.initCueDb(undefined, cueDbPath);
			}
		}
		boundGetDb = options.getDb;
	} else {
		const cueDb = await loadCueDb();
		if (options.initCueDb && !cueDb.getCueDbHandle()) {
			cueDb.initCueDb(undefined, cueDbPath);
		}
		const existingGlobal = cueDb.getCueDbHandle();
		if (existingGlobal) {
			assertDbMatchesRequestedPath(existingGlobal, cueDbPath, dataDir);
		}
		boundGetDb = () => {
			const handle = cueDb.getCueDbHandle();
			if (!handle) return null;
			assertDbMatchesRequestedPath(handle, cueDbPath, dataDir);
			return handle;
		};
	}

	const workerScript = path.join(__dirname, 'cue-policy-receipt-worker.js');
	const canUseWorker = options.useWorker === true && fs.existsSync(workerScript);

	const receipts: CuePolicyReceiptBackend = canUseWorker
		? new CuePolicyReceiptStore({
				baseDir,
				cueDbPath,
				policyKeyFilePath: options.policyKeyFilePath,
				allowLocalFileFallback: options.allowLocalFileFallback,
				scriptPath: workerScript,
			})
		: new InProcessCuePolicyReceiptStore(
				new CuePolicyReceiptLedger({
					baseDir,
					cueDbPath,
					policyKeyFilePath: options.policyKeyFilePath,
					allowLocalFileFallback: options.allowLocalFileFallback,
					...options.ledgerOptions,
				})
			);

	const presetStore = options.presetStore ?? createSettingsFilePresetStore(dataDir);
	const boundHandleReady = boundGetDb() !== null;
	const service = new CuePolicyService({
		receipts,
		getDb: boundGetDb,
		cueDbPath: fs.existsSync(cueDbPath) || boundHandleReady ? cueDbPath : undefined,
		presetStore,
		getEnterpriseCeiling: options.getEnterpriseCeiling ?? readInstalledCueEnterpriseCeiling,
		headless: options.headless,
	});

	if (options.autoInit !== false) {
		await service.init();
	}

	return {
		service,
		dataDir,
		dispose: () => service.dispose(),
	};
}

// ============================================================================
// Process-Scoped Desktop Singletons & Pluggable Adapters
// ============================================================================

let desktopPolicyService: CuePolicyService | null = null;
let desktopPolicyServiceInit: Promise<CuePolicyService> | null = null;
let escalationGateAdapter: CueEscalationGateAdapter | null = null;
let activeEscalationGate: CueEscalationGate | null = null;
let susFactorAdapter: CueSusFactorAdapter | null = null;

const DEFAULT_ESCALATION_GATE_ADAPTER: CueEscalationGateAdapter = {
	async listPending(): Promise<CuePendingEscalationSummary[]> {
		return [];
	},
	async approveEscalation(input: CueEscalationApproveInput): Promise<CueEscalationResolveResult> {
		throw new CuePolicyError(
			'CUE_ESCALATION_EXPIRED',
			`Pending escalation "${input.escalationId}" was not found or has already expired.`
		);
	},
	async abortEscalation(input: CueEscalationAbortInput): Promise<CueEscalationResolveResult> {
		throw new CuePolicyError(
			'CUE_ESCALATION_EXPIRED',
			`Pending escalation "${input.escalationId}" was not found or has already expired.`
		);
	},
};

let susFactorDispatchHandler:
	| ((block: CueSusFactorBlock, policyService?: CuePolicyService) => Promise<boolean> | boolean)
	| null = null;

export function setCueSusFactorDispatchHandler(
	handler:
		| ((block: CueSusFactorBlock, policyService?: CuePolicyService) => Promise<boolean> | boolean)
		| null
): void {
	susFactorDispatchHandler = handler;
}

let quarantineChangeListener: (() => void) | null = null;

/**
 * Called after a quarantined event was allowed or dismissed, from the app or
 * from `maestro-cli`. Neither starts a run by itself, so nothing else tells an
 * open window that the item no longer waits.
 */
export function setCueQuarantineChangeListener(listener: (() => void) | null): void {
	quarantineChangeListener = listener;
}

export function createDefaultSusFactorAdapter(
	getPolicyService: () => Promise<CuePolicyService>
): CueSusFactorAdapter {
	return {
		async listBlocks(filter: CueSusFactorListFilter = {}): Promise<CueSusFactorBlock[]> {
			const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 50)));
			const { listSusFactorBlocksFiltered } = await loadCueDb();
			return listSusFactorBlocksFiltered({
				sessionId: filter.sessionId,
				subscriptionId: filter.subscriptionId,
				subscriptionName: filter.subscriptionName,
				allowed: filter.allowed,
				dismissed: filter.dismissed,
				includeAllowed: filter.includeAllowed,
				includeDismissed: filter.includeDismissed,
				limit,
			});
		},
		async allowBlock(input: CueSusFactorAllowInput): Promise<CueSusFactorActionResult> {
			if (input.dispatch && !susFactorDispatchHandler) {
				return {
					ok: false,
					dispatched: false,
					error: 'Cannot dispatch the quarantined event: no live event dispatcher is installed.',
				};
			}
			const service = await getPolicyService();
			const result = await service.allowSusFactorBlock({
				...input,
				dispatchBlockedEvent: susFactorDispatchHandler ?? undefined,
			});
			// `block` is the updated row, present even when the dispatch then failed.
			if (result.block) quarantineChangeListener?.();
			return result;
		},
		async dismissBlock(input: CueSusFactorDismissInput): Promise<CueSusFactorActionResult> {
			const service = await getPolicyService();
			const result = await service.dismissSusFactorBlock(input);
			if (result.block) quarantineChangeListener?.();
			return result;
		},
	};
}

export function setDesktopCuePolicyService(service: CuePolicyService | null): void {
	desktopPolicyService = service;
	desktopPolicyServiceInit = service ? Promise.resolve(service) : null;
}

export function getDesktopCuePolicyService(): CuePolicyService | null {
	return desktopPolicyService;
}

/** Alias for `getDesktopCuePolicyService()` used by runtime admission guards (e.g. SusFactor). */
export function getCuePolicyService(): CuePolicyService | null {
	return desktopPolicyService;
}

export async function ensureDesktopCuePolicyService(
	options: CreateCuePolicyRuntimeOptions = {}
): Promise<CuePolicyService> {
	if (desktopPolicyService) return desktopPolicyService;
	if (!desktopPolicyServiceInit) {
		desktopPolicyServiceInit = createCuePolicyServiceForDataDir(options)
			.then(({ service }) => {
				desktopPolicyService = service;
				return service;
			})
			.catch((err) => {
				desktopPolicyServiceInit = null;
				throw err;
			});
	}
	return desktopPolicyServiceInit;
}

export function setCueEscalationGateAdapter(adapter: CueEscalationGateAdapter | null): void {
	escalationGateAdapter = adapter;
}

export function getExplicitCueEscalationGateAdapter(): CueEscalationGateAdapter | null {
	return escalationGateAdapter;
}

export function setActiveCueEscalationGate(gate: CueEscalationGate | null): void {
	activeEscalationGate = gate;
}

export function getActiveCueEscalationGate(): CueEscalationGate | null {
	return activeEscalationGate;
}

export function getCueEscalationGateAdapter(): CueEscalationGateAdapter {
	return escalationGateAdapter ?? activeEscalationGate ?? DEFAULT_ESCALATION_GATE_ADAPTER;
}

export function setCueSusFactorAdapter(adapter: CueSusFactorAdapter | null): void {
	susFactorAdapter = adapter;
}

export function getCueSusFactorAdapter(
	getPolicyService: () => Promise<CuePolicyService>
): CueSusFactorAdapter {
	return susFactorAdapter ?? createDefaultSusFactorAdapter(getPolicyService);
}
