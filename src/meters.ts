import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { createModuleLogger } from '@companion-module/base'
import { logDevOnly, logDebug } from './devMode.js'
import { YMDP_TAG } from './protocol.js'
import { getSchemaDir } from './schemaLoader.js'

const logger = createModuleLogger('Meters')

const YMDP_HEADER_LENGTH = 20
const YMDP_BLOCK_HEADER_LENGTH = 8
const DB_OFFSET = 126

export type MeterType = 'level' | 'peakHold' | 'gr' | 'unknown'

export type MeterValue = number | '-inf' | 'CLIP'

// Piecewise slopes from the RCP DM7 weighted meter table.
export function weightedMeterDb(raw: number): MeterValue {
	if (raw === 0) return '-inf'
	if (raw === 255) return 'CLIP'
	if (raw <= 4) return (raw - 4) * 15 - 130
	if (raw <= 7) return (raw - 7) * 10 - 100
	if (raw <= 11) return (raw - 11) * 5 - 80
	if (raw <= 21) return (raw - 21) * 2 - 60
	if (raw <= 36) return raw - 81
	if (raw <= 66) return (raw - 66) / 2 - 30
	if (raw <= 231) return (raw - 216) / 5
	if (raw <= 237) return (raw - 237) / 2 + 6
	if (raw <= 243) return raw - 231
	return (raw - 243) * 2 + 12
}

export type MeterPoint = {
	meterType: MeterType
	channelType: string
	pickPoint: string
	channelIndex: number
	value: MeterValue
}

export type MeterEntry = {
	blockId: number
	channelCount?: number
	channelType: string
	pickPoint: string
	isGR: boolean
	scaling: number | null
	unit: string | null
	min: number | null
	max: number | null
}

export type MeterCallback = (point: MeterPoint) => void

const METER_TYPE_MAP: Record<number, MeterType> = {
	0x80: 'level',
	0x81: 'peakHold',
	0x82: 'gr',
}

export function loadMeterSchema(schemaId: string): Map<number, MeterEntry> {
	const schemaDir = getSchemaDir()
	const file = join(schemaDir, `${schemaId}-meters.json`)
	if (!existsSync(file)) {
		logger.error(`No meter schema found for meter schema ${schemaId} at ${file}`)
		return new Map()
	}
	let entries: MeterEntry[]
	try {
		entries = JSON.parse(readFileSync(file, 'utf-8')) as MeterEntry[]
	} catch (err) {
		logger.error(`Cannot parse ${file}: ${String(err)}`)
		return new Map()
	}
	const map = new Map<number, MeterEntry>()
	for (const entry of entries) {
		map.set(entry.blockId, entry)
	}
	logDevOnly(logger, `Loaded ${map.size} meter entries from ${file}`)
	return map
}

function subscriptionKey(highByte: number, rawType: number, channelIndex: number): string {
	return `${highByte}:${rawType}:${channelIndex}`
}

export abstract class Meter {
	private subscriptions: Map<string, MeterCallback> = new Map()
	public schema: Map<number, MeterEntry>

	constructor(schema: string | Map<number, MeterEntry>) {
		this.schema = typeof schema === 'string' ? loadMeterSchema(schema) : schema
	}

	public subscribe(highByte: number, rawType: number, channelIndex: number, callback: MeterCallback): void {
		const key = subscriptionKey(highByte, rawType, channelIndex)
		this.subscriptions.set(key, callback)
		logDebug(logger, `Subscribed to hi=0x${highByte.toString(16).padStart(2, '0')} ch=${channelIndex}`)
	}

	public unsubscribe(highByte: number, rawType: number, channelIndex: number): void {
		const key = subscriptionKey(highByte, rawType, channelIndex)
		this.subscriptions.delete(key)
		logDebug(logger, `Unsubscribed from hi=0x${highByte.toString(16).padStart(2, '0')} ch=${channelIndex}`)
	}

	protected getLogicalRawType(_blockId: number, rawType: number, _entry: MeterEntry): number {
		return rawType
	}

	public supportsPeakHold(blockId: number): boolean {
		return PEAK_HOLD_BLOCK_IDS.has(blockId)
	}

	protected convertReading(raw: number, _entry: MeterEntry): MeterValue {
		return raw - DB_OFFSET
	}

	protected schemaKey(blockId: number): number {
		return blockId >> 8
	}

	public processPacket(data: Buffer): void {
		if (data.length < YMDP_HEADER_LENGTH) return
		if (data.subarray(0, 4).toString('ascii') !== YMDP_TAG) return

		let pos = YMDP_HEADER_LENGTH

		while (pos + YMDP_BLOCK_HEADER_LENGTH <= data.length) {
			const rawType = data[pos]
			const blockId = data.readUInt16BE(pos + 1)
			const length = data.readUInt32BE(pos + 4)
			pos += YMDP_BLOCK_HEADER_LENGTH

			if (pos + length > data.length) {
				logger.warn(`YMDP: block 0x${blockId.toString(16)} length ${length} exceeds packet`)
				break
			}

			const highByte = this.schemaKey(blockId)
			const entry = this.schema.get(highByte)

			if (entry !== undefined) {
				const logicalRawType = this.getLogicalRawType(blockId, rawType, entry)
				const meterType = METER_TYPE_MAP[logicalRawType] ?? 'unknown'
				for (let ch = 0; ch < Math.min(length, entry.channelCount ?? length); ch++) {
					const key = subscriptionKey(highByte, logicalRawType, ch)
					const callback = this.subscriptions.get(key)
					if (callback !== undefined) {
						const raw = data[pos + ch]
						if (raw !== undefined) {
							callback({
								meterType,
								channelType: entry.channelType,
								pickPoint: entry.pickPoint,
								channelIndex: ch,
								value: this.convertReading(raw, entry),
							})
						}
					}
				}
			}

			pos += length
		}
	}
}

const PEAK_HOLD_BLOCK_IDS = new Set<number>([
	0x01, 0x09, 0x0a, 0x0c, 0x14, 0x15, 0x17, 0x1f, 0x20, 0x21, 0x27, 0x28, 0x29, 0x2e, 0x2f, 0x30, 0x31, 0x32, 0x38,
	0x39,
])
