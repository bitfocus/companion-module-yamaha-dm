import { createModuleLogger } from '@companion-module/base'
import { logDebug } from './devMode.js'
import { FLAG_MMSXLIT_DUMP, RR_ACKNOWLEDGER, WIRE_UINT32 } from './protocol.js'

const loggerParse = createModuleLogger('parseMmsxlit')

export interface ParameterMetadata {
	name: string
	type: string
	path: string
	scaling?: number | null
	unit?: string | null
	minimum?: number | null
	maximum?: number | null
	default?: number | null
	step?: number | null

	paramKind?: string
	accessType?: string
}

export type ChoiceOption = {
	id: string | number
	label: string
}

export type ParameterOption = {
	name: string
	count: number
	kind: string
	choiceFormat?: string
}

export type ParameterDef = {
	tag: string
	id: string
	type: string
	options: ParameterOption[]
	metadata: ParameterMetadata
}

interface XmlCollectionDef {
	type: 'collection'
	name: string
	arraysize: number
	children: XmlNode[]
}

interface XmlParamDef {
	type: 'parameter'
	name: string
	paramType: string
	arraysize: number
	scaling?: number | null
	unit?: string | null
	minimum?: number | null
	maximum?: number | null
	default?: number | null
	step?: number | null
}

type XmlNode = XmlCollectionDef | XmlParamDef

export interface DecodedProp {
	wireType: number
	itemCount: number
	data: Buffer
}

export function decodePropsFromPacket(packet: Buffer): DecodedProp[] {
	const props: DecodedProp[] = []
	let offset = 8

	if (packet[offset] !== 0x11) {
		return props
	}
	offset += 5
	offset += 2
	offset += 1

	const propCount = packet[offset]
	offset++

	for (let i = 0; i < propCount; i++) {
		if (offset + 5 > packet.length) break

		const wireType = packet[offset]
		offset++

		const itemCount = packet.readUInt32BE(offset)
		offset += 4

		const fieldSize = wireType & 0x0f
		const dataLength = itemCount * fieldSize

		if (offset + dataLength > packet.length) break

		const data = packet.subarray(offset, offset + dataLength)
		offset += dataLength

		props.push({ wireType, itemCount, data })
	}

	return props
}

export function propToString(prop: DecodedProp): string {
	const wireType = prop.wireType
	const fieldType = wireType >> 4
	const fieldSize = wireType & 0x0f

	if (fieldType === 0x3) {
		return prop.data.toString('ascii').replace(/\0/g, '')
	}

	if (prop.itemCount === 1) {
		if (fieldSize === 1) {
			return fieldType === 0x2 ? String(prop.data.readInt8(0)) : String(prop.data.readUInt8(0))
		}
		if (fieldSize === 2) {
			return fieldType === 0x2 ? String(prop.data.readInt16BE(0)) : String(prop.data.readUInt16BE(0))
		}
		if (fieldSize === 4) {
			return fieldType === 0x2 ? String(prop.data.readInt32BE(0)) : String(prop.data.readUInt32BE(0))
		}
	}

	const values: number[] = []
	for (let i = 0; i < prop.itemCount; i++) {
		const offset = i * fieldSize
		if (fieldSize === 1) {
			values.push(fieldType === 0x2 ? prop.data.readInt8(offset) : prop.data.readUInt8(offset))
		} else if (fieldSize === 2) {
			values.push(fieldType === 0x2 ? prop.data.readInt16BE(offset) : prop.data.readUInt16BE(offset))
		} else if (fieldSize === 4) {
			values.push(fieldType === 0x2 ? prop.data.readInt32BE(offset) : prop.data.readUInt32BE(offset))
		}
	}
	return `[${values.join(', ')}]`
}

export function formatAllProps(packet: Buffer): string {
	const props = decodePropsFromPacket(packet)
	if (props.length === 0) return '(no props decoded)'
	return props
		.map((prop, i) => {
			const wireType = `0x${prop.wireType.toString(16).padStart(2, '0')}`
			const value = propToString(prop)
			const hex = prop.data.toString('hex')
			return `prop[${i}] wireType=${wireType} itemCount=${prop.itemCount} value=${value} hex=${hex}`
		})
		.join(' | ')
}

