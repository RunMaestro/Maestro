import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { writeToolGuardExtension } from '../../../main/permission-relay/tool-guard-extension';

type Handler = (event: {
	toolName: string;
	input: unknown;
}) => Promise<{ block?: boolean } | undefined>;

const closing: (() => void)[] = [];
afterEach(() => {
	for (const close of closing.splice(0)) close();
});

/** The extension's own handler, loaded the way Oh My Pi loads it. */
async function handlerFor(answer: ((line: string) => string | null) | null): Promise<Handler> {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
	closing.push(() => fs.rmSync(folder, { recursive: true, force: true }));
	const name = path.basename(folder);
	const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(folder, 's');
	if (answer) {
		const server = net.createServer((socket) => {
			socket.on('error', () => undefined);
			socket.on('data', (chunk) => {
				for (const line of String(chunk).split('\n').filter(Boolean)) {
					const reply = answer(line);
					if (reply === null) socket.destroy();
					else socket.write(reply);
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(address, resolve));
		closing.push(() => server.close());
	}
	const file = writeToolGuardExtension(folder, address, 'token-of-this-spawn');
	const { default: extension } = await import(/* @vite-ignore */ pathToFileURL(file).href);
	let handler: Handler | undefined;
	extension({ on: (_event: string, given: Handler) => (handler = given) });
	return handler!;
}

const decide = (behavior: string) => (line: string) => {
	const message = JSON.parse(line);
	expect(message.token).toBe('token-of-this-spawn');
	return message.type === 'hello'
		? `${JSON.stringify({ type: 'hello-ack', ok: true })}\n`
		: `${JSON.stringify({ type: 'permission-response', requestId: message.requestId, decision: { behavior, message: 'no' } })}\n`;
};
const call = { toolName: 'bash', input: { command: 'git push --force' } };

describe('asking Maestro before a tool call', () => {
	it('lets the call run only when it is allowed', async () => {
		expect(await (await handlerFor(decide('allow')))(call)).toBeUndefined();
		expect(await (await handlerFor(decide('deny')))(call)).toMatchObject({ block: true });
	});

	it('refuses the call when nobody answers', async () => {
		expect(await (await handlerFor(null))(call)).toMatchObject({ block: true });
		expect(await (await handlerFor(() => null))(call)).toMatchObject({ block: true });
	});
});
