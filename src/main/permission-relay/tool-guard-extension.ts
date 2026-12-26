/**
 * An Oh My Pi extension that asks Maestro before each tool call of one turn.
 *
 * Oh My Pi has no permission prompts to answer, but an extension can refuse a call before
 * it runs. This one speaks the relay's own protocol, with the token of its spawn. Whatever
 * goes wrong on the way refuses the call: Oh My Pi does the same when a handler is late.
 */

import * as fs from 'fs';
import * as path from 'path';

const source = (socket: string, token: string): string => `import net from 'node:net';
const socketPath = ${JSON.stringify(socket)};
const token = ${JSON.stringify(token)};
const ask = (toolName, input) =>
	new Promise((resolve) => {
		const deny = (message) => resolve({ behavior: 'deny', message });
		const socket = net.connect(socketPath);
		let buffer = '';
		socket.setTimeout(20000, () => { socket.destroy(); deny('Maestro did not answer.'); });
		socket.on('error', () => deny('Maestro could not be asked.'));
		socket.on('close', () => deny('Maestro closed the connection.'));
		socket.on('connect', () => {
			socket.write(JSON.stringify({ type: 'hello', token }) + '\\n');
			socket.write(JSON.stringify({ type: 'permission-request', token, requestId: '1', toolName, input }) + '\\n');
		});
		socket.on('data', (chunk) => {
			buffer += chunk;
			for (const line of buffer.split('\\n').slice(0, -1)) {
				let message;
				try { message = JSON.parse(line); } catch { continue; }
				if (message.type === 'permission-response') { resolve(message.decision); socket.end(); }
			}
		});
	});
export default function (pi) {
	pi.on('tool_call', async (event) => {
		const decision = await ask(event.toolName, event.input ?? {});
		if (decision?.behavior !== 'allow') return { block: true, reason: decision?.message ?? 'Refused.' };
	});
}
`;

/** Write the extension for one spawn. The caller deletes it when the process ends. */
export function writeToolGuardExtension(folder: string, socket: string, token: string): string {
	const file = path.join(folder, `pianola-guard-${token.slice(0, 16)}.mjs`);
	fs.writeFileSync(file, source(socket, token), { mode: 0o600 });
	return file;
}
