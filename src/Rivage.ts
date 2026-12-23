import { createSocket, type RemoteInfo, type Socket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { createModuleLogger } from '@companion-module/base'
import {
	RIVAGE_TCP_PORT,
	TCP_PORT,
	FLAG_COMPLETE_SIGNAL,
	FLAG_PARAMETER_CHANGE,
	RR_ACKNOWLEDGER,
	RR_INITIATOR,
	type ChinfoChannelType,
	type FunctionTag,
	type ModelConfig,
} from './protocol.js'
import { ConnectionState, DM, type DecodedChannel, type DmInstanceTypes } from './DM.js'
import { EditorServer } from './editor.js'
import {
	buildRootList,
	buildPacket,
	buildKeepalivePacket,
	buildEevtRequest,
	encodeString,
	encodeUint16,
	encodeUint32,
	getPacketTag,
} from './packet.js'
import { logDevOnly } from './devMode.js'
import { RivageMeter } from './rivageMeter.js'
import { RivageEditorSync } from './rivageEditorSync.js'
import { extractKey } from './parsing.js'
import { stageMixFunctions, decodeStageMix, encodeStageMix, wireTags, localTags } from './rivageStageMix.js'

const logger = createModuleLogger('RivageDiscovery')

const RIVAGE_DISCOVERY_PORT = 54330
const RIVAGE_DISCOVERY_GROUP = '239.192.0.64'
const RIVAGE_DISCOVERY_SERVICE = '_ypax-rivage'
const RIVAGE_CONSOLE_ADDRESS = '192.168.53.97'
const RIVAGE_EDITOR_MODEL = 'DSP-R10'
const RIVAGE_EDITOR_VERSION = '7.20'
function localAddresses() {
	return Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
}

export function buildRivageAnnouncement(address: string, mac: string): Buffer {
	const payload = Buffer.alloc(0x42)
	payload[0] = 0x00
	payload[1] = 0x04
	Buffer.from(address.split('.').map((part) => parseInt(part, 10))).copy(payload, 2)
	Buffer.from(mac.replaceAll(':', ''), 'hex').copy(payload, 18)
	const service = Buffer.from(RIVAGE_DISCOVERY_SERVICE, 'ascii')
	payload[24] = service.length
	service.copy(payload, 25)

	const subBlock = Buffer.alloc(27)
	subBlock.writeUInt16BE(4, 0)
	subBlock.writeUInt16BE(1, 2)
	subBlock.writeUInt16BE(1, 4)
	Buffer.from(RIVAGE_EDITOR_MODEL, 'ascii').copy(subBlock, 6)
	subBlock[18] = 0x56
	Buffer.from(RIVAGE_EDITOR_VERSION, 'ascii').copy(subBlock, 19)
	payload[37] = 0
	payload[38] = subBlock.length
	subBlock.copy(payload, 39)

	const packet = Buffer.alloc(6 + payload.length)
	packet.write('YSDP', 0, 'ascii')
	packet.writeUInt16BE(payload.length, 4)
	payload.copy(packet, 6)
	return packet
}

// RXEXcap frames 42003/42013. Role 6 is PM Editor, role 1 is the DSP.
// The reply uses the local DSP identity with the YSDP response bit set.
function isEditorRequest(data: Buffer): boolean {
	return (
		data.length === 72 &&
		data.toString('ascii', 0, 4) === 'YSDP' &&
		data.readUInt16BE(4) === 66 &&
		data.readUInt16BE(6) === 4 &&
		data[30] === 12 &&
		data.toString('ascii', 31, 43) === RIVAGE_DISCOVERY_SERVICE &&
		data.readUInt16BE(43) === 27 &&
		data.readUInt16BE(45) === 4 &&
		data.readUInt16BE(47) === 6
	)
}

export class RivageDiscoveryResponder {
	private listener: Socket | null = null
	private socket: Socket | null = null
	private timer?: ReturnType<typeof setInterval>

	start(): void {
		if (this.socket) return
		const address = RIVAGE_CONSOLE_ADDRESS
		const iface = localAddresses().find((entry) => entry.address === address)
		if (!iface) {
			logger.warn(`Rivage discovery requires the DSP alias ${address}`)
			return
		}
		const socket = createSocket({ type: 'udp4', reuseAddr: true })
		this.socket = socket
		socket.on('error', (error) => logger.error(`Rivage discovery error: ${error.message}`))
		socket.bind(RIVAGE_DISCOVERY_PORT, address, () => {
			if (this.socket !== socket) return
			try {
				// Local Editor only. Do not advertise the emulated DSP on a physical console network.
				socket.setMulticastInterface(address)
				socket.setMulticastLoopback(true)
				socket.setMulticastTTL(0)
				const packet = buildRivageAnnouncement(address, iface.mac)
				const reply = Buffer.from(packet)
				reply[6] |= 0x80
				const respond = (data: Buffer, from: RemoteInfo) => {
					if (this.socket !== socket || !isEditorRequest(data)) return
					if (!localAddresses().some((entry) => entry.address === from.address)) return
					const target = `${from.address}:${from.port}`
					logDevOnly(logger, `Local RIVAGE Editor discovery request from ${target}`)
					socket.send(reply, from.port, from.address, (error) => {
						if (error) logger.warn(`RIVAGE discovery reply failed: ${error.message}`)
						else logDevOnly(logger, `Sent RIVAGE DSP discovery reply from ${address} to ${target}`)
					})
				}
				socket.on('message', respond)
				const announce = () => socket.send(packet, RIVAGE_DISCOVERY_PORT, RIVAGE_DISCOVERY_GROUP)
				announce()
				this.timer = setInterval(announce, 1000)
				logger.info(`Announcing local RIVAGE DSP at ${address} once per second`)

				// A socket bound to the DSP's unicast address misses packets sent to the group.
				const listener = createSocket({ type: 'udp4', reuseAddr: true })
				this.listener = listener
				listener.on('error', (error) => logger.error(`RIVAGE discovery listener: ${error.message}`))
				listener.on('message', respond)
				listener.bind(RIVAGE_DISCOVERY_PORT, RIVAGE_DISCOVERY_GROUP, () => {
					if (this.listener !== listener) return
					try {
						listener.addMembership(RIVAGE_DISCOVERY_GROUP, address)
						logDevOnly(logger, `Listening for RIVAGE Editor discovery on ${RIVAGE_DISCOVERY_GROUP} via ${address}`)
					} catch (error) {
						logger.error(`RIVAGE multicast join failed: ${String(error)}`)
					}
				})
			} catch (error) {
				logger.error(`Rivage discovery setup failed: ${String(error)}`)
			}
		})
	}

	stop(): void {
		clearInterval(this.timer)
		this.listener?.close()
		this.listener = null
		this.socket?.close()
		this.socket = null
	}
}

const RIVAGE_FUNCTION_TAGS: FunctionTag[] = [
	{ tag: 'MBKU', name: 'Backup' },
	{ tag: 'MCST', name: 'ConsoleSetup' },
	{ tag: 'MCSS', name: 'ConsoleStatus' },
	{ tag: 'MCSV', name: 'ConsoleVolatile' },
	{ tag: 'MMIX', name: 'Mixing' },
	{ tag: 'MOVR', name: 'Overlay' },
	{ tag: 'MPR', name: 'PremiumRack' },
	{ tag: 'MPRC', name: 'Processing' },
	{ tag: 'MPRO', name: 'Property' },
	{ tag: 'MREM', name: 'RemoteInfo' },
	{ tag: 'MSUP', name: 'Setup' },
	{ tag: 'MSTS', name: 'Status' },
	{ tag: 'MVOL', name: 'Volatile' },
	{ tag: 'MPST', name: 'PresetInfo' },
	{ tag: 'MPSL', name: 'PresetList' },
	{ tag: 'MSCN', name: 'SceneInfo' },
	{ tag: 'MSCL', name: 'SceneList' },
	{ tag: 'MSCS', name: 'SceneStatus' },
	{ tag: 'MPRJ', name: 'ProjectInfo' },
]

const RIVAGE_CONFIG: ModelConfig = {
	functionTags: RIVAGE_FUNCTION_TAGS,
	stereoChoices: [
		{ id: 0, label: 'ST L' },
		{ id: 1, label: 'ST R' },
	],
}

export class Rivage<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	public getModelName(): string {
		return 'Rivage'
	}

	protected override getCacheModelName(): string {
		return 'Rivage'
	}

	protected override getSchemaModelName(): string {
		return 'Rivage'
	}

	protected override getTcpPort(): number {
		return TCP_PORT
	}

	protected override getModelConfig(): ModelConfig {
		return { ...RIVAGE_CONFIG, hashRequestExtraProps: true, functionTags: stageMixFunctions }
	}

	// ConsoleStatus can arrive while the Property dump is still loading the schema.
	private propertyLoad?: Promise<void>

	protected override async handleMmsxlit(tag: string, packet: Buffer): Promise<void> {
		if (tag === 'MPRO') {
			this.propertyLoad = super.handleMmsxlit(tag, packet)
			return this.propertyLoad
		}
		if (tag === 'MCSS') await this.propertyLoad
		return super.handleMmsxlit(tag, packet)
	}

	protected override subscribeFunctions(): void {
		for (const fn of stageMixFunctions) {
			if (fn.tag === 'MPRO' || fn.tag === 'MCSS') continue
			// A cold cache delays the actual subscription until the hash reply.
			this.expectSubscription(fn.tag)
			this.sendHashRequest(fn.tag, fn.name)
		}
	}

	protected override onCompleteSignal(tag: string, rr: number): void {
		if (rr === RR_INITIATOR) {
			const fn = stageMixFunctions.find((entry) => entry.tag === tag)
			if (fn)
				void this.sendRaw(
					buildPacket(
						tag,
						buildRootList(FLAG_COMPLETE_SIGNAL, RR_ACKNOWLEDGER, [encodeUint32(0), encodeString(fn.name)]),
					),
				)
			return
		}
		if (this.connectionState === ConnectionState.HANDSHAKE_PROPERTY) {
			if (tag === 'MPRO') this.sendHashRequest('MCSS', 'ConsoleStatus')
			if (tag !== 'MCSS') return
			this.connectionState = ConnectionState.HANDSHAKE_FUNCTIONS
			void this.sendRaw(buildKeepalivePacket())
			void this.sendRaw(buildEevtRequest('SetClientType', 'TYPE:StageMix SYNCDIR:2'))
		}
		super.onCompleteSignal(tag, rr)
	}

	protected override onPacketReceived(packet: Buffer): void {
		for (const frame of decodeStageMix(packet)) super.onPacketReceived(frame)
	}

	protected override async sendRaw(packet: Buffer, quiet = false): Promise<void> {
		let path: string | undefined
		if (packet.readUInt16BE(13) === FLAG_PARAMETER_CHANGE) {
			const key = extractKey(packet)
			path = this.schema.lookup(getPacketTag(packet), key.collectionIndices, key.arrayIndices, 'StageMix', quiet)?.path
		}
		const frame = encodeStageMix(packet, path)
		if (frame) await super.sendRaw(frame, quiet)
		else logger.warn(`Unsupported StageMix packet for ${getPacketTag(packet)}`)
	}

	protected createMeter(): RivageMeter {
		return new RivageMeter()
	}

	protected override startUnicastMetering(): void {
		if (this.getConfig().unicastMetering && this.meter instanceof RivageMeter) {
			this.meter.listen(this.host, (method, args) => void this.sendRaw(buildEevtRequest(method, args), true))
		}
	}

	public override async disconnect(): Promise<void> {
		if (this.meter instanceof RivageMeter) this.meter.close()
		await super.disconnect()
	}

	protected override async closeConnection(): Promise<void> {
		if (this.meter instanceof RivageMeter) this.meter.close()
		await super.closeConnection()
	}

	public decodeChinfo(chinfo: number): DecodedChannel {
		return { type: 'unknown', number: 0, label: `0x${chinfo.toString(16).toUpperCase().padStart(8, '0')}`, chinfo }
	}

	public buildChinfo(_type: ChinfoChannelType, _num: number, _stereoIndex?: 0 | 1 | 2 | 3): number | null {
		return null
	}
}

