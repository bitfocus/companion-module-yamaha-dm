import test from 'node:test'
import { Socket } from 'node:dgram'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { buildPacket, buildRootList, encodeString, encodeUint16, encodeUint8, encodeUint32 } from '../dist/packet.js'
import { buildRivageAnnouncement, RivageDiscoveryResponder, RivageEditor } from '../dist/Rivage.js'
import { RivageEditorSync } from '../dist/rivageEditorSync.js'
/* eslint-enable n/no-unpublished-import */
test('local DSP announces its address, model and firmware', () => {
	const packet = buildRivageAnnouncement('192.168.53.97', '02:00:00:00:00:01')
	assert.equal(packet.toString('hex', 0, 12), '5953445000420004c0a83561')
	assert.equal(packet.toString('ascii', 31, 43), '_ypax-rivage')
	assert.equal(packet.toString('ascii', 51, 58), 'DSP-R10')
	assert.equal(packet.toString('ascii', 63, 68), 'V7.20')
})
test('Editor subscription sends one binary-tagged dump after the request and clears state on reconnect', () => {
	const tag = Buffer.from('4d01014d', 'hex').toString('ascii')
	const request = (flag, ...fields) => buildPacket(tag, buildRootList(flag, 1, fields))
	const name = encodeString('Mixing')
	const dump = request(0x114),
		reply = request(0x110)
	const sync = new RivageEditorSync({ '4d01014d': { reply: reply.toString('hex'), dump: dump.toString('hex') } })
	const start = request(0x104, encodeUint16(0), name)
	assert.deepEqual(sync.respond(request(0x101, name, encodeUint8(128), encodeUint16(0), name)), [reply, start])
	assert.deepEqual(sync.respond(reply), [])
	const ack = buildPacket(tag, buildRootList(0x104, 16, [encodeUint32(0), name]))
	assert.deepEqual(sync.respond(start), [dump, ack])
	assert.equal(sync.mixingSubscribed, true)
	assert.deepEqual(sync.respond(start), [ack])
	sync.reset()
	assert.equal(sync.mixingSubscribed, false)
	assert.equal(sync.available.size, 0)
})

test('local PM Editor multicast discovery receives a unicast DSP reply and announcements continue', (t) => {
	const dsp = '192.168.53.97',
		editor = '192.168.53.10',
		group = '239.192.0.64'
	const interfaces = t.mock.method(os, 'networkInterfaces', () => ({
		en0: [{ address: dsp, mac: 'ac:44:f2:6e:02:71' }, { address: editor }],
	}))
	syncBuiltinESMExports()
	t.after(() => {
		interfaces.mock.restore()
		syncBuiltinESMExports()
	})
	t.mock.timers.enable({ apis: ['setInterval'] })
	const sockets = new Map(),
		sent = [],
		closed = []
	t.mock.method(Socket.prototype, 'bind', function (port, address, ready) {
		assert.equal(port, 54330)
		sockets.set(address, this)
		ready()
	})
	for (const name of ['setMulticastInterface', 'setMulticastLoopback', 'setMulticastTTL', 'addMembership'])
		t.mock.method(Socket.prototype, name, () => {})
	t.mock.method(Socket.prototype, 'send', function (packet, port, address, cb) {
		sent.push([this === sockets.get(dsp), packet, port, address])
		cb?.(null)
	})
	t.mock.method(Socket.prototype, 'close', function () {
		closed.push(this)
	})
	const responder = new RivageDiscoveryResponder()
	responder.start()
	assert.deepEqual(Socket.prototype.addMembership.mock.calls[0].arguments, [group, dsp])
	assert.equal(Socket.prototype.setMulticastTTL.mock.calls[0].arguments[0], 0)
	const listener = sockets.get(group)
	// RXEXcap frames 42003 and 42013. Substitute the emulated DSP-R10 for DSP-RX-EX.
	const request = Buffer.from(
		'5953445000420004c0a8350a0000000000000000000000004ce1734233f70c5f797061782d726976616765001b000400060001456469746f7200000000000056372e323000000000',
		'hex',
	)
	const expected = Buffer.from(
		'5953445000428004c0a83561000000000000000000000000ac44f26e02710c5f797061782d726976616765001b0004000100014453502d52582d455800000056372e323000000000',
		'hex',
	)
	expected.fill(0, 51, 63)
	expected.write('DSP-R10', 51)
	const receive = (packet, address = editor) => listener.emit('message', packet, { address, port: 54330 })
	receive(request, '192.168.53.11')
	receive(request.subarray(0, 50))
	receive(sent[0][1])
	const reply = Buffer.from(request)
	reply[6] = 0x80
	receive(reply)
	assert.equal(sent.length, 1)
	receive(request)
	assert.deepEqual(sent[1], [true, expected, 54330, editor])
	t.mock.timers.tick(1000)
	assert.deepEqual(sent[2], sent[0])
	assert.equal(sent[2][1][6], 0)
	responder.stop()
	t.mock.timers.tick(1000)
	receive(request)
	assert.equal(sent.length, 3)
	assert.deepEqual(closed, [listener, sockets.get(dsp)])
})

test('Editor empty file queues emit the RXEXcap completion packets only after matching acknowledgements', () => {
	const sync = new RivageEditorSync({})
	const hex = (s) => Buffer.from(s, 'hex')
	const request = hex(
		'4453434e000000291100000024040201031400000001000000001400000001000000c13100000009536e617073686f7400',
	)
	const ack = hex(
		'4453434e0000002f110000002a040110041400000001000000001400000001000000c13100000009536e617073686f7400310000000100',
	)
	const preset = hex('44505401000000271100000022040201031400000001000000001400000001000000c1310000000750726573657400')
	const presetAck = hex(
		'445054010000002d1100000028040110041400000001000000001400000001000000c1310000000750726573657400310000000100',
	)
	const wire = (p) => RivageEditor.prototype.editorWirePacket(p)
	assert.deepEqual(sync.respond(ack), [])
	assert.deepEqual(sync.respond(request), [
		hex('4453434e000000291100000024040101031400000001000000001400000001000000c13100000009536e617073686f7400'),
	])
	assert.deepEqual(sync.respond(preset), [
		hex('44505401000000271100000022040101031400000001000000001400000001000000c1310000000750726573657400'),
	])
	assert.deepEqual(sync.respond(presetAck).map(wire), [
		hex(
			'4d0101590000007711000000720111010812000000010000310000000950726f706572747900310000000950726f706572747900120000000100051400000005000000040000000000000000000000010000000014000000050000000000000000000000000000000000000000140000000100000021240000000100000000',
		),
	])
	assert.deepEqual(sync.respond(ack).map(wire), [
		hex(
			'4d0101590000006f110000006a0111010812000000010000310000000950726f706572747900310000000950726f70657274790012000000010004140000000400000002000000000000000300000002140000000400000000000000000000000100000000140000000100000021140000000100000002',
		),
		hex(
			'4d0101590000007711000000720111010812000000010000310000000950726f706572747900310000000950726f706572747900120000000100051400000005000000040000000000000000000000000000000014000000050000000000000000000000000000000000000000140000000100000021240000000100000000',
		),
	])
	assert.deepEqual(sync.respond(ack), [])
	sync.respond(request)
	sync.reset()
	assert.deepEqual(sync.respond(ack), [])
})
