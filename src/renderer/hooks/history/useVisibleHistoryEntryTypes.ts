import { useMemo } from 'react';
import type { HistoryEntryType } from '../../types';
import { visibleHistoryEntryTypes } from '../../../shared/history';
import { RELAY_PLUGIN_ID } from '../../../shared/plugins/relay-identity';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePluginInstalled } from '../usePluginInstalled';

/**
 * The type filters a history view offers now. `relayCount` is the view's own
 * graph data count, so entries left by an uninstalled Relay stay filterable.
 */
export function useVisibleHistoryEntryTypes(relayCount: number | undefined): HistoryEntryType[] {
	const cue = useSettingsStore((s) => s.encoreFeatures.maestroCue);
	const relayInstalled = usePluginInstalled(RELAY_PLUGIN_ID);
	const relay = relayInstalled || (relayCount ?? 0) > 0;
	return useMemo(() => visibleHistoryEntryTypes({ cue, relay }), [cue, relay]);
}
