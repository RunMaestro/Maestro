import type { ToolType } from '../../types';
import type { TranslationTab } from './session';
import type { TranslationFs } from './fs-port';

export interface TranslationIdentity {
	provider: ToolType;
	version: string;
	accountRoot: string;
	/** Canonical Claude projects directory selected with the account, including shared profile links. */
	nativeSessionRoot?: string;
	projectRoot: string;
	/** Remote identity binds preflight to the selected host and its home, never the local user's. */
	remoteHost?: string;
	remoteHome?: string;
	/** Repository identity for default project memory; session cwd remains projectRoot. */
	memoryProjectRoot?: string;
	/** Host-approved user resource roots, e.g. ~/.agents/skills. Never provider home defaults. */
	userResourceRoots?: Array<{
		path: string;
		kind: 'skill' | 'memory' | 'instruction' | 'subagent';
	}>;
}

/** Native identity includes the account, so equal session IDs in two homes never collide. */
export interface RecordOrigin {
	provider: ToolType;
	account: string;
	sessionId: string;
	eventId: string;
}

export type PortableBlock =
	| { kind: 'text'; text: string }
	| {
			kind: 'tool-call';
			callId: string;
			name: string;
			input: unknown;
			custom?: boolean;
			/** Stopped source turn: retain evidence, omit this call from native projection. */
			interrupted?: boolean;
	  }
	| { kind: 'tool-result'; callId: string; output: unknown; isError?: boolean; custom?: boolean }
	| { kind: 'attachment'; artifactId: string; mediaType: string; native: unknown }
	| { kind: 'opaque'; native: unknown };

export interface PortableRecord {
	origin: RecordOrigin;
	semanticHash: string;
	nativeId: string;
	sequence: number;
	role?: 'user' | 'assistant' | 'system' | 'developer';
	blocks: PortableBlock[];
	parentId?: string;
	branchId?: string;
	timestamp?: string;
	phase?: string;
	boundary?: 'compaction' | 'fork';
	/** Source context after its latest compaction. Older checkpoints without this field are active. */
	window?: 'archived' | 'active';
	/** Native record is evidence. It must never become a foreign system instruction. */
	native: unknown;
}

export interface TranslationArtifact {
	id: string;
	kind: 'transcript' | 'attachment' | 'memory' | 'instruction' | 'skill' | 'subagent';
	sourcePath: string;
	originPath?: string;
	originSha256?: string;
	relativePath: string;
	sha256: string;
	bytesBase64: string;
	scope: 'project' | 'selected-user';
	/** Keep only owner read/write/execute permissions in the destination. */
	mode?: number;
	symlinkTarget?: string;
	metadata?: Record<string, unknown>;
}

/**
 * What an agent's provider must be told about because it does not load it by
 * itself: Claude's project memory and resources in another provider's format.
 * Stored on the agent record as `projectKnowledge`, and parked per provider under
 * `providerOverrides`. Every path is the live file or folder on the machine the
 * provider runs on, never a copy.
 */
export interface ProjectKnowledge {
	/**
	 * The SSH host the paths are on: the hash of its remote config. Unset for this
	 * machine. A launch anywhere else does not use them.
	 */
	remoteHost?: string;
	/** Claude's project memory folder, the one store both providers read and write. */
	memoryDirectory?: string;
	resources?: Array<{ kind: TranslationArtifact['kind']; path: string }>;
}

export interface TranslationLimitation {
	code: string;
	message: string;
	severity: 'info' | 'warning' | 'block';
	artifactId?: string;
	tabId?: string;
	/** On an entry that stands for many: a hash of them all, so consent to it covers exactly those. */
	digest?: string;
}

export interface PortableConversation {
	tabId: string;
	nativeSessionId: string | null;
	identity: TranslationIdentity;
	records: PortableRecord[];
	artifacts: TranslationArtifact[];
	limitations: TranslationLimitation[];
}

export interface TranslationScope {
	/** Exact paths selected by the user; never an implicit account-wide import. */
	selectedUserResources: string[];
	projectKnowledge: true;
	/** Explicit per-switch consent for native files in the project. Defaults to false. */
	projectResourcesIntoRepo?: boolean;
}

