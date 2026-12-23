import test from 'node:test'
import assert from 'node:assert/strict'
/* eslint-disable n/no-unpublished-import -- Tests exercise the compiled module after yarn build. */
import { DM3, DM3S } from '../dist/DM3.js'
import { DM7, DM7C } from '../dist/DM7.js'
import { TF1 } from '../dist/TF.js'
/* eslint-enable n/no-unpublished-import */

for (const Model of [DM3, DM3S, DM7, DM7C, TF1]) {
	for (const devMode of [false, true]) {
		test(`${Model.name} sync with devMode=${devMode}`, () => {
			const events = []
			const mixer = Object.assign(Object.create(Model.prototype), {
				getConfig: () => ({ devMode, mixerClientType: 'Editor' }),
				getModelConfig: () => ({ functionTags: [{ tag: 'MPRO' }, { tag: 'MPSL' }] }),
				sendHashRequest: (tag) => events.push(tag),
				sendEevt: (method) => events.push(method),
				sendLibraryUSyncAll: () => events.push('library'),
			})
			mixer.subscribeFunctions()
			assert.deepEqual(events, Model === TF1 && !devMode ? ['MPSL'] : ['MPSL', 'NotifySyncStatus', 'library'])
		})
	}
}
