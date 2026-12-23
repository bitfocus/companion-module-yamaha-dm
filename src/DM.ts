import { decodeStageMix, encodeStageMix } from './rivageStageMix.js'
import { InstanceStatus, createModuleLogger } from '@companion-module/base'
import type {
	InstanceBase,
	InstanceTypes,
	CompanionActionDefinitions,
	CompanionFeedbackDefinitions,
	CompanionOptionValues,
} from '@companion-module/base'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, lstatSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { Network } from './network.js'
import { logDetail, logDevOnly, logDebug } from './devMode.js'
import {
	KEEPALIVE_TIMEOUT_MS,
	KEEPALIVE_SEND_INTERVAL_MS,
	LOG_KEEPALIVE,
	HEADER_LENGTH,
	FLAG_HASH_REQUEST,
	FLAG_HASH_REPLY,
	FLAG_COMPLETE_SIGNAL,
	FLAG_MMSXLIT_DUMP,
	FLAG_PARAMETER_CHANGE,
	FLAG_EEVT_CALL,
	EEVT_KEEPALIVE,
	EEVT_REQUEST_METER,
	EEVT_SET_CLIENT_TYPE,
	EEVT_ON_SET_CLIENT_TYPE,
	RR_INITIATOR,
	RR_ACKNOWLEDGER,
	PARAMETER_CHANGE_MAGIC_CLIENT_TO_MIXER,
	TCP_PORT,
	YMDP_MULTICAST_GROUP,
	type ChinfoChannelType,
	type ModelConfig,
	type StereoChoice,
} from './protocol.js'
import {
	decodePropsFromPacket,
	propToString,
	parseMmsxlit,
	extractCompactMmsxlitStatus,
	extractKey,
	extractValue,
	keyToString,
	extractFunctionHash,
	formatAllProps,
	yieldToEventLoop,
	probeProductName,
	probeMmsxlitProperty,
	type WireValue,
} from './parsing.js'
import { Hash1Cache, MmsxlitCache } from './caches.js'
import { SchemaLoader, getCacheDir, seedMmsxlitCache } from './schemaLoader.js'
import type { PresetModelConfig } from './presets.js'
import { BuildActionDefinitions } from './actions.js'
import { BuildFeedbackDefinitions } from './feedbacks.js'
import { BuildVariableDefinitions } from './variables.js'
import { isSourceInfoKind } from './sourceInfo.js'
import type ModuleInstance from './main.js'
import type { ModuleConfig } from './config.js'
import {
	buildPacket,
	buildRootList,
	buildEevtRequest,
	buildLibraryURequest,
	buildLibraryUContentRequest,
	buildLibraryAnnouncement,
	buildEditorClientTypePacket,
	buildEditorSyncDirectionPacket,
	buildEevtReply,
	buildKeepalivePacket,
	buildParameterChangePacket,
	getPacketTag,
	encodeUint8,
	encodeUint16,
	encodeUint32,
	encodeString,
	encodeByteArray,
} from './packet.js'
import { readVariablesFromStore, setChannelCountVariables, VAR, type VariablesSchema } from './variables.js'
import { Mixer } from './mixer.js'
import { rawToDisplay, invalidateChoicesForPath, type ChannelChoicesCache } from './schemaHelpers.js'
import type { Meter, MeterValue } from './meters.js'

const logger = createModuleLogger('DM')

interface LibraryUDownload {
	data: Buffer
	expectedSize: number
	ranges: Array<{ start: number; end: number }>
}

interface LibrarySyncAnnouncement {
	tag: string
	name: string
}

const UNICAST_METER_RENEW_INTERVAL_MS = 8000
const UNICAST_METER_ARGS = 'metertype:unicast operation:start target:all interval:30 duration:10000'

const CONSOLE_FIRMWARE_TAG = 'MPRO'
const CONSOLE_FIRMWARE_PATH = 'Property.Specification.Unit.FirmwareVersion'
function buildHashReply(tag: string, functionName: string, hash1: string): Buffer {
	return buildPacket(
		tag,
		buildRootList(FLAG_HASH_REPLY, RR_INITIATOR, [
			encodeUint8(0x00),
			encodeString(functionName),
			encodeByteArray(Buffer.from(hash1, 'hex')),
			encodeByteArray(Buffer.alloc(16)),
		]),
	)
}

export enum ConnectionState {
	DISCONNECTED,
	HANDSHAKE_PROPERTY,
	HANDSHAKE_FUNCTIONS,
	READY,
}

export type DecodedChannel = {
	type: ChinfoChannelType | 'unknown'
	number: number
	label: string
	chinfo: number
}

export type PacketHeader = {
	tag: string
	flag: number
	rr: number
}

export function parseChinfoArg(args: string): number | null {
	const m = args.match(/\bCHINFO:(\d+)/)
	if (!m) return null
	return parseInt(m[1], 10)
}

export interface DmInstanceTypes extends InstanceTypes {
	variables: VariablesSchema
	secrets: undefined
}

export abstract class DM<TConfig extends DmInstanceTypes> extends Mixer<TConfig> {
	protected getParameterChangeMagic(): number {
		return PARAMETER_CHANGE_MAGIC_CLIENT_TO_MIXER
	}

	protected getCacheModelName(): string {
		return this.getModelName()
	}

	protected getSchemaModelName(): string {
		return this.getModelName()
	}

	protected getChoicesSchemaName(): string {
		return this.getSchemaModelName()
	}

	protected getDefaultSeedModelName(): string {
		return this.getSchemaModelName()
	}

	protected getTcpPort(): number {
		return TCP_PORT
	}

	protected connectionState: ConnectionState = ConnectionState.DISCONNECTED
	private retired = false
	private readonly selectedChannelConsumers = new Set<string>()
	private selectedChannelRetry: NodeJS.Timeout | null = null
	private librarySyncActive = false
	private pendingLibraryMetadata: { path: string; requestContents: boolean } | null = null
	private librarySyncStatusReceived = false
	private librarySyncStatusArgs = ''
	private librarySyncIdle = false
	private libraryDownloads = new Map<string, LibraryUDownload>()
	private completedLibraryFiles = new Set<string>()
	private failedLibraryDownloads = new Set<string>()
	private libraryMetadataRequests = new Set<string>()
	protected definitionsReady = false

	protected network: Network | null = null
	public meter: Meter | null = null
	protected meterStore: Map<string, MeterValue> = new Map()
	private unicastMeterTimer: NodeJS.Timeout | null = null
	private readonly actionMultidropdowns = new Map<string, string[]>()

	protected rebuildTriggerSuffixes: Set<string> = new Set(['Label.Name'])

	protected abstract createMeter(): Meter | null

	protected getLibrarySyncAnnouncements(): readonly LibrarySyncAnnouncement[] {
		return []
	}

	protected getLibraryNamespace(_path: string): string {
		return ''
	}

	protected getLibraryTransportTags(): readonly string[] {
		return ['d020']
	}

	protected getLibraryTransportTag(_path: string): string {
		return 'd020'
	}

	protected getLibraryFileExtension(): string {
		return ''
	}

	protected sendLibraryMetadataResponse(path: string, _statusArgs: string, _requestContents = true): void {
		void this.sendRaw(buildLibraryURequest(path, this.getLibraryNamespace(path), this.getLibraryTransportTag(path)))
	}

	protected sendLiveLibraryMetadataResponse(_path: string, _requestContents: boolean): boolean {
		return false
	}

	protected requiresLibraryMetadataRequest(): boolean {
		return false
	}

	protected getLibraryContentRequestOffsets(_path: string, _size: number): readonly number[] | null {
		return null
	}

	protected onLibraryMetadataAnnounced(_path: string): void {}

	protected onLibraryFileCached(_path: string, _file: Buffer): void {}

	protected onIncomingParameterChanged(_tag: string, _path: string, _previous: unknown, _current: unknown): void {}

	public subscribeMeter(highByte: number, channelIndex: number, rawType: number, feedbackId: string): void {
		if (this.meter === null) return
		this.meter.subscribe(highByte, rawType, channelIndex, (point) => {
			const key = `${highByte}:${rawType}:${channelIndex}`
			if (this.meterStore.get(key) === point.value) return
			this.meterStore.set(key, point.value)
			void this.checkFeedbacks(feedbackId)
		})
	}

	public unsubscribeMeter(highByte: number, channelIndex: number, rawType: number): void {
		this.meter?.unsubscribe(highByte, rawType, channelIndex)
		this.meterStore.delete(`${highByte}:${rawType}:${channelIndex}`)
	}

	public getMeterValue(highByte: number, channelIndex: number, rawType: number): MeterValue | null {
		return this.meterStore.get(`${highByte}:${rawType}:${channelIndex}`) ?? null
	}

	private _recWait = false

	public get recWait(): boolean {
		return this._recWait
	}

	public set recWait(value: boolean) {
		this._recWait = value
		this.setVariableValues({ [VAR.REC_WAIT]: String(value) })
		void this.checkFeedbacks('useTiming')
	}

