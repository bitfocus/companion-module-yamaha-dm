import {
	HEADER_LENGTH,
	ROOT_LIST_MARKER,
	RR_ACKNOWLEDGER,
	RR_INITIATOR,
	WIRE_UINT8,
	WIRE_INT8,
	WIRE_UINT16,
	WIRE_INT16,
	WIRE_UINT32,
	WIRE_INT32,
	WIRE_STRING,
	FLAG_EEVT_CALL,
	FLAG_PARAMETER_CHANGE,
	EEVT_KEEPALIVE,
	FLAG_LIBRARY_ANNOUNCE,
	FLAG_LIBRARY_REQUEST,
	FLAG_LIBRARY_FILE,
} from './protocol.js'

export function buildPacket(tag: string, payload: Buffer): Buffer {
	const header = Buffer.alloc(HEADER_LENGTH)
	Buffer.from(tag.slice(0, 4).padEnd(4, '\0'), 'ascii').copy(header, 0)
	header.writeUInt32BE(payload.length, 4)
	return Buffer.concat([header, payload])
}

export function splitPackets(buffer: Buffer): { packets: Buffer[]; remainder: Buffer } {
	const packets: Buffer[] = []
	let offset = 0

	while (buffer.length - offset >= HEADER_LENGTH) {
		const payloadLength = buffer.readUInt32BE(offset + 4)
		const totalLength = HEADER_LENGTH + payloadLength
		if (buffer.length - offset < totalLength) break
		packets.push(buffer.subarray(offset, offset + totalLength))
		offset += totalLength
	}

	return { packets, remainder: buffer.subarray(offset) }
}

export function buildRootList(flag: number, rr: number, props: Buffer[]): Buffer {
	const propsBuffer = Buffer.concat(props)
	const payloadLength = 4 + propsBuffer.length
	const buf = Buffer.allocUnsafe(5 + payloadLength)
	buf[0] = ROOT_LIST_MARKER
	buf.writeUInt32BE(payloadLength, 1)
	buf.writeUInt16BE(flag, 5)
	buf[7] = rr
	buf[8] = props.length
	propsBuffer.copy(buf, 9)
	return buf
}

export function encodeUint8(val: number): Buffer {
	const buf = Buffer.allocUnsafe(6)
	buf[0] = WIRE_UINT8
	buf.writeUInt32BE(1, 1)
	buf[5] = val & 0xff
	return buf
}

export function encodeInt8(val: number): Buffer {
	const buf = Buffer.allocUnsafe(6)
	buf[0] = WIRE_INT8
	buf.writeUInt32BE(1, 1)
	buf.writeInt8(val, 5)
	return buf
}

export function encodeUint16(val: number): Buffer {
	const buf = Buffer.allocUnsafe(7)
	buf[0] = WIRE_UINT16
	buf.writeUInt32BE(1, 1)
	buf.writeUInt16BE(val & 0xffff, 5)
	return buf
}

export function encodeInt16(val: number): Buffer {
	const buf = Buffer.allocUnsafe(7)
	buf[0] = WIRE_INT16
	buf.writeUInt32BE(1, 1)
	buf.writeInt16BE(val, 5)
	return buf
}

export function encodeUint32(val: number): Buffer {
	const buf = Buffer.allocUnsafe(9)
	buf[0] = WIRE_UINT32
	buf.writeUInt32BE(1, 1)
	buf.writeUInt32BE(val >>> 0, 5)
	return buf
}

export function encodeInt32(val: number): Buffer {
	const buf = Buffer.allocUnsafe(9)
	buf[0] = WIRE_INT32
	buf.writeUInt32BE(1, 1)
	buf.writeInt32BE(val, 5)
	return buf
}

export function encodeString(str: string): Buffer {
	const strBytes = Buffer.from(str, 'ascii')
	const itemCount = strBytes.length + 1
	const buf = Buffer.allocUnsafe(5 + itemCount)
	buf[0] = WIRE_STRING
	buf.writeUInt32BE(itemCount, 1)
	strBytes.copy(buf, 5)
	buf[5 + strBytes.length] = 0x00
	return buf
}

export function encodeByteArray(data: Buffer): Buffer {
	const buf = Buffer.allocUnsafe(5 + data.length)
	buf[0] = WIRE_UINT8
	buf.writeUInt32BE(data.length, 1)
	data.copy(buf, 5)
	return buf
}

