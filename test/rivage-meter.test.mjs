import test from 'node:test'
import assert from 'node:assert/strict'
import { Socket } from 'node:dgram'
import { setImmediate as nextTurn } from 'node:timers/promises'
/* eslint-disable n/no-unpublished-import -- Tests exercise compiled outputs. */
import { RivageMeter } from '../dist/rivageMeter.js'
import { BuildFeedbackDefinitions } from '../dist/feedbacks.js'
import { Meter } from '../dist/meters.js'
import { buildEevtRequest } from '../dist/packet.js'
import { encodeStageMix } from '../dist/rivageStageMix.js'
/* eslint-enable n/no-unpublished-import */

function packet(...blocks) {
	const header = Buffer.from('594d4450c0a836e200000000504d3130001c6cec', 'hex')
	return Buffer.concat([
		header,
		...blocks.flatMap(([type, id, data]) => {
			const block = Buffer.alloc(8)
			block[0] = type
			block.writeUInt16BE(id, 1)
			block.writeUInt32BE(data.length, 4)
			return [block, Buffer.from(data)]
		}),
	])
}

test('PM10 keeps full point IDs, separate level and reduction bytes, and ignores reserved channels', () => {
	const meter = new RivageMeter()
	const seen = []
	const cb = (p) => seen.push([p.channelType, p.pickPoint, p.value])
	meter.subscribe(2, 0x80, 143, cb)
	meter.subscribe(2, 0x80, 144, cb)
	meter.subscribe(3, 0x80, 143, cb)
	meter.subscribe(12, 0x82, 0, cb)
	meter.subscribe(0x105, 0x80, 1, cb)
	const data = Buffer.alloc(288)
	data.fill(3, 0, 144)
	meter.processPacket(packet([0x88, 2, data], [0x89, 12, [175]], [8, 0x105, [3, 7]], [9, 2, [7]]))
	assert.deepEqual(seen, [
		['InputChannel', 'Level 2', -145],
		['InputChannel', 'Reduction 12', 175],
		['Mix', 'Level 5', -100],
	])
	const other = packet([8, 0x105, [3, 7]])
	other.write('DM7\0', 12)
	meter.processPacket(other)
	assert.equal(seen.length, 3)
})

test('DM3-style meters retain high-byte lookup and dB offset', () => {
	const meter = new Meter(new Map([[1, { channelType: 'InputChannel', pickPoint: 'PreHPF' }]]))
	const values = []
	meter.subscribe(1, 0x80, 0, (p) => values.push(p.value))
	meter.processPacket(packet([0x80, 0x100, [116]]))
	assert.deepEqual(values, [-10])
})

test('StageMix shares a point across channels, renews and releases it', async (t) => {
	t.mock.timers.enable({ apis: ['setInterval'] })
	const calls = []
	t.mock.method(Socket.prototype, 'bind', (port, ready) => {
		assert.equal(port, 50272)
		ready()
	})
	t.mock.method(Socket.prototype, 'close', () => {})
	const meter = new RivageMeter()
	t.after(() => meter.close())
	meter.listen('192.168.54.226', (method, args) => calls.push([method, args]))
	meter.subscribe(2, 0x80, 0, () => {})
	meter.subscribe(2, 0x80, 1, () => {})
	await nextTurn()
	const start = ['MeterStart', 'PARAM1:0 PARAM2:2 PARAM3:0']
	assert.deepEqual(calls, [['SetUnicastMeter', ''], start])
	assert.equal(
		encodeStageMix(buildEevtRequest(...calls[1])).toString('hex'),
		'454556540000004b110000004603010104140000000100000000140000000100000000310000000b4d65746572537461727400310000001b504152414d313a3020504152414d323a3220504152414d333a3000',
	)
	meter.unsubscribe(2, 0x80, 0)
	await nextTurn()
	t.mock.timers.tick(8000)
	assert.deepEqual(calls.slice(2), [start])
	meter.unsubscribe(2, 0x80, 1)
	await nextTurn()
	t.mock.timers.tick(16000)
	assert.deepEqual(calls.slice(3), [['MeterStopAll', '']])
})

test('feedback changes release only the last subscriber to the old channel', () => {
	const calls = []
	const mixer = {
		meter: new RivageMeter(),
		getModelName: () => 'Rivage',
		schema: { getAllParameters: () => [], getChoicesMap: () => ({}) },
		getInputPatchSourceChoices: () => [],
		subscribeMeter: (id, ch) => calls.push(['start', id, ch]),
		unsubscribeMeter: (id, ch) => calls.push(['stop', id, ch]),
		getMeterValue: () => 42,
	}
	const defs = BuildFeedbackDefinitions({ getMixer: () => mixer })
	const feedback = defs['meter.Mix']
	assert.equal(feedback.options.find((o) => o.id === 'channel').max, 72)
	const read = (id, channel) => feedback.callback({ id, options: { pickPoint: 'Level 3', channel } })
	assert.equal(read('a', 1), 42)
	read('b', 1)
	read('a', 2)
	feedback.unsubscribe({ id: 'b' })
	feedback.unsubscribe({ id: 'a' })
	assert.deepEqual(calls, [
		['start', 259, 0],
		['start', 259, 1],
		['stop', 259, 0],
		['stop', 259, 1],
	])
})
