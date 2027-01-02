import { createRoot } from 'react-dom/client';
import { CrewModal } from '../../src/renderer/components/Crew/CrewModal';
import { LayerStackProvider } from '../../src/renderer/contexts/LayerStackContext';
import { buildSampleCrewRoster, useCrewStore } from '../../src/renderer/stores/crewStore';
import { THEMES } from '../../src/shared/themes';
import { BASE_FONT_SIZE_DEFAULT } from '../../src/shared/typography';
import { DEFAULT_INTERFACE_FONT } from '../../src/shared/typographyPresets';

const state = new URLSearchParams(location.search).get('state');
const theme = THEMES.dracula;

const isPhone = window.innerWidth < 640;
if (isPhone) {
	// Use the same runtime signal as the served web-desktop entry point.
	Object.assign(window, { __MAESTRO_CONFIG__: {} });
	document.documentElement.dataset.runtime = 'web-desktop';
}
// Exercise the crowded header at an enlarged desktop interface size.
document.documentElement.style.fontSize = `${isPhone ? BASE_FONT_SIZE_DEFAULT : 17}px`;
document.documentElement.style.setProperty('--maestro-font-interface', DEFAULT_INTERFACE_FONT);
document.body.style.backgroundColor = theme.colors.bgMain;

useCrewStore.setState({
	loading: state === 'loading',
	// Keep the loading fixture pending without a host process to provide telemetry.
	loadSnapshot: async () => {},
	posture: {
		workspaceId: 'fixture',
		rigor: 'full',
		autonomy: 'strategic',
		personaRigorOverrides: {},
		persistenceTarget: 'maestro-cache',
		source: 'default',
		updatedAtMs: null,
		updatedBy: null,
	},
	setupBannerDismissed: true,
	setupError: state === 'error' ? 'Crew setup could not be checked.' : null,
	...(state === 'active' ? { activeTab: 'roster', roster: buildSampleCrewRoster() } : {}),
});

const root = createRoot(document.getElementById('root')!);
root.render(
	<LayerStackProvider>
		<CrewModal theme={theme} isOpen onClose={() => root.unmount()} />
	</LayerStackProvider>
);
