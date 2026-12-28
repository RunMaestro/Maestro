/**
 * LocalModelsPoolSection - the Maestro Pool card in Models > Sources: whether
 * this computer answers for the user's other machines, which of them it may ask,
 * and whether background work waits for power.
 *
 * Every control has a `maestro-cli models pool` verb that writes the same
 * setting through the same helper. Who shares with whom is set on the desktop:
 * the web bridge refuses the write, so a browser shows those switches read-only.
 */

import { Network, RefreshCw } from 'lucide-react';

import {
	POOL_MEMBER_STATE_LABELS,
	POOL_NAME,
	type PoolMemberReport,
} from '../../../../../shared/local-models/pool';
import { isPairedStationRemoteId } from '../../../../../shared/executionTarget';
import { formatCountNoun } from '../../../../../shared/formatters';
import { useModelPool, type ModelPoolHookState } from '../../../../hooks/localModels';
import { useSshRemoteNames } from '../../../../hooks/remote/useSshRemoteNames';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { isWebDesktop } from '../../../../utils/runtimeContext';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from '../../primitives';
import { CardButton } from './CardButton';
import { CardRowTitle, CardWarning } from './CardParts';

/** One member's line: its state, why it is offline, and what it brings. */
export function poolMemberLine(member: PoolMemberReport | undefined, loading: boolean): string {
	if (!member) return loading ? 'Asking...' : 'Not asked yet';
	const state = POOL_MEMBER_STATE_LABELS[member.state];
	if (member.detail) return `${state}: ${member.detail}`;
	if (member.models.length === 0) return state;
	return `${state}: ${formatCountNoun(member.models.length, 'shared model')}`;
}

export interface LocalModelsPoolCardProps {
	theme: Theme;
	pool: ModelPoolHookState;
	/** SSH remote id to name: the machines the user can add. */
	remotes: ReadonlyMap<string, string>;
}

export function LocalModelsPoolCard({ theme, pool, remotes }: LocalModelsPoolCardProps) {
	const holdOnBattery = useSettingsStore((s) => s.localModelsHoldOnBattery);
	const setHoldOnBattery = useSettingsStore((s) => s.setLocalModelsHoldOnBattery);
	const { settings, report, loading, error } = pool;
	const desktopOnly = isWebDesktop();
	const switchTitle = desktopOnly
		? `Change the ${POOL_NAME} on the Maestro desktop app`
		: undefined;
	const machines = [...remotes].filter(([id]) => !isPairedStationRemoteId(id));

	return (
		<SectionCard theme={theme} divided>
			<ToggleSettingRow
				theme={theme}
				title="Share this computer's models"
				description={
					settings.share && report?.onBattery
						? 'On, but this computer is on battery, so it takes no work now.'
						: 'Your other computers can run local models here while this one has power. A task you start here comes first.'
				}
				checked={settings.share}
				onChange={pool.setShare}
				ariaLabel="Share this computer's models"
				disabled={desktopOnly}
				switchTitle={switchTitle}
			/>
			<ToggleSettingRow
				theme={theme}
				title="Hold background work on battery"
				description="Computer History digests and semantic indexing wait for power when they would run on this computer. Tasks you start always run."
				checked={holdOnBattery}
				onChange={setHoldOnBattery}
				ariaLabel="Hold background work on battery"
			/>
			<div className="space-y-2">
				<div className="flex items-center justify-between gap-3">
					<CardRowTitle theme={theme}>Computers this one may ask</CardRowTitle>
					{settings.members.length > 0 && (
						<CardButton
							theme={theme}
							icon={RefreshCw}
							label="Check again"
							onClick={() => void pool.refresh()}
							disabled={loading}
							testId="model-pool-refresh"
						/>
					)}
				</div>
				{machines.length === 0 ? (
					<p className="text-xs opacity-70">
						No SSH hosts yet. Add your other computer in Settings, SSH Hosts.
					</p>
				) : (
					machines.map(([id, name]) => {
						const included = settings.members.includes(id);
						return (
							<ToggleSettingRow
								key={id}
								theme={theme}
								title={name}
								description={
									included
										? poolMemberLine(
												report?.members.find((member) => member.remoteId === id),
												loading
											)
										: undefined
								}
								checked={included}
								onChange={(next) => pool.setMember(id, next)}
								ariaLabel={`Ask ${name}`}
								disabled={desktopOnly}
								switchTitle={switchTitle}
							/>
						);
					})
				)}
				{error && <CardWarning theme={theme}>Could not read the pool: {error}</CardWarning>}
			</div>
		</SectionCard>
	);
}

export function LocalModelsPoolSection({ theme }: { theme: Theme }) {
	const pool = useModelPool();
	const remotes = useSshRemoteNames();
	return (
		<div data-setting-id="local-models-pool">
			<SettingsSectionHeading
				icon={Network}
				description="Your own computers running local models for each other, never in the cloud. While this one is on battery, or does not have a model, a computer you add below runs it. That covers every task on a local model, so the text or recording it reads goes there over SSH. Agents and live voice stay on this computer."
			>
				{POOL_NAME}
			</SettingsSectionHeading>
			<LocalModelsPoolCard theme={theme} pool={pool} remotes={remotes} />
		</div>
	);
}