export interface TranslationCheckpoint {
	/** Last committed journal; prevents a stale tab plan from replacing newer lineage. */
	operationId?: string;
	/** Every observed native record, including display projections and opaque rows. */
	observed: Record<string, string>;
	/** Written native IDs -> original lineage; repeated text is not an identity. */
	lineage: Record<string, RecordOrigin>;
	conversations: PortableConversation[];
	resources: TranslationArtifact[];
	resourceBases: Record<string, string | null>;
	providerRoots: Partial<Record<ToolType, TranslationIdentity>>;
	/** Native resource discovery files created by this agent's migrations only. */
	ownedResources?: Record<
		string,
		{ sha256: string; resourceKey: string; format: 'markdown' | 'toml' | 'binary' }
	>;
	resourceTombstones?: Record<string, { originPath: string; originSha256: string }>;
}

export interface TranslationTabMapping {
	tabId: string;
	sourceSessionId: string | null;
	destinationSessionId: string | null;
	/** Output is a new session; older parked sessions remain recoverable. */
	artifacts: OwnedTranslationWrite[];
	lineage: Record<string, RecordOrigin>;
}

export type HistoryTranslationMapping = Pick<
	TranslationTabMapping,
	'tabId' | 'sourceSessionId' | 'destinationSessionId'
>;

export interface OwnedTranslationWrite {
	path: string;
	sha256: string;
	/** Only exclusively created files may be removed during rollback. */
	created: boolean;
	/** Provider-owned indexes cannot be undone by unlinking a rollout. */
	cleanup?: 'retain';
	/** Exact operation-owned addition to the local git exclude file. */
	gitExcludeBlock?: string;
	backup?: TranslationArtifact;
	resourceKey?: string;
	format?: 'markdown' | 'toml' | 'binary';
	symlinkTarget?: string;
	deleted?: boolean;
	mode?: number;
}

export interface ResourceProjection extends OwnedTranslationWrite {
	bytesBase64: string;
	expectedHash: string | null;
}

export interface TranslationVersionSupport {
	minVersion: string;
	/** Schema versions exercised by synthetic cases, not native resume certification. */
	testedVersions: readonly string[];
	/**
	 * Only the tested versions have a schema mapping: any other version blocks instead of
	 * warning as untested. For a provider whose native schema is pinned, not versioned.
	 */
	exactVersionsOnly?: boolean;
}

export interface TranslationDirection {
	source: TranslationIdentity['provider'];
	destination: TranslationIdentity['provider'];
	sourceMinVersion: string;
	destinationMinVersion: string;
	sourceTestedVersions: readonly string[];
	destinationTestedVersions: readonly string[];
	verification: 'unverified' | 'verified';
	/** Verified declarations require recorded native reload, round-trip and capability evidence. */
	evidence?: {
		nativeResume: string;
		roundTrip: string;
		resources: string;
		payloadClasses: string[];
	};
}

export interface TranslationPlan {
	schemaVersion: 1;
	id: string;
	agentId: string;
	/** Absent for an agent-wide switch. A scoped operation never changes other tabs. */
	tabId?: string;
	source: TranslationIdentity;
	destination: TranslationIdentity;
	scope: TranslationScope;
	status: 'noop' | 'ready' | 'blocked' | 'deferred';
	verification: 'unverified' | 'verified';
	limitations: TranslationLimitation[];
	tabs: Array<{
		tabId: string;
		sourceSessionId: string | null;
		/** Total retained records, including archive-only evidence. */
		records: number;
		/** Optional only for plans saved before compaction-aware projection. */
		activeRecords?: number;
		archivedRecords?: number;
		newRecords: number;
	}>;
	/** Native identities only; these conversations are translated on their next send. */
	deferredTabs?: TranslationTab[];
	counts: { records: number; messages?: number; artifacts: number; bytes: number };
	fingerprint: string;
}

/** Transcript evidence of a committed import, without private account paths or native content. */
export interface ContextTranslationRecord {
	operationId: string;
	source: Pick<TranslationIdentity, 'provider' | 'version'>;
	destination: Pick<TranslationIdentity, 'provider' | 'version'>;
	verification: TranslationPlan['verification'];
	counts: TranslationPlan['counts'];
	/** Committed plan warnings have passed the operation's acceptance gate. */
	limitations: TranslationLimitation[];
}

/** A transcript marker for a conversation no converter could carry: it went as plain text. */
export interface ContextCarriedAsTextRecord {
	asText: true;
	source: Pick<TranslationIdentity, 'provider'>;
	destination: Pick<TranslationIdentity, 'provider'>;
}

