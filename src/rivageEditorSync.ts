import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createModuleLogger } from '@companion-module/base'
import { getCacheDir } from './schemaLoader.js'
import {
	buildPacket,
	buildRootList,
	encodeUint32,
	encodeUint16,
	encodeUint8,
	encodeString,
	buildEevtReply,
	getPacketTag,
} from './packet.js'
import { decodePropsFromPacket, propToString } from './parsing.js'
import {
	FLAG_COMPLETE_SIGNAL,
	FLAG_EEVT_CALL,
	FLAG_HASH_REPLY,
	FLAG_HASH_REQUEST,
	RR_ACKNOWLEDGER,
	RR_INITIATOR,
} from './protocol.js'

const logger = createModuleLogger('RivageEditorSync')
type Snapshot = { reply: string; dump?: string }
function loadSnapshots(): Record<string, Snapshot> {
	const file = join(getCacheDir(), 'Rivage-Editor-7.20.json')
	if (existsSync(file)) {
		try {
			return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Snapshot>
		} catch (error) {
			logger.error(String(error))
		}
	}
	logger.warn('Missing DSP-R10 Editor snapshots: ' + file)
	return {}
}

function event(method: string, args: string): Buffer {
	return buildPacket(
		'EEVT',
		buildRootList(FLAG_EEVT_CALL, RR_INITIATOR, [
			encodeUint32(0),
			encodeUint32(0x21),
			encodeString(method),
			encodeString(args),
		]),
	)
}

export class RivageEditorSync {
	private readonly names = new Map<number, string>()
	private readonly requested = new Set<number>()
	readonly available = new Set<number>()
	mixingSubscribed = false
	constructor(private readonly snapshots = loadSnapshots()) {}
	reset(): void {
		this.names.clear()
		this.requested.clear()
		this.available.clear()
		this.mixingSubscribed = false
	}
	keepalive(): Buffer {
		return event('KeepAlive', '')
	}
	respond(packet: Buffer): Buffer[] {
		if (packet.length < 17 || packet[15] !== RR_INITIATOR) return []
		const tag = getPacketTag(packet),
			id = packet.readUInt32BE(),
			flag = packet.readUInt16BE(13)
		const props = decodePropsFromPacket(packet)
		const str = (index: number) => (props[index] ? propToString(props[index]) : '')
		const ack = (...fields: Buffer[]) => buildPacket(tag, buildRootList(flag, RR_ACKNOWLEDGER, fields))
		const zero = encodeUint32(0)
		if (tag === 'EEVT' && flag === FLAG_EEVT_CALL) {
			if (str(2) === 'KeepAlive') return [] // Each peer sends its own periodic keepalive.
			const responses = [buildEevtReply(packet)]
			if (str(2) === 'fullConnect') {
				logger.info('Editor fullConnect ' + str(3))
				responses.push(event('fullConnect_reply', 'ANS:0 ' + str(3)))
			}
			return responses
		}
		if (tag === 'FLOG' && flag === 0x0202 && packet.length >= 26) {
			const reply = buildEevtReply(packet)
			reply.writeUInt32BE(0x80002002, 22) // DSP reports no core log available.
			return [reply]
		}
		if (packet[0] !== 0x4d) return []
		const snapshot = this.snapshots[packet.subarray(0, 4).toString('hex')]
		switch (flag) {
			case 0x0106:
				this.names.delete(id)
				return [ack(zero)]
			case 0x0107:
				this.names.set(id, str(2))
				return [ack(zero)]
			case 0x0108:
				return [ack(zero, encodeUint32(this.names.has(id) ? 1 : 0))]
			case 0x0109:
				return [ack(zero, zero, encodeString(this.names.get(id) ?? ''))]
			case FLAG_HASH_REQUEST: {
				const name = str(0)
				if (!snapshot) {
					logger.warn('No Editor snapshot for ' + name)
					return []
				}
				this.requested.add(id)
				logger.info('Editor subscribing to ' + name)
				return [
					Buffer.from(snapshot.reply, 'hex'),
					buildPacket(tag, buildRootList(FLAG_COMPLETE_SIGNAL, RR_INITIATOR, [encodeUint16(0), encodeString(name)])),
				]
			}
			case FLAG_HASH_REPLY:
				if (this.requested.has(id)) return []
				return [
					ack(
						zero,
						encodeString(str(1)),
						encodeUint8(0),
						encodeUint8(snapshot?.dump || str(1) === 'RemoteInfo' ? 1 : 0),
					),
				]
			case FLAG_COMPLETE_SIGNAL: {
				const name = str(1)
				const frames = []
				if (this.requested.delete(id) && snapshot?.dump) frames.push(Buffer.from(snapshot.dump, 'hex'))
				frames.push(ack(zero, encodeString(name)))
				if (snapshot) this.available.add(id)
				if (id === 0x4d01014d && snapshot?.dump) this.mixingSubscribed = true
				return frames
			}
			default:
				return []
		}
	}
}
