import { AlertTriangle, Keyboard } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import {
	formatEnterToSend,
	formatMetaKey,
	formatShortcutKeys,
} from '../../../../../utils/shortcutFormatter';
import { ForcedParallelWarningModal } from '../../../../ForcedParallelWarningModal';
import { ToggleButtonGroup } from '../../../../ToggleButtonGroup';
import { ToggleSwitch } from '../../../../ui/ToggleSwitch';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';
import { useForcedParallelWarningState } from '../hooks';

export function InputBehaviorSection({ theme }: SettingsSectionProps) {
	const {
		enterToSendAI,
		setEnterToSendAI,
		enterToSendAIExpanded,
		setEnterToSendAIExpanded,
		forcedParallelExecution,
		forcedParallelAcknowledged,
		setForcedParallelExecution,
		setForcedParallelAcknowledged,
		forcedParallelAlways,
		setForcedParallelAlways,
		sendButtonMenu,
		setSendButtonMenu,
		shortcuts,
	} = useSettingsValues();
	const forcedParallelWarning = useForcedParallelWarningState({
		forcedParallelExecution,
		forcedParallelAcknowledged,
		setForcedParallelExecution,
		setForcedParallelAcknowledged,
	});
	const forcedParallelShortcut = shortcuts?.forcedParallelSend
		? formatShortcutKeys(shortcuts.forcedParallelSend.keys)
		: formatShortcutKeys(['Meta', 'Shift', 'Enter']);

	// "Always" mode makes every send a force-send, so the modifier shortcut is
	// redundant - we ghost it out to signal that.
	const alwaysMode = forcedParallelExecution && forcedParallelAlways;

	return (
		<div data-setting-id="general-input-behavior">
			<SettingsSectionHeading icon={Keyboard}>Input Send Behavior</SettingsSectionHeading>
			<p className="text-xs opacity-70 mb-3">
				Configure how to send messages. Choose between Enter or {formatMetaKey()}
				+Enter.
			</p>

			<div
				data-setting-id="general-send-key"
				className="mb-4 p-3 rounded border"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<div className="flex items-center justify-between mb-2">
					<div className="text-sm font-medium">AI Interaction Mode</div>
					<button
						onClick={() => setEnterToSendAI(!enterToSendAI)}
						className="px-3 py-1.5 rounded text-xs font-mono whitespace-nowrap shrink-0 transition-all"
						style={{
							backgroundColor: enterToSendAI ? theme.colors.accentDim : theme.colors.bgActivity,
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						{formatEnterToSend(enterToSendAI)}
					</button>
				</div>
				<p className="text-xs opacity-70">
					{enterToSendAI
						? 'Press Enter to send. Use Shift+Enter for new line.'
						: `Press ${formatMetaKey()}+Enter to send. Enter creates new line.`}
				</p>
				<p className="text-xs-plus opacity-55 mt-1">
					Default for new tabs. Toggling the chip in an AI tab (or running &quot;Toggle Enter to
					Send&quot; from the command palette) overrides this for that tab only.
				</p>
			</div>

			<div
				data-setting-id="general-send-key-expanded"
				className="mb-4 p-3 rounded border"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<div className="flex items-center justify-between mb-2">
					<div className="text-sm font-medium">Expanded AI Interaction Mode</div>
					<button
						onClick={() => setEnterToSendAIExpanded(!enterToSendAIExpanded)}
						className="px-3 py-1.5 rounded text-xs font-mono whitespace-nowrap shrink-0 transition-all"
						style={{
							backgroundColor: enterToSendAIExpanded
								? theme.colors.accentDim
								: theme.colors.bgActivity,
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						{formatEnterToSend(enterToSendAIExpanded)}
					</button>
				</div>
				<p className="text-xs opacity-70">
					{enterToSendAIExpanded
						? 'In the expanded Prompt Composer, press Enter to send. Use Shift+Enter for new line.'
						: `In the expanded Prompt Composer, press ${formatMetaKey()}+Enter to send. Enter creates new line.`}
				</p>
			</div>

			<div
				data-setting-id="general-send-button-menu"
				className="mb-4 p-3 rounded border"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<div className="flex items-center justify-between mb-2">
					<div className="text-sm font-medium">Send Button Menu</div>
					<ToggleSwitch
						checked={sendButtonMenu}
						onChange={setSendButtonMenu}
						theme={theme}
						ariaLabel="Send Button Menu"
					/>
				</div>
				<p className="text-xs opacity-70">
					{sendButtonMenu
						? 'Clicking Send while the agent is working opens a menu: Queue, Force Send, Steer, or Queue Held. An idle click sends at once.'
						: 'Clicking Send always sends at once, the same as the keyboard.'}
				</p>
				<p className="text-xs-plus opacity-55 mt-1">
					Only the mouse click changes. Keyboard sends and their shortcuts work the same either way.
					On a touch screen a tap on Send always sends at once. A right-click, or a long-press on a
					touch screen, opens the menu any time.
				</p>
			</div>

			<div
				data-setting-id="general-forced-parallel"
				className="mt-4 p-3 rounded border"
				style={{
					borderColor: theme.colors.border,
					backgroundColor: theme.colors.bgMain,
					opacity: forcedParallelExecution ? 1 : 0.7,
				}}
			>
				<div className="flex items-center justify-between mb-2">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Forced Parallel Execution
					</div>
					<div className="flex items-center gap-2">
						<span
							className="px-2 py-0.5 rounded text-xs font-mono"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textMain,
								opacity: !forcedParallelExecution || alwaysMode ? 0.35 : 1,
								textDecoration: alwaysMode ? 'line-through' : 'none',
							}}
							title={alwaysMode ? 'Not needed in Always mode - every send is forced' : undefined}
						>
							{forcedParallelShortcut}
						</span>
						<ToggleSwitch
							checked={forcedParallelExecution}
							onChange={forcedParallelWarning.handleToggle}
							theme={theme}
							ariaLabel="Forced Parallel Execution"
						/>
					</div>
				</div>
				<div
					className="flex items-start gap-1.5 text-xs"
					style={{
						color: theme.colors.warning,
						opacity: forcedParallelExecution ? 1 : 0.5,
					}}
				>
					<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
					<span>
						{alwaysMode ? (
							<>
								<strong>Every message force-sends</strong>, even while the agent is busy - no
								modifier needed. Parallel writes to the same files may cause one to overwrite the
								other.
							</>
						) : (
							<>
								When enabled, use <strong>{forcedParallelShortcut}</strong> to send messages even
								while the agent is busy. Parallel writes to the same files may cause one to
								overwrite the other.
							</>
						)}
					</span>
				</div>

				{forcedParallelExecution && (
					<div className="mt-3" data-setting-id="general-forced-parallel-trigger">
						<div className="font-medium mb-2" style={{ color: theme.colors.textMain }}>
							Send trigger
						</div>
						<ToggleButtonGroup
							options={[
								{ value: 'modifier' as const, label: 'Modifier' },
								{ value: 'always' as const, label: 'Always' },
							]}
							value={forcedParallelAlways ? 'always' : 'modifier'}
							onChange={(value) => setForcedParallelAlways(value === 'always')}
							theme={theme}
						/>
						<p className="text-xs opacity-70 mt-2">
							{forcedParallelAlways
								? 'Every send force-sends past a busy agent. No modifier required.'
								: `Use ${forcedParallelShortcut} to force-send past a busy agent. A normal send queues as usual.`}
						</p>
					</div>
				)}
			</div>

			<ForcedParallelWarningModal
				isOpen={forcedParallelWarning.showWarning}
				onConfirm={forcedParallelWarning.handleConfirm}
				onCancel={forcedParallelWarning.handleCancel}
				theme={theme}
			/>
		</div>
	);
}
