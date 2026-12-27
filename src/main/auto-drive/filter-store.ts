/** The app's own Auto Drive filters: maestro-lib's store, on the app's data directory. */

import path from 'path';

import {
	AUTO_DRIVE_FILTERS_FILE,
	createAutoDriveFilters,
	type AutoDriveFilters,
} from '../../shared/maestro-lib/auto-drive/filters';
import { getAppUserDataDir } from '../utils/app-user-data';

let filters: AutoDriveFilters | null = null;

export function getAutoDriveFilters(): AutoDriveFilters {
	filters ??= createAutoDriveFilters(() => path.join(getAppUserDataDir(), AUTO_DRIVE_FILTERS_FILE));
	return filters;
}
