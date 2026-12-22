import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { buildPacket, buildRootList, encodeString, encodeUint16, encodeUint8, encodeUint32 } from '../dist/packet.js'
import { buildRivageAnnouncement } from '../dist/Rivage.js'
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