export function extractFunctionHash(mmsxlitPacket: Buffer): string | null {
	const props = decodePropsFromPacket(mmsxlitPacket)
	const data = props[7]?.data
	if (!data || data.length < 80) return null
	if (data.subarray(0, 7).toString('ascii') !== 'MMSXLIT') return null
	const hash = data.subarray(44, 80).toString('ascii').replace(/\0.*$/, '')
	return hash || null
}

export function extractCompactMmsxlitStatus(packet: Buffer): number | null {
	if (packet.length < 16) return null
	if (packet.readUInt16BE(13) !== FLAG_MMSXLIT_DUMP || packet[15] !== RR_ACKNOWLEDGER) return null

	const props = decodePropsFromPacket(packet)
	if (props.length !== 1 || props[0].wireType !== WIRE_UINT32 || props[0].itemCount !== 1) return null
	return props[0].data.length === 4 ? props[0].data.readUInt32BE(0) : null
}

export interface MessageKey {
	stringPath?: string
	functionName: string
	collectionIndices: number[]
	arrayIndices: number[]
}

export type WireValue = number | string | boolean

export function keyToString(key: MessageKey): string {
	return `${key.functionName}[${key.collectionIndices.join(',')}:${key.arrayIndices.join(',')}]`
}

export function keysMatch(a: MessageKey, b: MessageKey): boolean {
	return (
		a.functionName === b.functionName &&
		a.stringPath === b.stringPath &&
		a.collectionIndices.length === b.collectionIndices.length &&
		a.arrayIndices.length === b.arrayIndices.length &&
		a.collectionIndices.every((val, i) => val === b.collectionIndices[i]) &&
		a.arrayIndices.every((val, i) => val === b.arrayIndices[i])
	)
}

export function extractKey(rawPacket: Buffer): MessageKey {
	const props = decodePropsFromPacket(rawPacket)

	const functionName = props[1] !== undefined ? propToString(props[1]) : ''
	const depth = props[3]?.data?.readUInt16BE(0) ?? 0

	const collectionIndices: number[] = []
	const arrayIndices: number[] = []

	if (props[4] && props[5]) {
		for (let i = 0; i < depth; i++) {
			if (props[4].wireType !== 0x31) collectionIndices.push(props[4].data.readUInt32BE(i * 4))
			arrayIndices.push(props[5].data.readUInt32BE(i * 4))
		}
	}

	if (props[4]?.wireType === 0x31)
		return { functionName, collectionIndices, arrayIndices, stringPath: propToString(props[4]) }
	return { functionName, collectionIndices, arrayIndices }
}

export function extractValue(rawPacket: Buffer): WireValue {
	const props = decodePropsFromPacket(rawPacket)
	if (!props[7]) {
		throw new Error('extractValue: no value property found')
	}

	const valueProp = props[7]
	const wireType = valueProp.wireType
	const fieldType = wireType >> 4
	const fieldSize = wireType & 0x0f

	if (fieldType === 0x3) {
		return valueProp.data.toString('ascii').replace(/\0.*$/, '')
	} else if (valueProp.itemCount === 1) {
		const signed = fieldType === 0x2
		if (fieldSize === 4) return signed ? valueProp.data.readInt32BE(0) : valueProp.data.readUInt32BE(0)
		if (fieldSize === 2) return signed ? valueProp.data.readInt16BE(0) : valueProp.data.readUInt16BE(0)
		if (fieldSize === 1) return signed ? valueProp.data.readInt8(0) : valueProp.data.readUInt8(0)
	}

	return propToString(valueProp)
}

export interface MmsxlitValue {
	path: string
	value: string | number
	payloadOffset?: number
	payloadBytes?: number
	bitIndex?: number
}

interface SchemaWalkResult {
	ok: boolean
	error?: string
}

interface MmsxlitRecord {
	kind: 'COL0' | 'PR'
	name: string
	colF0?: number
	colF1?: number
	colDatasize?: number
	colArraysize?: number
	prTypeByte?: number
	prItemSize?: number
	prArraysize?: number
	recordEnd: number
}

