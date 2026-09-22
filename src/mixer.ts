import { InstanceStatus, createModuleLogger } from '@companion-module/base'
import { logDetail } from './devMode.js'
import type { InstanceBase, InstanceTypes, CompanionOptionValues } from '@companion-module/base'
import { DataStore } from './dataStore.js'
import { Queue } from './queue.js'
import { FadeEngine } from './fades.js'
import type { CompanionActionDefinitions, CompanionFeedbackDefinitions } from '@companion-module/base'
import type { WireValue } from './parsing.js'
import { clearTimer, clearInterval_ } from './packet.js'
import { loadIgnoredActionIds } from './schemaLoader.js'

const logger = createModuleLogger('Mixer')

const MAX_RECORD_DELAY_MS = 500
const REBUILD_DEBOUNCE_MS = 500

export abstract class Mixer<TConfig extends InstanceTypes & { secrets: undefined }> {
	protected readonly instance: InstanceBase<TConfig>
	protected host: string
	protected port: number
	protected connected: boolean = false
	public dataStore: DataStore = new DataStore()

	protected readonly queue: Queue = new Queue({
		trySendNext: () => {
			this.trySendNext()
		},
		storeValue: (
			tag: string,
			functionName: string,
			collectionIndices: number[],
			arrayIndices: number[],
			value: WireValue,
		): void => {
			this.storeIncomingValue(tag, functionName, collectionIndices, arrayIndices, value)
		},
	})

	protected readonly fades: FadeEngine = new FadeEngine({
		getStartRaw: (tag: string, dataStorePath: string): number | null => {
			const stored = this.dataStore.get(tag, dataStorePath)
			return stored !== null ? Number(stored.value) : null
		},
		sendStep: (tag, fnName, colIndices, arrIndices, value, wireType): void => {
			this.sendFadeStep(tag, fnName, colIndices, arrIndices, value, wireType)
		},
		sendFinal: (tag, fnName, colIndices, arrIndices, value, wireType): void => {
			void this.sendParameterChange(tag, fnName, colIndices, arrIndices, value, wireType, undefined, true)
		},
	})
	private wasRecording = false
	private lastRecordTime: number | null = null
	private readonly ignoredActionIds: Set<string>
	private rebuildTimer: NodeJS.Timeout | null = null
	private watchdogTimer: NodeJS.Timeout | null = null
	private periodicSendTimer: NodeJS.Timeout | null = null

	constructor(instance: InstanceBase<TConfig>, host: string, port: number) {
		this.instance = instance
		this.host = host
		this.port = port
		this.ignoredActionIds = loadIgnoredActionIds()
	}

	public abstract connect(): Promise<void>
	public abstract disconnect(): Promise<void>
	public abstract send(packet: Buffer): Promise<void>
	public abstract receive(packet: Buffer): void
	public abstract onReady(): void
	protected abstract get recWait(): boolean
	protected abstract rebuildDefinitions(): void
	public abstract buildActionDefinitions(): CompanionActionDefinitions
	public abstract isActionAvailable(actionId: string): boolean
	public abstract buildFeedbackDefinitions(): CompanionFeedbackDefinitions
	public abstract buildVariableDefinitions(): Record<string, { name: string }>
	protected abstract trySendNext(): void
	protected abstract storeIncomingValue(
		tag: string,
		functionName: string,
		collectionIndices: number[],
		arrayIndices: number[],
		value: WireValue,
	): void
	protected abstract sendFadeStep(
		tag: string,
		fnName: string,
		colIndices: number[],
		arrIndices: number[],
		value: number,
		wireType: number,
	): void
	public abstract sendParameterChange(
		tag: string,
		functionName: string,
		collectionIndices: number[],
		arrayIndices: number[],
		value: number | string,
		wireType: number,
		signal?: AbortSignal,
		quiet?: boolean,
	): Promise<void>

