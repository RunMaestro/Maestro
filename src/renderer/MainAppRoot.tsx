import { Suspense } from 'react';
import MaestroConsole from './App';
import { LayerStackProvider } from './contexts/LayerStackContext';
import { WizardProvider } from './components/Wizard/WizardContext';
// Encore Feature `studio`: every rule is scoped to html[data-studio], inert while off.
import './studio.css';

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