	protected schemaIndex: SchemaLoader

	protected hash1Cache: Hash1Cache
	protected mmsxlitCache: MmsxlitCache
	public readonly choicesCache: ChannelChoicesCache = new Map()
	private readonly pendingSubscriptions = new Map<string, string>()
	private readonly activeSubscriptionTags = new Set<string>()
	private readonly subscriptionAckTags = new Set<string>()
	private readonly mmsxlitProcessingTags = new Set<string>()
	private readonly mmsxlitAvailableTags = new Set<string>()
	private clientTypeEventPending = false
	private initialSyncComplete = false
	private rebuildPending = false

	protected storeIncomingValue(
		tag: string,
		functionName: string,
		collectionIndices: number[],
		arrayIndices: number[],
		value: WireValue,
	): void {
		const meta = this.schemaIndex.lookup(tag, collectionIndices, arrayIndices, 'storeValue')
		const path =
			meta !== null
				? `${functionName}.${meta.path}`
				: `${functionName}[${collectionIndices.join(',')}:${arrayIndices.join(',')}]`
		const previousValue = this.dataStore.get(tag, path)?.value
		this.dataStore.set(tag, path, value)
		if (!Object.is(previousValue, value)) {
			this.onIncomingParameterChanged(tag, path, previousValue, value)
		}
		if (tag === CONSOLE_FIRMWARE_TAG && path === CONSOLE_FIRMWARE_PATH && typeof value === 'string') {
			void this.handleFirmwareVersion(value)
		}
	}

	protected requiresExactFirmwareSchema(): boolean {
		return true
	}

	private async handleFirmwareVersion(firmwareVersion: string): Promise<void> {
		if (!this.requiresExactFirmwareSchema()) {
			logDevOnly(logger, `Ignoring cached firmware ${firmwareVersion} in non-mixer mode`)
			return
		}
		await this.schemaIndex.updateFirmwareVersion(firmwareVersion)
		if (this.schemaIndex.hasExactFirmwareSchema()) return

		const available = this.schemaIndex.getAvailableFirmwareVersions()
		const message =
			`Console firmware ${firmwareVersion} has no matching module schema. ` +
			`Available module firmware versions: ${available.length > 0 ? available.join(', ') : '(none)'}`
		logger.error(message)
		this.updateStatus(InstanceStatus.ConnectionFailure, message)
		this.retired = true
		this.resetSelectedChannelRequests()
		this.stopKeepaliveTimer()
		this.stopKeepaliveSend()
		this.queue.clear()
		this.connectionState = ConnectionState.DISCONNECTED
		this.connected = false
		void this.closeConnection()
	}

	protected sendFadeStep(
		tag: string,
		fnName: string,
		colIndices: number[],
		arrIndices: number[],
		value: number,
		wireType: number,
	): void {
		const packet = buildParameterChangePacket(
			tag,
			fnName,
			colIndices,
			arrIndices,
			value,
			wireType,
			this.getParameterChangeMagic(),
		)
		this.sendDirect(packet, true)
	}

	constructor(instance: InstanceBase<TConfig>, host: string, port: number) {
		super(instance, host, port)

		this.schemaIndex = new SchemaLoader(this.getModelName(), this.getSchemaModelName(), this.getChoicesSchemaName())
		this.schemaIndex.setRebuildCallback(() => this.scheduleRebuild())

		const modelName = this.getCacheModelName()
		const isProbe = modelName === 'DETECT'
		if (!isProbe) seedMmsxlitCache(modelName, this.getDefaultSeedModelName())
		const cacheDir = getCacheDir()
		const hash1File = join(cacheDir, `${modelName}-hash1.json`)
		const mmsxlitFile = join(cacheDir, `${modelName}-mmsxlit.json`)

		this.hash1Cache = new Hash1Cache({
			load: () => {
				if (isProbe) return ''
				try {
					return existsSync(hash1File) ? readFileSync(hash1File, 'utf-8') : ''
				} catch (err) {
					logger.error(`Failed to read hash1 cache file ${hash1File}: ${String(err)}`)
					return ''
				}
			},
			save: (hash1Json: string) => {
				if (isProbe) return
				try {
					writeFileSync(hash1File, hash1Json, 'utf-8')
				} catch (err) {
					logger.error(`Failed to write hash1 cache file ${hash1File}: ${String(err)}`)
				}
			},
		})

		this.mmsxlitCache = new MmsxlitCache({
			load: () => {
				if (isProbe) return ''
				try {
					return existsSync(mmsxlitFile) ? readFileSync(mmsxlitFile, 'utf-8') : ''
				} catch (err) {
					logger.error(`Failed to read mmsxlit cache file ${mmsxlitFile}: ${String(err)}`)
					return ''
				}
			},
			save: (mmsxlitJson: string) => {
				if (isProbe) return
				try {
					writeFileSync(mmsxlitFile, mmsxlitJson, 'utf-8')
				} catch (err) {
					logger.error(`Failed to write mmsxlit cache file ${mmsxlitFile}: ${String(err)}`)
				}
			},
		})
	}

	public async connect(): Promise<void> {
		logDevOnly(logger, `Connecting to ${this.host}:${this.port} — ${this.getModelName()}`)
		this.updateStatus(InstanceStatus.Connecting)
		this.mmsxlitAvailableTags.clear()
		this.activeSubscriptionTags.clear()
		this.subscriptionAckTags.clear()
		this.mmsxlitProcessingTags.clear()
		this.initialSyncComplete = false
		this.rebuildPending = false
		this.meter = this.createMeter()
		await this.openConnection()
	}

	public async disconnect(): Promise<void> {
		logDevOnly(logger, `Disconnecting from ${this.host}:${this.port}`)
		this.retired = true
		this.resetSelectedChannelRequests()
		this.stopKeepaliveTimer()
		this.stopKeepaliveSend()
		this.stopUnicastMetering()
		this.cancelScheduledRebuild()
		this.queue.clear()
		this.connectionState = ConnectionState.DISCONNECTED
		this.dataStore.clear()
		this.mmsxlitAvailableTags.clear()
		this.activeSubscriptionTags.clear()
		this.subscriptionAckTags.clear()
		this.mmsxlitProcessingTags.clear()
		this.initialSyncComplete = false
		this.rebuildPending = false
		this.choicesCache.clear()
		this.fades.cancelAll()
		this.connected = false
		this.updateStatus(InstanceStatus.Disconnected)
		this.meter = null
		this.meterStore.clear()
		await this.closeConnection()
	}

	public receive(packet: Buffer): void {
		this.onPacketReceived(packet)
	}

	public onReady(): void {
		logDetail(logger, `${this.getModelName()} ready — subscribing all functions`)
		this.updateStatus(InstanceStatus.Ok)
		this.startUnicastMetering()
		this.maybeCompleteInitialSync()
	}

	public isReady(): boolean {
		return this.connectionState === ConnectionState.READY && this.initialSyncComplete
	}

	public override scheduleRebuild(): void {
		if (!this.initialSyncComplete) {
			this.rebuildPending = true
			return
		}
		super.scheduleRebuild()
	}

	private maybeCompleteInitialSync(): void {
		if (this.initialSyncComplete || this.connectionState !== ConnectionState.READY) return
		if (![...this.activeSubscriptionTags].every((tag) => this.subscriptionAckTags.has(tag))) return
		if (this.mmsxlitProcessingTags.size > 0) return

		this.initialSyncComplete = true
		logDetail(logger, 'Initial function sync complete — rebuilding definitions once')
		if (this.rebuildPending) {
			this.rebuildPending = false
			super.scheduleRebuild()
		}
	}

	protected rebuildDefinitions(): void {
		logDevOnly(logger, 'Rebuilding actions/feedbacks')
		const actionDefinitions = this.buildActionDefinitions()
		this.actionMultidropdowns.clear()
		for (const [id, action] of Object.entries(actionDefinitions)) {
			if (!action) continue
			const multidropdowns = action.options.filter((option) => option.type === 'multidropdown')
			const fieldIds = multidropdowns.map((option) => option.id)
			this.actionMultidropdowns.set(id, fieldIds)
		}
		this.instance.setActionDefinitions(actionDefinitions)
		this.instance.setFeedbackDefinitions(this.buildFeedbackDefinitions())
		const inst = this.instance as unknown as {
			setVariableDefinitions(defs: Record<string, { name: string }>): void
			updatePresets(): void
		}
		inst.setVariableDefinitions(this.buildVariableDefinitions())
		inst.updatePresets()
		this.definitionsReady = true
		this.setVariableValues({ [VAR.REC_WAIT]: String(this.recWait) })
		this.setVariableValues(setChannelCountVariables(this.schemaIndex.getAllParameters()))
		this.processIncomingQueue()
		setImmediate(() => {
			this.checkAllFeedbacks()
		})
	}

	public buildActionDefinitions(): CompanionActionDefinitions {
		return BuildActionDefinitions(this.instance as unknown as ModuleInstance)
	}

	public isActionAvailable(actionId: string): boolean {
		return this.actionMultidropdowns.has(actionId)
	}

