import { createModuleLogger } from '@companion-module/base'
import { extractKey, extractValue, keysMatch, type WireValue } from './parsing.js'
import { getPacketTag } from './packet.js'
import { logDebug } from './devMode.js'

const logger = createModuleLogger('Queue')

export interface QueueCallbacks {
	trySendNext: () => void

	storeValue: (
		tag: string,
		functionName: string,
		collectionIndices: number[],
		arrayIndices: number[],
		value: WireValue,
	) => void
}

export class Queue {
	private incomingQueue: Buffer[] = []
	private outgoingQueue: Buffer[] = []
	private readonly callbacks: QueueCallbacks

	constructor(callbacks: QueueCallbacks) {
		this.callbacks = callbacks
	}

	public clear(): void {
		this.incomingQueue = []
		this.outgoingQueue = []
	}

	public enqueueIncoming(rawPacket: Buffer): void {
		this.incomingQueue.push(rawPacket)
	}

	public popIncoming(): Buffer | null {
		if (this.incomingQueue.length === 0) return null

		const rawPacket = this.incomingQueue.shift()
		if (!rawPacket) return null

		const key = extractKey(rawPacket)
		const value = extractValue(rawPacket)
		const tag = getPacketTag(rawPacket)

		logDebug(
			logger,
			`← IN ${key.functionName}[${key.collectionIndices.join(',')}:${key.arrayIndices.join(',')}] = ${String(value)}`,
		)

		// String paths are resolved and stored by processIncomingQueue.
		if (key.stringPath === undefined)
			this.callbacks.storeValue(tag, key.functionName, key.collectionIndices, key.arrayIndices, value)

		this.callbacks.trySendNext()

		return rawPacket
	}

	public enqueueOutgoing(rawPacket: Buffer): void {
		const key = extractKey(rawPacket)
		const value = extractValue(rawPacket)

		for (let i = this.outgoingQueue.length - 1; i >= 1; i--) {
			if (keysMatch(extractKey(this.outgoingQueue[i]), key)) {
				logDebug(
					logger,
					`DEDUP ${key.functionName}[${key.collectionIndices.join(',')}:${key.arrayIndices.join(',')}] = ${String(value)}`,
				)
				this.outgoingQueue.splice(i, 1)
				break
			}
		}

		this.outgoingQueue.push(rawPacket)
		logDebug(
			logger,
			`ENQUEUED ${key.functionName}[${key.collectionIndices.join(',')}:${key.arrayIndices.join(',')}] = ${String(value)} (queue depth: ${this.outgoingQueue.length})`,
		)

		this.callbacks.trySendNext()
	}

	public peekOutgoing(): Buffer | null {
		return this.outgoingQueue.length > 0 ? this.outgoingQueue[0] : null
	}

	public dropFront(): void {
		this.outgoingQueue.shift()
	}
}
