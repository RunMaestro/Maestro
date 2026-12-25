/**
 * usePoolSettings - this computer's part in the Maestro Pool: whether it shares
 * its models, and which machines it may ask.
 *
 * The desktop keeps these beside its models rather than in the settings store,
 * so sharing never follows a synced settings file to another computer. Every
 * surface reads one cached copy, and a change from anywhere (another window, the
 * CLI) reaches them all.
 */

import { useEffect } from 'react';

import { DEFAULT_POOL_SETTINGS, type PoolSettings } from '../../../shared/local-models/pool';
import { useCachedResource } from '../utils/useCachedResource';

const readSettings = () => window.maestro.localModels.pool.settings();

export function usePoolSettings(): PoolSettings {
	const { data, refresh } = useCachedResource('modelPool:settings', readSettings);
	useEffect(() => window.maestro.localModels.pool.onChanged(() => void refresh()), [refresh]);
	return data ?? DEFAULT_POOL_SETTINGS;
}