	public buildFeedbackDefinitions(): CompanionFeedbackDefinitions {
		return BuildFeedbackDefinitions(this.instance as unknown as ModuleInstance)
	}

	public buildVariableDefinitions(): Record<string, { name: string }> {
		return BuildVariableDefinitions(this.schemaIndex.getAllParameters())
	}

	public async sendParameterChange(
		tag: string,
		functionName: string,
		collectionIndices: number[],
		arrayIndices: number[],
		value: number | string,
		wireType: number,
		signal?: AbortSignal,
		quiet = false,
	): Promise<void> {
		signal?.throwIfAborted()
		const packet = buildParameterChangePacket(
			tag,
			functionName,
			collectionIndices,
			arrayIndices,
			value,
			wireType,
			this.getParameterChangeMagic(),
		)
		const meta = this.schemaIndex.lookup(tag, collectionIndices, arrayIndices, 'sendParam', quiet)
		const path = meta
			? `${functionName}.${meta.path}`
			: `${functionName}[${collectionIndices.join(',')}:${arrayIndices.join(',')}]`
		if (!quiet) logDetail(logger, `→ PARAM ${tag} ${path} = ${String(value)}`)
		const paramLookup = this.schemaIndex.lookupParam(tag, path)
		const writeOnly = (paramLookup?.def.metadata.accessType ?? '').trim().toLowerCase() === 'w'
		if (writeOnly) {
			signal?.throwIfAborted()
			if (quiet) await this.sendRaw(packet, true)
			else await this.send(packet)
			return
		}
		signal?.throwIfAborted()
		this.dataStore.set(tag, path, value)
		if (paramLookup) {
			const feedbackId = `${tag}.${paramLookup.def.id}` as Extract<keyof TConfig['feedbacks'], string>
			void this.checkFeedbacks(feedbackId)
		} else {
			this.checkAllFeedbacks()
		}
		if (quiet) await this.sendRaw(packet, true)
		else await this.send(packet)
	}

	public async send(packet: Buffer): Promise<void> {
		const key = extractKey(packet)
		const tag = getPacketTag(packet)
		const meta = this.schemaIndex.lookup(tag, key.collectionIndices, key.arrayIndices, 'send')
		const path = meta ? `${key.functionName}.${meta.path}` : keyToString(key)
		logDevOnly(logger, `→ QUEUED ${tag} ${path} = ${String(extractValue(packet))}`)
		this.queue.enqueueOutgoing(packet)
	}

	private sendDirect(packet: Buffer, quiet = false): void {
		if (!this.connected) return
		const key = extractKey(packet)
		const tag = getPacketTag(packet)
		const meta = this.schemaIndex.lookup(tag, key.collectionIndices, key.arrayIndices, 'sendDirect', quiet)
		const path = meta ? `${key.functionName}.${meta.path}` : keyToString(key)
		const directValue = extractValue(packet)
		if (!quiet) logDevOnly(logger, `→ DIRECT ${tag} ${path} = ${String(directValue)}`)
		this.dataStore.set(tag, path, directValue)
		const directLookup = this.schemaIndex.lookupParam(tag, path)
		if (directLookup) {
			const feedbackId = `${tag}.${directLookup.def.id}` as Extract<keyof TConfig['feedbacks'], string>
			void this.checkFeedbacks(feedbackId)
		}
		void this.sendRaw(packet, quiet)
	}

	public abstract getModelName(): string

	public getMeterMulticastGroup(): string {
		return YMDP_MULTICAST_GROUP
	}
	protected abstract getModelConfig(): ModelConfig

	public getPresetConfig(): PresetModelConfig {
		return { tapTempo: null, stripConfigs: [] }
	}

	public abstract decodeChinfo(chinfo: number): DecodedChannel

	public abstract buildChinfo(type: ChinfoChannelType, num: number, stereoIndex?: 0 | 1 | 2 | 3): number | null

	public getAdditionalChinfoChoices(): readonly { id: string; label: string }[] {
		return this.getModelConfig().chinfoChoices ?? []
	}

	public getInputPatchSourceChoices(): readonly { id: string; label: string }[] {
		return []
	}

	public get schema(): SchemaLoader {
		return this.schemaIndex
	}

	protected onTcpConnected(): void {
		logDetail(logger, `${this.getModelName()} TCP connected — starting Property handshake`)
		this.connected = true
		this.connectionState = ConnectionState.HANDSHAKE_PROPERTY
		this.resetKeepaliveTimer()
		this.startKeepaliveSend()
		this.sendHashRequest('MPRO', 'Property')
	}

	protected async openConnection(): Promise<void> {
		logDebug(logger, `${this.getModelName()} openConnection to ${this.host}`)
		this.network = new Network({
			onDiscovered: () => {},
			onConnected: () => {
				if (this.retired) {
					logDebug(logger, `${this.getModelName()} onConnected fired after retirement — ignoring`)
					return
				}
				this.onTcpConnected()
			},
			onDataReceived: () => {
				if (this.retired) return
				this.resetKeepaliveTimer()
			},
			onPacket: (packet: Buffer) => {
				if (this.retired) return
				this.receive(packet)
			},
			onDisconnected: () => {
				if (this.retired) {
					logDebug(logger, `${this.getModelName()} onDisconnected fired after retirement — ignoring`)
					return
				}
				logger.warn(`${this.getModelName()} TCP disconnected`)
				this.notifyUnexpectedDisconnect()
				void this.disconnect()
			},
			onError: (err: Error) => {
				if (this.retired) {
					logDebug(logger, `${this.getModelName()} onError fired after retirement — ignoring: ${err.message}`)
					return
				}
				logger.error(`${this.getModelName()} network error: ${err.message}`)
				this.updateStatus(InstanceStatus.ConnectionFailure, err.message)
				this.notifyUnexpectedDisconnect()
				void this.disconnect()
			},
		})
		this.network.connect(this.host, this.getTcpPort())
	}

	protected async closeConnection(): Promise<void> {
		logDebug(logger, `${this.getModelName()} closeConnection`)
		this.network?.disconnectTcp()
		this.network = null
	}

	protected onPacketReceived(packet: Buffer): void {
		if (packet.length < HEADER_LENGTH + 9) {
			logger.warn(`onPacketReceived: packet too short (${packet.length} bytes)`)
			return
		}

		const { tag, flag, rr } = this.readPacketHeader(packet)

		if (tag === 'EEVT' && flag === FLAG_EEVT_CALL) {
			this.onEevt(packet)
			return
		}

		logDevOnly(
			logger,
			`← RECEIVED tag=${tag} flag=0x${flag.toString(16).padStart(4, '0')} rr=0x${rr.toString(16)} len=${packet.length}`,
		)

		if (this.connectionState !== ConnectionState.READY) {
			this.onHandshakePacket(tag, flag, rr, packet)
			return
		}

		if (this.handleCommonReadyPacket(packet)) return
		if (this.getLibraryTransportTags().includes(tag) && flag === 0x0201 && rr === RR_INITIATOR) {
			this.onLibraryUMetadata(packet)
			return
		}
		if (
			this.getLibrarySyncAnnouncements().some((entry) => entry.tag === tag) &&
			flag === 0x0401 &&
			rr === RR_INITIATOR
		) {
			logger.debug('LibraryU announcement request received — acknowledging file-transfer capability')
			const announcement = this.getLibrarySyncAnnouncements().find((entry) => entry.tag === tag)
			if (announcement) void this.sendRaw(buildLibraryAnnouncement(tag, announcement.name, RR_ACKNOWLEDGER))
			return
		}
		if (this.getLibraryTransportTags().includes(tag) && flag === 0x0203 && rr === RR_INITIATOR) {
			this.onLibraryUChunk(packet)
			return
		}
		if (flag === FLAG_HASH_REQUEST || flag === FLAG_HASH_REPLY || flag === FLAG_COMPLETE_SIGNAL) {
			this.onHandshakePacket(tag, flag, rr, packet)
		} else {
			if (flag === 0x0117) {
				logDevOnly(logger, `← READY raw flag=0x0117 tag=${tag} hex=${packet.toString('hex')}`)
			}
			logDebug(logger, `← READY unhandled flag=0x${flag.toString(16).padStart(4, '0')} tag=${tag}`)
		}
	}

