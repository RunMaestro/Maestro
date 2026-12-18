/**
 * DigestWriterField - who writes Computer History digests: a local model or an
 * agent, one or the other (`digests.source`).
 *
 * The local model is offered first. Which model that is belongs to Local
 * Models, like every other "which model does this" choice: the picker here is
 * `TaskModelPicker` on the `history-digests` task assignment, the same setting
 * the row in Settings > Models > System Two and `maestro-cli models assign
 * history-digests` write.
 */

import {
	DIGEST_SOURCE_LABELS,
	type ComputerHistoryConfigPatch,
} from '../../../../../../shared/computer-history/config';
import {
	DIGEST_SOURCES,
	type ComputerHistoryConfig,
	type DigestSource,
} from '../../../../../../shared/computer-history/types';
import type { Theme } from '../../../../../types';
import { SegmentedControl } from '../../../../ui/SegmentedControl';
import { TaskModelPicker } from '../../LocalModelsTab/TaskModelPicker';

export const DIGEST_TASK_ID = 'history-digests';

const SOURCE_OPTIONS = DIGEST_SOURCES.map((source) => ({
	value: source,
	label: DIGEST_SOURCE_LABELS[source],
}));

const SOURCE_NOTES: Readonly<Record<DigestSource, string>> = {
	local:
		'The history is read on this computer. Nothing leaves it unless the model you choose is on a server somewhere else.',
	agent:
		'The agent reads the history files with its own tools, so its provider sees what it reads.',
};

/** The Computer History section's own field label (see "Keep days"). */
const FIELD_LABEL_CLASS = 'block text-sm font-medium';

const MODEL_SELECT_ID = 'computer-history-digest-model';
const AGENT_SELECT_ID = 'computer-history-digest-agent';

export interface DigestWriterFieldProps {
	theme: Theme;
	digests: ComputerHistoryConfig['digests'];
	/** Agents that can be asked to write digests. */
	agents: ReadonlyArray<{ id: string; name: string }>;
	onSave: (patch: ComputerHistoryConfigPatch) => void;
}

export function DigestWriterField({ theme, digests, agents, onSave }: DigestWriterFieldProps) {
	const selectStyle = {
		borderColor: theme.colors.border,
		backgroundColor: theme.colors.bgActivity,
		color: theme.colors.textMain,
	};

	return (
		<div className="space-y-2" data-testid="computer-history-digest-writer">
			<div className={FIELD_LABEL_CLASS} style={{ color: theme.colors.textMain }}>
				Written by
			</div>
			<SegmentedControl
				value={digests.source}
				onChange={(source) => onSave({ digests: { source } })}
				options={SOURCE_OPTIONS}
				theme={theme}
				ariaLabel="Who writes digests"
				testId="computer-history-digest-source"
			/>
			<p className="text-xs opacity-70">{SOURCE_NOTES[digests.source]}</p>
			{digests.source === 'local' ? (
				<TaskModelPicker
					theme={theme}
					taskId={DIGEST_TASK_ID}
					label="Digest model"
					selectId={MODEL_SELECT_ID}
					selectStyle={selectStyle}
					labelClassName={FIELD_LABEL_CLASS}
					noModelsTestId="computer-history-digest-no-models"
				/>
			) : (
				<div>
					<label
						htmlFor={AGENT_SELECT_ID}
						className={FIELD_LABEL_CLASS}
						style={{ color: theme.colors.textMain }}
					>
						Digest agent
					</label>
					<select
						id={AGENT_SELECT_ID}
						value={digests.agentId ?? ''}
						onChange={(e) => onSave({ digests: { agentId: e.target.value || null } })}
						className="mt-1 w-full px-2 py-1 rounded border text-sm outline-none"
						style={selectStyle}
					>
						<option value="">Choose an agent</option>
						{agents.map((agent) => (
							<option key={agent.id} value={agent.id}>
								{agent.name}
							</option>
						))}
					</select>
				</div>
			)}
		</div>
	);
}
