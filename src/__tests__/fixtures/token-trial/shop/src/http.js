const { log } = require('./log');

/** Ask the platform for something. `timeoutMs` is in milliseconds. */
async function request(method, url, { retries, timeoutMs }) {
	for (let attempt = 0; ; attempt++) {
		log('request', `${method} ${url}`);
		try {
			return await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) });
		} catch (error) {
			if (attempt >= retries) throw error;
		}
	}
}

module.exports = { request };
