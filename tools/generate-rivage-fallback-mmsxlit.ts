/**
 * Extract Rivage MMSXLIT packets from a Wireshark PCAP/PCAPNG capture.
 *
 * Usage:
 *   node --experimental-strip-types tools/generate-rivage-fallback-mmsxlit.ts \
 *     --pcap capture.pcapng --out schema/Rivage-Default.json
 *
 * The capture must contain the Rivage Editor TCP connection. tcpdump is used
 * to read the capture because this repository intentionally has no pcap
 * runtime dependency. The extracted cache uses the same format as the normal
 * runtime <model>-mmsxlit.json cache.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

type Cache = Record<string, Record<string, string>>
type Segment = { sequence: number; data: Buffer }

const FUNCTION_TO_TAG: Record<string, string> = {
	Property: 'MPRO',
	Backup: 'MBKU',
	ConsoleSetup: 'MCST',
	ConsoleStatus: 'MCSS',
	ConsoleVolatile: 'MCSV',
	Mixing: 'MMIX',
	Overlay: 'MOVR',
	PremiumRack: 'MPR',
	Processing: 'MPRC',
	RemoteInfo: 'MREM',
	Setup: 'MSUP',
	Status: 'MSTS',
	Volatile: 'MVOL',
	PresetInfo: 'MPST',
	PresetList: 'MPSL',
	SceneInfo: 'MSCN',
	SceneList: 'MSCL',
	SceneStatus: 'MSCS',
	ProjectInfo: 'MPRJ',
}

const TCPDUMP = '/usr/sbin/tcpdump'

function argument(name: string): string {
	const index = process.argv.indexOf(name)
	const value = index >= 0 ? process.argv[index + 1] : undefined
	if (!value) throw new Error(`Missing ${name}`)
	return value
}

function parseTcpdumpPackets(output: string): Buffer[] {
	const packets: Buffer[] = []
	let current: number[] = []

	function finish(): void {
		if (current.length > 0) packets.push(Buffer.from(current))
		current = []
	}

	for (const line of output.split('\n')) {
		if (/^\d+\.\d+ IP /.test(line)) {
			finish()
			continue
		}
		const match = line.match(/^\s*0x[0-9a-f]+:\s+((?:[0-9a-f]{4}\s+)*[0-9a-f]{2,4})/i)
		if (!match) continue
		for (const word of match[1].trim().split(/\s+/)) {
			for (let offset = 0; offset < word.length; offset += 2) current.push(parseInt(word.slice(offset, offset + 2), 16))
		}
	}
	finish()
	return packets
}

function extractTcpSegment(packet: Buffer): {
	source: string
	destination: string
	sequence: number
	data: Buffer
} | null {
	// tcpdump may include an Ethernet header, or may expose the IP packet
	// directly. Find the IPv4 header rather than depending on the link type.
	let ipOffset = -1
	for (let offset = 0; offset + 20 <= packet.length; offset++) {
		if (packet[offset] >> 4 !== 4 || packet[offset + 9] !== 6) continue
		const headerLength = (packet[offset] & 0x0f) * 4
		if (offset + headerLength + 20 > packet.length) continue
		ipOffset = offset
		break
	}
	if (ipOffset < 0) return null

	const ipHeaderLength = (packet[ipOffset] & 0x0f) * 4
	const ipTotalLength = packet.readUInt16BE(ipOffset + 2)
	const tcpOffset = ipOffset + ipHeaderLength
	const tcpHeaderLength = (packet[tcpOffset + 12] >> 4) * 4
	const source = `${packet[ipOffset + 12]}.${packet[ipOffset + 13]}.${packet[ipOffset + 14]}.${packet[ipOffset + 15]}:${packet.readUInt16BE(tcpOffset)}`
	const destination = `${packet[ipOffset + 16]}.${packet[ipOffset + 17]}.${packet[ipOffset + 18]}.${packet[ipOffset + 19]}:${packet.readUInt16BE(tcpOffset + 2)}`
	const sequence = packet.readUInt32BE(tcpOffset + 4)
	const dataStart = tcpOffset + tcpHeaderLength
	const dataEnd = Math.min(packet.length, ipOffset + ipTotalLength)
	return { source, destination, sequence, data: packet.subarray(dataStart, dataEnd) }
}

function reassemble(segments: Segment[]): Buffer {
	const ordered = [...segments].sort((a, b) => a.sequence - b.sequence)
	let output = Buffer.alloc(0)
	let nextSequence: number | null = null
	for (const segment of ordered) {
		if (segment.data.length === 0) continue
		if (nextSequence === null) {
			nextSequence = segment.sequence
			output = Buffer.from(segment.data)
			nextSequence += segment.data.length
			continue
		}
		if (segment.sequence >= nextSequence) {
			if (segment.sequence > nextSequence) continue
			output = Buffer.concat([output, segment.data])
			nextSequence += segment.data.length
			continue
		}
		const overlap = nextSequence - segment.sequence
		if (overlap < segment.data.length) {
			const tail = segment.data.subarray(overlap)
			output = Buffer.concat([output, tail])
			nextSequence += tail.length
		}
	}
	return output
}

function extractFrames(stream: Buffer): Buffer[] {
	const frames: Buffer[] = []
	for (let offset = 0; offset + 8 <= stream.length;) {
		if (stream[offset] !== 0x4d || (stream[offset + 1] !== 0x01 && stream[offset + 1] !== 0x02)) {
			offset++
			continue
		}
		const payloadLength = stream.readUInt32BE(offset + 4)
		const end = offset + 8 + payloadLength
		if (payloadLength > 0 && end <= stream.length) {
			frames.push(stream.subarray(offset, end))
			offset = end
		} else {
			offset++
		}
	}
	return frames
}

function buildPacket(tag: string, payload: Buffer): Buffer {
	const header = Buffer.alloc(8)
	Buffer.from(tag, 'ascii').copy(header, 0, 0, 4)
	header.writeUInt32BE(payload.length, 4)
	return Buffer.concat([header, payload])
}

function decodePropsFromPacket(packet: Buffer): Array<{ wireType: number; itemCount: number; data: Buffer }> {
	const props: Array<{ wireType: number; itemCount: number; data: Buffer }> = []
	let offset = 8
	if (packet[offset] !== 0x11) return props
	offset += 8
	if (offset >= packet.length) return props
	const propCount = packet[offset++]
	for (let i = 0; i < propCount; i++) {
		if (offset + 5 > packet.length) break
		const wireType = packet[offset++]
		const itemCount = packet.readUInt32BE(offset)
		offset += 4
		const fieldSize = wireType & 0x0f
		const dataLength = itemCount * fieldSize
		if (offset + dataLength > packet.length) break
		props.push({ wireType, itemCount, data: packet.subarray(offset, offset + dataLength) })
		offset += dataLength
	}
	return props
}

function findMmsxlitPacket(frame: Buffer): { functionName: string; packet: Buffer; hash: string } | null {
	const props = decodePropsFromPacket(frame)
	const functionName = props[1]?.data.toString('ascii').replace(/\0.*$/, '')
	const data = props[7]?.data
	if (!functionName || !data || data.subarray(0, 7).toString('ascii') !== 'MMSXLIT' || data.length < 80) return null
	const hash = data.subarray(44, 80).toString('ascii').replace(/\0.*$/, '')
	if (!hash) return null
	const tag = FUNCTION_TO_TAG[functionName]
	if (!tag) return null
	return { functionName, packet: buildPacket(tag, frame.subarray(8)), hash }
}

function main(): void {
	const pcapPath = resolve(argument('--pcap'))
	const outputPath = resolve(argument('--out'))
	if (!existsSync(pcapPath)) throw new Error(`Capture does not exist: ${pcapPath}`)
	if (existsSync(outputPath) && !process.argv.includes('--force')) throw new Error(`Output exists: ${outputPath}`)

	const tcpdump = execFileSync(TCPDUMP, ['-r', pcapPath, '-nn', '-tt', '-XX', '-s', '0', 'tcp port 49472'], {
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'ignore'],
	})
	const streams = new Map<string, Segment[]>()
	for (const packet of parseTcpdumpPackets(tcpdump)) {
		const segment = extractTcpSegment(packet)
		if (!segment || segment.data.length === 0) continue
		const key = `${segment.source}>${segment.destination}`
		const values = streams.get(key) ?? []
		values.push({ sequence: segment.sequence, data: segment.data })
		streams.set(key, values)
	}

	const output: Cache = {}
	const seen = new Set<string>()
	for (const segments of streams.values()) {
		for (const frame of extractFrames(reassemble(segments))) {
			const extracted = findMmsxlitPacket(frame)
			if (!extracted) continue
			const key = `${FUNCTION_TO_TAG[extracted.functionName]}:${extracted.hash}`
			if (seen.has(key)) continue
			seen.add(key)
			const tag = FUNCTION_TO_TAG[extracted.functionName]
			if (!tag) continue
			output[tag] ??= {}
			output[tag][extracted.hash] = extracted.packet.toString('hex')
		}
	}

	if (Object.keys(output).length === 0) throw new Error('No Rivage MMSXLIT blobs were found in the capture')
	writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8')
	const blobCount = Object.values(output).reduce((count, variants) => count + Object.keys(variants).length, 0)
	console.log(`Wrote ${blobCount} MMSXLIT blobs across ${Object.keys(output).length} tags to ${outputPath}`)
}

main()