export function buildEevtRequest(method: string, args: string): Buffer {
	return buildEevtRequestWithRr(method, args, RR_INITIATOR)
}

export function buildEevtRequestWithRr(method: string, args: string, rr: number): Buffer {
	return buildPacket(
		'EEVT',
		buildRootList(FLAG_EEVT_CALL, rr, [
			encodeUint32(0x2001),
			encodeUint32(0),
			encodeString(method),
			encodeString(args),
		]),
	)
}

export function buildEevtReply(incoming: Buffer): Buffer {
	const reply = Buffer.from(incoming)
	reply[15] = RR_ACKNOWLEDGER
	return reply
}

export function buildKeepalivePacket(): Buffer {
	return buildEevtRequest(EEVT_KEEPALIVE, '')
}

/** Build the LibraryU file request observed in the DM7 Editor sync. */
function getLibraryPacketFilename(filename: string, namespace: string): string {
	if (namespace === 'LibraryU') return filename.includes('/') ? filename : `CHInput/${filename}`
	return filename.split('/').pop() ?? filename
}

export function buildLibraryURequest(filename: string, namespace = 'LibraryU', packetTag = 'd020'): Buffer {
	const path = getLibraryPacketFilename(filename, namespace)
	return buildPacket(
		packetTag,
		buildRootList(FLAG_LIBRARY_FILE, RR_ACKNOWLEDGER, [
			encodeUint32(0),
			encodeUint32(0xf1),
			encodeString(namespace),
			encodeString(path),
		]),
	)
}

/** Request the first content chunk after library-file metadata. */
export function buildLibraryUContentRequest(
	filename: string,
	namespace = 'LibraryU',
	offset = 0,
	chunkLength = 0x800,
	packetTag = 'd020',
): Buffer {
	const path = getLibraryPacketFilename(filename, namespace)
	return buildPacket(
		packetTag,
		buildRootList(0x0203, RR_ACKNOWLEDGER, [
			encodeUint32(0),
			encodeUint32(0xf1),
			encodeString(namespace),
			encodeString(path),
			encodeUint32(offset),
			encodeUint32(chunkLength),
		]),
	)
}

/** Build a library capability announcement or acknowledgement. */
export function buildLibraryAnnouncement(tag: string, name: string, rr = RR_INITIATOR): Buffer {
	const flag = rr === RR_INITIATOR ? FLAG_LIBRARY_REQUEST : FLAG_LIBRARY_ANNOUNCE
	return buildPacket(tag, buildRootList(flag, rr, [encodeUint32(0), encodeUint32(0xf0), encodeString(name)]))
}

function buildEditorPropertyParameter(value: string | number, propertyIndex: number): Buffer {
	const collectionIndices = Buffer.allocUnsafe(5 + 3 * 4)
	collectionIndices[0] = WIRE_UINT32
	collectionIndices.writeUInt32BE(3, 1)
	collectionIndices.writeUInt32BE(0, 5)
	collectionIndices.writeUInt32BE(2, 9)
	collectionIndices.writeUInt32BE(propertyIndex, 13)
	const arrayIndices = Buffer.allocUnsafe(5 + 3 * 4)
	arrayIndices[0] = WIRE_UINT32
	arrayIndices.writeUInt32BE(3, 1)
	arrayIndices.writeUInt32BE(0, 5)
	arrayIndices.writeUInt32BE(0, 9)
	arrayIndices.writeUInt32BE(0, 13)
	return buildPacket(
		'MPRO',
		buildRootList(FLAG_PARAMETER_CHANGE, RR_INITIATOR, [
			encodeUint8(0),
			encodeString('Property'),
			encodeString('Property'),
			encodeUint16(3),
			collectionIndices,
			arrayIndices,
			encodeUint32(0xa1),
			typeof value === 'string' ? encodeString(value) : encodeUint32(value),
		]),
	)
}

/** Set the client identity used by the Editor-to-mixer sync handshake. */
export function buildEditorClientTypePacket(): Buffer {
	return buildEditorPropertyParameter('Editor', 0)
}

/** Set the client synchronization direction used by the Editor-to-mixer handshake. */
export function buildEditorSyncDirectionPacket(value: number): Buffer {
	return buildEditorPropertyParameter(value, 1)
}