function readMmsxlitRecord(data: Buffer, offset: number): MmsxlitRecord | null {
	if (offset + 32 > data.length) return null
	const chunk = data.subarray(offset, offset + 32)

	if (chunk.subarray(0, 4).toString('ascii') === 'COL0') {
		if (offset + 48 > data.length) return null
		const name = chunk.subarray(4, 32).toString('ascii').replace(/\0.*$/, '')
		const colF0 = data.readUInt32LE(offset + 32)
		const colF1 = data.readUInt32LE(offset + 36)
		const colDatasize = data.readUInt32LE(offset + 40)
		const colArraysize = data.readUInt32LE(offset + 44)
		return { kind: 'COL0', name, colF0, colF1, colDatasize, colArraysize, recordEnd: offset + 48 }
	}

	if (chunk.subarray(0, 3).toString('ascii') === 'PR ') {
		const prTypeByte = chunk[3]
		const prItemSize = chunk.readUInt16LE(4)
		const prArraysize = chunk.readUInt16LE(6)
		const name = chunk.subarray(8, 32).toString('ascii').replace(/\0.*$/, '')
		return { kind: 'PR', name, prTypeByte, prItemSize, prArraysize, recordEnd: offset + 32 }
	}

	return null
}

function readPayloadValue(
	data: Buffer,
	offset: number,
	rec: MmsxlitRecord,
	paramType: string,
	nodeArraysize?: number,
	itemSizeOverride?: number,
): { value: string | number | (string | number)[]; bytesRead: number } {
	const itemSize = itemSizeOverride ?? rec.prItemSize ?? 0
	const arraysize = rec.prArraysize ?? 1
	const storeCount = nodeArraysize ?? arraysize
	const totalSize = itemSize * arraysize

	if (paramType === 'string') {
		if (offset + totalSize > data.length) {
			return { value: '', bytesRead: 0 }
		}
		const raw = data.subarray(offset, offset + totalSize)
		const value = raw.toString('ascii').replace(/\0.*$/, '')
		return { value, bytesRead: totalSize }
	}

	const signed = paramType.startsWith('int')
	const values: number[] = []
	for (let i = 0; i < arraysize; i++) {
		const o = offset + i * itemSize
		if (o + itemSize > data.length) break
		let v: number
		switch (itemSize) {
			case 1:
				v = signed ? data.readInt8(o) : data.readUInt8(o)
				break
			case 2:
				v = signed ? data.readInt16LE(o) : data.readUInt16LE(o)
				break
			case 4:
				v = signed ? data.readInt32LE(o) : data.readUInt32LE(o)
				break
			default:
				v = 0
		}
		if (i < storeCount) values.push(v)
	}

	return { value: storeCount === 1 ? (values[0] ?? 0) : values, bytesRead: totalSize }
}

const PARSE_YIELD_INTERVAL = 2000

export async function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve))
}

interface MmsxlitHeader {
	mmsName: string
	functionHash: string
	schemaStart: number
	schemaEnd: number
	payloadStart: number
	payloadEnd: number
}

function findCollectionsByName(nodes: XmlNode[], name: string, result: XmlCollectionDef[] = []): XmlCollectionDef[] {
	for (const node of nodes) {
		if (node.type !== 'collection') continue
		if (node.name === name) result.push(node)
		findCollectionsByName(node.children, name, result)
	}
	return result
}

function expectedSchemaRecords(nodes: XmlNode[], result: Array<{ kind: 'COL0' | 'PR'; name: string }> = []) {
	for (const node of nodes) {
		if (node.type === 'collection') {
			result.push({ kind: 'COL0', name: node.name })
			expectedSchemaRecords(node.children, result)
		} else {
			result.push({ kind: 'PR', name: node.name })
		}
	}
	return result
}

function findMatchingPartialCollection(
	rootTree: XmlNode[],
	name: string,
	data: Buffer,
	schemaStart: number,
	schemaEnd: number,
): XmlCollectionDef | null {
	const candidates = findCollectionsByName(rootTree, name)
	if (candidates.length === 0) return null
	if (candidates.length === 1) return candidates[0]

	const actual: Array<{ kind: 'COL0' | 'PR'; name: string }> = []
	let offset = schemaStart
	while (offset < schemaEnd) {
		const record = readMmsxlitRecord(data, offset)
		if (!record || record.recordEnd > schemaEnd) return null
		actual.push({ kind: record.kind, name: record.name })
		offset = record.recordEnd
	}

	const matches = candidates.filter((candidate) => {
		const expected = expectedSchemaRecords([candidate])
		return (
			expected.length === actual.length &&
			expected.every((record, index) => record.kind === actual[index].kind && record.name === actual[index].name)
		)
	})

	if (matches.length === 1) return matches[0]
	loggerParse.warn(
		`MMSXLIT: partial root ${name} is ambiguous (${candidates.length} candidates, ${matches.length} structural matches)`,
	)
	return null
}

