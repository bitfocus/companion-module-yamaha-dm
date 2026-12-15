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
import { type DM } from './DM.js'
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
const INITIAL_RETRY_MS = 2000
const DISCOVERY_WINDOW_MS = 30_000
const DISCOVERY_REFRESH_GRACE_MS = 1000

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
	private discoveryStopTimer: NodeJS.Timeout | null = null
	private dropdownRefreshUntil = 0
	private destroyed = false
	private connection = new AbortController()
	private retryTimer: NodeJS.Timeout | null = null
	private retryDelay = INITIAL_RETRY_MS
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

		if (
			this.config.connectionMode === 'mixer' &&
			this.config.device !== 'manual' &&
			!(this.config.rivage && this.config.devMode)
		) {
			this.lastConnectedMac = this.config.lastConnectedMac ?? ''
			this.config = { ...this.config, device: '' }
		}

		logDetail(logger, 'init: returning to Companion — deferring saveConfig/presets/variables/connection to next tick')
		const { signal } = this.connection
		setImmediate(() => {
			if (this.destroyed) return
			logger.debug('init (deferred): saving config')
			this.saveConfig(this.config)

			logger.debug('init (deferred): updating presets')
			this.updatePresets()

			logger.debug('init (deferred): updating variable definitions')
			this.updateVariableDefinitions()

			logDetail(logger, 'init (deferred): starting connection')
			void this.startConnection(signal)
		})
	}

	async destroy(): Promise<void> {
		logger.debug('destroy')
		this.destroyed = true
		this.cancelConnection()
		await this.stopMixer()
		await this.stopDiscovery()
	}

	async configUpdated(config: ModuleConfig): Promise<void> {
		if (this.destroyed) return
		this.cancelConnection()
		this.connection = new AbortController()
		const { signal } = this.connection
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
				if (signal.aborted) return
				if (needsSave) {
					logger.debug('configUpdated (deferred): saving config')
					this.saveConfig(this.config)
				}

				this.resetManualRetry()
				await this.stopMixer()
				if (signal.aborted) return
				await this.stopDiscovery()

				logDetail(logger, 'configUpdated (deferred): starting connection')
				void this.startConnection(signal)
			})()
		})
	}

	getConfigFields(): SomeCompanionConfigField[] {
		if (
			this.config?.connectionMode === 'mixer' &&
			!(this.config.rivage && this.config.devMode) &&
			Date.now() >= this.dropdownRefreshUntil
		) {
			this.startDiscovery(true)
		}
		return GetConfigFields(this.config, this.discovered)
	}

	private cancelConnection(): void {
		this.connection.abort()
		this.resetManualRetry()
	}

	private resetManualRetry(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer)
		this.retryTimer = null
		this.retryDelay = INITIAL_RETRY_MS
	}

	private scheduleManualRetry(reason: string): void {
		const { signal } = this.connection
		if (
			signal.aborted ||
			this.retryTimer ||
			this.config.connectionMode !== 'mixer' ||
			this.config.device !== 'manual' ||
			!this.config.host
		)
			return
		const delay = this.retryDelay
		this.retryDelay = Math.min(delay * 2, 30000)
		this.updateStatus(InstanceStatus.ConnectionFailure, `${reason}. Retrying in ${delay / 1000}s`)
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null
			void this.startConnection(signal)
		}, delay)
	}

	private async startConnection(signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.mixer) return
		logDetail(
			logger,
			`startConnection: entered (connectionMode="${this.config.connectionMode}" device="${this.config.device}")`,
		)

		if (this.config.connectionMode === 'editor') {
			logger.debug('startConnection: taking editor-mode branch')
			await this.stopDiscovery()
			if (signal.aborted) return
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
			if (!(this.config.rivage && this.config.devMode)) this.startDiscovery()
			if (!this.config.host) {
				logger.warn('Manual mode: no IP address configured')
				this.updateStatus(InstanceStatus.BadConfig, 'No IP address configured')
				return
			}
			this.setVariableValues({ [VAR.MIXER_IP]: this.config.host })

			const isConfiguredRivage = Boolean(this.config.rivage && this.config.devMode)
			let productName: string | null = null
			let detected = null
			if (!isConfiguredRivage) {
				logDetail(logger, `Manual mode: probing ${this.config.host} to detect console type`)
				this.updateStatus(InstanceStatus.Connecting, 'Detecting console type…')
				logger.debug(`Manual mode: probing ${this.config.host} — this can take up to 10s`)
				productName = await DEFAULT_MIXER_FAMILY.probeModel(this, this.config.host, signal)
				if (signal.aborted) return
				logger.debug(`Manual mode: probe returned productName="${productName ?? '(null)'}"`)
				detected = productName !== null ? deriveModelFromRawModel(productName) : null
			}

			let model: string
			if (isConfiguredRivage) {
				model = 'Rivage'
				logDetail(logger, 'Manual mode: Rivage selected — skipping standard console probe')
			} else if (detected !== null) {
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
				this.scheduleManualRetry(`Could not detect console type at ${this.config.host}`)
				return
			}

			logDetail(logger, `Manual mode: connecting to ${this.config.host} as ${model}`)
			await this.connectMixer(model, this.config.host)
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
			await this.connectMixer(parsed.rawModel, parsed.ip)
			return
		}

		this.startDiscovery()
	}

	private async stopMixer(): Promise<void> {
		if (this.mixer !== null) {
			const mixer = this.mixer
			this.mixer = null
			this.familyServices?.stopMeter()
			clearDiscoveryVariables(this)
			await mixer.disconnect()
		}
	}

	public handleUnexpectedMixerDisconnect(mixer: unknown): void {
		if (!this.mixer || this.mixer !== mixer) {
			logger.debug('Unexpected disconnect from a superseded mixer instance — ignoring')
			return
		}
		logger.warn('Unexpected mixer disconnect')
		if (this.mixer.isReady()) this.retryDelay = INITIAL_RETRY_MS
		this.clearDiscoveryStopTimer()
		this.mixer = null
		this.familyServices?.stopMeter()
		clearDiscoveryVariables(this)
		if (this.config.device === 'manual') {
			this.scheduleManualRetry(`Lost connection to ${this.config.host}`)
			return
		}
		this.startDiscovery()
	}

	private startDiscovery(fromSettings = false): void {
		if (this.destroyed) return
		if (this.discoveryActive) {
			if (!fromSettings && this.mixer === null) this.clearDiscoveryStopTimer()
			return
		}

		if (this.familyServices === null) {
			const { signal } = this.connection
			this.familyServices = DEFAULT_MIXER_FAMILY.createServices({
				onDeviceFound: (found: FoundDevice) => {
					if (signal.aborted || !this.discoveryActive || !found.available) {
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
					const previous = this.discovered[existing]
					const changed =
						!previous ||
						previous.ip !== entry.ip ||
						previous.rawModel !== entry.rawModel ||
						previous.name !== entry.name ||
						previous.unitId !== entry.unitId ||
						previous.mac !== entry.mac
					if (!previous) {
						this.discovered.push(entry)
						logDetail(logger, `Discovery: found ${found.name} (${found.rawModel}) at ${found.ip} [${found.mac}]`)
					} else if (changed) {
						this.discovered[existing] = entry
					}

					const reconnect =
						found.mac &&
						found.mac === this.lastConnectedMac &&
						this.config.device !== 'manual' &&
						this.config.connectionMode === 'mixer' &&
						this.mixer === null
					if (reconnect) {
						logDetail(
							logger,
							`Discovery: last-connected device found (MAC ${found.mac}) — auto-connecting to ${entry.name} at ${entry.ip}`,
						)
						const normalizedModel = deriveModelFromRawModel(entry.rawModel)?.id ?? entry.rawModel
						this.config = { ...this.config, device: `${entry.ip}|${entry.rawModel}`, model: normalizedModel }
					}
					if (reconnect || changed) {
						// Companion can request the fields again after this save, even if the scan has ended.
						this.dropdownRefreshUntil = Date.now() + DISCOVERY_REFRESH_GRACE_MS
						this.saveConfig(this.config)
					}
					if (reconnect) {
						setDiscoveryVariables(this, { ...entry, model: entry.rawModel, available: true })
						void this.connectMixer(entry.rawModel, entry.ip)
					}
				},
				onDiscoveryError: (message: string) => {
					if (signal.aborted) return
					logger.error(`Discovery error: ${message}`)
					const hasMixer = this.mixer !== null
					if (!hasMixer) this.updateStatus(InstanceStatus.ConnectionFailure, message)
					void this.stopDiscovery(!hasMixer)
				},
				onMeterData: (data: Buffer) => {
					this.mixer?.meter?.processPacket(data)
				},
			})
		}

		logDetail(logger, 'Discovery: scanning for mixers…')
		if (!fromSettings) this.updateStatus(InstanceStatus.Connecting, 'Scanning network for mixers…')
		this.familyServices.startDiscovery()
		this.discoveryActive = true
		if (fromSettings) this.scheduleDiscoveryStop()
	}

	private async stopDiscovery(releaseServices = true): Promise<void> {
		this.clearDiscoveryStopTimer()
		const services = this.familyServices
		this.discoveryActive = false
		if (releaseServices) this.familyServices = null
		if (services === null) return
		return new Promise((resolve) => {
			services.stopDiscovery(() => {
				logger.debug('Discovery: scan stopped')
				resolve()
			})
		})
	}

	private clearDiscoveryStopTimer(): void {
		if (this.discoveryStopTimer === null) return
		clearTimeout(this.discoveryStopTimer)
		this.discoveryStopTimer = null
	}

	private scheduleDiscoveryStop(): void {
		this.clearDiscoveryStopTimer()
		this.discoveryStopTimer = setTimeout(() => void this.stopDiscovery(false), DISCOVERY_WINDOW_MS)
	}

	private async connectMixer(model: string, host: string): Promise<void> {
		if (this.destroyed || this.mixer) return
		const mixer = this.createMixer(model, host)
		this.mixer = mixer
		if (mixer === null) return

		const services = this.familyServices
		if (this.discoveryActive) this.scheduleDiscoveryStop()

		services?.startMeter(Boolean(this.config.unicastMetering), mixer.getMeterMulticastGroup())
		await mixer.connect()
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
