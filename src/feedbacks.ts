import { createModuleLogger } from '@companion-module/base'
import { logDetail } from './devMode.js'
import type {
	CompanionFeedbackDefinition,
	CompanionFeedbackDefinitions,
	CompanionFeedbackSchema,
	CompanionOptionValues,
} from '@companion-module/base'
import type ModuleInstance from './main.js'
import type { ParameterDef } from './parsing.js'
import type { DataStore } from './dataStore.js'
import { buildSourceInfoChoices, getSourceInfoLabel, isSourceInfoKind } from './sourceInfo.js'
import {
	makeParamLabel,
	buildIndexedPath,
	makeIndexDropdowns,
	detectOptionLabelConfigs,
	expandOptionSelections,
	isMultiSelectableOption,
	selectedIndices,
	ALL_INDICES,
	hasKnownAccessType,
	hasReadAccess,
	valueFeedbackDisplay,
	type ChannelChoicesCache,
} from './schemaHelpers.js'

const logger = createModuleLogger('Feedbacks')

export type FeedbacksSchema = Record<string, CompanionFeedbackSchema<CompanionOptionValues>>

type NestedValue<T> = T | NestedValue<T>[]

function shapeValues<T>(values: T[], dimensions: number[]): NestedValue<T> {
	if (dimensions.length === 0) return values[0]
	if (dimensions.length === 1) return values.slice(0, dimensions[0])

	const [size, ...remainingDimensions] = dimensions
	const stride = remainingDimensions.reduce((product, dimension) => product * dimension, 1)
	return Array.from({ length: size }, (_, index) =>
		shapeValues(values.slice(index * stride, (index + 1) * stride), remainingDimensions),
	)
}

function makeOptions(
	param: ParameterDef,
	dataStore: DataStore | null,
	labelConfigs: ReturnType<typeof detectOptionLabelConfigs>,
	choicesMap: Record<string, import('./parsing.js').ChoiceOption[]>,
	choicesCache: ChannelChoicesCache,
) {
	return makeIndexDropdowns(param, dataStore, labelConfigs, choicesMap, choicesCache).map((dropdown) =>
		dropdown.multiSelectable
			? {
					id: dropdown.id,
					type: 'multidropdown' as const,
					label: dropdown.label,
					default: [1],
					choices: [{ id: ALL_INDICES, label: 'All' }, ...dropdown.choices],
					sortSelection: true,
				}
			: {
					id: dropdown.id,
					type: 'dropdown' as const,
					label: dropdown.label,
					default: 1,
					choices: dropdown.choices,
				},
	)
}

