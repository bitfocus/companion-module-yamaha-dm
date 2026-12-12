import type { SomeCompanionConfigField } from '@companion-module/base'
import { deriveModelFromRawModel, MODEL_VARIANTS } from './models.js'

export type ModuleConfig = {
	connectionMode: 'mixer' | 'editor'
	device: string
	host: string
	model: string
	rivage: boolean
	lastConnectedMac: string
	devMode: boolean
	unicastMetering: boolean
	mixerClientType: 'Editor' | 'StageMix' | 'Console'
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
	if (config.rivage && config.devMode) return 'Rivage'
	if (config.device === 'manual') return config.model === 'Rivage' ? '' : (config.model ?? '')
	const parsed = parseDeviceId(config.device)
	if (!parsed) return ''
	return deriveModelFromRawModel(parsed.rawModel)?.id ?? ''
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
	const modelChoices = MODEL_VARIANTS.filter(({ id }) => id !== 'Rivage' || config?.devMode === true).map(
		({ id, label }) => ({ id, label }),
	)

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
			choices: modelChoices,
			default: 'DM3',
			disableAutoExpression: true,
			isVisibleExpression: `$(options:connectionMode) == 'editor'`,
			width: 4,
		},
		{
			type: 'checkbox',
			id: 'rivage',
			label: 'Rivage?',
			default: false,
			isVisibleExpression: `$(options:connectionMode) == 'mixer' && $(options:device) == 'manual' && $(options:devMode) == true`,
			width: 4,
		},
		{
			type: 'static-text',
			id: 'editorNote',
			label: '',
			value:
				'Editor mode is ready.<br/>In the Editor, make sure to enable "Channel Select Link" in the Setup Menu.<br/>Select "Direct IP" and enter 127.0.0.1 if running on the same computer as Companion.',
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
				{ id: 'Console', label: 'Console' },
			],
			default: 'Editor',
			disableAutoExpression: true,
			isVisibleExpression: `$(options:devMode) == true && $(options:connectionMode) == 'mixer'`,
			width: 12,
		},
	]
}