function parseMmsxlitHeader(data: Buffer): MmsxlitHeader | null {
	if (data.length < 8 || data.subarray(0, 7).toString('ascii') !== 'MMSXLIT') {
		return null
	}

	let offset = 8

	const mmsName = data
		.subarray(offset, offset + 36)
		.toString('ascii')
		.replace(/\0.*$/, '')
	offset += 36

	const functionHash = data
		.subarray(offset, offset + 36)
		.toString('ascii')
		.replace(/\0.*$/, '')
	offset += 36

	if (offset + 8 > data.length) return null

	const schemaSize = data.readUInt32LE(offset)
	offset += 4
	const payloadSize = data.readUInt32LE(offset)
	offset += 4

	const schemaStart = offset
	const schemaEnd = schemaStart + schemaSize
	const payloadStart = schemaEnd
	const payloadEnd = payloadStart + payloadSize

	if (schemaEnd < schemaStart || payloadEnd < payloadStart || payloadEnd > data.length) {
		return null
	}

	return { mmsName, functionHash, schemaStart, schemaEnd, payloadStart, payloadEnd }
}

export function probeProductName(mmsxlitPacket: Buffer): string | null {
	const props = decodePropsFromPacket(mmsxlitPacket)
	if (props.length < 8 || props[7].wireType !== 0x11) {
		loggerParse.warn('probeProductName: expected uint8 array in prop7, got unexpected format')
		return null
	}

	const data = props[7].data
	const header = parseMmsxlitHeader(data)
	if (!header) {
		loggerParse.warn('probeProductName: missing or malformed MMSXLIT header')
		return null
	}

	let schemaOffset = header.schemaStart
	const payloadOffset = header.payloadStart
	const maxDepth = 10

	for (let depth = 0; depth < maxDepth; depth++) {
		const rec = readMmsxlitRecord(data, schemaOffset)
		if (!rec) {
			loggerParse.warn(`probeProductName: no record at schema offset ${schemaOffset} (depth=${depth})`)
			return null
		}

		if (rec.kind === 'PR') {
			if (rec.name !== 'ProductName') {
				loggerParse.warn(
					`probeProductName: first leaf field is "${rec.name}", ` +
						`not "ProductName" — assumption doesn't hold for this blob`,
				)
				return null
			}
			const WIRE_STRING_TYPE = 0x31
			if (rec.prTypeByte !== WIRE_STRING_TYPE) {
				logDebug(
					loggerParse,
					`probeProductName: "ProductName" field ` +
						`(expected 0x${WIRE_STRING_TYPE.toString(16)} per 0x0111 wire-type numbering — MMSXLIT's own ` +
						`PR type-byte encoding is unconfirmed and may differ; proceeding on the name match)`,
				)
			}
			const itemSize = rec.prItemSize ?? 0
			const totalSize = itemSize * (rec.prArraysize ?? 1)
			if (payloadOffset + totalSize > data.length) {
				loggerParse.warn('probeProductName: value would read past end of blob')
				return null
			}
			const value = data
				.subarray(payloadOffset, payloadOffset + totalSize)
				.toString('ascii')
				.replace(/\0.*$/, '')
			logDebug(loggerParse, `probeProductName: found "${rec.name}" = "${value}" at depth=${depth}`)
			return value || null
		}

		schemaOffset = rec.recordEnd
	}

	loggerParse.warn(`probeProductName: exceeded max depth (${maxDepth}) without finding a leaf field`)
	return null
}