	private onLibraryUChunk(packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const rawPath = props[3] !== undefined ? propToString(props[3]) : ''
		const namespace = props[2] !== undefined ? propToString(props[2]) : ''
		const requestedPath =
			rawPath.includes('/') || namespace.length === 0 || namespace === 'LibraryU' ? rawPath : `${namespace}/${rawPath}`
		const offset = props[4]?.data.length === 4 ? props[4].data.readUInt32BE(0) : -1

		const chunk = props[5]?.data ?? Buffer.alloc(0)
		if (!requestedPath || offset < 0) {
			logger.warn(`LibraryU file chunk malformed for ${requestedPath || '(unknown path)'}`)
			return
		}

		if (this.failedLibraryDownloads.has(requestedPath)) return
		if (chunk.length === 0) {
			const download = this.libraryDownloads.get(requestedPath)
			logDebug(logger, `LibraryU file transfer end marker for ${requestedPath} at offset ${offset}`)
			if (download === undefined || download.data.length === 0) return
			if (download.expectedSize > 0 && this.getNextLibraryDownloadOffset(download) < download.expectedSize) {
				logger.warn(
					`LibraryU file transfer ended with gaps for ${requestedPath}: contiguous through ${this.getNextLibraryDownloadOffset(download)} of ${download.expectedSize} bytes`,
				)
				this.libraryDownloads.delete(requestedPath)
				return
			}
			this.completeLibraryDownload(requestedPath, download)
			return
		}
		let download = this.libraryDownloads.get(requestedPath)
		if (download === undefined) {
			download = { data: Buffer.alloc(0), expectedSize: 0, ranges: [] }
			this.libraryDownloads.set(requestedPath, download)
			logDebug(logger, `LibraryU file transfer started for ${requestedPath}`)
		}

		const end = offset + chunk.length
		logDebug(
			logger,
			`LibraryU chunk ${requestedPath}: offset=${offset} length=${chunk.length} end=${end} expected=${download.expectedSize}`,
		)
		if (end > download.data.length) {
			const expanded = Buffer.alloc(end)
			download.data.copy(expanded)
			download.data = expanded
		}
		chunk.copy(download.data, offset)
		const previousContiguousOffset = this.getNextLibraryDownloadOffset(download)
		this.addLibraryDownloadRange(download, offset, end)

		if (this.getLibraryContentRequestOffsets(requestedPath, download.expectedSize) === null) {
			const nextOffset = this.getNextLibraryDownloadOffset(download)
			if (download.expectedSize > nextOffset) {
				if (nextOffset === previousContiguousOffset && offset > nextOffset) {
					logger.warn(
						`LibraryU transfer stalled for ${requestedPath}: gap starts at ${nextOffset}, but mixer returned a chunk at ${offset}; discarding incomplete transfer`,
					)
					this.libraryDownloads.delete(requestedPath)
					this.failedLibraryDownloads.add(requestedPath)
					return
				}
				const nextLength = Math.min(0x800, download.expectedSize - nextOffset)
				logDebug(logger, `LibraryU requesting ${requestedPath}: offset=${nextOffset} length=${nextLength}`)
				void this.sendRaw(
					buildLibraryUContentRequest(
						requestedPath,
						this.getLibraryNamespace(requestedPath),
						nextOffset,
						nextLength,
						this.getLibraryTransportTag(requestedPath),
					),
				)
				return
			}
			if (download.expectedSize === 0 && chunk.length >= 0x800) {
				void this.sendRaw(
					buildLibraryUContentRequest(
						requestedPath,
						this.getLibraryNamespace(requestedPath),
						end,
						0x800,
						this.getLibraryTransportTag(requestedPath),
					),
				)
				return
			}
		}
		// DM3 requests chunks in parallel. Check for missing bytes at the end marker.
		if (download.expectedSize > 0 && this.getNextLibraryDownloadOffset(download) < download.expectedSize) return
		this.completeLibraryDownload(requestedPath, download)
	}

	private addLibraryDownloadRange(download: LibraryUDownload, start: number, end: number): void {
		if (end <= start) return
		const merged: Array<{ start: number; end: number }> = []
		let nextStart = start
		let nextEnd = end
		for (const range of download.ranges) {
			if (range.end < nextStart || range.start > nextEnd) {
				merged.push(range)
				continue
			}
			nextStart = Math.min(nextStart, range.start)
			nextEnd = Math.max(nextEnd, range.end)
		}
		merged.push({ start: nextStart, end: nextEnd })
		merged.sort((a, b) => a.start - b.start)
		download.ranges = merged
	}

	private getNextLibraryDownloadOffset(download: LibraryUDownload): number {
		let offset = 0
		for (const range of download.ranges) {
			if (range.start > offset) return offset
			if (range.end > offset) offset = range.end
		}
		return offset
	}

	private completeLibraryDownload(requestedPath: string, download: LibraryUDownload): void {
		const file = download.data.subarray(0, download.expectedSize || download.data.length)
		const filename = requestedPath.split('/').pop() ?? ''
		const extension = this.getLibraryFileExtension()
		if (!extension) {
			logger.warn(`LibraryU transfer ignored for unsupported model path ${requestedPath}`)
			this.libraryDownloads.delete(requestedPath)
			return
		}
		if (!new RegExp(`^[0-9a-f]{32}\\${extension}$`, 'i').test(filename)) {
			logger.warn(`LibraryU file transfer rejected unsafe filename ${filename || '(empty)'}`)
			this.libraryDownloads.delete(requestedPath)
			return
		}

		const cacheDir = join(getCacheDir(), 'library')
		try {
			mkdirSync(cacheDir, { recursive: true })
			const destination = join(cacheDir, filename)
			const temporary = `${destination}.part`
			writeFileSync(temporary, file)
			renameSync(temporary, destination)
			this.completedLibraryFiles.add(requestedPath)
			logDebug(logger, `LibraryU file transfer complete: cached ${destination} (${file.length} bytes)`)
			this.onLibraryFileCached(requestedPath, file)
			this.scheduleRebuild()
		} catch (err) {
			logger.warn(`LibraryU file transfer cache failed for ${requestedPath}: ${String(err)}`)
		}
		this.libraryDownloads.delete(requestedPath)
	}

	private onLibraryUMetadata(packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const rawPath = props[3] !== undefined ? propToString(props[3]) : ''
		const namespace = props[2] !== undefined ? propToString(props[2]) : ''
		const requestedPath =
			rawPath.includes('/') || namespace.length === 0 || namespace === 'LibraryU' ? rawPath : `${namespace}/${rawPath}`
		if (!this.librarySyncActive || requestedPath.length === 0) {
			logDebug(logger, `LibraryU metadata received for ${requestedPath || '(unknown path)'} without a pending download`)
			return
		}
		const size = props[4]?.data.length === 4 ? props[4].data.readUInt32BE(0) : 0
		const hash = props[5]?.data.toString('hex') ?? ''
		const filename = requestedPath.split('/').pop() ?? ''
		const extension = this.getLibraryFileExtension()
		if (!extension) return
		if (!new RegExp(`^[0-9a-f]{32}\\${extension}$`, 'i').test(filename)) {
			logDebug(
				logger,
				`LibraryU metadata is not a channel-library file: ${requestedPath} — requesting metadata-only skip`,
			)
			if (this.librarySyncIdle && this.sendLiveLibraryMetadataResponse(requestedPath, false)) return
			this.pendingLibraryMetadata = {
				path: requestedPath,
				requestContents: false,
			}
			this.librarySyncStatusReceived = false
			this.processPendingLibraryMetadata()
			return
		}
		this.onLibraryMetadataAnnounced(requestedPath)
		if (this.completedLibraryFiles.has(requestedPath)) {
			logDebug(logger, `LibraryU file already cached this session: ${requestedPath} — skipping duplicate contents`)
			if (this.librarySyncIdle && this.sendLiveLibraryMetadataResponse(requestedPath, false)) return
			this.pendingLibraryMetadata = { path: requestedPath, requestContents: false }
			this.librarySyncStatusReceived = false
			this.processPendingLibraryMetadata()
			return
		}
		const existing = this.libraryDownloads.get(requestedPath)
		this.libraryDownloads.set(requestedPath, {
			data: existing?.data ?? Buffer.alloc(0),
			expectedSize: size,
			ranges: existing?.ranges ?? [],
		})
		if (size > 0 && this.librarySyncIdle && this.sendLiveLibraryMetadataResponse(requestedPath, true)) {
			logDebug(
				logger,
				`LibraryU live file announced: requesting ${requestedPath} (${size} bytes) without sync-status wait`,
			)
			return
		}
		if (this.requiresLibraryMetadataRequest() && !this.libraryMetadataRequests.has(requestedPath)) {
			this.libraryMetadataRequests.add(requestedPath)
			logDebug(logger, `LibraryU metadata announced for ${requestedPath} — requesting metadata before content`)
			void this.sendRaw(
				buildLibraryURequest(
					requestedPath,
					this.getLibraryNamespace(requestedPath),
					this.getLibraryTransportTag(requestedPath),
				),
			)
			const offsets = this.getLibraryContentRequestOffsets(requestedPath, size)
			if (offsets !== null) {
				for (const offset of offsets) {
					const chunkLength = Math.min(0x800, size - offset)
					if (chunkLength > 0) {
						void this.sendRaw(
							buildLibraryUContentRequest(
								requestedPath,
								this.getLibraryNamespace(requestedPath),
								offset,
								chunkLength,
								this.getLibraryTransportTag(requestedPath),
							),
						)
					}
				}
			}
			return
		}

		logDebug(logger, `LibraryU metadata received for ${requestedPath}: size=${size} hash=${hash}`)
		this.pendingLibraryMetadata = { path: requestedPath, requestContents: true }

		this.librarySyncStatusReceived = false
		this.processPendingLibraryMetadata()
	}

