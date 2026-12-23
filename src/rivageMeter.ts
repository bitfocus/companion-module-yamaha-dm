import { createSocket, type Socket } from 'node:dgram'
import { createModuleLogger } from '@companion-module/base'
import { Meter, weightedMeterDb, type MeterValue, type MeterEntry, type MeterCallback } from './meters.js'
import { YMDP_UNICAST_PORT } from './protocol.js'

const logger = createModuleLogger('RivageMeter')

// DSP-R10 V7.20 StageMix. PARAM1:PARAM2 is the complete YMDP block ID.
// Point numbers are wire IDs. The captures don't establish the dB calibration.
function stageMixSchema(): Map<number, MeterEntry> {
	const schema = new Map<number, MeterEntry>()
	const add = (group: number, channelType: string, channelCount: number, levels: number[], reduction: number[]) => {
		for (const point of [...levels, ...reduction]) {
			const blockId = (group << 8) | point
			const isGR = reduction.includes(point)
			schema.set(blockId, {
				blockId,
				channelType,
				channelCount,
				pickPoint: `${isGR ? 'Reduction' : 'Level'} ${point}`,
				isGR,
				scaling: null,
				unit: null,
				min: 0,
				max: 255,
			})
		}
	}
	// The input blocks have 288 bytes. Only the first 144 correspond to the input schema.
	add(0, 'InputChannel', 144, [2, 3, 5, 7, 14, 15], [12, 13])
	add(1, 'Mix', 72, [3, 5, 11, 14], [12])
	add(2, 'Matrix', 36, [3, 5, 11, 14], [12])
	add(3, 'Stereo', 4, [3, 5, 11, 14], [12])
	add(4, 'DCA', 24, [0], [])
	return schema
}

type Request = (method: string, args: string) => void

export class RivageMeter extends Meter {
	private readonly channels = new Map<number, Set<number>>()
	private socket?: Socket
	private send?: Request
	private renewal?: NodeJS.Timeout
	private pending?: NodeJS.Immediate

	constructor() {
		super(stageMixSchema())
	}
	protected override convertReading(raw: number, entry: MeterEntry): MeterValue {
		// Provisional DM7 level scale. StageMix gain reduction has a separate encoding.
		return entry.isGR ? raw : weightedMeterDb(raw)
	}
	public override supportsPeakHold(): boolean {
		return false
	}
	protected override schemaKey(blockId: number): number {
		return blockId
	}
	protected override getLogicalRawType(_id: number, type: number, entry: MeterEntry): number {
		// Bit 7 varies between packets for the same point.
		if ((type & 0x7f) !== (entry.isGR ? 9 : 8)) return -1
		return entry.isGR ? 0x82 : 0x80
	}
	public override processPacket(data: Buffer): void {
		if (data.toString('ascii', 12, 16) !== 'PM10') return
		super.processPacket(data)
	}

	public listen(host: string, request: Request): void {
		if (this.socket) return
		const socket = createSocket({ type: 'udp4', reuseAddr: true })
		this.socket = socket
		socket.on('error', (err) => {
			logger.error(`StageMix meter UDP error: ${err.message}`)
			if (this.socket === socket) this.close()
		})
		socket.on('message', (data, from) => {
			if (from.address === host) this.processPacket(data)
		})
		socket.bind(YMDP_UNICAST_PORT, () => {
			if (this.socket !== socket) return
			this.send = request
			this.scheduleUpdate()
		})
	}

	public override subscribe(id: number, type: number, index: number, callback: MeterCallback): void {
		super.subscribe(id, type, index, callback)
		let channels = this.channels.get(id)
		if (!channels) {
			channels = new Set()
			this.channels.set(id, channels)
			this.scheduleUpdate()
		}
		channels.add(index)
	}

	public override unsubscribe(id: number, type: number, index: number): void {
		super.unsubscribe(id, type, index)
		const channels = this.channels.get(id)
		if (channels?.delete(index) && !channels.size) {
			this.channels.delete(id)
			this.scheduleUpdate()
		}
	}

	// StageMix resets the list when it changes, then refreshes active points every eight seconds.
	private scheduleUpdate(): void {
		if (!this.send || this.pending) return
		this.pending = setImmediate(() => {
			this.pending = undefined
			if (!this.send) return
			if (this.renewal) {
				clearInterval(this.renewal)
				this.renewal = undefined
				this.send('MeterStopAll', '')
			} else if (this.channels.size) this.send('SetUnicastMeter', '')
			if (!this.channels.size) return
			const renew = () => {
				for (const id of this.channels.keys())
					this.send?.('MeterStart', `PARAM1:${id >> 8} PARAM2:${id & 255} PARAM3:0`)
			}
			renew()
			this.renewal = setInterval(renew, 8000)
		})
	}

	public close(): void {
		clearImmediate(this.pending)
		clearInterval(this.renewal)
		this.pending = undefined
		this.renewal = undefined
		this.send = undefined
		this.socket?.close()
		this.socket = undefined
	}
}