export function buildMmsxlitDumpPacket(
	tag: string,
	mmsName: string,
	mmsxlit: Buffer,
	destinationChannelIndex = 0,
): Buffer {
	const indexedDepth = tag === 'MPRC' ? 3 : 1
	// MPRC's successful channel-5 packet uses the Processing collection
	// [0,0,1]; the destination channel is carried by its array indices.
	const collectionIndices = tag === 'MPRC' ? [0, 0, 1] : [0]
	const arrayIndices = tag === 'MPRC' ? [0, destinationChannelIndex, 0] : [destinationChannelIndex]
	const indices = Buffer.allocUnsafe(5 + indexedDepth * 4)
	indices[0] = WIRE_UINT32
	indices.writeUInt32BE(indexedDepth, 1)
	for (let i = 0; i < indexedDepth; i++) indices.writeUInt32BE(collectionIndices[i], 5 + i * 4)
	const arrayIndexBuffer = Buffer.allocUnsafe(5 + indexedDepth * 4)
	arrayIndexBuffer[0] = WIRE_UINT32
	arrayIndexBuffer.writeUInt32BE(indexedDepth, 1)
	for (let i = 0; i < indexedDepth; i++) arrayIndexBuffer.writeUInt32BE(arrayIndices[i], 5 + i * 4)
	return buildPacket(
		tag,
		buildRootList(0x0114, RR_INITIATOR, [
			encodeUint16(0),
			encodeString(mmsName),
			encodeString(mmsName),
			encodeUint16(indexedDepth),
			indices,
			arrayIndexBuffer,
			encodeUint32(0xa0),
			encodeByteArray(mmsxlit),
			encodeByteArray(Buffer.alloc(0)),
		]),
	)
}

export function getPacketTag(packet: Buffer): string {
	return packet.subarray(0, 4).toString('ascii').replace(/\0/g, '')
}

export function buildParameterChangePacket(
	tag: string,
	functionName: string,
	collectionIndices: number[],
	arrayIndices: number[],
	value: number | string,
	wireType: number,
	magic = 0xa1,
	preamble?: { wireType: number; value: number },
): Buffer {
	const depth = collectionIndices.length
	const packetPreamble =
		preamble ?? (magic === 0xa0 ? { wireType: WIRE_UINT16, value: 0 } : { wireType: WIRE_UINT8, value: 0 })

	const colBuf = Buffer.allocUnsafe(5 + depth * 4)
	colBuf[0] = WIRE_UINT32
	colBuf.writeUInt32BE(depth, 1)
	for (let i = 0; i < depth; i++) colBuf.writeUInt32BE(collectionIndices[i], 5 + i * 4)

	const arrBuf = Buffer.allocUnsafe(5 + depth * 4)
	arrBuf[0] = WIRE_UINT32
	arrBuf.writeUInt32BE(depth, 1)
	for (let i = 0; i < depth; i++) arrBuf.writeUInt32BE(arrayIndices[i], 5 + i * 4)

	let valueBuf: Buffer
	if (typeof value === 'string') {
		valueBuf = encodeString(value)
	} else {
		switch (wireType) {
			case WIRE_UINT8:
				valueBuf = encodeUint8(value)
				break
			case WIRE_INT8:
				valueBuf = encodeInt8(value)
				break
			case WIRE_UINT16:
				valueBuf = encodeUint16(value)
				break
			case WIRE_INT16:
				valueBuf = encodeInt16(value)
				break
			case WIRE_INT32:
				valueBuf = encodeInt32(value)
				break
			default:
				valueBuf = encodeUint32(value)
				break
		}
	}

	return buildPacket(
		tag,
		buildRootList(FLAG_PARAMETER_CHANGE, RR_INITIATOR, [
			packetPreamble.wireType === WIRE_UINT16 ? encodeUint16(packetPreamble.value) : encodeUint8(packetPreamble.value),
			encodeString(functionName),
			encodeString(functionName),
			encodeUint16(depth),
			colBuf,
			arrBuf,
			encodeUint32(magic),
			valueBuf,
		]),
	)
}

export function clearTimer(ref: NodeJS.Timeout | null): null {
	if (ref !== null) clearTimeout(ref)
	return null
}

export function clearInterval_(ref: NodeJS.Timeout | null): null {
	if (ref !== null) clearInterval(ref)
	return null
}
