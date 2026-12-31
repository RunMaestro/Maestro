import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { app, BrowserWindow } from 'electron';

const profile = process.env.MAESTRO_DEMO_DIR;
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

app.whenReady().then(() => {
	const window = new BrowserWindow({ show: false });
	void window.loadURL(process.env.CREW_HQ_FIXTURE_URL);
});
