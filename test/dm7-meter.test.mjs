import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { DM7 } from '../dist/DM7.js'
import { weightedMeterDb } from '../dist/meters.js'
/* eslint-enable n/no-unpublished-import */

test('weighted table boundaries and calibration readings', () => {
	for (const [raw, db] of [
		[0, '-inf'],
		[1, -175],
		[4, -130],
		[7, -100],
		[11, -80],
		[21, -60],
		[36, -45],
		[66, -30],
		[97, -23.8],
		[171, -9],
		[216, 0],
		[231, 3],
		[237, 6],
		[243, 12],
		[254, 34],
		[255, 'CLIP'],
	]) {
		assert.equal(weightedMeterDb(raw), db)
	}
})

function packet(level, hold) {
	const header = Buffer.alloc(20)
	header.write('YMDP')
	const block = (id, value) => Buffer.from([0x80, id, 0, 0, 0, 0, 0, 2, value, 255])
	const peak = block(9, hold)
	peak[2] = 1
	return Buffer.concat([header, block(9, level), peak, block(4, 30), block(10, 97)])
}

test('DM7 weights live levels and peaks while preserving reduction', () => {
	const meter = DM7.prototype.createMeter()
	const seen = []
	for (const [id, type] of [
		[9, 0x80],
		[9, 0x81],
		[4, 0x82],
	])
		meter.subscribe(id, type, 0, (p) => seen.push(p.value))
	meter.processPacket(packet(170, 171))
	meter.processPacket(packet(0, 255))
	assert.deepEqual(seen, [-9.2, -9, -96, '-inf', 'CLIP', -96])
})
