import { createModuleLogger } from '@companion-module/base'
import type ModuleInstance from './main.js'
import type { ModuleSchema } from './main.js'
import type { DiscoveredDevice } from './config.js'
import { probeDmModel, type DM } from './DM.js'
import { DM3, DM3Editor, DM3S, DM3SEditor } from './DM3.js'
import { DM7, DM7Editor, DM7C, DM7CEditor } from './DM7.js'
import { TF1, TF1Editor, TF3, TF3Editor, TF5, TF5Editor, TFRack, TFRackEditor } from './TF.js'
import { Rivage, RivageEditor } from './Rivage.js'
import { Network } from './network.js'
import { TCP_PORT } from './protocol.js'

const logger = createModuleLogger('Models')

type MixerClasses = {
	mixer: new (instance: ModuleInstance, host: string, port: number) => DM<ModuleSchema>
	editor: new (instance: ModuleInstance, host: string, port: number) => DM<ModuleSchema>
}

export interface ModelVariant {
	id: string
	label: string
	rawModelStrings: string[]
	classes: MixerClasses
}

export const MODEL_VARIANTS: readonly ModelVariant[] = [
	{
		id: 'DM3',
		label: 'Yamaha DM3',
		rawModelStrings: ['DM3'],
		classes: { mixer: DM3, editor: DM3Editor },
	},
	{
		id: 'DM3S',
		label: 'Yamaha DM3S',
		rawModelStrings: ['DM3S'],
		classes: { mixer: DM3S, editor: DM3SEditor },
	},
	{
		id: 'DM7',
		label: 'Yamaha DM7',
		rawModelStrings: ['DM7'],
		classes: { mixer: DM7, editor: DM7Editor },
	},
	{
		id: 'DM7C',
		label: 'Yamaha DM7C',
		rawModelStrings: ['DM7C'],
		classes: { mixer: DM7C, editor: DM7CEditor },
	},
	{
		id: 'DM5',
		label: 'Yamaha DM5',
		rawModelStrings: ['DM5'],
		classes: { mixer: DM7, editor: DM7Editor },
	},
	{
		id: 'DM5C',
		label: 'Yamaha DM5C',
		rawModelStrings: ['DM5C'],
		classes: { mixer: DM7, editor: DM7Editor },
	},
	{
		id: 'TF1',
		label: 'Yamaha TF1',
		rawModelStrings: ['TF1'],
		classes: { mixer: TF1, editor: TF1Editor },
	},
	{
		id: 'TF3',
		label: 'Yamaha TF3',
		rawModelStrings: ['TF3'],
		classes: { mixer: TF3, editor: TF3Editor },
	},
	{
		id: 'TF5',
		label: 'Yamaha TF5',
		rawModelStrings: ['TF5'],
		classes: { mixer: TF5, editor: TF5Editor },
	},
	{
		id: 'TFRack',
		label: 'Yamaha TF-Rack',
		rawModelStrings: ['TFRack'],
		classes: { mixer: TFRack, editor: TFRackEditor },
	},
	{
		id: 'Rivage',
		label: 'Yamaha Rivage',
		rawModelStrings: ['Rivage', 'RIVAGE', 'RIVAGE PM', 'DSP-R10', 'DSP-RX', 'DSP-RX-EX'],
		classes: { mixer: Rivage, editor: RivageEditor },
	},
]

export function findModelVariant(id: string): ModelVariant | null {
	return MODEL_VARIANTS.find((v) => v.id === id) ?? null
}

export function deriveModelFromRawModel(rawModel: string): ModelVariant | null {
	return MODEL_VARIANTS.find((v) => v.rawModelStrings.includes(rawModel)) ?? null
}

export type FoundDevice = DiscoveredDevice & { available: boolean }

export interface FamilyServiceCallbacks {
	onDeviceFound(device: FoundDevice): void
	onDiscoveryError(message: string): void
	onMeterData(data: Buffer): void
}

