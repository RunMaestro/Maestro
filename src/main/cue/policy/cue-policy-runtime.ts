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
import {
	allowSusFactorBlock as allowDbSusFactorBlock,
	getCueDbHandle,
	initCueDb,
	listSusFactorBlocks as listDbSusFactorBlocks,
	type CueSusFactorBlock,
} from '../cue-db';
import type { ResolvedCueEnterpriseCeiling } from '../../enterprise/cue-policy';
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

export const CUE_BOUNDARY_PRESET_SETTING_KEY = 'cueBoundaryPreset';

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
	subscriptionName?: string;
	allowed?: boolean;
	dismissed?: boolean;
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

/**
 * File-backed `CuePresetStore` reading/writing `cueBoundaryPreset` inside
 * `<dataDir>/maestro-settings.json` (used by offline CLI commands).
 */
export function createSettingsFilePresetStore(dataDir: string): CuePresetStore {
	const settingsFile = path.join(dataDir, 'maestro-settings.json');
	const readObj = (): Record<string, unknown> => {
		try {
			const raw = fs.readFileSync(settingsFile, 'utf8');
			const parsed = JSON.parse(raw);
			return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	};

	return {
		getPreset(): CueBoundaryPreset {
			return normalizeBoundaryPreset(readObj()[CUE_BOUNDARY_PRESET_SETTING_KEY]);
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

/**
 * Instantiate and optionally initialize a `CuePolicyService` for a Maestro data directory.
 */
export async function createCuePolicyServiceForDataDir(
	options: CreateCuePolicyRuntimeOptions = {}
): Promise<{ service: CuePolicyService; dataDir: string; dispose: () => Promise<void> }> {
	const dataDir = path.resolve(options.dataDir ?? resolveUserDataDir());
	const baseDir = path.join(dataDir, 'policy-receipts');
	const cueDbPath = path.join(dataDir, 'cue.db');

	if (options.initCueDb && !getCueDbHandle()) {
		initCueDb(undefined, cueDbPath);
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
	const service = new CuePolicyService({
		receipts,
		getDb: options.getDb ?? getCueDbHandle,
		cueDbPath: fs.existsSync(cueDbPath) || getCueDbHandle() ? cueDbPath : undefined,
		presetStore,
		getEnterpriseCeiling: options.getEnterpriseCeiling,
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

export function createDefaultSusFactorAdapter(
	getPolicyService: () => Promise<CuePolicyService>
): CueSusFactorAdapter {
	return {
		async listBlocks(filter: CueSusFactorListFilter = {}): Promise<CueSusFactorBlock[]> {
			const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 50)));
			let rows = listDbSusFactorBlocks(limit * 2);
			if (filter.sessionId !== undefined) {
				rows = rows.filter((r) => r.sessionId === filter.sessionId);
			}
			if (filter.subscriptionName !== undefined) {
				rows = rows.filter((r) => r.subscriptionName === filter.subscriptionName);
			}
			if (filter.allowed !== undefined) {
				rows = rows.filter((r) => r.allowed === filter.allowed);
			}
			return rows.slice(0, limit);
		},
		async allowBlock(input: CueSusFactorAllowInput): Promise<CueSusFactorActionResult> {
			if (input.actorSurface === 'web-desktop') {
				throw new CuePolicyError(
					'CUE_REMOTE_ACTOR_FORBIDDEN',
					'Allowing a quarantined SusFactor block is restricted to Desktop and local maestro-cli.'
				);
			}
			const service = await getPolicyService();
			const waiver = await service.grantWaiver({
				policyId: 'cue.risk.susfactor-bypass',
				scope: 'once',
				actorSurface: input.actorSurface,
				actorId: input.actorId,
				subscriptionName: input.subscriptionId,
				contentHash: input.contentHash,
				reason: input.reason,
				chokePoint: 'trigger-admit',
			});
			const block = allowDbSusFactorBlock(input.contentHash);
			if (!block) {
				return {
					ok: false,
					policyReceiptId: waiver.receiptId,
					waiverId: waiver.waiverId,
				};
			}
			return {
				ok: true,
				block,
				policyReceiptId: waiver.receiptId,
				waiverId: waiver.waiverId,
				dispatched: false,
			};
		},
		async dismissBlock(input: CueSusFactorDismissInput): Promise<CueSusFactorActionResult> {
			if (input.actorSurface === 'web-desktop') {
				throw new CuePolicyError(
					'CUE_REMOTE_ACTOR_FORBIDDEN',
					'Dismissing a quarantined SusFactor block is restricted to Desktop and local maestro-cli.'
				);
			}
			const existing = listDbSusFactorBlocks(500).find(
				(row) =>
					row.contentHash === input.contentHash &&
					(!input.subscriptionId || row.subscriptionId === input.subscriptionId)
			);
			return {
				ok: Boolean(existing),
				...(existing ? { block: existing } : {}),
			};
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

export function getCueEscalationGateAdapter(): CueEscalationGateAdapter {
	return escalationGateAdapter ?? DEFAULT_ESCALATION_GATE_ADAPTER;
}

export function setCueSusFactorAdapter(adapter: CueSusFactorAdapter | null): void {
	susFactorAdapter = adapter;
}

export function getCueSusFactorAdapter(
	getPolicyService: () => Promise<CuePolicyService>
): CueSusFactorAdapter {
	return susFactorAdapter ?? createDefaultSusFactorAdapter(getPolicyService);
}
