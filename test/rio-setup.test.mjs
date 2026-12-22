import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import */
import {
	buildPacket,
	buildRootList,
	encodeUint16,
	encodeUint32,
	encodeByteArray,
	encodeString,
} from '../dist/packet.js'
import { parseMmsxlit } from '../dist/parsing.js'
/* eslint-enable n/no-unpublished-import */

// A single DeviceMount field in a partial Setup/DanteRemoteControl/IOUnit dump.
function mountPacket(index) {
	const data = Buffer.alloc(88 + 48 + 32 + 1)
	data.write('MMSXLIT')
	data.write('Setup', 8)
	data.writeUInt32LE(80, 80)
	data.writeUInt32LE(1, 84)
	data.write('COL0IOUnit', 88)
	data.writeUInt32LE(1, 128)
	data.writeUInt32LE(1, 132)
	data.write('PR ', 136)
	data.writeUInt16LE(1, 140)
	data.writeUInt16LE(1, 142)
	data.write('DeviceMount', 144)
	data[168] = 1
	const pair = (a, b) => {
		const bytes = Buffer.alloc(13)
		bytes[0] = 0x14
		bytes.writeUInt32BE(2, 1)
		bytes.writeUInt32BE(a, 5)
		bytes.writeUInt32BE(b, 9)
		return bytes
	}
	return buildPacket(
		'MSUP',
		buildRootList(0x0114, 1, [
			encodeUint16(0),
			encodeString('Setup'),
			encodeString('Setup'),
			encodeUint16(2),
			pair(0, 0),
			pair(0, index),
			encodeUint32(160),
			encodeByteArray(data),
		]),
	)
}

test('partial Rio mount targets the indexed unit and is marked as a partial snapshot', async () => {
	const unit = {
		type: 'collection',
		name: 'IOUnit',
		arraysize: 24,
		children: [{ type: 'parameter', name: 'DeviceMount', paramType: 'uint8_t', arraysize: 1 }],
	}
	const parent = { type: 'collection', name: 'DanteRemoteControl', arraysize: 1, children: [unit] }
	const root = { type: 'collection', name: 'Setup', arraysize: 1, children: [parent] }
	let partial = false
	const parse = (index) =>
		parseMmsxlit(mountPacket(index), 'MSUP', {
			getRootTree: () => [root],
			onPartialDump: () => {
				partial = true
			},
		})
	const values = await parse(3)
	assert.equal(partial, true)
	assert.equal(values.length, 1)
	assert.equal(values[0].path, 'Setup.DanteRemoteControl.IOUnit[4].DeviceMount')
	assert.equal(values[0].value, 1)
	assert.deepEqual(await parse(24), [])
})
