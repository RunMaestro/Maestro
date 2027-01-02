import type { UseSettingsReturn } from '../../../../hooks/settings/useSettings';
import type { Theme } from '../../../../types';
import type { MaestroCliStatus } from '../../../../../shared/maestro-cli';

export interface GeneralTabProps {
	theme: Theme;
	isOpen: boolean;
}

export type GeneralTabSettings = UseSettingsReturn;

export interface MaestroCliState {
	status: MaestroCliStatus | null;
	statusError: string | null;
	checking: boolean;
	installing: boolean;
	installMessage: { text: string; ok: boolean } | null;
	checkStatus: () => Promise<void>;
	installOrUpdate: () => Promise<void>;
}

export interface SyncStorageState {
	defaultStoragePath: string;
	customSyncPath: string | undefined;
	syncRestartRequired: boolean;
	syncMigrating: boolean;
	syncError: string | null;
	syncMigratedCount: number | null;
	chooseSyncFolder: () => Promise<void>;
	resetToDefault: () => Promise<void>;
	openStorageFolder: () => void;
}