export class RivageEditor<TConfig extends DmInstanceTypes> extends EditorServer<TConfig> {
	private readonly discovery = new RivageDiscoveryResponder()
	public getModelName(): string {
		return 'Rivage'
	}

	protected override getCacheModelName(): string {
		return 'Rivage'
	}

	protected override getSchemaModelName(): string {
		return 'Rivage'
	}

	protected override getTcpPort(): number {
		return RIVAGE_TCP_PORT
	}

	protected override startEditorDiscovery(): void {
		this.discovery.start()
	}

	protected override stopEditorDiscovery(): void {
		this.discovery.stop()
	}

	private readonly sync = new RivageEditorSync()

	protected override acceptsEditor(address: string): boolean {
		const ip = address.replace(/^::ffff:/, '')
		return localAddresses().some((entry) => entry.address === ip)
	}

	protected override onEditorSocketConnected(): void {
		this.sync.reset()
		this.startPeriodicSend(1000, () => void this.sendRaw(this.sync.keepalive(), true))
	}

	protected override handleEditorTransportPacket(packet: Buffer): boolean {
		if (packet.length < 17) return true
		const flag = packet.readUInt16BE(13)
		if (flag === FLAG_PARAMETER_CHANGE || flag === 0x0117 || flag === 0x0114) {
			for (const frame of decodeStageMix(packet)) this.handleCommonReadyPacket(frame)
			return true
		}
		for (const reply of this.sync.respond(packet)) void this.sendRaw(reply, true)
		if (this.sync.mixingSubscribed && this.connectionState !== ConnectionState.READY) {
			this.connected = true
			this.connectionState = ConnectionState.READY
			for (const id of this.sync.available) {
				const tag = localTags.get(id)
				if (tag) this.markMmsxlitAvailable(tag)
			}
			this.onReady()
			this.scheduleRebuild()
		}
		return true
	}

