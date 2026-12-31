import type { UseSettingsReturn } from '../../../../hooks/settings/useSettings';
import type { UseAgentConfigurationReturn } from '../../../../hooks/agent/useAgentConfiguration';
import type {
	CueBoundaryPreset,
	CueSettings,
	CueSusFactorFailMode,
} from '../../../../../shared/cue';
import type { CuePresetState } from '../../../../../main/cue/policy/cue-policy-service';
import type { AgentConfig, Theme, ToolType } from '../../../../types';
import type { CueBoundaryNumberKey, CueBoundaryStringMap } from './utils/cueSettings';

/**
 * A request to open one tile's details pane (a deep link or search
 * jump). A new object per request, so jumping to the same tile twice reopens it.
 */
export interface EncoreTileRequest {
	/** The tile's `UnifiedExtension.key` (`builtinExtensionKey()` / `pluginExtensionKey()`). */
	extensionKey: string;
}

export interface EncoreTabProps {
	theme: Theme;
	isOpen: boolean;
	tileRequest?: EncoreTileRequest | null;
}

export type EncoreTabSettings = UseSettingsReturn;

export type StatsTimeRange = 'day' | 'week' | 'month' | 'quarter' | 'year' | 'all';

export interface WakatimeCliStatus {
	available: boolean;
	version?: string;
}

export interface WakatimeSettingsState {
	wakatimeCliStatus: WakatimeCliStatus | null;
	wakatimeKeyValid: boolean | null;
	wakatimeKeyValidating: boolean;
	handleWakatimeApiKeyChange: (value: string) => void;
	validateWakatimeApiKey: () => void;
}

export interface SymphonyRegistryState {
	newRegistryUrl: string;
	registryUrlError: string | null;
	setNewRegistryUrl: (value: string) => void;
	addRegistryUrl: () => void;
	removeRegistryUrl: (url: string) => void;
}

export type CueSettingsSaveState = 'idle' | 'saving' | 'saved' | 'error' | 'no-targets';

export interface CueSettingsState {
	cueSettings: CueSettings;
	cueSettingsLoaded: boolean;
	cueSettingsSaveState: CueSettingsSaveState;
	cueQueueSizeStr: string;
	cueCommandLaneStr: string;
	updateCueSettings: (patch: Partial<CueSettings>) => void;
	handleTimeoutMinutesChange: (value: string) => void;
	handleTimeoutOnFailChange: (value: CueSettings['timeout_on_fail']) => void;
	handleMaxConcurrentChange: (value: string) => void;
	handleQueueSizeChange: (value: string) => void;
	handleQueueSizeBlur: () => void;
	handleCommandLaneChange: (value: string) => void;
	handleCommandLaneBlur: () => void;
	/** Host-level Cue safety boundary preset state (optional in isolated mocks). */
	presetState?: CuePresetState | null;
	presetSaving?: boolean;
	presetError?: string | null;
	handlePresetChange?: (preset: CueBoundaryPreset) => Promise<void>;
	/** Text state and handlers for optional boundary limit overrides. */
	boundaryStrings?: CueBoundaryStringMap;
	boundaryError?: string | null;
	customBoundaryCount?: number;
	handleBoundaryNumberChange?: (key: CueBoundaryNumberKey, value: string) => void;
	handleBoundaryNumberBlur?: (key: CueBoundaryNumberKey) => void;
	handleSusFactorEnabledChange?: (enabled: boolean) => void;
	handleSusFactorFailModeChange?: (mode: CueSusFactorFailMode | 'preset') => void;
	handleResetBoundaryLimits?: () => void;
}

export interface DirectorNotesTile {
	id: ToolType;
	name: string;
	supported: boolean;
}

export interface DirectorNotesAgentState {
	agentConfiguration: UseAgentConfigurationReturn;
	availableTiles: DirectorNotesTile[];
	selectedAgentConfig: AgentConfig | undefined;
	selectedTile: DirectorNotesTile | undefined;
	handleAgentChange: (agentId: ToolType) => void;
	persistCustomConfig: () => void;
	handleEnvVarKeyChange: (oldKey: string, newKey: string, value: string) => void;
	handleEnvVarValueChange: (key: string, value: string) => void;
	handleEnvVarRemove: (key: string) => void;
	handleEnvVarAdd: () => void;
	handleConfigChange: (key: string, value: unknown) => void;
	handleConfigBlur: () => Promise<void>;
}
