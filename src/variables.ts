import type { DataStore } from './dataStore.js'
import type { DiscoveryEvent } from './network.js'
import type { ParameterDef } from './parsing.js'

export const VAR = {
	PRODUCT_NAME: 'mixer_product',
	MANUFACTURER_NAME: 'mixer_manufacturer',
	FIRMWARE_VERSION: 'mixer_firmware',
	PROTOCOL_VERSION: 'mixer_protocol',
	MIXER_IP: 'mixer_ip',
	MIXER_MAC: 'mixer_mac',
	MIXER_UNIT_ID: 'mixer_unit_id',
	MIXER_NAME: 'mixer_name',
	REC_WAIT: 'useTiming',
} as const

export type VarId = (typeof VAR)[keyof typeof VAR]

export type VariablesSchema = {
	[K in VarId]?: string
} & Record<string, string | undefined>

type VariableDef = {
	name: string
	tag: string
	path: string
}

const VARIABLE_DEFS: Record<VarId, VariableDef> = {
	[VAR.PRODUCT_NAME]: { name: 'Mixer Product Name', tag: 'MPRO', path: 'Property.Specification.Unit.ProductName' },
	[VAR.MANUFACTURER_NAME]: {
		name: 'Mixer Manufacturer',
		tag: 'MPRO',
		path: 'Property.Specification.Unit.ManufacturerName',
	},
	[VAR.FIRMWARE_VERSION]: {
		name: 'Mixer Firmware Version',
		tag: 'MPRO',
		path: 'Property.Specification.Unit.FirmwareVersion',
	},
	[VAR.PROTOCOL_VERSION]: {
		name: 'Mixer Protocol Version',
		tag: 'MPRO',
		path: 'Property.Specification.Unit.ProtocolVersion',
	},
	[VAR.MIXER_IP]: { name: 'Mixer IP Address', tag: '', path: '' },
	[VAR.MIXER_MAC]: { name: 'Mixer MAC Address', tag: '', path: '' },
	[VAR.MIXER_UNIT_ID]: { name: 'Mixer Unit ID', tag: '', path: '' },
	[VAR.MIXER_NAME]: { name: 'Mixer Name', tag: '', path: '' },
	[VAR.REC_WAIT]: { name: 'Record Timing in Action Recorder', tag: 'Module', path: '' },
}

export function readVariablesFromStore(dataStore: DataStore): Partial<VariablesSchema> {
	const values: Partial<VariablesSchema> = {}
	for (const [varId, def] of Object.entries(VARIABLE_DEFS) as [VarId, VariableDef][]) {
		if (!def.tag || !def.path) continue
		const stored = dataStore.get(def.tag, def.path)
		if (stored !== null) {
			values[varId] = String(stored.value)
		}
	}
	return values
}

export function setDiscoveryVariables(
	instance: { setVariableValues(values: Partial<VariablesSchema>): void },
	event: DiscoveryEvent,
): void {
	instance.setVariableValues({
		[VAR.MIXER_IP]: event.ip,
		[VAR.MIXER_MAC]: event.mac,
		[VAR.MIXER_UNIT_ID]: event.unitId,
		[VAR.MIXER_NAME]: event.name,
	})
}

export function clearDiscoveryVariables(instance: { setVariableValues(values: Partial<VariablesSchema>): void }): void {
	instance.setVariableValues({
		[VAR.MIXER_IP]: '',
		[VAR.MIXER_MAC]: '',
		[VAR.MIXER_UNIT_ID]: '',
		[VAR.MIXER_NAME]: '',
	})
}

const CHANNEL_COUNT_VAR_NAMES: Record<string, string> = {
	InputChannel: 'in_inputChannels',
	StInChannel: 'in_stInChannels',
	FxRtnChannel: 'in_fxRtnChannels',
	Mix: 'out_mixes',
	Matrix: 'out_matrices',
	FxBus: 'out_fxBuses',
	Stereo: 'out_stereoBuses',
	FX: 'mixer_fxSlots',
	MuteMaster: 'mixer_muteMasters',
	CommSession: 'mixer_commSessions',
	RemoteDevice: 'mixer_remoteDevices',
	InputPort: 'in_inputPorts',
	OutputPort: 'out_outputPorts',
	Song: 'mixer_songs',
}

export function channelCountVarId(optionName: string): string | null {
	return CHANNEL_COUNT_VAR_NAMES[optionName] ?? null
}

export function setChannelCountVariables(params: ParameterDef[]): Record<string, string> {
	const counts = new Map<string, number>()
	for (const param of params) {
		for (const opt of param.options) {
			const varId = channelCountVarId(opt.name)
			if (varId === null) continue
			const existing = counts.get(varId) ?? 0
			if (opt.count > existing) counts.set(varId, opt.count)
		}
	}
	const values: Record<string, string> = {}
	for (const [varId, count] of counts) {
		values[varId] = String(count)
	}
	return values
}

export function BuildVariableDefinitions(params: ParameterDef[]): Record<string, { name: string }> {
	const defs: Record<string, { name: string }> = {}
	for (const [varId, def] of Object.entries(VARIABLE_DEFS) as [VarId, VariableDef][]) {
		defs[varId] = { name: def.name }
	}
	defs[VAR.REC_WAIT] = { name: 'Action Recorder Wait (preserve timing between moves)' }

	const counts = new Map<string, { varId: string; xmlName: string }>()
	for (const param of params) {
		for (const opt of param.options) {
			const varId = channelCountVarId(opt.name)
			if (varId === null) continue
			if (!counts.has(varId)) counts.set(varId, { varId, xmlName: opt.name })
		}
	}
	for (const { varId, xmlName } of counts.values()) {
		defs[varId] = { name: `Count: ${xmlName}` }
	}

	return defs
}