/** What a transcript's context marker holds: a native conversion, or a plain-text carry. */
export type ContextMarkerRecord = ContextTranslationRecord | ContextCarriedAsTextRecord;

export type TranslationOperationState =
	| 'planned'
	| 'staging'
	| 'staged'
	| 'committing'
	| 'committed'
	| 'failed'
	| 'rolled-back'
	| 'recovery-required';

/** Persist this reference, not private native content, on the Maestro agent. */
export interface ProviderMigrationState {
	operationId: string;
	tabId?: string;
	destination: ToolType;
	state: TranslationOperationState | 'deferred';
	verification: 'unverified' | 'verified';
	error?: string;
	acceptLimitations?: boolean;
	selectedUserResources?: string[];
	projectResourcesIntoRepo?: boolean;
	/** Canonical complete limitations; legacy code/artifact keys require renewed review. */
	acceptedLimitationCodes?: string[];
}

export interface TranslationResult {
	success: boolean;
	state: TranslationOperationState | 'deferred' | 'refused' | 'noop';
	plan: TranslationPlan;
	mappings: TranslationTabMapping[];
	error?: string;
}

export interface TranslationRequest {
	agentId: string;
	tabId?: string;
	destination: ToolType;
	/** `knowledge` changes nothing: it reports what a tab that continues without a conversion must be told. */
	action: 'plan' | 'apply' | 'status' | 'recover' | 'rollback' | 'knowledge';
	acceptLimitations?: boolean;
	planId?: string;
	selectedUserResources?: string[];
	projectResourcesIntoRepo?: boolean;
}

/**
 * How a tab continues on a provider its conversation cannot be converted for: with the visible
 * transcript as plain text ahead of the next message, or without the earlier conversation.
 */
export const TRANSLATION_FALLBACKS = ['transcript', 'fresh'] as const;
export type TranslationFallback = (typeof TRANSLATION_FALLBACKS)[number];

export function isTranslationFallback(value: unknown): value is TranslationFallback {
	return (TRANSLATION_FALLBACKS as readonly unknown[]).includes(value);
}

export interface TranslationReport {
	success: boolean;
	plan?: TranslationPlan;
	result?: TranslationResult;
	error?: string;
	/** A plain switch (no conversion): state that could not be parked, one line each. */
	notices?: string[];
	/** Answer to `knowledge`: the project files the destination does not load by itself. */
	projectKnowledge?: ProjectKnowledge;
}

export class TranslationSourceBusyError extends Error {
	constructor() {
		super('Source turn is still active; migration waits for final native events');
		this.name = 'TranslationSourceBusyError';
	}
}

/** The provider confirmed the selected native session is absent (never raised for an unreadable one). */
export class NativeSessionMissingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NativeSessionMissingError';
	}
}

export interface TranslationAdapter extends TranslationVersionSupport {
	provider: ToolType;
	extract(
		identity: TranslationIdentity,
		tabId: string,
		sessionId: string,
		bytes: Buffer
	): PortableConversation;
	stage(
		conversation: PortableConversation,
		context: TranslationStageContext
	): Promise<TranslationTabMapping>;
}

export interface TranslationStageContext {
	/** Native files only; recordIntent always writes the host's local archive. */
	nativeFs?: TranslationFs;
	operationId: string;
	destination: TranslationIdentity;
	/** Must journal ownership BEFORE any provider mutation. */
	recordIntent(mapping: TranslationTabMapping): Promise<void>;
	codex?: TranslationRpc;
	openCode?: OpenCodeSessionPort;
	/**
	 * The destination agent's selected model. A Grok `summary.json` requires
	 * `current_model_id`; the source model is never copied and none is invented.
	 */
	destinationModel?: string;
}

/** OpenCode's own session transport. Its database belongs to a running server, never to Maestro. */
export interface OpenCodeSessionPort {
	/** The exported session as OpenCode wrote it, or null when OpenCode says there is no such session. */
	exportSession(sessionId: string): Promise<Buffer | null>;
	/** Creates the session the document names. OpenCode refuses an ID that exists. */
	importSession(document: string, directory: string): Promise<void>;
}

export interface TranslationRpc {
	request<T = unknown>(method: string, params?: unknown): Promise<T>;
	/** Subscribe before requesting an import; notifications may precede the response. */
	onNotification(listener: (method: string, params: unknown) => void): () => void;
}
