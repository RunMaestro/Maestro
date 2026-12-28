import { useSubagentRecordsSync, useSubagentsEnabled } from '../../hooks/subagents/useSubagents';

function SubagentRecordsSync() {
	useSubagentRecordsSync();
	return null;
}

/** Keeps the subagent file reads current. Mounts nothing while the plugin is off. */
export function SubagentRecordsHost() {
	return useSubagentsEnabled() ? <SubagentRecordsSync /> : null;
}
