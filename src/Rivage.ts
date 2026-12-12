import { createSocket, type Socket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { createModuleLogger } from '@companion-module/base'
import {
	RIVAGE_TCP_PORT,
	RR_ACKNOWLEDGER,
	RR_INITIATOR,
	type ChinfoChannelType,
	type FunctionTag,
	type ModelConfig,
} from './protocol.js'
import { ConnectionState, DM, type DecodedChannel, type DmInstanceTypes } from './DM.js'
import { EditorServer } from './editor.js'
import { buildRootList } from './packet.js'
import { encodeUint32 } from './packet.js'

const logger = createModuleLogger('RivageDiscovery')

const RIVAGE_DISCOVERY_PORT = 54330
const RIVAGE_DISCOVERY_GROUP = '239.192.0.64'
const RIVAGE_DISCOVERY_SERVICE = '_ypax-rivage'
const RIVAGE_CONSOLE_ADDRESS = '192.168.53.97'
const RIVAGE_EDITOR_MODEL = 'DSP-R10'
const RIVAGE_EDITOR_VERSION = '7.10'
const RIVAGE_INITIALIZE_FLAG = 0x0105
const RIVAGE_INITIALIZE_TAG = Buffer.from([0x4d, 0x02, 0x01, 0x50])
const RIVAGE_INITIALIZE_TYPES = [0x50, 0x55, 0x53, 0x42, 0x48, 0x43]

function rivageAddress(): string | null {
	let loopbackAddress: string | null = null
	for (const interfaces of Object.values(networkInterfaces())) {
		for (const address of interfaces ?? []) {
			if (address.family !== 'IPv4' || !address.address.startsWith('192.168.53.')) continue
			if (!address.internal) return address.address
			loopbackAddress = address.address
		}
	}
	return loopbackAddress
}

function hardwareAddress(): Buffer {
	for (const interfaces of Object.values(networkInterfaces())) {
		for (const address of interfaces ?? []) {
			if (!address.internal && address.mac && address.mac !== '00:00:00:00:00:00') {
				return Buffer.from(address.mac.split(':').map((part) => parseInt(part, 16)))
			}
		}
	}
	return Buffer.alloc(6)
}

function buildRivageDiscoveryReply(address: string): Buffer {
	const payload = Buffer.alloc(0x42)
	payload[0] = 0x80
	payload[1] = 0x04
	Buffer.from(address.split('.').map((part) => parseInt(part, 10))).copy(payload, 2)
	hardwareAddress().copy(payload, 18)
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

function buildRivageFrame(tag: Buffer, payload: Buffer): Buffer {
	const header = Buffer.alloc(8)
	tag.copy(header, 0, 0, 4)
	header.writeUInt32BE(payload.length, 4)
	return Buffer.concat([header, payload])
}

function buildRivageInitializeFrame(index: number, type: number): Buffer {
	return buildRivageFrame(
		Buffer.from([0x4d, 0x02, index, type]),
		buildRootList(RIVAGE_INITIALIZE_FLAG, RR_INITIATOR, []),
	)
}

class RivageDiscoveryResponder {
	private socket: Socket | null = null

	start(): void {
		if (this.socket !== null) return
		if (rivageAddress() === null) {
			logger.warn('Rivage discovery requires a 192.168.53.x interface address')
			return
		}
		const address = RIVAGE_CONSOLE_ADDRESS
		logger.info(`Starting on ${address}:${RIVAGE_DISCOVERY_PORT}`)
		const socket = createSocket({ type: 'udp4', reuseAddr: true })
		this.socket = socket
		socket.on('error', (error) => logger.error(`Rivage discovery error: ${error.message}`))
		socket.on('message', (message, remote) => {
			if (message.length < 31 || message.subarray(0, 4).toString('ascii') !== 'YSDP') return
			if (message[6] !== 0x00 || message.subarray(31, 31 + message[30]).toString('ascii') !== RIVAGE_DISCOVERY_SERVICE)
				return
			logger.info(`Discovery request from ${remote.address}`)
			const reply = buildRivageDiscoveryReply(RIVAGE_CONSOLE_ADDRESS)
			socket.send(reply, RIVAGE_DISCOVERY_PORT, remote.address)
			logger.info(`Discovery reply sent to ${remote.address} as ${RIVAGE_CONSOLE_ADDRESS}`)
		})
		socket.bind({ address, port: RIVAGE_DISCOVERY_PORT }, () => {
			try {
				socket.addMembership(RIVAGE_DISCOVERY_GROUP, address)
				logger.info(`Joined ${RIVAGE_DISCOVERY_GROUP} on ${address}`)
			} catch (error) {
				logger.error(`Rivage discovery multicast join failed: ${String(error)}`)
			}
		})
	}

	stop(): void {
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
		return RIVAGE_TCP_PORT
	}

	protected override onTcpConnected(): void {
		this.connected = true
		this.connectionState = ConnectionState.HANDSHAKE_PROPERTY
		this.resetKeepaliveTimer()
	}

	protected override onPacketReceived(packet: Buffer): void {
		if (this.isRivageInitializationPacket(packet)) {
			const tag = Buffer.from(packet.subarray(0, 4))
			void this.sendRaw(
				buildRivageFrame(tag, buildRootList(RIVAGE_INITIALIZE_FLAG, RR_ACKNOWLEDGER, [encodeUint32(0)])),
			)
			return
		}
		super.onPacketReceived(packet)
	}

	private isRivageInitializationPacket(packet: Buffer): boolean {
		return (
			packet.length >= 16 &&
			packet[0] === 0x4d &&
			packet[1] === 0x02 &&
			packet.readUInt16BE(13) === RIVAGE_INITIALIZE_FLAG &&
			packet[15] === RR_INITIATOR
		)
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

	protected override onEditorSocketConnected(): void {
		void this.sendRaw(buildRivageFrame(RIVAGE_INITIALIZE_TAG, buildRootList(RIVAGE_INITIALIZE_FLAG, RR_INITIATOR, [])))
	}

	protected override handleEditorTransportPacket(packet: Buffer): boolean {
		if (packet.length < 16 || !packet.subarray(0, 4).equals(RIVAGE_INITIALIZE_TAG)) return false
		if (packet.readUInt16BE(13) !== RIVAGE_INITIALIZE_FLAG || packet[15] !== 0x10) return false
		for (let index = 1; index <= 0x0c; index++) {
			for (const type of RIVAGE_INITIALIZE_TYPES) {
				void this.sendRaw(buildRivageInitializeFrame(index, type))
			}
		}
		return true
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
