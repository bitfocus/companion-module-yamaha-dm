import { createModuleLogger } from '@companion-module/base'
import type ModuleInstance from './main.js'
import type { ModuleSchema } from './main.js'
import type { DiscoveredDevice } from './config.js'
import { probeDmModel, type DM } from './DM.js'
import { DM3, DM3Editor, DM3S, DM3SEditor } from './DM3.js'
import { DM7, DM7Editor, DM7C, DM7CEditor } from './DM7.js'
import { TF1, TF1Editor, TF3, TF3Editor, TF5, TF5Editor, TFRack, TFRackEditor, TFEditor } from './TF.js'
import { Network } from './network.js'
import { TCP_PORT } from './protocol.js'

const logger = createModuleLogger('Models')

export interface ModelVariant {
	id: string
	label: string
	rawModelStrings: string[]
	schemaFallbackId?: string
}

export const MODEL_VARIANTS: readonly ModelVariant[] = [
	{
		id: 'DM3',
		label: 'Yamaha DM3',
		rawModelStrings: ['DM3'],
	},
	{
		id: 'DM3S',
		label: 'Yamaha DM3 Standard',
		rawModelStrings: ['DM3S'],
		schemaFallbackId: 'DM3',
	},
	{
		id: 'DM7',
		label: 'Yamaha DM7',
		rawModelStrings: ['DM7'],
	},
	{
		id: 'DM7C',
		label: 'Yamaha DM7C',
		rawModelStrings: ['DM7C'],
		schemaFallbackId: 'DM7',
	},
	...(['TF1', 'TF3', 'TF5', 'TFRack'] as const).map((id) => ({
		id,
		label: id === 'TFRack' ? 'Yamaha TF-Rack' : `Yamaha ${id}`,
		rawModelStrings: [id],
		schemaFallbackId: 'TF',
	})),
]

export function findModelVariant(id: string): ModelVariant | null {
	return MODEL_VARIANTS.find((v) => v.id === id) ?? null
}

export function deriveModelFromRawModel(rawModel: string): ModelVariant | null {
	return MODEL_VARIANTS.find((v) => v.rawModelStrings.includes(rawModel)) ?? null
}

export function getSchemaFallbackId(id: string): string | null {
	return findModelVariant(id)?.schemaFallbackId ?? null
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
	startMeter(unicast?: boolean): void
	stopMeter(): void
}

type MixerClasses = {
	mixer: new (instance: ModuleInstance, host: string, port: number) => DM<ModuleSchema>
	editor: new (instance: ModuleInstance, host: string, port: number) => DM<ModuleSchema>
}

export interface MixerFamily {
	id: string
	hasModel(model: string): boolean
	probeModel(instance: ModuleInstance, host: string): Promise<string | null>
	createMixer(instance: ModuleInstance, model: string, host: string): DM<ModuleSchema>
	createEditor(instance: ModuleInstance, model: string): DM<ModuleSchema> | null
	createServices(callbacks: FamilyServiceCallbacks): FamilyServices
}

const DM_MODEL_CLASSES: Readonly<Record<string, MixerClasses>> = {
	DM3: { mixer: DM3, editor: DM3Editor },
	DM3S: { mixer: DM3S, editor: DM3SEditor },
	DM7: { mixer: DM7, editor: DM7Editor },
	DM7C: { mixer: DM7C, editor: DM7CEditor },
	TF1: { mixer: TF1, editor: TF1Editor },
	TF3: { mixer: TF3, editor: TF3Editor },
	TF5: { mixer: TF5, editor: TF5Editor },
	TFRack: { mixer: TFRack, editor: TFRackEditor },
	TF: { mixer: TF5, editor: TFEditor },
}

const DM_FAMILY: MixerFamily = {
	id: 'DM',

	hasModel(model: string): boolean {
		return model in DM_MODEL_CLASSES
	},

	async probeModel(instance: ModuleInstance, host: string): Promise<string | null> {
		return probeDmModel(instance, host, TCP_PORT)
	},

	createMixer(instance: ModuleInstance, model: string, host: string): DM<ModuleSchema> {
		const entry = DM_MODEL_CLASSES[model]
		if (entry === undefined) {
			logger.warn(`createMixer: unrecognized DM model "${model}" — falling back to DM3`)
			return new DM3<ModuleSchema>(instance, host, TCP_PORT)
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
			startMeter: (unicast = false) => {
				network.startMeter(unicast)
			},
			stopMeter: () => {
				network.stopMeter()
			},
		}
	},
}

export const MIXER_FAMILIES: readonly MixerFamily[] = [DM_FAMILY]

export function familyForModel(model: string): MixerFamily | null {
	return MIXER_FAMILIES.find((f) => f.hasModel(model)) ?? null
}
