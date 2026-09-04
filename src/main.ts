import { InstanceBase, InstanceStatus, type SomeCompanionConfigField, createModuleLogger } from '@companion-module/base'
import { GetConfigFields, parseDeviceId, deriveModel, type ModuleConfig, type DiscoveredDevice } from './config.js'
import {
	BuildVariableDefinitions,
	setDiscoveryVariables,
	clearDiscoveryVariables,
	VAR,
	type VariablesSchema,
} from './variables.js'
import { UpgradeScripts } from './upgrades.js'
import type { ActionsSchema } from './actions.js'
import type { FeedbacksSchema } from './feedbacks.js'
import { UpdatePresets } from './presets.js'
import { type DM, migrateConfigCachesToFiles } from './DM.js'
import { setDevMode } from './devMode.js'
import { logDetail } from './devMode.js'
import {
	deriveModelFromRawModel,
	familyForModel,
	DEFAULT_MIXER_FAMILY,
	type FamilyServices,
	type FoundDevice,
} from './models.js'

const logger = createModuleLogger('Main')

export type ModuleSchema = {
	config: ModuleConfig
	secrets: undefined
	actions: ActionsSchema
	feedbacks: FeedbacksSchema
	variables: VariablesSchema
}

export { UpgradeScripts }

export default class ModuleInstance extends InstanceBase<ModuleSchema> {
	config!: ModuleConfig
	private mixer: DM<ModuleSchema> | null = null
	private familyServices: FamilyServices | null = null
	private discoveryActive = false
	private discovered: DiscoveredDevice[] = []
	private lastConnectedMac: string = ''
	public isRecording = false

	constructor(internal: unknown) {
		super(internal)
	}

	public getMixer(): DM<ModuleSchema> | null {
		return this.mixer
	}

	public override handleStartStopRecordActions(isRecording: boolean): void {
		logDetail(logger, `Action Recorder: ${isRecording ? 'started' : 'stopped'}`)
		this.isRecording = isRecording
		if (!isRecording) {
			this.getMixer()?.resetRecordTimer()
		}
	}

	async init(config: ModuleConfig): Promise<void> {
		const configSize = JSON.stringify(config).length
		logDetail(
			logger,
			`init: starting, received config is ${configSize} chars (${(configSize / 1024 / 1024).toFixed(2)} MB)`,
		)
		this.config = config
		setDevMode(Boolean(config.devMode))

		const model = deriveModel(config)
		if (model !== config.model) {
			this.config = { ...config, model }
		}
		logger.debug(`init: derived model="${model}"`)

		if (this.config.connectionMode === 'mixer' && this.config.device !== 'manual') {
			this.lastConnectedMac = this.config.lastConnectedMac ?? ''
			this.config = { ...this.config, device: '' }
		}

		logDetail(logger, 'init: returning to Companion — deferring saveConfig/presets/variables/connection to next tick')
		setImmediate(() => {
			logger.debug('init (deferred): checking for cached blobs to migrate out of config')
			this.config = migrateConfigCachesToFiles(this.config, (c) => this.saveConfig(c))

			logger.debug('init (deferred): saving config')
			this.saveConfig(this.config)

			logger.debug('init (deferred): updating presets')
			this.updatePresets()

			logger.debug('init (deferred): updating variable definitions')
			this.updateVariableDefinitions()

			logDetail(logger, 'init (deferred): starting connection')
			void this.startConnection()
		})
	}

	async destroy(): Promise<void> {
		logger.debug('destroy')
		await this.stopDiscovery()
		await this.stopMixer()
	}

	async configUpdated(config: ModuleConfig): Promise<void> {
		const prevMode = this.config.connectionMode
		const model = deriveModel(config)
		this.config = { ...config, model }
		setDevMode(Boolean(config.devMode))
		let needsSave = model !== config.model

		if (this.config.device === 'manual' || this.config.device === '') {
			this.lastConnectedMac = ''
			this.config = { ...this.config, lastConnectedMac: '' }
			needsSave = true
		}

		if (prevMode === 'editor' && this.config.connectionMode === 'mixer') {
			this.config = { ...this.config, device: '' }
			needsSave = true
		}

		logDetail(logger, 'configUpdated: returning to Companion — deferring save/reconnect to next tick')
		setImmediate(() => {
			void (async () => {
				if (needsSave) {
					logger.debug('configUpdated (deferred): saving config')
					this.saveConfig(this.config)
				}

				await this.stopDiscovery()
				await this.stopMixer()

				logDetail(logger, 'configUpdated (deferred): starting connection')
				void this.startConnection()
			})()
		})
	}

	getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields(this.config, this.discovered)
	}

	private async startConnection(): Promise<void> {
		logDetail(
			logger,
			`startConnection: entered (connectionMode="${this.config.connectionMode}" device="${this.config.device}")`,
		)

		if (this.config.connectionMode === 'editor') {
			logger.debug('startConnection: taking editor-mode branch')
			await this.stopDiscovery()
			if (!this.config.model) {
				logger.warn('Editor mode: no model configured')
				this.updateStatus(InstanceStatus.BadConfig, 'Select a console model')
				return
			}
			logDetail(logger, `Editor mode: starting EditorServer as ${this.config.model}`)
			const editor = familyForModel(this.config.model)?.createEditor(this, this.config.model) ?? null
			if (editor === null) {
				logger.warn(`Editor mode: unrecognized model "${this.config.model}"`)
				this.updateStatus(InstanceStatus.BadConfig, `Unrecognized console model "${this.config.model}"`)
				return
			}
			this.mixer = editor
			await editor.connect()
			return
		}

		if (this.config.device === 'manual') {
			logger.debug('startConnection: taking manual-IP branch')
			this.lastConnectedMac = ''
			this.startDiscovery()
			if (!this.config.host) {
				logger.warn('Manual mode: no IP address configured')
				this.updateStatus(InstanceStatus.BadConfig, 'No IP address configured')
				this.startDiscovery()
				return
			}
			this.setVariableValues({ [VAR.MIXER_IP]: this.config.host })

			logDetail(logger, `Manual mode: probing ${this.config.host} to detect console type`)
			this.updateStatus(InstanceStatus.Connecting, 'Detecting console type…')
			logger.debug(`Manual mode: probing ${this.config.host} — this can take up to 10s`)
			const productName = await DEFAULT_MIXER_FAMILY.probeModel(this, this.config.host)
			logger.debug(`Manual mode: probe returned productName="${productName ?? '(null)'}"`)
			const detected = productName !== null ? deriveModelFromRawModel(productName) : null

			let model: string
			if (detected !== null) {
				logDetail(logger, `Manual mode: detected ${detected.id} at ${this.config.host} (ProductName="${productName}")`)
				model = detected.id
				if (model !== this.config.model) {
					this.config = { ...this.config, model }
					this.saveConfig(this.config)
				}
			} else if (this.config.model) {
				logger.warn(
					`Manual mode: could not detect model at ${this.config.host} ` +
						`(ProductName="${productName ?? '(none)'}") — falling back to previously known model ${this.config.model}`,
				)
				model = this.config.model
			} else {
				logger.warn(
					`Manual mode: could not detect model at ${this.config.host} ` +
						`(ProductName="${productName ?? '(none)'}") and none previously known`,
				)
				this.updateStatus(
					InstanceStatus.ConnectionFailure,
					`Could not detect console type at ${this.config.host} — check the mixer is powered on and reachable`,
				)
				return
			}

			logDetail(logger, `Manual mode: connecting to ${this.config.host} as ${model}`)
			this.mixer = this.createMixer(model, this.config.host)
			if (this.mixer === null) return
			this.familyServices?.startMeter(Boolean(this.config.unicastMetering))
			await this.mixer.connect()
			void this.stopDiscoveryBroadcast()
			return
		}

		const parsed = parseDeviceId(this.config.device)
		if (parsed) {
			this.startDiscovery()
			const discoveredEntry = this.discovered.find((d) => d.ip === parsed.ip && d.rawModel === parsed.rawModel)
			if (discoveredEntry?.mac) {
				this.lastConnectedMac = discoveredEntry.mac
				this.config = { ...this.config, lastConnectedMac: discoveredEntry.mac }
				this.saveConfig(this.config)
			}
			logDetail(logger, `Connecting to ${parsed.ip} (${parsed.rawModel})`)
			if (discoveredEntry)
				setDiscoveryVariables(this, { ...discoveredEntry, model: discoveredEntry.rawModel, available: true })
			this.mixer = this.createMixer(parsed.rawModel, parsed.ip)
			if (this.mixer === null) return
			this.familyServices?.startMeter(Boolean(this.config.unicastMetering))
			await this.mixer.connect()
			void this.stopDiscoveryBroadcast()
			return
		}

		this.startDiscovery()
	}

	private async stopMixer(): Promise<void> {
		if (this.mixer !== null) {
			await this.mixer.disconnect()
			this.mixer = null
			this.familyServices?.stopMeter()
			clearDiscoveryVariables(this)
		}
	}

	public handleUnexpectedMixerDisconnect(mixer: unknown): void {
		if (this.mixer !== mixer) {
			logger.debug('Unexpected disconnect from a superseded mixer instance — ignoring')
			return
		}
		logger.warn('Unexpected mixer disconnect — clearing stale reference and resuming discovery')
		this.mixer = null
		this.familyServices?.stopMeter()
		clearDiscoveryVariables(this)
		this.startDiscovery()
	}

	private startDiscovery(): void {
		if (this.familyServices === null) {
			this.familyServices = DEFAULT_MIXER_FAMILY.createServices({
				onDeviceFound: (found: FoundDevice) => {
					if (!found.available) {
						logger.warn(`Mixer at ${found.ip} has no free connection slots — skipping`)
						return
					}
					const existing = this.discovered.findIndex((d) => d.mac === found.mac || d.ip === found.ip)
					const entry: DiscoveredDevice = {
						ip: found.ip,
						rawModel: found.rawModel,
						name: found.name,
						unitId: found.unitId,
						mac: found.mac,
					}
					if (existing === -1) {
						this.discovered.push(entry)
						logDetail(logger, `Discovery: found ${found.name} (${found.rawModel}) at ${found.ip} [${found.mac}]`)
					} else {
						this.discovered[existing] = entry
					}
					this.saveConfig(this.config)

					if (
						found.mac &&
						found.mac === this.lastConnectedMac &&
						this.config.connectionMode === 'mixer' &&
						this.mixer === null
					) {
						logDetail(
							logger,
							`Discovery: last-connected device found (MAC ${found.mac}) — auto-connecting to ${entry.name} at ${entry.ip}`,
						)
						void this.stopDiscoveryBroadcast().then(() => {
							const normalizedModel = deriveModelFromRawModel(entry.rawModel)?.id ?? entry.rawModel
							this.config = { ...this.config, device: `${entry.ip}|${entry.rawModel}`, model: normalizedModel }
							this.saveConfig(this.config)
							setDiscoveryVariables(this, { ...entry, model: entry.rawModel, available: true })
							this.mixer = this.createMixer(entry.rawModel, entry.ip)
							if (this.mixer === null) return
							this.familyServices?.startMeter(Boolean(this.config.unicastMetering))
							void this.mixer.connect()
						})
					}
				},
				onDiscoveryError: (message: string) => {
					logger.error(`Discovery error: ${message}`)
					this.updateStatus(InstanceStatus.ConnectionFailure, message)
					void this.stopDiscovery()
				},
				onMeterData: (data: Buffer) => {
					this.mixer?.meter?.processPacket(data)
				},
			})
		}

		if (this.discoveryActive) return

		logDetail(logger, 'Discovery: scanning for mixers…')
		this.updateStatus(InstanceStatus.Connecting, 'Scanning network for mixers…')
		this.familyServices.startDiscovery()
		this.discoveryActive = true
	}

	private async stopDiscoveryBroadcast(): Promise<void> {
		if (!this.discoveryActive || this.familyServices === null) return Promise.resolve()
		return new Promise((resolve) => {
			this.familyServices!.stopDiscovery(() => {
				this.discoveryActive = false
				logger.debug('Discovery: broadcast stopped (services kept alive for meter)')
				resolve()
			})
		})
	}

	private async stopDiscovery(): Promise<void> {
		if (this.familyServices === null) return Promise.resolve()
		return new Promise((resolve) => {
			this.familyServices!.stopDiscovery(() => {
				this.discoveryActive = false
				this.familyServices = null
				logger.debug('Discovery: scan stopped and services released')
				resolve()
			})
		})
	}

	private createMixer(model: string, host: string): DM<ModuleSchema> | null {
		const family = familyForModel(model)
		if (family === null) {
			const message = `Unsupported console model "${model}"`
			logger.error(message)
			this.updateStatus(InstanceStatus.ConnectionFailure, message)
			return null
		}
		return family.createMixer(this, model, host)
	}

	updatePresets(): void {
		UpdatePresets(this)
	}

	updateVariableDefinitions(): void {
		const params = this.getMixer()?.schema.getAllParameters() ?? []
		this.setVariableDefinitions(BuildVariableDefinitions(params))
	}
}