	public async startFade(
		tag: string,
		fnName: string,
		colIndices: number[],
		arrIndices: number[],
		wireType: number,
		dataStorePath: string,
		targetRaw: number,
		fadeTimeMs: number,
		rawFloor?: number,
		scaling = 1,
		signal?: AbortSignal,
	): Promise<void> {
		return this.fades.start(
			tag,
			fnName,
			colIndices,
			arrIndices,
			wireType,
			dataStorePath,
			targetRaw,
			fadeTimeMs,
			rawFloor,
			scaling,
			signal,
		)
	}

	public scheduleRebuild(): void {
		this.rebuildTimer = clearTimer(this.rebuildTimer)
		this.rebuildTimer = setTimeout(() => {
			this.rebuildTimer = null
			this.rebuildDefinitions()
		}, REBUILD_DEBOUNCE_MS)
	}

	protected cancelScheduledRebuild(): void {
		this.rebuildTimer = clearTimer(this.rebuildTimer)
	}

	protected resetWatchdog(timeoutMs: number, onTimeout: () => void): void {
		this.watchdogTimer = clearTimer(this.watchdogTimer)
		this.watchdogTimer = setTimeout(() => {
			this.watchdogTimer = null
			onTimeout()
		}, timeoutMs)
	}

	protected stopWatchdog(): void {
		this.watchdogTimer = clearTimer(this.watchdogTimer)
	}

	protected startPeriodicSend(intervalMs: number, sendFn: () => void): void {
		this.stopPeriodicSend()
		this.periodicSendTimer = setInterval(sendFn, intervalMs)
	}

	protected stopPeriodicSend(): void {
		this.periodicSendTimer = clearInterval_(this.periodicSendTimer)
	}

	public killQueue(): void {
		this.fades.cancelAll()
		this.queue.clear()
		logDetail(logger, 'Kill queue: all fades cancelled, outgoing queue cleared')
	}

	public resetRecordTimer(): void {
		this.lastRecordTime = null
		this.wasRecording = false
	}

	protected recordIfRecording(
		buildPayload: () => { actionId: string; options: CompanionOptionValues; dedupeKey: string } | null,
	): void {
		const inst = this.instance as unknown as { isRecording: boolean }
		if (!inst.isRecording) {
			this.wasRecording = false
			return
		}
		if (!this.wasRecording) {
			this.lastRecordTime = null
			this.wasRecording = true
		}
		const payload = buildPayload()
		if (payload === null) return
		if (this.ignoredActionIds.has(payload.actionId)) return
		if (!this.isActionAvailable(payload.actionId)) return
		if (this.recWait) {
			const now = Date.now()
			const delay = Math.min(MAX_RECORD_DELAY_MS, this.lastRecordTime !== null ? now - this.lastRecordTime : 0)
			this.lastRecordTime = now
			this.instance.recordAction({ actionId: payload.actionId, options: payload.options, delay })
		} else {
			this.instance.recordAction({ actionId: payload.actionId, options: payload.options }, payload.dedupeKey)
		}
	}

	protected updateStatus(status: InstanceStatus, message?: string): void {
		this.instance.updateStatus(status, message)
	}

	protected setVariableValues(values: Partial<TConfig['variables']>): void {
		this.instance.setVariableValues(values)
	}

	protected checkFeedbacks(feedbackId: string, ...moreIds: string[]): void {
		this.instance.checkFeedbacks(
			feedbackId as Extract<keyof TConfig['feedbacks'], string>,
			...(moreIds as Extract<keyof TConfig['feedbacks'], string>[]),
		)
	}

	protected checkAllFeedbacks(): void {
		this.instance.checkAllFeedbacks()
	}

	protected getConfig(): TConfig['config'] {
		return (this.instance as unknown as { config: TConfig['config'] }).config
	}

	protected notifyUnexpectedDisconnect(): void {
		const inst = this.instance as unknown as { handleUnexpectedMixerDisconnect(mixer: unknown): void }
		inst.handleUnexpectedMixerDisconnect(this)
	}

	protected saveConfig(newConfig: TConfig['config']): void {
		this.instance.saveConfig(newConfig)
	}
}
