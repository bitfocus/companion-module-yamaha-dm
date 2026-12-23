import { createSocket, type Socket as UdpSocket, type RemoteInfo } from 'dgram'
import { networkInterfaces } from 'node:os'
import { createConnection, type Socket as TcpSocket } from 'net'
import { createModuleLogger } from '@companion-module/base'
import { isDevMode, logDevOnly, logDebug } from './devMode.js'
import {
	UDP_PORT,
	TCP_PORT,
	YSDP_TAG,
	YMDP_TAG,
	YMDP_MULTICAST_GROUP,
	YMDP_PORT,
	YMDP_UNICAST_PORT,
	YSDP_SERVICE,
	YSDP_STATUS_FULL,
	YSDP_HEADER_LENGTH,
	YSDP_VENDOR,
	YSDP_REBROADCAST_INTERVAL_MS,
} from './protocol.js'
import { clearInterval_, splitPackets } from './packet.js'

const logger = createModuleLogger('Network')

export interface DiscoveryEvent {
	ip: string
	model: string
	unitId: string
	name: string
	mac: string
	available: boolean
}

export interface NetworkCallbacks {
	onDiscovered: (event: DiscoveryEvent) => void
	onConnected: () => void
	onDataReceived?: () => void
	onPacket: (packet: Buffer) => void
	onDisconnected: () => void
	onError: (error: Error) => void
	onYmdp?: (data: Buffer) => void
}

const STAGEMIX_SERVICE = '_ypax-rivage-smsvr'

export function buildStageMixDiscovery(address: string, mac: string): Buffer {
	const packet = buildYsdpRequest('PM StageMix', 'Yamaha Corporation', '---', STAGEMIX_SERVICE)
	Buffer.from(address.split('.').map(Number)).copy(packet, 8)
	Buffer.from(mac.replaceAll(':', ''), 'hex').copy(packet, 24)
	return packet
}

const YSDP_TARGETS = [
	{ id: 'DM3', vendor: YSDP_VENDOR, name: 'Yamaha DM3' },
	{ id: 'DM7', vendor: YSDP_VENDOR, name: 'Yamaha DM7' },
] as const

export class Network {
	private readonly callbacks: NetworkCallbacks

	private udpSocket: UdpSocket | null = null
	private meterSocket: UdpSocket | null = null
	private unicastMeterSocket: UdpSocket | null = null
	private meterMulticastGroup = YMDP_MULTICAST_GROUP
	private stageSocket: UdpSocket | null = null
	private tcpSocket: TcpSocket | null = null
	private discoveryRebroadcastTimer: NodeJS.Timeout | null = null

	private receiveBuffer: Buffer = Buffer.alloc(0)

	constructor(callbacks: NetworkCallbacks) {
		this.callbacks = callbacks
	}

	startMeter(unicast = false, multicastGroup = YMDP_MULTICAST_GROUP): void {
		if (this.meterSocket !== null) return
		this.meterMulticastGroup = multicastGroup
		const sock = createSocket({ type: 'udp4', reuseAddr: true })
		this.meterSocket = sock
		sock.on('message', (msg: Buffer) => {
			this.callbacks.onYmdp?.(msg)
		})
		sock.on('error', (err: Error) => {
			logger.error(`Meter UDP error: ${err.message}`)
			this.callbacks.onError(err)
		})
		sock.bind(YMDP_PORT, () => {
			sock.addMembership(this.meterMulticastGroup)
			logDevOnly(logger, `Meter UDP socket bound on port ${YMDP_PORT} — joined ${this.meterMulticastGroup}`)
		})

		if (unicast) {
			const unicastSock = createSocket({ type: 'udp4', reuseAddr: true })
			this.unicastMeterSocket = unicastSock
			unicastSock.on('message', (msg: Buffer) => {
				this.callbacks.onYmdp?.(msg)
			})
			unicastSock.on('error', (err: Error) => {
				logger.error(`Unicast meter UDP error: ${err.message}`)
				this.callbacks.onError(err)
			})
			unicastSock.bind(YMDP_UNICAST_PORT, () => {
				logDevOnly(logger, `Unicast meter UDP socket bound on port ${YMDP_UNICAST_PORT}`)
			})
		}
	}

	stopMeter(): void {
		if (this.meterSocket === null) return
		try {
			this.meterSocket.dropMembership(this.meterMulticastGroup)
		} catch (err) {
			logDevOnly(logger, `Meter multicast membership drop skipped: ${String(err)}`)
		}
		this.meterSocket.close()
		this.meterSocket = null
		if (this.unicastMeterSocket !== null) {
			this.unicastMeterSocket.close()
			this.unicastMeterSocket = null
			logDevOnly(logger, 'Unicast meter UDP socket closed')
		}
		logDevOnly(logger, 'Meter UDP socket closed')
	}

