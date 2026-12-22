import { decodePropsFromPacket, parseMmsxlit, type MmsxlitValue } from './parsing.js'
import type { SchemaLoader } from './schemaLoader.js'

// Editor can supply a newer Setup than the last console Status. Only fill empty
// Rio slots and routes in a private copy of the outgoing Status packet.
export async function prepareRioStatus(setup: Buffer, status: Buffer, schema: SchemaLoader): Promise<Buffer> {
	const index = { getRootTree: (tag: string) => schema.getRootTreeAsXml(tag) }
	const mounts = await parseMmsxlit(setup, 'MSUP', index)
	const units = new Map(
		mounts.filter((e) => e.path.startsWith('Setup.DanteRemoteControl.IOUnit[')).map((e) => [e.path, e.value]),
	)
	const model = 'Rio3224-D3'
	const mounted = mounts
		.filter((e) => e.path.endsWith('.ModelName') && e.value === model)
		.map((e) => e.path.slice('Setup.'.length, -'.ModelName'.length))
		.filter((path) => units.get(`Setup.${path}.DeviceMount`) === 1)
	if (mounted.length < 2) return status
	const entries = await parseMmsxlit(status, 'MSTS', index)
	const fields = new Map(entries.map((e) => [e.path, e]))
	const read = (unit: string, key: string) => fields.get(`Status.${unit}.${key}`)?.value
	const donor = mounted.find(
		(unit) =>
			read(unit, 'ProductType') === model &&
			read(unit, 'AnalogInNum') === 32 &&
			read(unit, 'InputPort[1].HAAvailability') === 1,
	)
	if (!donor) return status
	const result = Buffer.from(status)
	const payload = decodePropsFromPacket(result)[7].data
	function write(field: MmsxlitValue | undefined, value: string | number | undefined): void {
		if (!field || value === undefined) return
		const { payloadOffset: pos, payloadBytes: size, bitIndex } = field
		if (pos === undefined || !size || pos + size > payload.length) throw new Error('Invalid Status field bounds')
		if (typeof value === 'string') {
			payload.fill(0, pos, pos + size)
			payload.write(value, pos, size - 1, 'utf8')
		} else if (bitIndex !== undefined) {
			const offset = pos + Math.floor(bitIndex / 8)
			const mask = 1 << (bitIndex % 8)
			payload[offset] = value ? payload[offset] | mask : payload[offset] & ~mask
		} else payload.writeUIntLE(value, pos, size)
	}
	for (const unit of mounted) {
		if (read(unit, 'ProductType') !== '' || read(unit, 'AnalogInNum') !== 0) continue
		const dest = (key: string) => fields.get(`Status.${unit}.${key}`)
		for (const key of [
			'ProductType',
			'InPortNum',
			'OutPortNum',
			'AnalogInNum',
			'AnalogOutNum',
			'AESEBUInNum',
			'AESEBUOutNum',
		]) {
			write(dest(key), read(donor, key))
		}
		write(dest('DeviceLabel'), units.get(`Setup.${unit}.DeviceLabel`))
		for (let port = 1; port <= 32; port++) {
			const key = `InputPort[${port}].HAAvailability`
			write(dest(key), read(donor, key))
		}
	}
	for (const { path, value } of mounts) {
		if (typeof value !== 'number' || !/^Setup\.DanteNetwork\[\d+\]\.InputPort\[\d+\]\.Patch\.Source$/.test(path))
			continue
		if (value >>> 20 !== 0x440 || (value & 0xfff) >= 32) continue
		const unit = `DanteRemoteControl.IOUnit[${(value >>> 12) & 0xff}]`
		if (!mounted.includes(unit) || (read(unit, 'ProductType') !== '' && read(unit, 'ProductType') !== model)) continue
		const patch = path.replace(/^Setup\./, 'Status.').replace(/Source$/, '')
		const source = fields.get(patch + 'Source')
		const state = fields.get(patch + 'Status')
		if (source?.value !== 0 || state?.value !== 0) continue
		write(source, value)
		write(state, 2) // Observed patch status on the working Rio routes.
	}
	return result
}