	protected override editorWirePacket(packet: Buffer): Buffer {
		const id = wireTags.get(getPacketTag(packet))
		if (id !== undefined && packet.readUInt16BE(13) === FLAG_PARAMETER_CHANGE) {
			// Editor uses numeric paths, a uint16 preamble and DSP origin 0x21.
			const preambleSize = packet.readUInt32BE(18) * (packet[17] & 15)
			const frame = buildPacket(
				getPacketTag(packet),
				Buffer.concat([packet.subarray(8, 17), encodeUint16(0), packet.subarray(22 + preambleSize)]),
			)
			frame.writeUInt32BE(frame.length - 13, 9)
			frame.writeUInt32BE(id)
			return frame
		}
		return packet
	}

	protected override getParameterChangeMagic(): number {
		return 0x21
	}

	protected getModelConfig(): ModelConfig {
		return RIVAGE_CONFIG
	}

	protected createMeter(): null {
		return null
	}

	public decodeChinfo(chinfo: number): DecodedChannel {
		return { type: 'unknown', number: 0, label: `0x${chinfo.toString(16).toUpperCase().padStart(8, '0')}`, chinfo }
	}

	public buildChinfo(_type: ChinfoChannelType, _num: number, _stereoIndex?: 0 | 1 | 2 | 3): number | null {
		return null
	}
}
