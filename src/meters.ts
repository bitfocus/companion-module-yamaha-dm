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

export type MeterPoint = {
	meterType: MeterType
	channelType: string
	pickPoint: string
	channelIndex: number
	dBFS: number
}

export type MeterEntry = {
	blockId: number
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

	constructor(schemaId: string) {
		this.schema = loadMeterSchema(schemaId)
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

	/**
	 * Return the logical meter type used by the feedback subscriptions.
	 * DM3 puts this directly in the block type byte. DM7 uses the low byte of
	 * the block id for the level/peak variant and uses the schema to identify GR.
	 */
	protected getLogicalRawType(_blockId: number, rawType: number, _entry: MeterEntry): number {
		return rawType
	}

	public supportsPeakHold(blockId: number): boolean {
		return PEAK_HOLD_BLOCK_IDS.has(blockId)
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

			const highByte = blockId >> 8
			const entry = this.schema.get(highByte)

			if (entry !== undefined) {
				const logicalRawType = this.getLogicalRawType(blockId, rawType, entry)
				const meterType = METER_TYPE_MAP[logicalRawType] ?? 'unknown'
				for (let ch = 0; ch < length; ch++) {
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
								dBFS: raw - DB_OFFSET,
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