	startDiscovery(): void {
		if (this.udpSocket !== null) {
			logger.warn('startDiscovery: already running')
			return
		}

		const sock = createSocket({ type: 'udp4', reuseAddr: true })
		this.udpSocket = sock

		sock.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
			this.onUdpMessage(msg, rinfo.address)
		})

		sock.on('error', (err: Error) => {
			logger.error(`UDP error: ${err.message}`)
			this.callbacks.onError(err)
		})

		if (isDevMode()) this.startStageDiscovery()
		sock.bind(0, '0.0.0.0', () => {
			if (this.udpSocket !== sock) return
			sock.setBroadcast(true)
			const localPort = sock.address().port
			logDevOnly(logger, `YSDP listening on UDP ${localPort} — sending broadcasts to UDP ${UDP_PORT}`)
			this.sendYsdpBroadcasts()
			this.discoveryRebroadcastTimer = setInterval(() => {
				this.sendYsdpBroadcasts()
				this.sendStageDiscovery()
			}, YSDP_REBROADCAST_INTERVAL_MS)
		})
	}

	// StageMix uses a fixed reply port. Leave the DM socket independent when that port is busy.
	private startStageDiscovery(): void {
		const socket = createSocket({ type: 'udp4', reuseAddr: true })
		socket.on('error', (err) => logger.warn(`RIVAGE discovery: ${err.message}`))
		socket.on('message', (data, remote) => {
			if (this.stageSocket === socket) this.onUdpMessage(data, remote.address)
		})
		socket.bind(UDP_PORT, '0.0.0.0', () => {
			if (!this.udpSocket) {
				socket.close()
				return
			}
			this.stageSocket = socket
			socket.setBroadcast(true)
			this.sendStageDiscovery()
		})
	}

	private sendStageDiscovery(): void {
		if (!this.stageSocket) return
		for (const iface of Object.values(networkInterfaces()).flat()) {
			if (
				!iface ||
				iface.internal ||
				iface.family !== 'IPv4' ||
				iface.cidr?.endsWith('/32') ||
				iface.cidr?.endsWith('/31')
			)
				continue
			const mask = iface.netmask.split('.').map(Number)
			const broadcast = iface.address
				.split('.')
				.map((part, i) => Number(part) | (255 ^ mask[i]))
				.join('.')
			this.stageSocket.send(buildStageMixDiscovery(iface.address, iface.mac), UDP_PORT, broadcast)
		}
	}

	stopDiscovery(onClosed?: () => void): void {
		this.stageSocket?.close()
		this.stageSocket = null
		this.discoveryRebroadcastTimer = clearInterval_(this.discoveryRebroadcastTimer)
		if (this.udpSocket === null) {
			onClosed?.()
			return
		}
		this.udpSocket.close(() => onClosed?.())
		this.udpSocket = null
		logDebug(logger, 'UDP socket closed')
	}

	private sendYsdpBroadcasts(): void {
		if (this.udpSocket === null) {
			return
		}
		for (const target of YSDP_TARGETS) {
			const packet = buildYsdpRequest(target.id, target.vendor, target.name)
			logDebug(logger, `OUT YSDP broadcast model=${target.id} len=${packet.byteLength}`)
			this.udpSocket.send(packet, UDP_PORT, '255.255.255.255')
		}
	}

	private onUdpMessage(data: Buffer, senderIp: string): void {
		logDebug(logger, `UDP IN from ${senderIp}: ${data.length} bytes, tag="${data.subarray(0, 4).toString('ascii')}"`)

		if (data.length < YSDP_HEADER_LENGTH + 25) {
			if (data.length >= 4 && data.subarray(0, 4).toString('ascii') === YMDP_TAG) {
				this.callbacks.onYmdp?.(data)
				return
			}
			logDebug(
				logger,
				`YSDP: ignoring short packet from ${senderIp} (${data.length} bytes, need >= ${YSDP_HEADER_LENGTH + 25})`,
			)
			return
		}

		const tag = data.subarray(0, 4).toString('ascii')
		if (tag === YMDP_TAG) {
			this.callbacks.onYmdp?.(data)
			return
		}
		if (tag !== YSDP_TAG) {
			logDebug(logger, `YSDP: ignoring packet from ${senderIp} with unrecognized tag "${tag}"`)
			return
		}

		const msgByte = data[6]
		if (msgByte === undefined) {
			logDebug(logger, `YSDP: ignoring packet from ${senderIp} — missing msgByte at offset 6`)
			return
		}

		const msgType = (msgByte >> 7) & 0x1
		if (msgType !== 1) {
			logDebug(logger, `YSDP: ignoring request (not reply) from ${senderIp} — msgByte=0x${msgByte.toString(16)}`)
			return
		}

		const ysdpStat = msgByte & 0x07

		const serviceLen = data[30]
		if (serviceLen === undefined || data.length < 31 + serviceLen) {
			logger.warn(`YSDP: malformed reply from ${senderIp}`)
			return
		}

		const serviceName = data.subarray(31, 31 + serviceLen).toString('ascii')
		const stageMix = serviceName === STAGEMIX_SERVICE && isDevMode()
		if (!stageMix && serviceName !== YSDP_SERVICE) {
			logDevOnly(logger, `YSDP: ignoring non-DM reply from ${senderIp} (service="${serviceName}")`)
			return
		}

		if (ysdpStat === YSDP_STATUS_FULL) {
			logDebug(logger, `YSDP: mixer at ${senderIp} has no free connection slots`)
			this.callbacks.onDiscovered({ ip: senderIp, model: '', unitId: '', name: '', mac: '', available: false })
			return
		}

		const macBytes = data.subarray(24, 30)
		const mac = Array.from(macBytes)
			.map((b) => b.toString(16).padStart(2, '0'))
			.join(':')

		const subBlockOffset = 31 + serviceLen + 2
		const strings = parseYsdpStringList(data, subBlockOffset)

		if (stageMix && (strings[0] !== 'Yamaha Corporation' || !strings[1] || !strings[2])) return
		const model = stageMix ? 'Rivage' : (strings[1] ?? '')
		const unitId = stageMix ? strings[1] : (strings[2] ?? '')
		const name = strings[3] || (stageMix ? strings[2] : '')

		logDebug(logger, `YSDP: reply from "${name}" model=${model} unit=${unitId} mac=${mac} at ${senderIp}`)
		this.callbacks.onDiscovered({ ip: senderIp, model, unitId, name, mac, available: true })
	}

	connect(host: string, port = TCP_PORT): void {
		if (this.tcpSocket !== null) {
			logger.warn('connect: already connected — ignoring')
			return
		}

		logDevOnly(logger, `TCP connecting to ${host}:${port}`)
		this.receiveBuffer = Buffer.alloc(0)

		const socket = createConnection({ host, port })
		this.tcpSocket = socket

		socket.on('connect', () => {
			logDevOnly(logger, `TCP connected to ${host}:${port}`)
			this.callbacks.onConnected()
		})

		socket.on('data', (chunk: Buffer) => {
			this.onTcpData(chunk)
		})

		socket.on('close', () => {
			logger.warn('TCP connection closed by mixer')
			this.tcpSocket = null
			this.receiveBuffer = Buffer.alloc(0)
			this.callbacks.onDisconnected()
		})

		socket.on('error', (err: Error) => {
			logger.error(`TCP error: ${err.message}`)
			this.tcpSocket = null
			this.receiveBuffer = Buffer.alloc(0)
			this.callbacks.onError(err)
		})
	}

	disconnectTcp(): void {
		if (this.tcpSocket !== null) {
			this.tcpSocket.destroy()
			this.tcpSocket = null
		}
		this.receiveBuffer = Buffer.alloc(0)
		logDebug(logger, 'TCP socket destroyed')
	}

	private onTcpData(data: Buffer): void {
		this.callbacks.onDataReceived?.()
		this.receiveBuffer = Buffer.concat([this.receiveBuffer, data])
		const result = splitPackets(this.receiveBuffer)
		this.receiveBuffer = result.remainder
		for (const packet of result.packets) this.callbacks.onPacket(packet)
	}

	sendRaw(packet: Buffer): void {
		if (this.tcpSocket === null) {
			logger.error('sendRaw called but TCP socket is null')
			return
		}
		this.tcpSocket.write(packet)
	}

	get isConnected(): boolean {
		return this.tcpSocket !== null && !this.tcpSocket.destroyed
	}
}