	private processPendingLibraryMetadata(): boolean {
		const metadata = this.pendingLibraryMetadata
		if (metadata === null || !this.librarySyncStatusReceived) return false

		this.sendLibraryMetadataResponse(metadata.path, this.librarySyncStatusArgs, metadata.requestContents)
		this.pendingLibraryMetadata = null
		return true
	}

	protected readPacketHeader(packet: Buffer): PacketHeader {
		return {
			tag: getPacketTag(packet),
			flag: packet.readUInt16BE(13),
			rr: packet[15] ?? 0,
		}
	}

	protected handleCommonReadyPacket(packet: Buffer): boolean {
		const { tag, flag } = this.readPacketHeader(packet)

		if (tag === 'EEVT' && flag === FLAG_EEVT_CALL) {
			this.onEevt(packet)
			return true
		}
		if (flag === FLAG_PARAMETER_CHANGE) {
			this.queue.enqueueIncoming(packet)
			this.processIncomingQueue()
			return true
		}
		if (flag === FLAG_MMSXLIT_DUMP) {
			this.onMmsxlitReceived(tag, packet)
			return true
		}
		return false
	}

	protected processIncomingQueue(): void {
		if (!this.definitionsReady) return
		let packet: Buffer | null
		while ((packet = this.queue.popIncoming()) !== null) {
			const tag = getPacketTag(packet)
			const props = decodePropsFromPacket(packet)

			const functionName = props[1] !== undefined ? propToString(props[1]) : tag
			const depth = props[3]?.data?.readUInt16BE(0) ?? 0

			const collectionIndices: number[] = []
			const arrayIndices: number[] = []
			let paramName: string

			const isStringPath = props[4]?.wireType === 0x31
			if (isStringPath) {
				const subPath = propToString(props[4]).replace(/\//g, '.')
				if (props[5]) {
					for (let i = 0; i < depth; i++) {
						arrayIndices.push(props[5].data.readUInt32BE(i * 4))
					}
				}
				const pathMeta = this.schemaIndex.lookupByStringPath(tag, functionName, subPath, arrayIndices)
				paramName = pathMeta ?? `${functionName}.${subPath}[${arrayIndices.join(',')}]`
				logDebug(
					logger,
					`processIncomingQueue: string-path tag=${tag} subPath=${subPath} arr=[${arrayIndices}] → ${paramName}`,
				)
			} else {
				if (props[4] && props[5]) {
					for (let i = 0; i < depth; i++) {
						collectionIndices.push(props[4].data.readUInt32BE(i * 4))
						arrayIndices.push(props[5].data.readUInt32BE(i * 4))
					}
				}
				const meta = this.schemaIndex.lookup(tag, collectionIndices, arrayIndices, 'processIncoming')
				paramName =
					meta !== null
						? `${functionName}.${meta.path}`
						: `${functionName}[${collectionIndices.join(',')}:${arrayIndices.join(',')}]`
			}

			if (props[7]) {
				const valueStr = propToString(props[7])
				logDetail(logger, `← PARAM ${tag} ${paramName} = ${valueStr}`)

				const valueProp = props[7]
				const wireType = valueProp.wireType
				const fieldType = wireType >> 4
				const fieldSize = wireType & 0x0f
				let numericValue: number | string = valueStr

				if (fieldType === 0x3) {
					numericValue = valueStr
				} else if (valueProp.itemCount === 1 && fieldSize === 4) {
					numericValue = fieldType === 0x2 ? valueProp.data.readInt32BE(0) : valueProp.data.readUInt32BE(0)
				}

				if (isStringPath) {
					this.dataStore.set(tag, paramName, numericValue)
				}

				const lookup = this.schemaIndex.lookupParam(tag, paramName)

				const devMode = Boolean((this.getConfig() as Record<string, unknown>)['devMode'])
				if (devMode && lookup && typeof numericValue === 'string') {
					const meta = lookup.def.metadata
					if ((meta.paramKind ?? '') === 'choices') {
						const choiceKey = `${tag}.${lookup.def.id}`
						this.schemaIndex.updateChoices(choiceKey, numericValue)
					}
				}

				this.recordIfRecording(() => {
					if (!lookup) return null
					const { def, optionValues } = lookup
					const actionId = `${tag}.${def.id}`
					const recordedIndices: CompanionOptionValues = { ...optionValues }
					for (const id of this.actionMultidropdowns.get(actionId) ?? []) {
						const index = optionValues[id]
						if (index !== undefined) recordedIndices[id] = [index]
					}
					const scaling = def.metadata.scaling ?? 1
					let recordValue: number | string
					if (typeof numericValue === 'string') {
						recordValue = numericValue
					} else if (isSourceInfoKind(def.metadata.paramKind ?? 'number')) {
						recordValue = `source:${numericValue >>> 0}`
					} else if ((def.metadata.paramKind ?? 'number') === 'chinfo') {
						const ch = this.decodeChinfo(numericValue)
						recordValue = ch.type !== 'unknown' ? `${ch.type}:${ch.number}` : numericValue
					} else {
						recordValue = rawToDisplay(numericValue, def.metadata.minimum ?? 0, scaling)
					}
					return {
						actionId,
						options: {
							...recordedIndices,
							value: recordValue,
							relative: 0,
							relative_value: 0,
							fade: 0,
							fade_time: 1000,
						},
						dedupeKey: `${tag}:${paramName}`,
					}
				})

				if (this.connectionState === ConnectionState.READY) {
					for (const suffix of this.rebuildTriggerSuffixes) {
						if (paramName.endsWith(suffix)) {
							logDevOnly(logger, `← scheduleRebuild triggered by ${paramName}`)
							invalidateChoicesForPath(this.choicesCache, paramName)
							this.scheduleRebuild()
							break
						}
					}
				}

				this.setVariableValues(readVariablesFromStore(this.dataStore))

				if (lookup) {
					const feedbackId = `${tag}.${lookup.def.id}` as Extract<keyof TConfig['feedbacks'], string>
					void this.checkFeedbacks(feedbackId)
				} else {
					this.checkAllFeedbacks()
				}
			} else {
				logDetail(logger, `← PARAM ${tag} ${paramName} depth=${depth}`)
			}
		}
	}

	protected onEevt(packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const method = props[2] !== undefined ? propToString(props[2]) : ''
		const args = props[3] !== undefined ? propToString(props[3]) : ''
		const rr = packet[15] ?? 0

		if (method === EEVT_KEEPALIVE) {
			this.resetKeepaliveTimer()
			if (LOG_KEEPALIVE) {
				logDebug(logger, `← EEVT KeepAlive rr=0x${rr.toString(16).padStart(2, '0')}`)
			}
			if (rr === RR_INITIATOR) {
				void this.sendRaw(buildEevtReply(packet), !LOG_KEEPALIVE)
			}
			return
		}

		const isMeterRequest = method === EEVT_REQUEST_METER
		if (!isMeterRequest || LOG_KEEPALIVE) {
			logDevOnly(logger, `IN EEVT method="${method}" rr=0x${rr.toString(16).padStart(2, '0')} args="${args}"`)
		}
		if (method === 'NotifySyncStatus' && rr === RR_INITIATOR && this.librarySyncActive) {
			const remainingLibraries = args.match(/(?:^|\s)LIB0INI:(\d+)(?:\s|$)/)
			if (remainingLibraries) {
				this.librarySyncStatusArgs = args
				this.librarySyncStatusReceived = true
				this.librarySyncIdle = Number(remainingLibraries[1]) === 0
			}
			if (this.processPendingLibraryMetadata()) return
		}

		if (method === EEVT_ON_SET_CLIENT_TYPE) {
			void this.sendRaw(buildEevtReply(packet))
			if (this.connectionState !== ConnectionState.HANDSHAKE_FUNCTIONS) {
				logger.warn(`onSetClientType received in unexpected state ${this.connectionState} — ignoring`)
				return
			}
			if (!this.schemaIndex.hasExactFirmwareSchema()) {
				this.clientTypeEventPending = true
				logDevOnly(logger, 'onSetClientType — waiting for exact firmware schema before subscribing')
				return
			}
			this.finishPropertyHandshake()
			return
		}

		if (method === EEVT_SET_CLIENT_TYPE && rr === RR_ACKNOWLEDGER) {
			logDebug(logger, '← EEVT SetClientType ACK — awaiting onSetClientType')
			return
		}

		if (method === 'RequestSelectedCH' && rr === RR_INITIATOR) {
			void this.sendRaw(buildEevtReply(packet))
			const selected = this.getSelectedChannelId().match(/^input:(\d+)$/)
			if (selected !== null) {
				const channel = Number(selected[1])
				const chinfo = this.buildChinfo('input', channel)
				if (chinfo !== null) this.sendEevt('ChangeSelectedCH', `CHINFO:${chinfo} CHINFO2:268435456`)
			}
			this.sendLibrarySyncNamespaceAcks()
			return
		}

		if (method === 'ChangeSelectedCH') {
			if (rr === RR_INITIATOR) void this.sendRaw(buildEevtReply(packet))
			const chinfo = parseChinfoArg(args)
			if (chinfo !== null) {
				const ch = this.decodeChinfo(chinfo)
				logDebug(logger, `ChangeSelectedCH → ${ch.label} (0x${chinfo.toString(16).toUpperCase()})`)
				const channelId = ch.type !== 'unknown' ? `${ch.type}:${ch.number}` : ''
				this.dataStore.set('EEVT', 'SelectedChannel', channelId)
				if (channelId) this.resetSelectedChannelRequests()
				void this.checkFeedbacks('eevt.selected_channel')
				if (rr === RR_INITIATOR) {
					this.recordIfRecording(() => ({
						actionId: 'eevt.select_channel',
						options: { channel: channelId },
						dedupeKey: 'EEVT:SelectedChannel',
					}))
				}
			}
			if (rr === RR_INITIATOR && this.librarySyncActive) this.sendLibrarySyncNamespaceAcks()
			return
		}

		if (rr === RR_INITIATOR) {
			logDevOnly(logger, `IN EEVT (other) method="${method}" args="${args}"`)
			void this.sendRaw(buildEevtReply(packet))
		} else {
			if (!isMeterRequest || LOG_KEEPALIVE) {
				logDebug(logger, `← EEVT (ack) method="${method}" args="${args}"`)
			}
		}
	}

	private finishPropertyHandshake(): void {
		if (!this.schemaIndex.hasExactFirmwareSchema()) return
		this.clientTypeEventPending = false
		logDevOnly(logger, 'onSetClientType — subscribing all functions')
		this.connectionState = ConnectionState.READY
		this.subscribeFunctions()
		this.onReady()
	}

	protected subscribeFunctions(): void {
		for (const fn of this.getModelConfig().functionTags) {
			if (fn.tag === 'MPRO') continue
			logDevOnly(logger, `Subscribing to ${fn.tag} (${fn.name})`)
			this.sendHashRequest(fn.tag, fn.name)
		}
		const config = this.getConfig() as ModuleConfig
		// TF inherits DM3 transport, but its library support remains experimental.
		if (config.devMode || /^(DM3|DM7)/.test(this.getModelName())) {
			logDebug(
				logger,
				`Starting automatic LibraryU sync while connected as ${config.devMode ? config.mixerClientType : 'Console'}`,
			)
			void this.sendEevt(
				'NotifySyncStatus',
				'SCN0INI:0 SCN0REQ:0 SCN1INI:0 SCN1REQ:0 LIB0INI:0 LIB0REQ:0 LIB1INI:0 LIB1REQ:0 LIB2INI:0 LIB2REQ:0',
			)
			this.sendLibraryUSyncAll()
		}
	}

	private onHandshakePacket(tag: string, flag: number, rr: number, packet: Buffer): void {
		switch (flag) {
			case FLAG_HASH_REQUEST:
				logger.warn(
					`← ${tag} Hash not returned in this response — expected 0x0110 (hash reply), received 0x0101 (hash request) rr=0x${rr.toString(16)}: ${formatAllProps(packet)}`,
				)
				break
			case FLAG_HASH_REPLY:
				this.onHashReply(tag, packet)
				break
			case FLAG_COMPLETE_SIGNAL:
				this.onCompleteSignal(tag, rr)
				break
			case FLAG_MMSXLIT_DUMP:
				this.onMmsxlitReceived(tag, packet)
				break
			case FLAG_PARAMETER_CHANGE:
				logDebug(logger, `← ${tag} 0x0111 parameter change during handshake (len=${packet.length})`)
				this.queue.enqueueIncoming(packet)
				this.processIncomingQueue()
				break
			default:
				logger.warn(`${tag}: unexpected handshake packet flag=0x${flag.toString(16).padStart(4, '0')}`)
		}
	}

	protected sendHashRequest(tag: string, functionName: string): void {
		const hashRequestProps = [encodeString(functionName), encodeUint8(0x80)]
		if (this.getModelConfig().hashRequestExtraProps) {
			hashRequestProps.push(encodeUint16(0x0000), encodeString(functionName))
		}
		const hashRequestPayload = buildRootList(FLAG_HASH_REQUEST, RR_INITIATOR, hashRequestProps)
		logDebug(logger, `→ ${tag} 0x0101 hash request: ${functionName}`)
		void this.sendRaw(buildPacket(tag, hashRequestPayload))

		const cachedHash1 = this.hash1Cache.get(tag)
		if (cachedHash1 !== null) {
			logDebug(logger, `→ ${tag} 0x0110 proactive hash reply: ${functionName} hash1=${cachedHash1}`)
			void this.sendRaw(buildHashReply(tag, functionName, cachedHash1))
			this.sendSubscribeRequest(tag, functionName)
		} else {
			logDebug(logger, `→ ${tag} hash1 not yet known for ${functionName} — awaiting mixer’s 0x0110 reply`)
			this.pendingSubscriptions.set(tag, functionName)
		}
	}

	protected expectSubscription(tag: string): void {
		this.activeSubscriptionTags.add(tag)
	}

	private sendSubscribeRequest(tag: string, functionName: string): void {
		if (tag !== 'MPRO') this.expectSubscription(tag)
		const subscribeProps: Buffer[] = []
		if (this.getModelConfig().hashRequestExtraProps) {
			subscribeProps.push(encodeUint16(0x0000), encodeString(functionName))
		}
		const subscribePayload = buildRootList(FLAG_COMPLETE_SIGNAL, RR_INITIATOR, subscribeProps)
		logDebug(logger, `→ ${tag} 0x0104 proactive subscribe request rr=0x01`)
		void this.sendRaw(buildPacket(tag, subscribePayload))
	}

	private onHashReply(tag: string, packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const functionName = props[1] !== undefined ? propToString(props[1]) : tag
		if (props[2] !== undefined && props[2].data.length === 16) {
			const hash1 = props[2].data.toString('hex')
			const wasCached = this.hash1Cache.get(tag) !== null
			this.hash1Cache.set(tag, hash1)
			logDebug(
				logger,
				`← ${tag} 0x0110 mixer hash reply: ${functionName} hash1=${hash1}${wasCached ? '' : ' (newly learned, cached)'}`,
			)

			if (!wasCached) {
				logDebug(logger, `→ ${tag} 0x0110 hash reply (reactive): ${functionName} hash1=${hash1}`)
				void this.sendRaw(buildHashReply(tag, functionName, hash1))
			}

			const pendingFunctionName = this.pendingSubscriptions.get(tag)
			if (pendingFunctionName !== undefined) {
				this.pendingSubscriptions.delete(tag)
				this.sendSubscribeRequest(tag, pendingFunctionName)
			}
		} else {
			logger.warn(`← ${tag} 0x0110 mixer hash reply: ${functionName} — missing/unexpected hash1 prop`)
		}
	}

	protected onCompleteSignal(tag: string, rr: number): void {
		logDebug(logger, `← ${tag} 0x0104 complete rr=0x${rr.toString(16)}`)
		if (rr === RR_INITIATOR) {
			const ackPayload = buildRootList(FLAG_COMPLETE_SIGNAL, RR_ACKNOWLEDGER, [])
			logDebug(logger, `→ ${tag} 0x0104 ack rr=0x10`)
			void this.sendRaw(buildPacket(tag, ackPayload))
			return
		}

		if (this.connectionState === ConnectionState.HANDSHAKE_PROPERTY && tag === 'MPRO') {
			this.connectionState = ConnectionState.HANDSHAKE_FUNCTIONS
			const config = this.getConfig() as ModuleConfig
			const clientType = config.devMode ? config.mixerClientType : 'Console'
			const args = `TYPE:${clientType} SYNCDIR:2`
			if (clientType === 'Editor') {
				logDebug(logger, 'Sending Editor MPRO client identity and synchronization direction before SetClientType')
				void this.sendRaw(buildEditorClientTypePacket())
				void this.sendRaw(buildEditorSyncDirectionPacket(2))
			}
			logDebug(logger, `Sending SetClientType with ${args}`)
			void this.sendRaw(buildEevtRequest(EEVT_SET_CLIENT_TYPE, args))
			return
		}

		if (rr === RR_ACKNOWLEDGER && this.activeSubscriptionTags.has(tag)) {
			this.subscriptionAckTags.add(tag)
			logDebug(logger, `${tag} subscription ACK`)
			this.maybeCompleteInitialSync()
		}
	}

	protected onMmsxlitReceived(tag: string, packet: Buffer): void {
		this.mmsxlitProcessingTags.add(tag)
		void this.handleMmsxlit(tag, packet).finally(() => {
			this.mmsxlitProcessingTags.delete(tag)
			this.maybeCompleteInitialSync()
		})
	}

	public getMmsxlitPacket(tag: string): Buffer | null {
		return this.mmsxlitCache.getLatest(tag, this.hash1Cache.get(tag))
	}

	public isMmsxlitAvailable(tag: string): boolean {
		return this.mmsxlitAvailableTags.has(tag)
	}

	public refreshMmsxlitState(): void {
		for (const fn of this.getModelConfig().functionTags) {
			if (fn.tag !== 'MMIX' && fn.tag !== 'MPRC') continue
			logger.debug(`refreshMmsxlitState: restarting ${fn.tag} hash/subscription exchange (${fn.name})`)
			this.sendHashRequest(fn.tag, fn.name)
		}
	}

	protected markMmsxlitAvailable(tag: string): void {
		this.mmsxlitAvailableTags.add(tag)
	}

	protected async handleMmsxlit(tag: string, packet: Buffer): Promise<void> {
		this.resetKeepaliveTimer()
		const compactStatus = extractCompactMmsxlitStatus(packet)
		if (compactStatus === null) {
			logDebug(logger, `${tag} MMSXLIT dump received (${packet.byteLength} bytes)`)
		} else {
			logDebug(
				logger,
				`${tag} compact MMSXLIT status received (rr=0x10, status=0x${compactStatus
					.toString(16)
					.padStart(8, '0')}, ${packet.byteLength} bytes)`,
			)
		}
		const hash1 = extractFunctionHash(packet)
		if ((this.getConfig() as ModuleConfig).devMode) {
			try {
				const incomingDir = join(getCacheDir(), 'incoming-mmsxlit')
				mkdirSync(incomingDir, { recursive: true })
				const incomingFile = join(incomingDir, `${tag}.json`)
				writeFileSync(
					incomingFile,
					JSON.stringify(
						{
							tag,
							receivedAt: new Date().toISOString(),
							responseType: compactStatus === null ? 'mmsxlit' : 'compact-status',
							hash1,
							statusCode: compactStatus,
							statusCodeHex: compactStatus === null ? null : `0x${compactStatus.toString(16).padStart(8, '0')}`,
							byteLength: packet.byteLength,
							packetHex: packet.toString('hex'),
						},
						null,
						2,
					),
					'utf8',
				)
				logDebug(logger, `Saved incoming ${tag} MMSXLIT diagnostic blob to ${incomingFile}`)
			} catch (err) {
				logger.warn(`Failed to save incoming ${tag} MMSXLIT diagnostic blob: ${String(err)}`)
			}
		}
		if (compactStatus !== null) {
			logger.warn(
				`${tag} compact MMSXLIT status response received (rr=0x10, status=0x${compactStatus
					.toString(16)
					.padStart(8, '0')}); retaining the existing schema/data`,
			)
			return
		}
		if (hash1 === null) {
			logger.warn(
				`${tag} MMSXLIT dump has no extractable Function Hash — not caching. ` +
					`Dump (${packet.byteLength} bytes): ${formatAllProps(packet)}`,
			)
		}
		if (tag !== CONSOLE_FIRMWARE_TAG && !this.schemaIndex.hasExactFirmwareSchema()) {
			logger.warn(`${tag} MMSXLIT ignored because no exact firmware schema is available`)
			return
		}
		if (tag === CONSOLE_FIRMWARE_TAG && !this.schemaIndex.hasExactFirmwareSchema()) {
			const property = probeMmsxlitProperty(packet)
			if (property?.productName !== null && property?.productName !== undefined)
				this.dataStore.set(tag, 'Property.Specification.Unit.ProductName', property.productName)
			if (property?.manufacturerName !== null && property?.manufacturerName !== undefined)
				this.dataStore.set(tag, 'Property.Specification.Unit.ManufacturerName', property.manufacturerName)
			if (property?.firmwareVersion !== null && property?.firmwareVersion !== undefined) {
				this.dataStore.set(tag, CONSOLE_FIRMWARE_PATH, property.firmwareVersion)
				await this.handleFirmwareVersion(property.firmwareVersion)
			}
			if (property?.protocolVersion !== null && property?.protocolVersion !== undefined)
				this.dataStore.set(tag, 'Property.Specification.Unit.ProtocolVersion', property.protocolVersion)
			if (this.retired) return
			this.setVariableValues(readVariablesFromStore(this.dataStore))
			if (this.clientTypeEventPending) this.finishPropertyHandshake()
			if (!this.schemaIndex.hasExactFirmwareSchema()) return
		}
		let partialDump = false
		const values = await parseMmsxlit(packet, tag, {
			onPartialDump: () => {
				partialDump = true
			},
			getRootTree: (t: string) => this.schemaIndex.getRootTreeAsXml(t),
			resolvePartialPath: (partialTag, partialPath, partialValues) =>
				this.resolvePartialPath(partialTag, partialPath, partialValues),
		})
		logDevOnly(logger, `${tag} parsed ${values.length} values from MMSXLIT`)

		if (values.length === 0) {
			logger.warn(
				`${tag} MMSXLIT produced no values — retaining the previous schema/data and refusing to cache ` +
					`the ${packet.byteLength}-byte dump${hash1 !== null ? ` (hash1=${hash1})` : ''}`,
			)
			return
		}
		// A partial update shares the full function hash but cannot seed an Editor session.
		if (!partialDump) {
			this.mmsxlitAvailableTags.add(tag)
			if (hash1 !== null) this.mmsxlitCache.set(tag, hash1, packet)
		}

		const devMode = Boolean((this.getConfig() as Record<string, unknown>)['devMode'])

		let count = 0
		for (const { path, value } of values) {
			this.dataStore.set(tag, path, value)
			if (tag === CONSOLE_FIRMWARE_TAG && path === CONSOLE_FIRMWARE_PATH && typeof value === 'string') {
				await this.handleFirmwareVersion(value)
				if (this.retired) return
			}
			if (devMode && typeof value === 'string') {
				const lookup = this.schemaIndex.lookupParam(tag, path)
				if (lookup && (lookup.def.metadata.paramKind ?? '') === 'choices') {
					const choiceKey = `${tag}.${lookup.def.id}`
					this.schemaIndex.updateChoices(choiceKey, value)
				}
			}
			count++
			if (count % 2000 === 0) {
				await yieldToEventLoop()
			}
		}

		this.maybeCompleteInitialSync()
		this.choicesCache.clear()
		this.scheduleRebuild()
		this.setVariableValues(readVariablesFromStore(this.dataStore))
		logDetail(logger, `DataStore now contains ${this.dataStore.size()} parameters`)
	}

	protected resetKeepaliveTimer(): void {
		this.resetWatchdog(KEEPALIVE_TIMEOUT_MS, () => {
			logger.error('Keepalive timeout — connection lost')
			this.updateStatus(InstanceStatus.ConnectionFailure, 'Keepalive timeout')
			this.notifyUnexpectedDisconnect()
			void this.disconnect()
		})
	}

	protected stopKeepaliveTimer(): void {
		this.stopWatchdog()
	}

	protected startKeepaliveSend(): void {
		this.startPeriodicSend(KEEPALIVE_SEND_INTERVAL_MS, () => {
			void this.sendRaw(buildKeepalivePacket(), !LOG_KEEPALIVE)
		})
	}

	protected stopKeepaliveSend(): void {
		this.stopPeriodicSend()
	}

	protected startUnicastMetering(): void {
		this.stopUnicastMetering()
		if (!this.getConfig().unicastMetering || this.getModelName() === 'DETECT') return

		const sendRequest = () => {
			if (LOG_KEEPALIVE) {
				logDebug(logger, `→ EEVT RequestMeter: ${UNICAST_METER_ARGS}`)
			}
			void this.sendRaw(buildEevtRequest(EEVT_REQUEST_METER, UNICAST_METER_ARGS), !LOG_KEEPALIVE)
		}
		sendRequest()
		this.unicastMeterTimer = setInterval(sendRequest, UNICAST_METER_RENEW_INTERVAL_MS)
		logDetail(logger, 'Unicast metering enabled')
	}

	private stopUnicastMetering(): void {
		if (this.unicastMeterTimer !== null) {
			clearInterval(this.unicastMeterTimer)
			this.unicastMeterTimer = null
		}
	}

	protected trySendNext(): void {
		if (!this.connected) return
		let front = this.queue.peekOutgoing()
		while (front !== null) {
			void this.sendRaw(front)
			this.queue.dropFront()
			front = this.queue.peekOutgoing()
		}
	}

	public getSelectedChannelId(): string {
		const id = this.dataStore.get('EEVT', 'SelectedChannel')?.value
		return typeof id === 'string' ? id : ''
	}

	public selectedChannelFeedback(id: string): string {
		const value = this.getSelectedChannelId()
		if (!value && !this.retired && this.connectionState === ConnectionState.READY) {
			this.selectedChannelConsumers.add(id)
			if (!this.selectedChannelRetry) this.requestSelectedChannel(1000)
		}
		return value
	}

	public unsubscribeSelectedChannel(id: string): void {
		this.selectedChannelConsumers.delete(id)
		if (!this.selectedChannelConsumers.size) this.resetSelectedChannelRequests()
	}

	protected resetSelectedChannelRequests(): void {
		if (this.selectedChannelRetry) clearTimeout(this.selectedChannelRetry)
		this.selectedChannelRetry = null
		this.selectedChannelConsumers.clear()
	}

	private requestSelectedChannel(delay: number): void {
		// An acknowledgement alone carries no channel. Wait for ChangeSelectedCH.
		this.selectedChannelRetry = setTimeout(() => {
			this.selectedChannelRetry = null
			if (
				this.connectionState !== ConnectionState.READY ||
				!this.selectedChannelConsumers.size ||
				this.getSelectedChannelId()
			)
				return
			this.requestSelectedChannel(Math.min(delay * 2, 30000))
		}, delay)
		this.sendEevt('RequestSelectedCH', '')
	}

	protected resolvePartialPath(
		tag: string,
		partialPath: string,
		values: Array<{ path: string; value: string | number }>,
	): string | null {
		if (tag !== 'MMIX' || partialPath !== 'InputChannel.Dynamics.Bank') return null
		const channelMatch = this.getSelectedChannelId().match(/^input:(\d+)$/)
		if (!channelMatch) {
			logger.warn(
				`Cannot resolve partial MMIX/${partialPath}: ChangeSelectedCH message not received — enable "Ch Select Link" in DM Editor`,
			)
			return null
		}
		const channel = Number(channelMatch[1])

		const type = values.find((entry) => entry.path === 'Bank.Type')?.value
		for (let dynamics = 1; dynamics <= 2; dynamics++) {
			for (let bank = 1; bank <= 4; bank++) {
				const stored = this.dataStore.get(
					`MMIX`,
					`Mixing.InputChannel[${channel}].Dynamics[${dynamics}].Bank[${bank}].Type`,
				)
				if (stored && type !== undefined && stored.value === type)
					return `Mixing.InputChannel[${channel}].Dynamics[${dynamics}].Bank[${bank}]`
			}
		}
		return `Mixing.InputChannel[${channel}].Dynamics[1].Bank[1]`
	}

	public sendEevt(method: string, args: string): void {
		void this.sendRaw(buildEevtRequest(method, args))
	}

	public sendLibraryUSyncAll(): void {
		this.enableLibraryUSyncAll()
		logger.debug('sendLibraryUSyncAll: starting Editor-style sync for all LibraryU files')
		this.sendLibraryUSyncAnnouncements()
	}

	private sendLibraryUSyncAnnouncements(): void {
		this.sendEevt(
			'Noah::EventTransporter',
			'MEVENT:NOTIFY\\:editor\\:NotifyWarning\\:[4,"WMID_EDITOR_CONNECTED","Connected"]',
		)
		for (const announcement of this.getLibrarySyncAnnouncements()) {
			void this.sendRaw(buildLibraryAnnouncement(announcement.tag, announcement.name, RR_INITIATOR))
		}
	}

	public enableLibraryUSyncAll(): void {
		this.clearLibraryCacheForSync()
		this.librarySyncActive = true
		this.pendingLibraryMetadata = null
		this.librarySyncStatusReceived = false
		this.librarySyncStatusArgs = ''
		this.librarySyncIdle = false
		this.libraryMetadataRequests.clear()
		this.libraryDownloads.clear()
		this.completedLibraryFiles.clear()
		this.failedLibraryDownloads.clear()
	}

	private clearLibraryCacheForSync(): void {
		const cacheDir = join(getCacheDir(), 'library')
		try {
			const stat = lstatSync(cacheDir)
			if (!stat.isDirectory() || stat.isSymbolicLink()) {
				logger.warn(`Library cache was not cleared because ${cacheDir} is not a regular directory`)
				return
			}
			const entries = readdirSync(cacheDir)
			for (const entry of entries) rmSync(join(cacheDir, entry), { recursive: true, force: true })
			if (entries.length > 0) logger.debug(`Cleared ${entries.length} previous-session item(s) from the library cache`)
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
				logger.warn(`Library cache could not be cleared at sync start: ${String(err)}`)
			}
		}
	}