export function rewriteMmsxlitProductName(packet: Buffer, productName: string): Buffer {
	const rewritten = Buffer.from(packet)
	const props = decodePropsFromPacket(rewritten)
	if (props.length < 8 || props[7].wireType !== 0x11) return rewritten

	const data = props[7].data
	const header = parseMmsxlitHeader(data)
	if (!header) return rewritten

	let schemaOffset = header.schemaStart
	let payloadOffset = header.payloadStart
	while (schemaOffset < header.schemaEnd && payloadOffset <= header.payloadEnd) {
		const rec = readMmsxlitRecord(data, schemaOffset)
		if (!rec) return rewritten
		schemaOffset = rec.recordEnd
		if (rec.kind !== 'PR') continue

		const totalSize = (rec.prItemSize ?? 0) * (rec.prArraysize ?? 1)
		if (payloadOffset + totalSize > header.payloadEnd) return rewritten
		if (rec.name === 'ProductName') {
			const dataOffset = data.byteOffset - rewritten.byteOffset + payloadOffset
			rewritten.fill(0, dataOffset, dataOffset + totalSize)
			Buffer.from(productName, 'ascii').copy(rewritten, dataOffset, 0, totalSize)
			return rewritten
		}
		payloadOffset += totalSize
	}

	return rewritten
}

export type ProbedProperty = {
	productName: string | null
	manufacturerName: string | null
	firmwareVersion: string | null
	protocolVersion: string | null
}

export function probeMmsxlitProperty(mmsxlitPacket: Buffer): ProbedProperty | null {
	const props = decodePropsFromPacket(mmsxlitPacket)
	if (props.length < 8 || props[7].wireType !== 0x11) return null

	const data = props[7].data
	const header = parseMmsxlitHeader(data)
	if (!header) return null

	let schemaOffset = header.schemaStart
	let payloadOffset = header.payloadStart
	let productName: string | null = null
	let manufacturerName: string | null = null
	let firmwareVersion: string | null = null
	let protocolVersion: string | null = null

	while (schemaOffset < header.schemaEnd && payloadOffset <= header.payloadEnd) {
		const rec = readMmsxlitRecord(data, schemaOffset)
		if (!rec) break
		schemaOffset = rec.recordEnd
		if (rec.kind !== 'PR') continue

		const totalSize = (rec.prItemSize ?? 0) * (rec.prArraysize ?? 1)
		if (payloadOffset + totalSize > header.payloadEnd) break
		if (
			rec.name === 'ProductName' ||
			rec.name === 'ManufacturerName' ||
			rec.name === 'FirmwareVersion' ||
			rec.name === 'ProtocolVersion'
		) {
			const value = data
				.subarray(payloadOffset, payloadOffset + totalSize)
				.toString('ascii')
				.replace(/\0.*$/, '')
			if (rec.name === 'ProductName') productName = value || null
			if (rec.name === 'ManufacturerName') manufacturerName = value || null
			if (rec.name === 'FirmwareVersion') firmwareVersion = value || null
			if (rec.name === 'ProtocolVersion') protocolVersion = value || null
			if (productName !== null && manufacturerName !== null && firmwareVersion !== null && protocolVersion !== null)
				break
		}
		payloadOffset += totalSize
	}

	return { productName, manufacturerName, firmwareVersion, protocolVersion }
}