export function describeNetworkError(err: Error): string {
	const code = (err as NodeJS.ErrnoException).code
	switch (code) {
		case 'EADDRINUSE':
			return 'Network port already in use — another program (or another copy of this module) may be using it'
		case 'EACCES':
			return 'Permission denied opening network port — try running without elevated restrictions or check firewall settings'
		case 'EADDRNOTAVAIL':
			return 'Network address not available — check network interface configuration'
		default:
			return err.message
	}
}

export interface FamilyServices {
	startDiscovery(): void
	stopDiscovery(done: () => void): void
	startMeter(unicast?: boolean, multicastGroup?: string): void
	stopMeter(): void
}

export interface MixerFamily {
	id: string
	hasModel(model: string): boolean
	probeModel(instance: ModuleInstance, host: string, signal: AbortSignal): Promise<string | null>
	createMixer(instance: ModuleInstance, model: string, host: string): DM<ModuleSchema> | null
	createEditor(instance: ModuleInstance, model: string): DM<ModuleSchema> | null
	createServices(callbacks: FamilyServiceCallbacks): FamilyServices
}

const DM_MODEL_CLASSES: Readonly<Record<string, MixerClasses>> = Object.fromEntries(
	MODEL_VARIANTS.map((variant) => [variant.id, variant.classes]),
)

export const DEFAULT_MIXER_FAMILY: MixerFamily = {
	id: 'DM',

	hasModel(model: string): boolean {
		return model in DM_MODEL_CLASSES
	},

	async probeModel(instance: ModuleInstance, host: string, signal: AbortSignal): Promise<string | null> {
		const dev = instance.config.devMode
		const product = await probeDmModel(instance, host, TCP_PORT, signal, dev ? 'dm-first' : 'dm')
		if (signal.aborted || !dev || product) return product
		logger.debug(`Trying RIVAGE StageMix Property probe at ${host}`)
		return probeDmModel(instance, host, TCP_PORT, signal, 'stageMix')
	},

	createMixer(instance: ModuleInstance, model: string, host: string): DM<ModuleSchema> | null {
		const entry = DM_MODEL_CLASSES[model]
		if (entry === undefined) {
			logger.warn(`createMixer: unrecognized DM model "${model}"`)
			return null
		}
		logger.debug(`createMixer: ${model}`)
		return new entry.mixer(instance, host, TCP_PORT)
	},

	createEditor(instance: ModuleInstance, model: string): DM<ModuleSchema> | null {
		const entry = DM_MODEL_CLASSES[model]
		if (entry === undefined) {
			logger.warn(`createEditor: unrecognized DM model "${model}"`)
			return null
		}
		return new entry.editor(instance, '', TCP_PORT)
	},

	createServices(callbacks: FamilyServiceCallbacks): FamilyServices {
		const network = new Network({
			onDiscovered: (event) => {
				callbacks.onDeviceFound({
					ip: event.ip,
					rawModel: event.model,
					name: event.name,
					unitId: event.unitId,
					mac: event.mac,
					available: event.available,
				})
			},
			onConnected: () => {},
			onPacket: () => {},
			onDisconnected: () => {},
			onError: (err: Error) => {
				callbacks.onDiscoveryError(describeNetworkError(err))
			},
			onYmdp: (data: Buffer) => {
				callbacks.onMeterData(data)
			},
		})
		return {
			startDiscovery: () => {
				network.startDiscovery()
			},
			stopDiscovery: (done: () => void) => {
				network.stopDiscovery(done)
			},
			startMeter: (unicast = false, multicastGroup?: string) => {
				network.startMeter(unicast, multicastGroup)
			},
			stopMeter: () => {
				network.stopMeter()
			},
		}
	},
}

export const MIXER_FAMILIES: readonly MixerFamily[] = [DEFAULT_MIXER_FAMILY]

export function familyForModel(model: string): MixerFamily | null {
	return MIXER_FAMILIES.find((f) => f.hasModel(model)) ?? null
}
