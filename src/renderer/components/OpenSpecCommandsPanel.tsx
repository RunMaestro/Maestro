import {
	SpecCommandsPanel,
	OPENSPEC_PANEL_CONFIG,
	type SpecCommandsPanelProps,
} from './SpecCommandsPanel';

/**
 * Thin wrapper configuring SpecCommandsPanel for OpenSpec commands.
 */
export function OpenSpecCommandsPanel(props: Omit<SpecCommandsPanelProps, 'config'>) {
	return <SpecCommandsPanel {...props} config={OPENSPEC_PANEL_CONFIG} />;
}