	private sendLibrarySyncNamespaceAcks(): void {
		for (const announcement of this.getLibrarySyncAnnouncements()) {
			void this.sendRaw(buildLibraryAnnouncement(announcement.tag, announcement.name, RR_ACKNOWLEDGER))
		}
	}

	public getStereoChoices(): readonly StereoChoice[] {
		return this.getModelConfig().stereoChoices
	}

	public getCachedLibraryFilePath(_library: string | number): string | null {
		return null
	}

	public getChannelLibraryChoices(_bank?: string): Array<{ id: string; label: string }> {
		return []
	}

	public async sendChannelLibraryToChannels(
		_filePath: string,
		_destinationChannelIndices: number[],
		_includeMixing: boolean,
		_includeProcessing: boolean,
		_preservePatch = false,
		_preserveNameColor = false,
	): Promise<boolean> {
		logger.warn(`${this.getModelName()} does not support channel-library recall`)
		return false
	}

	protected async sendRaw(packet: Buffer, quiet = false): Promise<void> {
		if (this.network === null) {
			logger.error('sendRaw: no network — not connected')
			return
		}
		if (!quiet) {
			logDevOnly(logger, `→ SENT tag=${getPacketTag(packet)} len=${packet.byteLength}`)
		}
		this.network.sendRaw(packet)
	}
}

