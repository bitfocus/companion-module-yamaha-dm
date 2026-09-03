import type { SomeCompanionConfigField } from '@companion-module/base'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { MODEL_VARIANTS, deriveModelFromRawModel } from './models.js'
import { getCacheDir } from './schemaLoader.js'

export type ModuleConfig = {
	connectionMode: 'mixer' | 'editor'
	device: string
	host: string
	model: string
	lastConnectedMac: string
	hash1Json: string
	mmsxlitJson_DM3: string
	mmsxlitJson_DM3S: string
	mmsxlitJson_DM7: string
	mmsxlitJson_DM7C: string
	devMode: boolean
	unicastMetering: boolean
	mixerClientType: 'Editor' | 'StageMix'
	[key: string]: boolean | string
}

export type DiscoveredDevice = {
	ip: string
	rawModel: string
	name: string
	unitId: string
	mac: string
}

export function parseDeviceId(device: string): { ip: string; rawModel: string } | null {
	if (!device || device === 'manual') return null
	const sep = device.lastIndexOf('|')
	if (sep === -1) return null
	return { ip: device.slice(0, sep), rawModel: device.slice(sep + 1) }
}

export function deriveModel(config: ModuleConfig): string {
	if (config.connectionMode === 'editor') return config.model ?? ''
	if (config.device === 'manual') return config.model ?? ''
	const parsed = parseDeviceId(config.device)
	if (!parsed) return ''
	return deriveModelFromRawModel(parsed.rawModel)?.id ?? ''
}

function hasMmsxlitCache(json: string | undefined): boolean {
	if (!json) return false
	try {
		const parsed: unknown = JSON.parse(json)
		return typeof parsed === 'object' && parsed !== null && Object.keys(parsed).length > 0
	} catch {
		return false
	}
}

export function GetConfigFields(
	config?: ModuleConfig,
	discovered: DiscoveredDevice[] = [],
): SomeCompanionConfigField[] {
	const deviceChoices = [
		...discovered.map((d) => ({
			id: `${d.ip}|${d.rawModel}`,
			label: `${d.name} [${d.rawModel}] (${d.unitId}) — ${d.ip}`,
		})),
		{ id: 'manual', label: 'Enter IP manually' },
	]

	const currentDevice = config?.device ?? ''
	if (currentDevice && currentDevice !== 'manual' && !deviceChoices.find((c) => c.id === currentDevice)) {
		const parsed = parseDeviceId(currentDevice)
		if (parsed) {
			deviceChoices.unshift({ id: currentDevice, label: `Scanning… — ${parsed.ip}` })
		}
	}

	const defaultDevice = discovered[0] ? `${discovered[0].ip}|${discovered[0].rawModel}` : 'manual'

	const selectedModel = config?.model ?? 'DM3'
	const mmsxlitFile = join(getCacheDir(), `${selectedModel}-mmsxlit.json`)
	let cachedJson: string | undefined
	try {
		cachedJson = existsSync(mmsxlitFile) ? readFileSync(mmsxlitFile, 'utf-8') : undefined
	} catch {
		cachedJson = undefined
	}
	const hasCache = hasMmsxlitCache(cachedJson)

	const editorNoteValue = hasCache
		? `✅ ${selectedModel} handshake data cached — Editor mode is ready. Use IP 127.0.0.1 in Editor if running on same computer as Companion.`
		: `⚠️ No ${selectedModel} handshake data cached. Connect to a real ${selectedModel} mixer first, then switch back to Editor mode.`

	const scanningNote =
		discovered.length === 0
			? '🔍 Scanning for DM mixers on the network…'
			: `✅ ${discovered.length} mixer${discovered.length === 1 ? '' : 's'} found on network.`

	return [
		{
			type: 'dropdown',
			id: 'connectionMode',
			label: 'Mode',
			choices: [
				{ id: 'mixer', label: 'Connect to Mixer' },
				{ id: 'editor', label: 'Listen for Editor Connection' },
			],
			default: 'mixer',
			disableAutoExpression: true,
			width: 12,
		},
		{
			type: 'static-text',
			id: 'scanNote',
			label: '',
			value: scanningNote,
			isVisibleExpression: `$(options:connectionMode) == 'mixer'`,
			width: 12,
		},
		{
			type: 'dropdown',
			id: 'device',
			label: 'Connection',
			choices: deviceChoices,
			default: defaultDevice,
			disableAutoExpression: true,
			isVisibleExpression: `$(options:connectionMode) == 'mixer'`,
			width: 12,
		},
		{
			type: 'textinput',
			id: 'host',
			label: 'Mixer IP Address',
			default: '',
			disableAutoExpression: true,
			isVisibleExpression: `$(options:connectionMode) == 'mixer' && $(options:device) == 'manual'`,
			width: 8,
		},
		{
			type: 'dropdown',
			id: 'model',
			label: 'Console Type',
			choices: MODEL_VARIANTS.map((v) => ({ id: v.id, label: v.label })),
			default: 'DM3',
			disableAutoExpression: true,
			isVisibleExpression: `$(options:connectionMode) == 'editor'`,
			width: 4,
		},
		{
			type: 'static-text',
			id: 'editorNote',
			label: '',
			value: editorNoteValue,
			isVisibleExpression: `$(options:connectionMode) == 'editor'`,
			width: 12,
		},
		{
			type: 'checkbox',
			id: 'unicastMetering',
			label: 'Request Unicast Metering',
			default: false,
			isVisibleExpression: `$(options:connectionMode) == 'mixer'`,
			width: 12,
		},
		{
			type: 'checkbox',
			id: 'devMode',
			label: 'Dev Mode',
			default: false,
			width: 12,
		},
		{
			type: 'dropdown',
			id: 'mixerClientType',
			label: 'Connect to Mixer As',
			choices: [
				{ id: 'Editor', label: 'Editor' },
				{ id: 'StageMix', label: 'StageMix' },
			],
			default: 'Editor',
			disableAutoExpression: true,
			isVisibleExpression: `$(options:devMode) == true && $(options:connectionMode) == 'mixer'`,
			width: 12,
		},
	]
}
