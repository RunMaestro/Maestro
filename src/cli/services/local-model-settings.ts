// Local Models settings for the CLI: endpoints, task assignments, the Model
// Map, harness tier defaults, and the models added from Hugging Face.
//
// Kept apart from `storage.ts` on purpose. `storage.ts` is on the CLI entry's
// static graph (the Encore gate reads settings through it while commands
// register), and these readers parse through the Local Models validators, which
// reach a few dozen shared modules. Only the verbs that need them load them;
// `src/__tests__/cli/plain-node-imports.test.ts` holds the entry graph to that.

import * as fs from 'fs';
import * as path from 'path';
import {
	parseLocalModelEndpoints,
	type LocalModelEndpoint,
} from '../../shared/local-models/endpoints';
import {
	parseLocalModelAssignments,
	type LocalModelAssignments,
} from '../../shared/local-models/tasks';
import { setUserLocalModels } from '../../shared/local-models/model-catalog';
import { readModelMap, type ModelMap } from '../../shared/local-models/model-map';
import {
	parsePoolSettings,
	POOL_SETTINGS_FILE,
	type PoolSettings,
} from '../../shared/local-models/pool';
import { parseHarnessTierDefaults, type HarnessTierDefaults } from '../../shared/modelTiers';
import {
	USER_LOCAL_MODELS_FILE,
	parseUserLocalModels,
} from '../../shared/local-models/user-models';
import { getConfigDir, readSettings, readSettingValue, writeSettingValue } from './storage';

/**
 * The configured model-server endpoints, read through the same validator the
 * desktop reads them with, so the CLI never lists a record the app would drop.
 */
export function readLocalModelEndpoints(): LocalModelEndpoint[] {
	return parseLocalModelEndpoints(readSettings().localModelEndpoints);
}

/** Write the endpoint list back; the settings watcher reloads every window. */
export function writeLocalModelEndpoints(endpoints: LocalModelEndpoint[]): void {
	writeSettingValue('localModelEndpoints', endpoints);
}

/**
 * The stored task assignments, read through the same parser the desktop reads
 * them with (unknown tasks and unusable entries dropped, defaults elided), so
 * the CLI never reports or rewrites an entry the app would ignore.
 */
export function readLocalModelAssignments(): LocalModelAssignments {
	return parseLocalModelAssignments(readSettings().localModelAssignments);
}

/** Write the assignments back; the settings watcher reloads every window. */
export function writeLocalModelAssignments(assignments: LocalModelAssignments): void {
	writeSettingValue('localModelAssignments', assignments);
}

/**
 * A JSON file the desktop keeps in its data folder on this machine. Undefined when
 * there is none, or it is not JSON (the desktop moves that aside when it reads it).
 */
function readMachineFile(name: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(path.join(getConfigDir(), name), 'utf-8'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
			return undefined;
		}
		throw error;
	}
}

/**
 * This computer's Maestro Pool settings, through the parser the desktop reads them
 * with. The desktop owns the file: a change goes through it, never straight here.
 */
export function readPoolSettings(): PoolSettings {
	return parsePoolSettings(readMachineFile(POOL_SETTINGS_FILE));
}

/**
 * The Model Map, read by the same reader the desktop uses, so an install that
 * still has the old Utility source keys reads its Housekeeping slot from them.
 */
export function readStoredModelMap(): ModelMap {
	return readModelMap(readSettingValue);
}

/** Write the whole map back; the settings watcher reloads every window. */
export function writeModelMap(map: ModelMap): void {
	writeSettingValue('modelMap', map);
}

/**
 * Read the harness tier defaults (Settings -> Models -> Tier defaults), through
 * the parser the desktop reads them with, so a CLI Auto Run resolves a tier to
 * the same target the desktop does.
 */
export function readHarnessTierDefaults(): HarnessTierDefaults {
	return parseHarnessTierDefaults(readSettings().harnessTierDefaults);
}

/**
 * Write the harness tier defaults back, in the one form every reader parses;
 * the settings watcher reloads every window. An empty record removes nothing
 * else: absent and empty both mean the built-in table.
 */
export function writeHarnessTierDefaults(defaults: HarnessTierDefaults): void {
	writeSettingValue('harnessTierDefaults', parseHarnessTierDefaults(defaults));
}

/**
 * Put the models the user added from Hugging Face into this process's catalog,
 * so every `models` verb knows their ids and names the way the desktop does.
 *
 * The file is machine-local and written only by the desktop. It is read through
 * the same parser, so the CLI never knows a record the app would drop. No file,
 * or one that is not JSON (the desktop moves that aside at its next start),
 * means no added models.
 */
export function loadUserLocalModels(): void {
	const raw = readMachineFile(USER_LOCAL_MODELS_FILE);
	setUserLocalModels(raw === undefined ? [] : parseUserLocalModels(raw).entries);
}