class DMProbe<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	private resultResolver: ((productName: string | null) => void) | null = null

	public getModelName(): string {
		return 'DETECT'
	}
	protected getModelConfig(): ModelConfig {
		return { functionTags: [], stereoChoices: [] }
	}
	protected createMeter(): null {
		return null
	}
	public decodeChinfo(chinfo: number): DecodedChannel {
		return { type: 'unknown', number: 0, label: `0x${chinfo.toString(16).toUpperCase().padStart(8, '0')}`, chinfo }
	}
	public buildChinfo(_type: ChinfoChannelType, _num: number, _stereoIndex?: 0 | 1 | 2 | 3): number | null {
		return null
	}

	protected override async closeConnection(): Promise<void> {
		this.resultResolver?.(null)
		this.resultResolver = null
		await super.closeConnection()
	}

	public async waitForProductName(): Promise<string | null> {
		return new Promise((resolve) => {
			this.resultResolver = resolve
		})
	}

	protected override async handleMmsxlit(tag: string, packet: Buffer): Promise<void> {
		if (tag !== 'MPRO') {
			return
		}
		const productName = probeProductName(packet)
		logDevOnly(logger, `DMProbe: ProductName="${productName ?? '(none)'}"`)
		if (this.resultResolver) {
			const resolve = this.resultResolver
			this.resultResolver = null
			resolve(productName)
		}
	}
}

