/**
 * GeneralTab - who the agent is and where it works: name, group (create only),
 * working directory, additional directories, the two standing messages, and Auto Drive.
 *
 * The working directory is a slot because the two modals differ there: New
 * Agent adds the git-repo hint and the directory warning, Edit Agent adds the
 * running-agent blocker. The "Runs on" chip lives in the modal title bar
 * (`RunsOnChip`), not here.
 *
 * A form with no agent to name (Group Settings) passes no name props, and the
 * name field is not drawn. `lead` is what such a form shows in its place.
 */

import type { ReactNode, Ref } from 'react';
import type { AutoDriveSettings } from '../../../shared/autoDrive';
import { FormInput } from '../ui/FormInput';
import {
	AdditionalDirectoriesSection,
	type AdditionalDirectoriesSectionProps,
} from '../shared/AdditionalDirectoriesSection';
import { NudgeMessageField } from '../NewInstanceModal/NudgeMessageField';
import type { Session } from '../../types';
import { NEW_SESSION_MESSAGE_MAX_LENGTH } from '../NewInstanceModal/types';
import { AutoDriveField } from './AutoDriveField';
import { AgentSettingsPanel, type AgentSettingsPanelBaseProps } from './AgentSettingsPanel';
import { FederatedSetting } from '../HostedAgentSettings/FederationFieldBadge';

/** The name field of a form that names an agent. */
interface GeneralTabNameProps {
	name: string;
	/** What the field is called. A Studio thread is not an agent. */
	nameLabel?: string;
	onNameChange: (value: string) => void;
	nameError?: string;
	nameInputRef?: Ref<HTMLInputElement>;
	nameInputId: string;
}

/** All of the name props or none of them: half a name field is a mistake. */
type GeneralTabOptionalNameProps =
	| GeneralTabNameProps
	| { [Key in keyof GeneralTabNameProps]?: undefined };

interface GeneralTabBodyProps extends AgentSettingsPanelBaseProps {
	/** Drawn first, where the name field goes. */
	lead?: ReactNode;
	/** Create mode: the Agent Group `<select>`. */
	groupPicker?: ReactNode;
	/** The working directory input and whatever the modal shows with it. */
	workingDirectory: ReactNode;
	/** Remote path validation, rendered under the working directory. */
	remotePathStatus?: ReactNode;
	additionalDirectories: Omit<AdditionalDirectoriesSectionProps, 'theme'>;
	newSessionMessage: string;
	onNewSessionMessageChange: (value: string) => void;
	nudgeMessage: string;
	onNudgeMessageChange: (value: string) => void;
	/** The Auto Drive draft; blank instructions mean off. */
	autoDrive: AutoDriveSettings;
	onAutoDriveChange: (value: AutoDriveSettings) => void;
	/** The agent being edited, for the reply filter it wrote. */
	autoDriveAgent?: Session;
	/** Sections after Auto Drive, such as the voice wake phrase. */
	extra?: ReactNode;
}

export type GeneralTabProps = GeneralTabBodyProps & GeneralTabOptionalNameProps;

export function GeneralTab({
	theme,
	idPrefix,
	lead,
	name,
	nameLabel = 'Agent Name',
	onNameChange,
	nameError,
	nameInputRef,
	nameInputId,
	groupPicker,
	workingDirectory,
	remotePathStatus,
	additionalDirectories,
	newSessionMessage,
	onNewSessionMessageChange,
	nudgeMessage,
	onNudgeMessageChange,
	autoDrive,
	onAutoDriveChange,
	autoDriveAgent,
	extra,
}: GeneralTabProps) {
	return (
		<AgentSettingsPanel theme={theme} idPrefix={idPrefix} tab="general">
			{lead}

			{onNameChange && (
				<FederatedSetting field="name">
					<FormInput
						ref={nameInputRef}
						id={nameInputId}
						theme={theme}
						label={nameLabel}
						value={name ?? ''}
						onChange={onNameChange}
						placeholder=""
						error={nameError}
						heightClass="p-2"
					/>
				</FederatedSetting>
			)}

			{groupPicker}

			<FederatedSetting field="cwd">
				<div>
					{workingDirectory}
					{remotePathStatus}
				</div>
			</FederatedSetting>

			<FederatedSetting field="additionalDirectories">
				<AdditionalDirectoriesSection theme={theme} {...additionalDirectories} />
			</FederatedSetting>

			<FederatedSetting field="newSessionMessage">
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
			</FederatedSetting>

			<FederatedSetting field="nudgeMessage">
				<NudgeMessageField theme={theme} value={nudgeMessage} onChange={onNudgeMessageChange} />
			</FederatedSetting>

			<FederatedSetting field="autoDrive">
				<AutoDriveField
					theme={theme}
					value={autoDrive}
					onChange={onAutoDriveChange}
					agent={autoDriveAgent}
				/>
			</FederatedSetting>

			{extra}
		</AgentSettingsPanel>
	);
}
