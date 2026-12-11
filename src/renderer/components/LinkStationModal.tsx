import { useState } from 'react';
import { Network } from 'lucide-react';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { useSshRemotes } from '../hooks/remote/useSshRemotes';
import { useStationPeers } from '../hooks/federation/useStationSidebar';
import { getModalActions, selectModalOpen, useModalStore } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';
import { useSettingsStore } from '../stores/settingsStore';
import {
	linkFederationStation,
	unlinkFederationStation,
	useFederationStationStore,
} from '../services/federationStations';
import { Modal, ModalFooter } from './ui/Modal';
import { ThemedSelect } from './shared/ThemedSelect';

interface LinkStationModalHostProps {
	theme: Theme;
}

interface LinkStationModalProps extends LinkStationModalHostProps {
	close: () => void;
}

export function LinkStationModalHost({ theme }: LinkStationModalHostProps) {
	const open = useModalStore(selectModalOpen('linkStation'));
	const closeModal = useModalStore((s) => s.closeModal);
	if (!open) return null;
	return <LinkStationModal theme={theme} close={() => closeModal('linkStation')} />;
}

function LinkStationModal({ theme, close }: LinkStationModalProps) {
	const links = useFederationStationStore((s) => s.links);
	const hosting = useSettingsStore((s) => s.federationHostedAgents === true);
	const peers = useStationPeers();
	const { configs } = useSshRemotes();
	const [remoteId, setRemoteId] = useState('');
	const linkedIds = new Set(links.filter((link) => link.linked).map((link) => link.remoteId));
	const reachable = hosting
		? peers.filter((peer) => peer.connection === 'connected' && !linkedIds.has(peer.remoteId))
		: [];
	const canLink = reachable.some((peer) => peer.remoteId === remoteId);

	return (
		<Modal
			theme={theme}
			title="Link Station"
			subtitle="Show the agents reported by a Maestro host in your Left Bar"
			priority={MODAL_PRIORITIES.LINK_STATION}
			onClose={close}
			headerIcon={<Network className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={500}
			resizeKey="linkStation"
			contentClassName="p-5 select-none"
			footer={
				<ModalFooter
					theme={theme}
					onCancel={close}
					confirmLabel="Link Station"
					confirmDisabled={!canLink}
					onConfirm={() => {
						if (linkFederationStation(remoteId)) close();
						else {
							notifyToast({
								color: 'red',
								title: 'Could not link the station',
								message: 'Check the host connection and try again.',
							});
						}
					}}
				/>
			}
		>
			{reachable.length ? (
				<ThemedSelect
					id="link-station-remote"
					theme={theme}
					aria-label="Federation host"
					value={canLink ? remoteId : ''}
					onChange={setRemoteId}
					options={[
						{ value: '', label: 'Choose a host' },
						...reachable.map((peer) => {
							const host = configs.find((config) => config.id === peer.remoteId)?.host;
							const qualifier = [
								host && host !== peer.name ? host : '',
								peer.peerId !== peer.name ? peer.peerId : '',
							]
								.filter(Boolean)
								.join(' · ');
							return {
								value: peer.remoteId,
								label: qualifier ? `${peer.name} · ${qualifier}` : peer.name,
							};
						}),
					]}
				/>
			) : (
				<p className="text-sm" style={{ color: theme.colors.textDim }}>
					{hosting ? 'No unlinked Federation hosts are reachable.' : 'Federation is off.'}
				</p>
			)}
		</Modal>
	);
}

export function requestUnlinkStation(remoteId: string, name: string): void {
	getModalActions().showConfirmation(
		`Unlink "${name}" and remove the agent rows added by this station from your Left Bar?`,
		() => {
			if (!unlinkFederationStation(remoteId)) {
				notifyToast({
					color: 'red',
					title: 'Could not unlink the station',
					message: 'The desktop could not save the change.',
				});
			}
		}
	);
}
