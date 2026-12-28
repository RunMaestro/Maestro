/**
 * AcpCommandSettings - the parts of the agent config panel that only an ACP agent has.
 *
 * An ACP agent runs whatever command the user names, so there is no provider binary to
 * detect. `AcpPresetPicker` fills that command in from a known agent. `AcpCommandStatus`
 * says when the command cannot be found where the agent runs, and how to install it.
 */

import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { Theme } from '../../types';
import {
	ACP_PRESETS,
	acpPresetDescription,
	acpPresetLaunchFields,
	getAcpPreset,
	isAcpPresetId,
	type AcpPresetId,
} from '../../../shared/acp/presets';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import {
	useAgentCommandCheck,
	type AgentCommandLocation,
} from '../../hooks/agent/useAgentCommandCheck';
import { Markdown } from '../Markdown';
import { FilterableSelect } from '../ui/FilterableSelect';
import { Spinner } from '../ui/Spinner';

/** The picker's value for an agent set up from no preset. No preset may take this id. */
const CUSTOM_COMMAND = 'custom';

const PRESET_OPTIONS = [
	{ value: CUSTOM_COMMAND, label: 'Custom command' },
	...ACP_PRESETS.map(({ id, label, command }) => ({ value: id, label, hint: command })),
];

export interface AcpPresetPickerProps {
	theme: Theme;
	presetId?: AcpPresetId;
	onPresetChange: (presetId: AcpPresetId | undefined) => void;
	onCommandChange: (command: string) => void;
	onArgsChange: (args: string) => void;
	className?: string;
}

export function AcpPresetPicker({
	theme,
	presetId,
	onPresetChange,
	onCommandChange,
	onArgsChange,
	className = '',
}: AcpPresetPickerProps) {
	const preset = getAcpPreset(presetId);

	const choose = (value: string) => {
		// "Custom command" leaves the fields as they are: they are the user's from here on.
		if (!isAcpPresetId(value)) {
			onPresetChange(undefined);
			return;
		}
		const next = getAcpPreset(value);
		if (!next) return;
		const { customPath, customArgs } = acpPresetLaunchFields(next);
		onPresetChange(value);
		onCommandChange(customPath);
		onArgsChange(customArgs);
	};

	return (
		<div
			className={`${className} rounded border`}
			style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			onClick={(e) => e.stopPropagation()}
			data-testid="acp-preset-option"
		>
			<span className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
				ACP Agent
			</span>
			<FilterableSelect
				theme={theme}
				options={PRESET_OPTIONS}
				value={preset ? preset.id : CUSTOM_COMMAND}
				onChange={choose}
				filterPlaceholder="Filter agents..."
				ariaLabel="ACP agent to run"
				layerPriority={MODAL_PRIORITIES.ACP_PRESET_MENU}
				testId="acp-preset"
			/>
			<div className="mt-2" style={{ color: theme.colors.textDim }}>
				{preset ? (
					<Markdown
						preset="chat"
						theme={theme}
						className="text-xs"
						content={`${acpPresetDescription(preset)}\n\n**Sign in:** ${preset.loginHint} [Setup guide](${preset.docsUrl})`}
					/>
				) : (
					<p className="text-xs opacity-50">
						Choose a known agent to fill in the fields below, or enter the command of any agent that
						supports the Agent Client Protocol.
					</p>
				)}
			</div>
		</div>
	);
}

export interface AcpCommandStatusProps extends AgentCommandLocation {
	theme: Theme;
	/** The executable, a name on PATH or a path. */
	command: string;
	presetId?: AcpPresetId;
}

/** Shows nothing until the command is known to be missing: "not known" is not a problem to report. */
export function AcpCommandStatus({
	theme,
	command,
	presetId,
	isSshEnabled,
	sshRemoteId,
}: AcpCommandStatusProps) {
	const { found, isChecking, recheck } = useAgentCommandCheck(command, {
		isSshEnabled,
		sshRemoteId,
	});
	if (found !== false) return null;

	const preset = getAcpPreset(presetId);
	// The preset's hint installs the preset's own program, so it fits no other command.
	const usesPresetCommand = preset?.command === command.trim();
	return (
		<div
			className="mt-2 p-2 rounded border flex items-start gap-2 text-xs"
			style={{ borderColor: theme.colors.warning, color: theme.colors.textMain }}
			role="status"
			onClick={(e) => e.stopPropagation()}
			data-testid="acp-command-missing"
		>
			<AlertTriangle
				className="w-3.5 h-3.5 shrink-0 mt-0.5"
				style={{ color: theme.colors.warning }}
			/>
			<div className="flex-1 min-w-0">
				<p className="break-words">
					<span className="font-mono">{command.trim()}</span> was not found on the computer where
					this agent runs.
				</p>
				{preset && usesPresetCommand ? (
					<Markdown
						preset="chat"
						theme={theme}
						className="text-xs"
						content={`${preset.installHint} [Setup guide](${preset.docsUrl})`}
					/>
				) : (
					<p style={{ color: theme.colors.textDim }}>
						Check the name, or enter the full path to the program.
					</p>
				)}
				<button
					type="button"
					onClick={recheck}
					disabled={isChecking}
					className="mt-2 px-2 py-1 rounded border inline-flex items-center gap-1 whitespace-nowrap disabled:opacity-50"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					{isChecking ? <Spinner size={12} /> : <RefreshCw className="w-3 h-3" />}
					Check Again
				</button>
			</div>
		</div>
	);
}