function buildYsdpRequest(modelId: string, vendor: string, modelName: string, service = YSDP_SERVICE): Buffer {
	const serviceBytes = Buffer.from(service, 'ascii')
	const vendorBytes = Buffer.from(vendor, 'ascii')
	const modelIdBytes = Buffer.from(modelId, 'ascii')
	const modelNameBytes = Buffer.from(modelName, 'ascii')

	const subBlock = Buffer.concat([
		Buffer.from([vendorBytes.length]),
		vendorBytes,
		Buffer.from([modelIdBytes.length]),
		modelIdBytes,
		Buffer.from([modelNameBytes.length]),
		modelNameBytes,
		Buffer.alloc(service === STAGEMIX_SERVICE ? 3 : 1),
	])

	const payload = Buffer.concat([
		Buffer.from([0x00]),
		Buffer.from([0x04]),
		Buffer.alloc(4),
		Buffer.alloc(12),
		Buffer.alloc(6),
		Buffer.from([serviceBytes.length]),
		serviceBytes,
		Buffer.from([0x00]),
		Buffer.from([subBlock.length]),
		subBlock,
	])

	const header = Buffer.allocUnsafe(YSDP_HEADER_LENGTH)
	header.write(YSDP_TAG, 0, 'ascii')
	header.writeUInt16BE(payload.length, 4)

	return Buffer.concat([header, payload])
}

function parseYsdpStringList(data: Buffer, startOffset: number): string[] {
	const strings: string[] = []
	let pos = startOffset

	while (pos < data.length) {
		const len = data[pos]
		if (len === undefined || len === 0) {
			break
		}
		pos++
		if (pos + len > data.length) {
			break
		}
		strings.push(
			data
				.subarray(pos, pos + len)
				.toString('ascii')
				.replace(/\0/g, '')
				.trim(),
		)
		pos += len
	}

	return strings
}
