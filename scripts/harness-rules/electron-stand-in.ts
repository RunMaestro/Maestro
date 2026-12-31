/**
 * What `electron` resolves to in the publisher's bundle (see run.mjs). The
 * publisher runs the app's own main-process code in plain Node, where the real
 * module has no `app` export and a static import of it stops the whole run.
 */
import { resolveUserDataDir } from '../../src/shared/userDataDir';

export const app = {
	getPath(name: string): string {
		if (name === 'userData') return resolveUserDataDir();
		throw new Error(`app.getPath('${name}') has no answer outside the Maestro app`);
	},
};