function buildMeterFeedbacks(self: ModuleInstance, feedbacks: CompanionFeedbackDefinitions): void {
	const mixer = self.getMixer()
	if (!mixer) return
	const schema = mixer.meter?.schema
	if (!schema || schema.size === 0) {
		logger.warn('no meter schema loaded — skipping meter feedbacks')
		return
	}

	const channelTypes = [...new Set([...schema.values()].map((e) => e.channelType))]
	const channelCounts = new Map<string, number>()
	for (const param of mixer.schema.getAllParameters()) {
		for (const option of param.options) {
			const count = channelCounts.get(option.name) ?? 0
			if (option.count > count) channelCounts.set(option.name, option.count)
		}
	}

	for (const channelType of channelTypes) {
		const entries = [...schema.values()].filter((e) => e.channelType === channelType)
		const channelCount = entries[0]?.channelCount ?? channelCounts.get(channelType)
		const pickPoints = [...new Set(entries.map((e) => e.pickPoint))]
		const feedbackId = `meter.${channelType}`

		const findEntry = (opts: { pickPoint: string }) => entries.find((e) => e.pickPoint === opts.pickPoint) ?? null

		const peakHoldPickPoints = entries.filter((e) => mixer.meter?.supportsPeakHold(e.blockId)).map((e) => e.pickPoint)

		const getRawType = (entry: (typeof entries)[number], opts: { peakHold: boolean }): number =>
			entry.isGR ? 0x82 : opts.peakHold && mixer.meter?.supportsPeakHold(entry.blockId) ? 0x81 : 0x80

		const subscribers = new Map<string, number>()
		const active = new Map<string, { key: string; blockId: number; rawType: number; index: number }>()
		const release = (id: string): void => {
			const previous = active.get(id)
			if (!previous) return
			active.delete(id)
			const { key, blockId, index, rawType } = previous
			const remaining = (subscribers.get(key) ?? 1) - 1
			if (remaining) subscribers.set(key, remaining)
			else {
				mixer.unsubscribeMeter(blockId, index, rawType)
				subscribers.delete(key)
			}
		}

		const feedback: CompanionFeedbackDefinition = {
			name: `[Meter] ${channelType}`,
			type: 'value',
			options: [
				{
					id: 'pickPoint',
					type: 'dropdown',
					label: 'Pick Point',
					default: pickPoints[0] ?? '',
					choices: pickPoints.map((p) => ({
						id: p,
						label:
							mixer.getModelName() === 'Rivage'
								? `${p} (${findEntry({ pickPoint: p })?.isGR ? 'raw' : 'dBFS, provisional'})`
								: p,
					})),
					disableAutoExpression: true,
				},
				{
					id: 'channel',
					type: 'number',
					label: 'Channel',
					default: 1,
					min: 1,
					max: channelCount ?? Number.MAX_SAFE_INTEGER,
				},
				{
					id: 'peakHold',
					type: 'checkbox',
					label: 'Peak Hold',
					default: false,
					isVisibleExpression: peakHoldPickPoints.map((p) => `$(options:pickPoint) == '${p}'`).join(' || ') || 'false',
				},
			],
			unsubscribe: (event: { id: string }) => release(event.id),
			callback: (event: { id: string; options: CompanionOptionValues }) => {
				const opts = event.options as { pickPoint: string; channel: number; peakHold: boolean }
				const entry = findEntry(opts)
				if (!entry) {
					release(event.id)
					return null
				}
				const rawType = getRawType(entry, opts)
				const index = opts.channel - 1
				const key = `${entry.blockId}:${rawType}:${index}`
				// Expressions can change the channel without an unsubscribe event.
				if (active.get(event.id)?.key !== key) {
					release(event.id)
					active.set(event.id, { key, blockId: entry.blockId, rawType, index })
					const count = subscribers.get(key) ?? 0
					subscribers.set(key, count + 1)
					if (!count) mixer.subscribeMeter(entry.blockId, index, rawType, feedbackId)
				}
				return mixer.getMeterValue(entry.blockId, index, rawType)
			},
		}
		feedbacks[feedbackId] = feedback
	}

	logDetail(logger, `registered ${channelTypes.length} meter feedbacks`)
}

