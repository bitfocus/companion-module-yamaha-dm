// Run after build with node --test test/rivage-stage-mix.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { buildParameterChangePacket, buildEevtRequest, getPacketTag } from '../dist/packet.js'
import { extractValue, extractKey } from '../dist/parsing.js'
import { encodeStageMix, decodeStageMix } from '../dist/rivageStageMix.js'
/* eslint-enable n/no-unpublished-import */

// DSP-R10 V7.20 StageMix capture
test('StageMix client registration', () => {
	assert.deepEqual(
		encodeStageMix(buildEevtRequest('SetClientType', 'TYPE:StageMix SYNCDIR:2')),
		Buffer.from(
			'454556540000004b110000004603010104140000000100000000140000000100000000310000000e536574436c69656e7454797065003100000018545950453a53746167654d69782053594e434449523a3200',
			'hex',
		),
	)
})
test('input fader write and echo', () => {
	const wire = Buffer.from(
		'4d01014d00000070110000006b011101081200000001000031000000074d6978696e670031000000074d6978696e6700120000000100033100000019496e7075744368616e6e656c2f46616465722f4c6576656c0014000000030000000100000000000000001400000001000000a02400000001fffff15a',
		'hex',
	)
	const packet = buildParameterChangePacket('MMIX', 'Mixing', [0, 19, 0], [1, 0, 0], -3750, 0x24, 0xa0)
	assert.deepEqual(encodeStageMix(packet, 'InputChannel[2].Fader.Level'), wire)
	const [echo] = decodeStageMix(wire)
	assert.equal(getPacketTag(echo), 'MMIX')
	assert.equal(extractKey(echo).stringPath, 'InputChannel/Fader/Level')
	assert.equal(extractValue(echo), -3750)
})
test('bulk faders use inclusive indices and signed little-endian values', () => {
	const wire = Buffer.from(
		'4d01014d000000851100000080011701091200000001000031000000074d6978696e670031000000074d6978696e6700120000000100033100000019496e7075744368616e6e656c2f46616465722f4c6576656c00140000000300000036000000000000000014000000030000003700000000000000001400000002000000a1000000a1220000000236f214f1',
		'hex',
	)
	const frames = decodeStageMix(wire)
	assert.deepEqual(
		frames.map((p) => extractKey(p).arrayIndices),
		[
			[54, 0, 0],
			[55, 0, 0],
		],
	)
	assert.deepEqual(frames.map(extractValue), [-3530, -3820])
	assert.deepEqual(decodeStageMix(wire.subarray(0, -1)), [])
	wire[1] = 2
	assert.deepEqual(decodeStageMix(wire), [])
})
