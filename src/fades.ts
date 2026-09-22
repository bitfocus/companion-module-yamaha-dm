import { createModuleLogger } from '@companion-module/base'
import { logDetail } from './devMode.js'

const logger = createModuleLogger('Fades')

const FADE_OFF_SENTINEL = -32768

type FadeJob = {
	tag: string
	fnName: string
	colIndices: number[]
	arrIndices: number[]
	wireType: number
	dataStorePath: string
	targetRaw: number
	rawFloor: number | undefined
	dir: number
	effStart: number
	effTarget: number
	fadeStartTime: number
	fadeEndTime: number
	stepInterval: number
	timer: ReturnType<typeof setTimeout> | null
	scaling: number
	lastSentRaw: number
	resolve: () => void
	reject: (error: unknown) => void
	abortSignal: AbortSignal | undefined
	abortHandler: (() => void) | undefined
}

export type FadeEngineCallbacks = {
	getStartRaw: (tag: string, dataStorePath: string) => number | null

	sendStep: (
		tag: string,
		fnName: string,
		colIndices: number[],
		arrIndices: number[],
		value: number,
		wireType: number,
	) => void

	sendFinal: (
		tag: string,
		fnName: string,
		colIndices: number[],
		arrIndices: number[],
		value: number,
		wireType: number,
	) => void
}

export class FadeEngine {
	private readonly jobs = new Map<string, FadeJob>()
	private readonly callbacks: FadeEngineCallbacks

	constructor(callbacks: FadeEngineCallbacks) {
		this.callbacks = callbacks
	}

	public async start(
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
		signal?.throwIfAborted()
		const key = `${tag}:${dataStorePath}`
		this.cancel(key)

		const toEff = (v: number) => (rawFloor != null && v < rawFloor ? rawFloor : v)
		const startRaw = this.callbacks.getStartRaw(tag, dataStorePath) ?? 0
		const effStart = toEff(startRaw)
		const effTarget = toEff(targetRaw)
		const rangeRaw = Math.abs(effTarget - effStart)

		if (rangeRaw === 0 && startRaw === targetRaw) return Promise.resolve()

		const maxSteps = Math.max(1, Math.ceil(fadeTimeMs / 20))
		const stepInterval = Math.max(20, Math.round(fadeTimeMs / maxSteps))

		return new Promise<void>((resolve, reject) => {
			const abortHandler = signal
				? () => {
						this.cancel(key, signal.reason ?? new Error('Fade aborted'))
					}
				: undefined
			const job: FadeJob = {
				tag,
				fnName,
				colIndices,
				arrIndices,
				wireType,
				dataStorePath,
				targetRaw,
				rawFloor,
				scaling,
				dir: Math.sign(effTarget - effStart) || 1,
				effStart,
				effTarget,
				fadeStartTime: Date.now(),
				fadeEndTime: Date.now() + fadeTimeMs,
				stepInterval,
				timer: null,
				lastSentRaw: effStart,
				resolve,
				reject,
				abortSignal: signal,
				abortHandler,
			}

			this.jobs.set(key, job)
			if (abortHandler) {
				signal?.addEventListener('abort', abortHandler, { once: true })
				// addEventListener() does not invoke the handler for a signal that
				// was aborted immediately before it was registered.
				if (signal?.aborted) {
					this.cancel(key, signal.reason ?? new Error('Fade aborted'))
					return
				}
			}
			this.scheduleStep(key)
			logDetail(
				logger,
				`Fade started: ${tag} ${dataStorePath} → ${targetRaw} over ${fadeTimeMs}ms (${maxSteps} steps @ ${stepInterval}ms)`,
			)
		})
	}

	private scheduleStep(key: string): void {
		const job = this.jobs.get(key)
		if (!job) return
		job.timer = setTimeout(() => {
			this.runStep(key)
		}, job.stepInterval)
	}

	private runStep(key: string): void {
		const job = this.jobs.get(key)
		if (!job) return
		if (job.abortSignal?.aborted) {
			this.cancel(key, job.abortSignal.reason ?? new Error('Fade aborted'))
			return
		}

		const {
			tag,
			fnName,
			colIndices,
			arrIndices,
			wireType,
			dataStorePath,
			rawFloor,
			scaling,
			dir,
			effTarget,
			fadeEndTime,
		} = job

		const timeDone = Date.now() >= fadeEndTime

		if (timeDone) {
			const snap = rawFloor != null && effTarget <= rawFloor ? FADE_OFF_SENTINEL : effTarget
			this.callbacks.sendFinal(tag, fnName, colIndices, arrIndices, snap, wireType)
			this.jobs.delete(key)
			if (job.abortHandler) job.abortSignal?.removeEventListener('abort', job.abortHandler)
			job.resolve()
			logDetail(logger, `Fade complete: ${tag} ${dataStorePath}`)
			return
		}

		const timeLeft = fadeEndTime - Date.now()
		const elapsed = Date.now() - job.fadeStartTime
		const duration = elapsed + timeLeft
		const t = Math.min(1, Math.max(0, elapsed / duration))

		const AMP_FLOOR = Math.pow(10, -120 / 20)
		const rawToSqrt = (r: number) => Math.sqrt(Math.max(AMP_FLOOR, Math.pow(10, r / (scaling * 20))))
		const sqrtToRaw = (s: number) => Math.round(scaling * 40 * Math.log10(Math.max(AMP_FLOOR, s)))
		let nextRaw: number
		if (rawFloor != null) {
			const sqrtStart = rawToSqrt(job.effStart)
			const sqrtGoal = rawToSqrt(effTarget)
			nextRaw = sqrtToRaw(sqrtStart + (sqrtGoal - sqrtStart) * t)
		} else {
			nextRaw = job.effStart + (effTarget - job.effStart) * t
		}

		const clamped = dir > 0 ? Math.min(effTarget, Math.round(nextRaw)) : Math.max(effTarget, Math.round(nextRaw))

		if (clamped !== job.lastSentRaw) {
			job.lastSentRaw = clamped
			const sendValue = rawFloor != null && clamped <= rawFloor ? FADE_OFF_SENTINEL : clamped
			this.callbacks.sendStep(tag, fnName, colIndices, arrIndices, sendValue, wireType)
		}
		this.scheduleStep(key)
	}

	private cancel(key: string, error?: unknown): void {
		const job = this.jobs.get(key)
		if (!job) return
		if (job.timer != null) clearTimeout(job.timer)
		this.jobs.delete(key)
		if (job.abortHandler) job.abortSignal?.removeEventListener('abort', job.abortHandler)
		if (error !== undefined) job.reject(error)
		else job.resolve()
	}

	public cancelAll(): void {
		for (const key of [...this.jobs.keys()]) this.cancel(key)
	}
}