export async function parseMmsxlit(
	packet: Buffer,
	tag: string,
	schemaIndex: {
		getRootTree(tag: string): XmlNode[] | null
		onPartialDump?: () => void
		resolvePartialPath?: (tag: string, partialPath: string, values: MmsxlitValue[]) => string | null
	},
): Promise<MmsxlitValue[]> {
	const values: MmsxlitValue[] = []
	const props = decodePropsFromPacket(packet)

	if (props.length < 8 || props[7].wireType !== 0x11) {
		loggerParse.warn('parseMmsxlit: expected uint8 array in prop7, got unexpected format')
		return values
	}

	const data = props[7].data

	const header = parseMmsxlitHeader(data)
	if (!header) {
		loggerParse.warn('parseMmsxlit: missing or malformed MMSXLIT header')
		return values
	}
	logDebug(loggerParse, `MMSXLIT: MMS Name = "${header.mmsName}"`)
	logDebug(loggerParse, `MMSXLIT: Function Hash = "${header.functionHash}"`)
	logDebug(
		loggerParse,
		`MMSXLIT: schemaSize=${header.schemaEnd - header.schemaStart} payloadSize=${header.payloadEnd - header.payloadStart}`,
	)

	const rootTree = schemaIndex.getRootTree(tag)
	if (!rootTree) {
		loggerParse.warn(`parseMmsxlit: no schema tree found for tag ${tag}`)
		return values
	}

	const schemaPos = { offset: header.schemaStart }
	const payloadPos = { offset: header.payloadStart }
	const schemaRecordCache = new Map<XmlNode, MmsxlitRecord>()
	const firstRecord = readMmsxlitRecord(data, header.schemaStart)
	let parseTree = rootTree
	let partialRootName: string | null = null
	let partialNestedRootName: string | null = null
	let partialNestedRootIndex: number | null = null
	if (firstRecord?.kind === 'COL0' && rootTree[0]?.name !== firstRecord.name) {
		const partialRoot = findMatchingPartialCollection(
			rootTree,
			firstRecord.name,
			data,
			header.schemaStart,
			header.schemaEnd,
		)
		if (partialRoot === null) {
			loggerParse.warn(`MMSXLIT: no schema subtree found for partial root ${firstRecord.name}`)
			return values
		}
		parseTree = [partialRoot]
		partialRootName = firstRecord.name
		logDebug(loggerParse, `MMSXLIT: parsing partial subtree rooted at ${partialRootName}`)
	} else if (
		firstRecord?.kind === 'COL0' &&
		rootTree[0]?.name === firstRecord.name &&
		rootTree[0]?.type === 'collection' &&
		rootTree[0].children[0]?.type === 'collection' &&
		rootTree[0].children[0].name === firstRecord.name &&
		(() => {
			const nextRecord = readMmsxlitRecord(data, firstRecord.recordEnd)
			return nextRecord?.kind !== 'COL0' || nextRecord.name !== firstRecord.name
		})()
	) {
		parseTree = [rootTree[0].children[0]]
		partialNestedRootName = firstRecord.name
		partialNestedRootIndex = extractKey(packet).arrayIndices[0] ?? 0
		logDebug(
			loggerParse,
			`MMSXLIT: parsing partial nested subtree ${partialNestedRootName}[${partialNestedRootIndex + 1}]`,
		)
	}

	function skipUnknownSubtree(offset: number): { schemaEnd: number; payloadBytes: number } | null {
		const rec = readMmsxlitRecord(data, offset)
		if (!rec) return null
		if (rec.kind === 'PR') {
			return { schemaEnd: rec.recordEnd, payloadBytes: (rec.prItemSize ?? 1) * (rec.prArraysize ?? 1) }
		}

		const pos = rec.recordEnd
		for (;;) {
			const next = readMmsxlitRecord(data, pos)
			if (!next) return { schemaEnd: pos, payloadBytes: 0 }
			if (next.kind === 'PR') {
				const payloadBytes = (next.prItemSize ?? 1) * (next.prArraysize ?? 1)
				return { schemaEnd: next.recordEnd, payloadBytes }
			}
			const after = skipUnknownSubtree(pos)
			if (after === null) return { schemaEnd: pos, payloadBytes: 0 }
			return after
		}
	}

	async function walk(
		nodes: XmlNode[],
		pathNames: string[],
		readSchema = true,
		schemaOnly = false,
	): Promise<SchemaWalkResult> {
		let i = 0
		while (i < nodes.length) {
			const node = nodes[i]
			let rec: MmsxlitRecord | null
			if (readSchema) {
				rec = readMmsxlitRecord(data, schemaPos.offset)
				if (!rec) {
					return { ok: false, error: `expected record for "${node.name}" at offset ${schemaPos.offset}, found none` }
				}

				const expectedKind = node.type === 'collection' ? 'COL0' : 'PR'
				const maxSkips = 5
				for (let skips = 0; (rec.kind !== expectedKind || rec.name !== node.name) && skips < maxSkips; skips++) {
					loggerParse.warn(
						`MMSXLIT: unexpected ${rec.kind}${rec.name} at offset ${schemaPos.offset} where ${expectedKind}${node.name} was expected (${pathNames.join('/')}) — attempting to skip as undocumented schema element`,
					)
					const skipped = skipUnknownSubtree(schemaPos.offset)
					if (skipped === null) break
					schemaPos.offset = skipped.schemaEnd
					payloadPos.offset += skipped.payloadBytes
					const next = readMmsxlitRecord(data, schemaPos.offset)
					if (!next) break
					rec = next
				}

				if (rec.kind !== expectedKind || rec.name !== node.name) {
					return {
						ok: false,
						error: `expected ${expectedKind}${node.name} at offset ${schemaPos.offset}, got ${rec.kind}${rec.name}`,
					}
				}
				schemaRecordCache.set(node, rec)
			} else {
				rec = schemaRecordCache.get(node) ?? null
				if (!rec) {
					return { ok: false, error: `no cached schema record for "${node.name}" on repeated array iteration` }
				}
			}

			if (node.type === 'collection') {
				if (readSchema) {
					schemaPos.offset = rec.recordEnd
				}

				if (node.children.length > 0) {
					const childPath = [...pathNames, node.name]
					const iterCount = rec.colArraysize ?? node.arraysize
					const iterPayloadSize = rec.colDatasize ?? 0
					const payloadInstances =
						iterPayloadSize > 0 ? Math.floor((header!.payloadEnd - payloadPos.offset) / iterPayloadSize) : iterCount
					const availableCount = Math.min(iterCount, payloadInstances)
					for (let arrIdx = 0; arrIdx < availableCount; arrIdx++) {
						const iterPath = iterCount > 1 ? [...childPath.slice(0, -1), `${node.name}[${arrIdx + 1}]`] : childPath
						const beforeOffset = payloadPos.offset
						const result = await walk(node.children, iterPath, readSchema && arrIdx === 0, schemaOnly)
						if (!result.ok) return result
						if (iterPayloadSize > 0) {
							payloadPos.offset = beforeOffset + iterPayloadSize
						}
					}
				}
			} else {
				if (readSchema) {
					schemaPos.offset = rec.recordEnd
				}

				if (rec.prItemSize === 0) {
					const prevNode = i > 0 ? nodes[i - 1] : null
					const prevRec = prevNode?.type === 'parameter' ? schemaRecordCache.get(prevNode) : null
					const prevWasBit = prevRec?.prItemSize === 0

					if (!prevWasBit) {
						let groupSize = 0
						let j = i
						while (j < nodes.length && nodes[j].type === 'parameter') {
							const sibRec = schemaRecordCache.get(nodes[j])
							if ((sibRec?.prItemSize ?? -1) !== 0) break
							groupSize++
							j++
						}
						const packedBytes = Math.ceil(groupSize / 8)
						let packedVal = 0
						for (let b = 0; b < packedBytes && payloadPos.offset + b < data.length; b++) {
							packedVal |= data.readUInt8(payloadPos.offset + b) << (b * 8)
						}
						payloadPos.offset += packedBytes

						for (let b = 0; b < groupSize; b++) {
							const sibNode = nodes[i + b]
							if (!sibNode) break
							const sibPath = [...pathNames, sibNode.name].join('.')
							values.push({
								path: sibPath,
								value: (packedVal >> b) & 1,
								payloadOffset: payloadPos.offset - packedBytes,
								payloadBytes: packedBytes,
								bitIndex: b,
							})
							if (b > 0 && readSchema) {
								const sibRec = readMmsxlitRecord(data, schemaPos.offset)
								if (sibRec) {
									schemaRecordCache.set(sibNode, sibRec)
									schemaPos.offset = sibRec.recordEnd
								}
							}
						}
						i += groupSize
						continue
					}
				} else {
					const valueOffset = payloadPos.offset
					const { value, bytesRead } = readPayloadValue(data, payloadPos.offset, rec, node.paramType, node.arraysize)
					payloadPos.offset += bytesRead
					const path = [...pathNames, node.name].join('.')
					if (Array.isArray(value)) {
						for (let vi = 0; vi < value.length; vi++) {
							values.push({
								path: `${path}[${vi + 1}]`,
								value: value[vi],
								payloadOffset: valueOffset + vi * (rec.prItemSize ?? 1),
								payloadBytes: rec.prItemSize,
							})
						}
					} else {
						values.push({
							path,
							value,
							payloadOffset: valueOffset,
							payloadBytes: bytesRead,
						})
					}
				}
			}
			if (values.length % PARSE_YIELD_INTERVAL === 0) {
				await yieldToEventLoop()
			}
			i++
		}
		return { ok: true }
	}

	const walkResult = await walk(parseTree, [])
	if (!walkResult.ok) {
		loggerParse.warn(`MMSXLIT: schema walk failed for ${tag}: ${walkResult.error}`)
		return values
	}

	if (schemaPos.offset !== header.schemaEnd) {
		loggerParse.warn(
			`MMSXLIT: schema walk ended at offset ${schemaPos.offset}, expected ${header.schemaEnd} ` +
				`(consumed ${schemaPos.offset - header.schemaStart} of ${header.schemaEnd - header.schemaStart} bytes)`,
		)
	}
	if (payloadPos.offset !== header.payloadEnd) {
		loggerParse.warn(
			`MMSXLIT: payload walk ended at offset ${payloadPos.offset}, expected ${header.payloadEnd} ` +
				`(consumed ${payloadPos.offset - header.payloadStart} of ${header.payloadEnd - header.payloadStart} bytes)`,
		)
	}

	if (partialRootName !== null || partialNestedRootName !== null) schemaIndex.onPartialDump?.()

	if (tag === 'MSUP' && partialRootName === 'IOUnit') {
		// The Setup dump addresses one mounted unit. Several Setup branches contain IOUnit.
		const root = rootTree[0]
		if (
			props[3]?.data.length !== 2 ||
			props[3].data.readUInt16BE(0) !== 2 ||
			props[4]?.wireType !== 0x14 ||
			props[4].data.length !== 8 ||
			props[5]?.wireType !== 0x14 ||
			props[5].data.length !== 8
		) {
			loggerParse.warn('MMSXLIT: invalid MSUP IOUnit address')
			return []
		}
		const { collectionIndices, arrayIndices } = extractKey(packet)
		const parent = root?.type === 'collection' ? root.children[collectionIndices[0]] : undefined
		const unit = parent?.type === 'collection' ? parent.children[collectionIndices[1]] : undefined
		const slot = arrayIndices[1] + 1
		if (
			root.name !== 'Setup' ||
			parent?.name !== 'DanteRemoteControl' ||
			arrayIndices[0] !== 0 ||
			unit?.type !== 'collection' ||
			unit !== parseTree[0] ||
			slot > unit.arraysize ||
			firstRecord?.colArraysize !== 1
		) {
			loggerParse.warn('MMSXLIT: unexpected MSUP IOUnit address or size')
			return []
		}
		const prefix = `Setup.DanteRemoteControl.IOUnit[${slot}]`
		for (const entry of values) entry.path = prefix + entry.path.slice(partialRootName.length)
		logDebug(loggerParse, `MMSXLIT: resolved partial MSUP to ${prefix}`)
	} else if (partialRootName !== null) {
		if (tag !== 'MMIX') {
			loggerParse.warn(`MMSXLIT: partial ${tag}/${partialRootName} instance resolution is not implemented`)
			return []
		}
		if (partialRootName === 'InputChannel') {
			const packetChannelIndex = extractKey(packet).arrayIndices[0]
			const channel = packetChannelIndex !== undefined ? packetChannelIndex + 1 : 0
			if (channel < 1) {
				loggerParse.warn('MMSXLIT: partial MMIX InputChannel has no channel array index')
				return []
			}
			const functionName = rootTree[0]?.name ?? header.mmsName
			for (const entry of values) {
				entry.path = `${functionName}.${entry.path.replace(/^InputChannel\b/, `InputChannel[${channel}]`)}`
			}
			logDebug(loggerParse, `MMSXLIT: resolved partial MMIX InputChannel to channel ${channel}`)
		} else {
			const props = decodePropsFromPacket(packet)
			const partialPath = props[4]?.wireType === 0x31 ? propToString(props[4]).replace(/\//g, '.') : partialRootName
			const resolvedPath = schemaIndex.resolvePartialPath?.(tag, partialPath, values) ?? null
			if (resolvedPath === null) {
				loggerParse.warn(`MMSXLIT: could not resolve partial ${tag}/${partialPath} instance`)
				return []
			}
			for (const entry of values) {
				entry.path = `${resolvedPath}${entry.path.slice(partialRootName.length)}`
			}
			logDebug(loggerParse, `MMSXLIT: resolved partial ${tag}/${partialPath} to ${resolvedPath}`)
		}
	}

	if (partialNestedRootName !== null && partialNestedRootIndex !== null) {
		const rootName = rootTree[0]?.name ?? header.mmsName
		for (const entry of values) {
			entry.path = `${rootName}.${partialNestedRootName}[${partialNestedRootIndex + 1}]${entry.path.slice(partialNestedRootName.length)}`
		}
	}

	logDebug(loggerParse, `MMSXLIT: parsed ${values.length} values for ${tag} (${header.mmsName})`)

	return values
}
