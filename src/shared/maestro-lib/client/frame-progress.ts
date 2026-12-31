/** The first opcode of the control frames (close, ping, pong). Lower ones carry message data. */
const FIRST_CONTROL_OPCODE = 0x8;

/**
 * Follows the WebSocket frames in a server's byte stream, to say whether a data message is part way
 * in. `ws` reports only complete messages, and the socket's byte count cannot tell where one ended:
 * a single read can hold the end of one message and the start of the next.
 *
 * It reads frame headers only and never keeps a payload. `ws` does all validation.
 */
export class FrameProgress {
	private header: number[] = [];
	private payloadLeft = 0;
	private inDataFrame = false;
	/** The last data frame was not the final one of its message. */
	private awaitsContinuation = false;
	private received = 0;

	/** Payload bytes of data messages so far. Control frames do not count. */
	get dataBytes(): number {
		return this.received;
	}

	/** Whether a data message has started and not ended. */
	get messagePartWay(): boolean {
		if (this.awaitsContinuation) return true;
		if (this.header.length > 0) return (this.header[0] & 0x0f) < FIRST_CONTROL_OPCODE;
		return this.inDataFrame && this.payloadLeft > 0;
	}

	push(chunk: Uint8Array): void {
		let at = 0;
		while (at < chunk.length) {
			if (this.payloadLeft > 0) {
				const size = Math.min(this.payloadLeft, chunk.length - at);
				this.payloadLeft -= size;
				if (this.inDataFrame) this.received += size;
				at += size;
			} else {
				this.header.push(chunk[at++]);
				this.readHeader();
			}
		}
	}

	private readHeader(): void {
		const { header } = this;
		if (header.length < 2) return;
		const shortLength = header[1] & 0x7f;
		const lengthBytes = shortLength === 127 ? 8 : shortLength === 126 ? 2 : 0;
		const maskBytes = header[1] & 0x80 ? 4 : 0;
		if (header.length < 2 + lengthBytes + maskBytes) return;

		this.payloadLeft = lengthBytes
			? header.slice(2, 2 + lengthBytes).reduce((length, byte) => length * 256 + byte, 0)
			: shortLength;
		this.inDataFrame = (header[0] & 0x0f) < FIRST_CONTROL_OPCODE;
		if (this.inDataFrame) this.awaitsContinuation = (header[0] & 0x80) === 0;
		this.header = [];
	}
}