export function BuildFeedbackDefinitions(self: ModuleInstance): CompanionFeedbackDefinitions {
	const model = self.getMixer()?.getModelName() ?? self.config.model ?? 'unknown'
	logDetail(logger, `building feedbacks for ${model}`)

	const schema = self.getMixer()?.schema
	if (!schema) {
		logger.warn('no schema available — skipping (will rebuild after mixer connects)')
		return {}
	}

	const params = schema.getAllParameters()
	logDetail(logger, `${params.length} parameters found`)

	const dataStore = self.getMixer()?.dataStore ?? null
	const labelConfigs = detectOptionLabelConfigs(params)
	const choicesCache: ChannelChoicesCache = self.getMixer()?.choicesCache ?? new Map()
	const choicesMap = schema.getChoicesMap()
	const sourceInfoChoices = self.getMixer()?.getInputPatchSourceChoices() ?? []
	const sourceInfoKinds = new Set(params.map((param) => param.metadata.paramKind ?? 'number').filter(isSourceInfoKind))
	const sourceChoices = Object.fromEntries(
		[...sourceInfoKinds].map((kind) => [
			kind,
			buildSourceInfoChoices(kind, params, sourceInfoChoices, dataStore, labelConfigs),
		]),
	)
	const feedbacks: CompanionFeedbackDefinitions = {}

	for (const param of params) {
		if (!self.getMixer()?.isMmsxlitAvailable(param.tag)) continue
		if (!hasKnownAccessType(param.metadata.accessType) || !hasReadAccess(param.metadata.accessType)) {
			continue
		}

		const feedbackId = `${param.tag}.${param.id}`
		const scaling = param.metadata.scaling ?? 1
		const m = param.metadata
		const hasMultiSelectableAxis = param.options.some((option) => isMultiSelectableOption(option, labelConfigs))
		const multiSelectableAxes = param.options.filter((option) => isMultiSelectableOption(option, labelConfigs))
		const isBoolean = param.type !== 'string' && m.minimum === 0 && m.maximum === 1

		const feedback: CompanionFeedbackDefinition = {
			name: makeParamLabel(param.tag, param.id),
			description: schema.getDescription(feedbackId) || undefined,
			type: 'value',
			options: makeOptions(param, dataStore, labelConfigs, choicesMap, choicesCache),
			callback: (event) => {
				const mixer = self.getMixer()
				const opts = event.options as Record<string, unknown>
				const selections = expandOptionSelections(param.options, opts)
				const fallback = param.type === 'string' ? '' : valueFeedbackDisplay(m.default, m.minimum, scaling)
				const values = selections.map((selection) => {
					if (!mixer) return fallback
					const path = buildIndexedPath(param.id, param.options, selection)
					const stored = mixer.dataStore.get(param.tag, path)
					if (!stored) return fallback

					const raw = stored.value
					if (typeof raw === 'string') return raw
					if (typeof raw === 'boolean') return raw ? 1 : 0
					const paramKind = m.paramKind ?? 'number'
					if (isSourceInfoKind(paramKind)) {
						return getSourceInfoLabel(Number(raw), sourceChoices[paramKind] ?? []) ?? raw
					}
					if ((m.paramKind ?? 'number') === 'chinfo') {
						const ch = mixer.decodeChinfo(raw)
						return ch.type !== 'unknown' ? `${ch.type}:${ch.number}` : raw
					}
					return valueFeedbackDisplay(raw, m.minimum, scaling)
				})
				if (!hasMultiSelectableAxis) return values[0] ?? fallback
				const usesAll = multiSelectableAxes.some((axis) => {
					const selected = opts[axis.name]
					return Array.isArray(selected) && selected.includes(ALL_INDICES)
				})
				if (isBoolean && usesAll && multiSelectableAxes.length === 1) {
					const axis = multiSelectableAxes[0]
					const enabled = selections
						.filter((_selection, index) => Number(values[index]) === 1)
						.map((selection) => selection[axis.name])
					return enabled.length === 1 ? enabled[0] : enabled
				}

				if (values.length === 1) return isBoolean ? Number(values[0]) === 1 : values[0]
				const dimensions = multiSelectableAxes.map((axis) => selectedIndices(axis, opts[axis.name]).length)
				if (isBoolean)
					return shapeValues(
						values.map((value) => Number(value) === 1),
						dimensions,
					)
				return shapeValues(values, dimensions)
			},
		}
		feedbacks[feedbackId] = feedback
	}

	feedbacks['eevt.selected_channel'] = {
		name: 'Selected Channel',
		type: 'value',
		description: 'Returns the currently selected channel ID (e.g. input:1, mix:3, stereo:1)',
		options: [],
		callback: (event) => self.getMixer()?.selectedChannelFeedback(event.id) ?? '',
		unsubscribe: (event) => self.getMixer()?.unsubscribeSelectedChannel(event.id),
	}

	feedbacks['useTiming'] = {
		name: 'useTiming State',
		type: 'boolean',
		description: 'True when useTiming is enabled (Action Recorder preserves timing between moves)',
		options: [],
		defaultStyle: { bgcolor: 0xff0000, color: 0xffffff },
		callback: (_feedback) => {
			return self.getMixer()?.recWait ?? false
		},
	}

	buildMeterFeedbacks(self, feedbacks)
	logDetail(logger, `built ${Object.keys(feedbacks).length} feedback definitions`)
	return feedbacks
}
