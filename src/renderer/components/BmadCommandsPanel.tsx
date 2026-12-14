import {
	SpecCommandsPanel,
	BMAD_PANEL_CONFIG,
	type SpecCommandsPanelProps,
} from './SpecCommandsPanel';

/**
 * Thin wrapper configuring SpecCommandsPanel for BMAD commands.
 */
export function BmadCommandsPanel(props: Omit<SpecCommandsPanelProps, 'config'>) {
	return <SpecCommandsPanel {...props} config={BMAD_PANEL_CONFIG} />;
}
