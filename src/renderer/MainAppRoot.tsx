// FIRST: the Curtains keyboard guard must be the first keydown listener on window.
import './installCurtainsKeyGuard';
import { Suspense } from 'react';
import MaestroConsole from './App';
import { LayerStackProvider } from './contexts/LayerStackContext';
import { WizardProvider } from './components/Wizard/WizardContext';

export function MainAppRoot() {
	return (
		<LayerStackProvider>
			<WizardProvider>
				<Suspense fallback={null}>
					<MaestroConsole />
				</Suspense>
			</WizardProvider>
		</LayerStackProvider>
	);
}
