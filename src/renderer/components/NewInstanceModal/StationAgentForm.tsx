/**
 * StationAgentForm - the New Agent form when the agent is created on a Federation station.
 *
 * The host owns the record, so the form holds only what `AgentCreateInput` carries: name, provider,
 * model, working directory, and the two standing messages. Provider and model come from the
 * station, and the directory is typed: this computer's folder picker cannot browse that disk.
 *
 * It only draws. `NewInstanceModal` owns every value, as it does for the tabbed local form.
 */

import type { ReactNode, Ref } from 'react';
import { Network, RefreshCw } from 'lucide-react';
import type { Theme } from '../../types';
import type { MirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';
import type { ProviderInfo } from '../../../shared/maestro-lib/client/types';
import { FormInput } from '../ui/FormInput';
import { Spinner } from '../ui/Spinner';
import { ThemedSelect } from '../shared/ThemedSelect';
import { NudgeMessageField } from './NudgeMessageField';
import { NEW_SESSION_MESSAGE_MAX_LENGTH } from './types';

/** How the station is reached, in one word. */
function stationTransportBadge(
	peer: Pick<MirroredPeer, 'transport' | 'transportKind' | 'temporary'>
): string {
	if (peer.temporary || peer.transportKind === 'cloudflare') return 'Temporary';
	if (peer.transportKind === 'tailscale') return 'Tailscale';
	if (peer.transportKind === 'lan') return 'LAN';
	if (peer.transportKind === 'local') return 'This Computer';
	return 'SSH';
}

export interface TargetMachineSelectProps {
	theme: Theme;
	/** The stations connected right now, in stored order. */
	stations: MirroredPeer[];
	/** The targeted station's remote id; '' is this computer. */
	value: string;
	onChange: (remoteId: string) => void;
	disabled?: boolean;
	/** The app shows a host's agents, so none may be made in its own store. */
	attachedToHost?: boolean;
}

/** Which machine the new agent is created on: this computer, or a connected station. */
export function TargetMachineSelect({
	theme,
	stations,
	value,
	onChange,
	disabled,
	attachedToHost,
}: TargetMachineSelectProps) {
	const offline = value !== '' && !stations.some((peer) => peer.remoteId === value);
	return (
		<div className="w-full">
			<label
				htmlFor="target-machine-select"
				className="flex items-center gap-1.5 text-xs font-bold opacity-70 uppercase mb-2"
				style={{ color: theme.colors.textMain }}
			>
				<Network className="w-3.5 h-3.5" />
				<span>Target Machine</span>
			</label>
			<ThemedSelect
				id="target-machine-select"
				theme={theme}
				aria-label="Target Machine"
				disabled={disabled}
				value={value}
				onChange={onChange}
				options={[
					...(attachedToHost ? [] : [{ value: '', label: 'This Computer' }]),
					...stations.map((peer) => ({
						value: peer.remoteId,
						label: `${peer.name} (${stationTransportBadge(peer)})`,
					})),
					...(offline ? [{ value, label: `${value} (Offline)` }] : []),
				]}
			/>
			{offline && (
				<p className="text-xs mt-1.5" style={{ color: theme.colors.warning }}>
					This station is currently offline. Reconnect or choose another machine.
				</p>
			)}
		</div>
	);
}

/** A boxed line: what is loading, or what failed. */
function Notice({
	theme,
	error = false,
	children,
}: {
	theme: Theme;
	error?: boolean;
	children: ReactNode;
}) {
	return (
		<div
			className={`flex items-center gap-2 p-3 rounded border text-xs ${error ? 'select-text' : ''}`}
			style={{
				backgroundColor: error ? `${theme.colors.error}15` : theme.colors.bgMain,
				borderColor: error ? `${theme.colors.error}50` : theme.colors.border,
				color: error ? theme.colors.error : theme.colors.textMain,
			}}
		>
			{children}
		</div>
	);
}

function RefreshButton({
	theme,
	label,
	busy,
	disabled,
	onClick,
}: {
	theme: Theme;
	label: string;
	busy: boolean;
	disabled: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			disabled={busy || disabled}
			onClick={onClick}
			className="px-2 py-1 rounded border text-xs flex items-center gap-1 hover:bg-white/5 transition-colors disabled:opacity-50"
			style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
		>
			{busy ? <Spinner icon={RefreshCw} size={12} decorative /> : <RefreshCw className="w-3 h-3" />}
			<span>{label}</span>
		</button>
	);
}

export interface StationAgentFormProps {
	theme: Theme;
	/** The targeted station; null while it is offline. */
	station: MirroredPeer | null;
	name: string;
	onNameChange: (value: string) => void;
	nameInputRef?: Ref<HTMLInputElement>;
	providers: ProviderInfo[];
	providersLoading: boolean;
	providersError: string | null;
	onRefreshProviders: () => void;
	selectedProvider: string;
	onProviderSelect: (providerId: string) => void;
	models: string[];
	modelsLoading: boolean;
	onRefreshModels: () => void;
	model: string;
	onModelChange: (value: string) => void;
	workingDir: string;
	onWorkingDirChange: (value: string) => void;
	newSessionMessage: string;
	onNewSessionMessageChange: (value: string) => void;
	nudgeMessage: string;
	onNudgeMessageChange: (value: string) => void;
	creating: boolean;
	createError: string | null;
}

export function StationAgentForm({
	theme,
	station,
	name,
	onNameChange,
	nameInputRef,
	providers,
	providersLoading,
	providersError,
	onRefreshProviders,
	selectedProvider,
	onProviderSelect,
	models,
	modelsLoading,
	onRefreshModels,
	model,
	onModelChange,
	workingDir,
	onWorkingDirChange,
	newSessionMessage,
	onNewSessionMessageChange,
	nudgeMessage,
	onNudgeMessageChange,
	creating,
	createError,
}: StationAgentFormProps) {
	const stationName = station?.name ?? 'Station';
	return (
		<div className="space-y-5" data-testid="new-agent-station-form">
			<FormInput
				ref={nameInputRef}
				id="agent-name-input"
				theme={theme}
				label="Agent Name"
				value={name}
				onChange={onNameChange}
				placeholder=""
				heightClass="p-2"
			/>

			<div className="space-y-2">
				<div className="flex items-center justify-between gap-2">
					<span
						className="block text-xs font-bold opacity-70 uppercase"
						style={{ color: theme.colors.textMain }}
					>
						Provider on {stationName}
					</span>
					<RefreshButton
						theme={theme}
						label="Refresh"
						busy={providersLoading}
						disabled={!station}
						onClick={onRefreshProviders}
					/>
				</div>
				{providersLoading ? (
					<Notice theme={theme}>
						<Spinner size={16} decorative />
						<span>Loading providers from {stationName}...</span>
					</Notice>
				) : providersError ? (
					<Notice theme={theme} error>
						{providersError}
					</Notice>
				) : providers.length === 0 ? (
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						No providers reported by this station.
					</p>
				) : (
					<div className="grid grid-cols-2 gap-2">
						{providers.map((provider) => {
							const selected = selectedProvider === provider.id;
							const detail = provider.available ? provider.version : provider.unavailableReason;
							return (
								<button
									key={provider.id}
									type="button"
									aria-pressed={selected}
									disabled={!provider.available}
									onClick={() => onProviderSelect(provider.id)}
									className="px-3 py-2 rounded border text-left transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
									style={{
										backgroundColor: selected ? `${theme.colors.accent}20` : theme.colors.bgMain,
										borderColor: selected ? theme.colors.accent : theme.colors.border,
										color: theme.colors.textMain,
									}}
								>
									<div className="flex items-center justify-between gap-2">
										<span className="text-sm font-medium truncate">{provider.name}</span>
										<span
											className="text-2xs shrink-0"
											style={{
												color: provider.available ? theme.colors.success : theme.colors.textDim,
											}}
										>
											{provider.available ? 'Available' : 'Unavailable'}
										</span>
									</div>
									{detail && (
										<div
											className="text-2xs truncate mt-0.5"
											style={{ color: theme.colors.textDim }}
										>
											{detail}
										</div>
									)}
								</button>
							);
						})}
					</div>
				)}
			</div>

			{selectedProvider && (
				<div className="space-y-1.5">
					<div className="flex items-center justify-between gap-2">
						<label
							htmlFor="station-model-input"
							className="block text-xs font-bold opacity-70 uppercase"
							style={{ color: theme.colors.textMain }}
						>
							Model (Optional)
						</label>
						<RefreshButton
							theme={theme}
							label="Refresh models"
							busy={modelsLoading}
							disabled={!station}
							onClick={onRefreshModels}
						/>
					</div>
					{models.length > 0 ? (
						<ThemedSelect
							id="station-model-input"
							theme={theme}
							aria-label="Station Model"
							value={model}
							onChange={onModelChange}
							options={[
								{ value: '', label: 'Station default' },
								...models.map((id) => ({ value: id, label: id })),
							]}
						/>
					) : (
						<FormInput
							id="station-model-input"
							theme={theme}
							value={model}
							onChange={onModelChange}
							placeholder={
								modelsLoading ? 'Loading models from station...' : 'Leave blank for station default'
							}
							monospace
							heightClass="p-2"
						/>
					)}
				</div>
			)}

			<FormInput
				id="station-working-dir-input"
				theme={theme}
				label={`Working Directory on ${stationName}`}
				value={workingDir}
				onChange={onWorkingDirChange}
				placeholder="/path/to/project"
				monospace
				heightClass="p-2"
			/>

			<NudgeMessageField
				theme={theme}
				value={newSessionMessage}
				onChange={onNewSessionMessageChange}
				maxLength={NEW_SESSION_MESSAGE_MAX_LENGTH}
				label="New Session Message"
				description="This text is prefixed to your first message whenever a new session is created (not visible in chat)."
				placeholder="Instructions sent with the first message of every new session..."
				sizeKey="new-session-message"
			/>
			<NudgeMessageField theme={theme} value={nudgeMessage} onChange={onNudgeMessageChange} />

			{creating && (
				<Notice theme={theme}>
					<Spinner size={14} color={theme.colors.accent} decorative />
					<span>Creating agent on {stationName}...</span>
				</Notice>
			)}
			{createError && (
				<Notice theme={theme} error>
					{createError}
				</Notice>
			)}
		</div>
	);
}
