import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { Network, buildStageMixDiscovery } from '../dist/network.js'
import { setDevMode } from '../dist/devMode.js'
import { deriveModel, GetConfigFields } from '../dist/config.js'
import { DEFAULT_MIXER_FAMILY, deriveModelFromRawModel } from '../dist/models.js'
import ModuleInstance from '../dist/main.js'
/* eslint-enable n/no-unpublished-import */

// PM Stagemix capture 2, frames 37436, 37442 and 55103
const request = Buffer.from(
	'5953445000530004c0a836e1000000000000000000000000cb1001000000125f797061782d7269766167652d736d73767200261259616d61686120436f72706f726174696f6e0b504d2053746167654d6978032d2d2d000000',
	'hex',
)
const reply = Buffer.from(
	'59534450005b8004c0a836e2000000000000000000000000008017d7e07b125f797061782d7269766167652d736d737672002e1259616d61686120436f72706f726174696f6e04504d31300643532d5231300643532d52313001310556372e3230',
	'hex',
)
const property = Buffer.from(
	'4d01015900000032110000002d01010104310000000950726f70657274790011000000018012000000010000310000000950726f706572747900',
	'hex',
)
test('StageMix discovery matches the capture and only accepts replies in Dev Mode', (t) => {
	t.after(() => setDevMode(false))
	assert.deepEqual(buildStageMixDiscovery('192.168.54.225', 'cb:10:01:00:00:00'), request)
	const events = []
	const network = new Network({ onDiscovered: (e) => events.push(e) })
	const ip = '192.168.54.226'
	network.onUdpMessage(reply, ip)
	setDevMode(true)
	network.onUdpMessage(request, ip)
	network.onUdpMessage(reply.subarray(0, 55), ip)
	network.onUdpMessage(reply, ip)
	assert.deepEqual(events, [
		{ ip, mac: '00:80:17:d7:e0:7b', model: 'Rivage', unitId: 'PM10', name: 'CS-R10', available: true },
	])
})
test('RIVAGE selection and manual detection share the model and require Dev Mode', () => {
	const config = { connectionMode: 'mixer', device: '192.168.54.226|Rivage', devMode: true }
	assert.equal(deriveModel(config), 'Rivage')
	assert.equal(deriveModel({ ...config, devMode: false }), '')
	assert.equal(deriveModelFromRawModel('DSP-R10').id, 'Rivage')
	assert.ok(!GetConfigFields(config).some((f) => f.id === 'rivage'))
})
test('manual scanning has no automatic stop timer', () => {
	const instance = Object.assign(Object.create(ModuleInstance.prototype), {
		config: { device: 'manual' },
		discoveryStopTimer: null,
	})
	instance.scheduleDiscoveryStop()
	assert.equal(instance.discoveryStopTimer, null)
	instance.config.device = '192.168.54.226|Rivage'
	instance.scheduleDiscoveryStop()
	assert.ok(instance.discoveryStopTimer)
	instance.clearDiscoveryStopTimer()
})
for (const devMode of [false, true]) {
	test(`manual fallback with Dev Mode ${devMode}`, async (t) => {
		const sent = []
		t.mock.method(Network.prototype, 'connect', function () {
			this.callbacks.onConnected()
		})
		t.mock.method(Network.prototype, 'sendRaw', function (packet) {
			sent.push(packet)
			setImmediate(() => this.callbacks.onDisconnected())
		})
		const instance = { config: { devMode }, updateStatus() {}, handleUnexpectedMixerDisconnect() {} }
		await DEFAULT_MIXER_FAMILY.probeModel(instance, 'localhost', new AbortController().signal)
		assert.equal(sent[0].toString('ascii', 0, 4), 'MPRO')
		assert.equal(sent.length, devMode ? 2 : 1)
		if (devMode) assert.deepEqual(sent[1], property)
	})
}