class StageMixProbe<TConfig extends DmInstanceTypes> extends DMProbe<TConfig> {
	protected override getModelConfig(): ModelConfig {
		return { ...super.getModelConfig(), hashRequestExtraProps: true }
	}

	protected override onPacketReceived(packet: Buffer): void {
		for (const frame of decodeStageMix(packet)) super.onPacketReceived(frame)
	}

	protected override onCompleteSignal(tag: string, rr: number): void {
		if (tag === 'MPRO' && rr === RR_INITIATOR) {
			void this.sendRaw(
				buildPacket(
					tag,
					buildRootList(FLAG_COMPLETE_SIGNAL, RR_ACKNOWLEDGER, [encodeUint32(0), encodeString('Property')]),
				),
			)
		}
	}

	protected override async sendRaw(packet: Buffer, quiet = false): Promise<void> {
		const frame = encodeStageMix(packet)
		if (frame) await super.sendRaw(frame, quiet)
	}
}

export async function probeDmModel<TConfig extends DmInstanceTypes>(
	instance: InstanceBase<TConfig>,
	host: string,
	port: number,
	signal: AbortSignal,
	mode: 'dm' | 'dm-first' | 'stageMix' = 'dm',
): Promise<string | null> {
	if (signal.aborted) return null
	const timeoutMs = mode === 'dm' ? 10000 : 5000
	logDetail(logger, `probeDmModel: starting probe of ${host}:${port} (timeout=${timeoutMs}ms)`)
	const prober =
		mode === 'stageMix' ? new StageMixProbe<TConfig>(instance, host, port) : new DMProbe<TConfig>(instance, host, port)

	const { promise, resolve } = Promise.withResolvers<null>()
	const cancel = () => resolve(null)
	signal.addEventListener('abort', cancel, { once: true })
	const timeout = setTimeout(() => {
		const message = `probeDmModel: timed out after ${timeoutMs}ms waiting for ${host}:${port}`
		if (mode === 'dm-first') logDebug(logger, message)
		else logger.warn(message)
		cancel()
	}, timeoutMs)
	try {
		const result = prober.waitForProductName()
		await prober.connect()
		return await Promise.race([result, promise])
	} finally {
		clearTimeout(timeout)
		signal.removeEventListener('abort', cancel)
		logger.debug('probeDmModel: disconnecting prober')
		await prober.disconnect()
	}
}
