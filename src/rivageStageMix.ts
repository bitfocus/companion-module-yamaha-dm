import {
	buildPacket,
	buildRootList,
	encodeInt32,
	encodeUint32,
	encodeUint16,
	encodeString,
	getPacketTag,
} from './packet.js'
import { decodePropsFromPacket, extractValue, propToString } from './parsing.js'
import { FLAG_PARAMETER_CHANGE, RR_INITIATOR, type FunctionTag } from './protocol.js'

// Only the engine and console namespaces have matching local schemas.
// The intermediate rack/device addresses reuse suffixes across multiple units.
const domains: [string, string, number][] = [
	['MPRO', 'Property', 0x4d010159],
	['MCSS', 'ConsoleStatus', 0x4d030153],
	['MPSL', 'PresetList', 0x4d010154],
	['MPST', 'PresetInfo', 0x4d010145],
	['MSCL', 'SceneList', 0x4d01014c],
	['MSCN', 'SceneInfo', 0x4d01014e],
	['MREM', 'RemoteInfo', 0x4d01015a],
	['MOVR', 'Overlay', 0x4d01014f],
	['MBKU', 'Backup', 0x4d010142],
	['MVOL', 'Volatile', 0x4d010156],
	['MSTS', 'Status', 0x4d010153],
	['MSUP', 'Setup', 0x4d010155],
	['MPR', 'PremiumRack', 0x4d010152],
	['MPRC', 'Processing', 0x4d010150],
	['MMIX', 'Mixing', 0x4d01014d],
	['MCST', 'ConsoleSetup', 0x4d030155],
]
export const stageMixFunctions: FunctionTag[] = domains.map(([tag, name]) => ({ tag, name }))
export const wireTags = new Map(domains.map(([tag, , id]) => [tag, id]))
export const localTags = new Map(domains.map(([tag, , id]) => [id, tag]))

function change(tag: string, fn: string, path: string, indices: Buffer, magic: number, value: Buffer): Buffer {
	const array = Buffer.alloc(5 + indices.length)
	array[0] = 0x14
	array.writeUInt32BE(indices.length / 4, 1)
	indices.copy(array, 5)
	return buildPacket(
		tag,
		buildRootList(FLAG_PARAMETER_CHANGE, RR_INITIATOR, [
			encodeUint16(0),
			encodeString(fn),
			encodeString(fn),
			encodeUint16(indices.length / 4),
			encodeString(path),
			array,
			encodeUint32(magic),
			value,
		]),
	)
}

export function encodeStageMix(packet: Buffer, path?: string): Buffer | null {
	const tag = getPacketTag(packet)
	if (tag === 'EEVT') {
		const out = Buffer.from(packet)
		if (out[15] === RR_INITIATOR && out.length >= 26) out.writeUInt32BE(0, 22)
		return out
	}
	const id = wireTags.get(tag)
	if (id === undefined) return null
	let out: Buffer
	if (packet.readUInt16BE(13) === FLAG_PARAMETER_CHANGE) {
		if (!path) return null
		const props = decodePropsFromPacket(packet)
		const value = extractValue(packet)
		const encoded =
			typeof value === 'string'
				? encodeString(value)
				: props[7].wireType >> 4 === 2
					? encodeInt32(Number(value))
					: encodeUint32(Number(value))
		out = change(
			tag,
			propToString(props[1]),
			path.replace(/\[\d+\]/g, '').replaceAll('.', '/'),
			props[5].data,
			0xa0,
			encoded,
		)
	} else out = Buffer.from(packet)
	out.writeUInt32BE(id)
	return out
}

export function decodeStageMix(packet: Buffer): Buffer[] {
	if (packet.length < 17) return []
	if (getPacketTag(packet) === 'EEVT') return [packet]
	const tag = localTags.get(packet.readUInt32BE())
	if (!tag) return []
	if (packet.readUInt16BE(13) !== 0x0117) return [buildPacket(tag, packet.subarray(8))]
	// Bulk values use little-endian storage, unlike the scalar network fields.
	const props = decodePropsFromPacket(packet)
	if (props.length !== 9 || props[4].wireType !== 0x31) return []
	const first = props[5].data,
		last = props[6].data,
		flags = props[7],
		values = props[8]
	const size = values.wireType & 15,
		kind = values.wireType >> 4
	if (
		![1, 2, 4].includes(size) ||
		![1, 2].includes(kind) ||
		first.length !== last.length ||
		first.length % 4 ||
		flags.wireType !== 0x14 ||
		flags.itemCount !== values.itemCount
	)
		return []
	let axis = -1
	for (let i = 0; i < first.length; i += 4) {
		const span = last.readUInt32BE(i) - first.readUInt32BE(i)
		if (!span) continue
		if (axis !== -1 || span + 1 !== values.itemCount) return []
		axis = i
	}
	if (axis < 0 && values.itemCount !== 1) return []
	const fn = propToString(props[1]),
		path = propToString(props[4])
	return Array.from({ length: values.itemCount }, (_, i) => {
		const indices = Buffer.from(first)
		if (axis >= 0) indices.writeUInt32BE(first.readUInt32BE(axis) + i, axis)
		const value =
			kind === 2
				? encodeInt32(values.data.readIntLE(i * size, size))
				: encodeUint32(values.data.readUIntLE(i * size, size))
		return change(tag, fn, path, indices, flags.data.readUInt32BE(i * 4), value)
	})
}
