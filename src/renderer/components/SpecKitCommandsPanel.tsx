import {
	SpecCommandsPanel,
	SPECKIT_PANEL_CONFIG,
	type SpecCommandsPanelProps,
} from './SpecCommandsPanel';

/**
 * Thin wrapper configuring SpecCommandsPanel for Spec Kit commands.
 */
export function SpecKitCommandsPanel(props: Omit<SpecCommandsPanelProps, 'config'>) {
	return <SpecCommandsPanel {...props} config={SPECKIT_PANEL_CONFIG} />;
}
