import { createSocket, type Socket as UdpSocket, type RemoteInfo } from 'dgram'
import { createConnection, type Socket as TcpSocket } from 'net'
import { createModuleLogger } from '@companion-module/base'
import { logDevOnly, logDebug } from './devMode.js'
import {
	UDP_PORT,
	TCP_PORT,
	HEADER_LENGTH,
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
import { clearInterval_ } from './packet.js'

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

const YSDP_TARGETS = [{ id: '', vendor: YSDP_VENDOR, name: '' }] as const

export class Network {
	private readonly callbacks: NetworkCallbacks

	private udpSocket: UdpSocket | null = null
	private meterSocket: UdpSocket | null = null
	private unicastMeterSocket: UdpSocket | null = null
	private tcpSocket: TcpSocket | null = null
	private discoveryRebroadcastTimer: NodeJS.Timeout | null = null

	private receiveBuffer: Buffer = Buffer.alloc(0)

	constructor(callbacks: NetworkCallbacks) {
		this.callbacks = callbacks
	}

	startMeter(unicast = false): void {
		if (this.meterSocket !== null) return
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
			sock.addMembership(YMDP_MULTICAST_GROUP)
			logDevOnly(logger, `Meter UDP socket bound on port ${YMDP_PORT} — joined ${YMDP_MULTICAST_GROUP}`)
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
			this.meterSocket.dropMembership(YMDP_MULTICAST_GROUP)
		} catch {
			/* already dropped */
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

		sock.bind(UDP_PORT, () => {
			sock.setBroadcast(true)
			logDevOnly(logger, `UDP socket bound on port ${UDP_PORT} — sending YSDP broadcasts`)
			this.sendYsdpBroadcasts()
			this.discoveryRebroadcastTimer = setInterval(() => this.sendYsdpBroadcasts(), YSDP_REBROADCAST_INTERVAL_MS)
		})
	}

	stopDiscovery(onClosed?: () => void): void {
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
		if (serviceName !== YSDP_SERVICE) {
			logDevOnly(logger, `YSDP: ignoring non-DM reply from ${senderIp} (service="${serviceName}")`)
			return
		}

		if (ysdpStat === YSDP_STATUS_FULL) {
			logger.warn(`YSDP: mixer at ${senderIp} has no free connection slots`)
			this.callbacks.onDiscovered({ ip: senderIp, model: '', unitId: '', name: '', mac: '', available: false })
			return
		}

		const macBytes = data.subarray(24, 30)
		const mac = Array.from(macBytes)
			.map((b) => b.toString(16).padStart(2, '0'))
			.join(':')

		const subBlockOffset = 31 + serviceLen + 2
		const strings = parseYsdpStringList(data, subBlockOffset)

		const model = strings[1] ?? ''
		const unitId = strings[2] ?? ''
		const name = strings[3] ?? ''

		logDevOnly(logger, `YSDP: found "${name}" model=${model} unit=${unitId} mac=${mac} at ${senderIp}`)
		this.callbacks.onDiscovered({ ip: senderIp, model, unitId, name, mac, available: true })
	}

	connect(host: string): void {
		if (this.tcpSocket !== null) {
			logger.warn('connect: already connected — ignoring')
			return
		}

		logDevOnly(logger, `TCP connecting to ${host}:${TCP_PORT}`)
		this.receiveBuffer = Buffer.alloc(0)

		const socket = createConnection({ host, port: TCP_PORT })
		this.tcpSocket = socket

		socket.on('connect', () => {
			logDevOnly(logger, `TCP connected to ${host}:${TCP_PORT}`)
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

		while (this.receiveBuffer.length >= HEADER_LENGTH) {
			const payloadLength = this.receiveBuffer.readUInt32BE(4)
			const totalLength = HEADER_LENGTH + payloadLength

			if (this.receiveBuffer.length < totalLength) {
				break
			}

			const packet = this.receiveBuffer.subarray(0, totalLength)
			this.receiveBuffer = this.receiveBuffer.subarray(totalLength)

			this.callbacks.onPacket(packet)
		}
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

function buildYsdpRequest(modelId: string, vendor: string, modelName: string): Buffer {
	const serviceBytes = Buffer.from(YSDP_SERVICE, 'ascii')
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
	])

	const payload = Buffer.concat([
		Buffer.from([0x00]), // msgByte: request, status=0
		Buffer.from([0x04]), // address type: IPv4
		Buffer.alloc(4), // client IP (zeroed)
		Buffer.alloc(12), // padding (octets 5-16 zeroed per spec)
		Buffer.alloc(6), // client MAC (zeroed)
		Buffer.from([serviceBytes.length]), // service name length
		serviceBytes, // "_ypax-dm"
		Buffer.from([0x00]), // separator byte
		Buffer.from([subBlock.length]), // sub-block byte count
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
