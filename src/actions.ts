import type {
	CompanionActionDefinition,
	CompanionActionDefinitions,
	CompanionOptionValues,
	SomeCompanionActionInputField,
} from '@companion-module/base'
import { createModuleLogger } from '@companion-module/base'
import { logDetail } from './devMode.js'
import type ModuleInstance from './main.js'
import type { ChoiceOption, ParameterDef } from './parsing.js'
import type { DataStore } from './dataStore.js'
import { buildSourceInfoChoices, isSourceInfoKind } from './sourceInfo.js'
import { WIRE_INT32, WIRE_UINT32, WIRE_STRING } from './protocol.js'
import type { ChinfoChannelType } from './protocol.js'
import {
	TAG_TO_FUNCTION,
	scaleForDisplay,
	makeParamLabel,
	buildIndexedPath,
	makeIndexDropdowns,
	detectOptionLabelConfigs,
	getChannelLabel,
	expandOptionSelections,
	ALL_INDICES,
	FADER_OFF_RAW,
	FADER_OFF_STEP,
	FADER_AUDIBLE_MIN,
	rawToDisplay,
	type ChannelChoicesCache,
	hasKnownAccessType,
	hasWriteAccess,
	DM7_INPUT_BANK_CHOICES,
	isDm7SelectedBank,
} from './schemaHelpers.js'

const logger = createModuleLogger('Actions')

export type ActionsSchema = Record<string, { options: CompanionOptionValues }>

const TOGGLE_VALUE = 2

function escapeRecorderFilename(filename: string): string {
	return filename.replace(/ /g, '\\ ')
}

function wireTypeFromParamType(paramType: string): number {
	switch (paramType) {
		case 'uint8_t':
		case 'bit':
		case 'uint16_t':
			return WIRE_UINT32
		case 'uint32_t':
			return WIRE_UINT32
		case 'int8_t':
		case 'int16_t':
			return WIRE_INT32
		case 'int32_t':
			return WIRE_INT32
		case 'string':
			return WIRE_STRING
		default:
			return WIRE_INT32
	}
}

function appendDevModeFields(
	options: SomeCompanionActionInputField[],
	devMode: boolean,
	currentDescription: string,
): void {
	if (!devMode) return
	options.push({
		id: '_editDesc',
		type: 'checkbox',
		label: 'Edit Description',
		default: false,
		disableAutoExpression: true,
	})
	options.push({
		id: '_description',
		type: 'textinput',
		label: 'Description',
		default: currentDescription,
		isVisibleExpression: '!!$(options:_editDesc)',
	})
}

function makeOptions(
	param: ParameterDef,
	dataStore: DataStore | null,
	labelConfigs: ReturnType<typeof detectOptionLabelConfigs>,
	allChannelChoices: { id: string; label: string }[],
	sourceInfoChoices: Record<string, { id: string; label: string }[]>,
	choicesMap: Record<string, ChoiceOption[]>,
	devMode: boolean,
	currentDescription: string,
	choicesCache: ChannelChoicesCache,
): SomeCompanionActionInputField[] {
	const options: SomeCompanionActionInputField[] = []
	const m = param.metadata
	const scaling = m.scaling ?? 1
	const paramKind = m.paramKind ?? 'number'

	for (const dropdown of makeIndexDropdowns(param, dataStore, labelConfigs, choicesMap, choicesCache)) {
		if (dropdown.multiSelectable) {
			options.push({
				id: dropdown.id,
				type: 'multidropdown',
				label: dropdown.label,
				description: currentDescription || undefined,
				default: [1],
				choices: [{ id: ALL_INDICES, label: 'All' }, ...dropdown.choices],
				sortSelection: true,
			})
		} else {
			options.push({
				id: dropdown.id,
				type: 'dropdown',
				label: dropdown.label,
				description: currentDescription || undefined,
				default: 1,
				choices: dropdown.choices,
			})
		}
	}

	const isBoolean = param.type !== 'string' && m.minimum === 0 && m.maximum === 1

	if (isDm7SelectedBank(param)) {
		options.push({
			id: 'value',
			type: 'dropdown',
			label: 'Bank',
			default: DM7_INPUT_BANK_CHOICES[0].id,
			choices: DM7_INPUT_BANK_CHOICES,
			allowCustom: true,
			regex: '^[0-9]{1,10}$',
		})
		appendDevModeFields(options, devMode, currentDescription)
		return options
	}

	if (paramKind === 'bitmap') {
		const allDropdowns = makeIndexDropdowns(param, dataStore, labelConfigs, choicesMap, choicesCache)
		const bitAxis = allDropdowns.at(-1)
		if (!bitAxis) {
			logger.error(`bitmap param ${param.id}: no option axes — cannot build multi-select`)
			return options
		}
		options.length = 0
		for (const dropdown of allDropdowns.slice(0, -1)) {
			if (dropdown.multiSelectable) {
				options.push({
					id: dropdown.id,
					type: 'multidropdown',
					label: dropdown.label,
					default: [1],
					choices: [{ id: ALL_INDICES, label: 'All' }, ...dropdown.choices],
					sortSelection: true,
				})
			} else {
				options.push({
					id: dropdown.id,
					type: 'dropdown',
					label: dropdown.label,
					default: 1,
					choices: dropdown.choices,
				})
			}
		}
		options.push({
			id: 'value',
			type: 'multidropdown',
			label: 'Assigned',
			default: [],
			choices: bitAxis.choices,
		})
		appendDevModeFields(options, devMode, currentDescription)
		return options
	}

	if (paramKind === 'chinfo') {
		options.push({
			id: 'value',
			type: 'dropdown',
			label: m.name,
			description: currentDescription || undefined,
			default: allChannelChoices[0]?.id ?? 'none:0',
			choices: [...allChannelChoices],
		})
		appendDevModeFields(options, devMode, currentDescription)
		return options
	}

	if (isSourceInfoKind(paramKind)) {
		const sourceChoices = sourceInfoChoices[paramKind] ?? []
		options.push({
			id: 'value',
			type: 'dropdown',
			label: m.name,
			description: currentDescription || undefined,
			default: sourceChoices[0]?.id ?? 'source:0',
			choices: [...sourceChoices],
		})
		appendDevModeFields(options, devMode, currentDescription)
		return options
	}

	if (param.tag === 'MCST' && param.id === 'ConsoleSetup.Common.SendsOnFader.TargetBus') {
		options.push({
			id: 'value',
			type: 'dropdown',
			label: 'Target Bus',
			default: 0,
			choices: [
				{ id: 0, label: 'Exit' },
				...allChannelChoices
					.filter((choice) => choice.id.startsWith('mix:'))
					.map((choice) => ({ id: Number(choice.id.slice('mix:'.length)), label: choice.label })),
				{ id: 15, label: allChannelChoices.find((choice) => choice.id === 'fxbus:1')?.label ?? 'FX 1' },
				{ id: 16, label: allChannelChoices.find((choice) => choice.id === 'fxbus:2')?.label ?? 'FX 2' },
				...allChannelChoices
					.filter((choice) => choice.id.startsWith('matrix:'))
					.map((choice) => ({ id: 16 + Number(choice.id.slice('matrix:'.length)), label: choice.label })),
			],
		})
		appendDevModeFields(options, devMode, currentDescription)
		return options
	}

	if (paramKind === 'choices') {
		const choiceKey = `${param.tag}.${param.id}`
		const list = choicesMap[choiceKey] ?? []
		if (list.length > 0) {
			options.push({
				id: 'value',
				type: 'dropdown',
				label: 'Value',
				default: list[0]?.id ?? '',
				choices: list,
			})
			appendDevModeFields(options, devMode, currentDescription)
			return options
		}
	}

	if (param.type === 'string') {
		options.push({
			id: 'value',
			type: 'textinput',
			label: 'Value',
			default: String(m.default ?? ''),
			...(m.maximum != null ? { maxLength: m.maximum } : {}),
		})
	} else if (isBoolean) {
		options.push({
			id: 'value',
			type: 'dropdown',
			label: 'Value',
			default: 1,
			choices: [
				{ id: 0, label: 'Off' },
				{ id: 1, label: 'On' },
				{ id: TOGGLE_VALUE, label: 'Toggle' },
			],
		})
	} else {
		const min = scaleForDisplay(m.minimum, scaling)
		const max = scaleForDisplay(m.maximum, scaling)
		const def = scaleForDisplay(m.default, scaling)
		const step = m.step != null ? scaleForDisplay(m.step, scaling) : undefined
		const label = m.unit ? `Value (${m.unit})` : 'Value'

		const isFaderMin = m.minimum === FADER_OFF_RAW
		const displayRange = max - min

		options.push({
			id: 'value',
			type: 'number',
			label,
			default: isFaderMin ? Math.max(def, FADER_OFF_STEP) : def,
			min: isFaderMin ? FADER_OFF_STEP : min,
			max,
			step: isFaderMin ? 1 : step,
			range: isFaderMin ? true : step !== undefined,
			clampValues: true,
			...(isFaderMin ? { showMinAsNegativeInfinity: true } : {}),
			isVisibleExpression: '!$(options:relative)',
		})

		options.push({
			id: 'relative_value',
			type: 'number',
			label: `Offset${m.unit ? ` (${m.unit})` : ''}`,
			default: 0,
			min: -displayRange,
			max: displayRange,
			step: isFaderMin ? 1 : (step ?? 1),
			range: true,
			clampValues: true,
			isVisibleExpression: '$(options:relative)',
		})

		options.push({ id: 'relative', type: 'checkbox', label: 'Relative', default: false, disableAutoExpression: true })
		options.push({ id: 'fade', type: 'checkbox', label: 'Cross-Fade', default: false, disableAutoExpression: true })

		options.push({
			id: 'fade_time',
			type: 'number',
			label: 'Cross-Fade time (ms)',
			default: 1000,
			min: 50,
			max: 60000,
			step: 50,
			isVisibleExpression: '$(options:fade)',
		})
	}

	appendDevModeFields(options, devMode, currentDescription)
	return options
}

export function BuildActionDefinitions(self: ModuleInstance): CompanionActionDefinitions {
	const model = self.getMixer()?.getModelName() ?? self.config.model ?? 'unknown'
	logDetail(logger, `building actions for ${model}`)

	const schema = self.getMixer()?.schema
	if (!schema) {
		logger.warn('no schema available — skipping (will rebuild after mixer connects)')
		return {}
	}

	const devMode = Boolean((self.config as Record<string, unknown>)['devMode'])
	const params = schema.getAllParameters()
	logDetail(logger, `${params.length} parameters found`)

	const dataStore = self.getMixer()?.dataStore ?? null
	const labelConfigs = detectOptionLabelConfigs(params)
	const choicesCache: ChannelChoicesCache = self.getMixer()?.choicesCache ?? new Map()
	const inputPatchSourceChoices = self.getMixer()?.getInputPatchSourceChoices() ?? []
	const sourceInfoKinds = new Set(params.map((param) => param.metadata.paramKind ?? 'number').filter(isSourceInfoKind))
	const sourceInfoChoices = Object.fromEntries(
		[...sourceInfoKinds].map((kind) => [
			kind,
			buildSourceInfoChoices(kind, params, inputPatchSourceChoices, dataStore, labelConfigs),
		]),
	)

	const choicesMap: Record<string, ChoiceOption[]> = schema.getChoicesMap()
	if (Object.keys(choicesMap).length === 0) {
		logger.warn('Actions: choices not yet loaded — choices dropdowns will fall back to text')
	}

	const allChannelChoices: { id: string; label: string }[] = [{ id: 'none:0', label: 'None' }]
	const seenChinfoCh = new Set<string>()
	const chinfoTypeMap: Record<string, string> = {
		InputChannel: 'input',
		StInChannel: 'stin',
		FxRtnChannel: 'fxrtn',
		FxBus: 'fxbus',
		Mix: 'mix',
		Matrix: 'matrix',
	}
	for (const param of params) {
		if (param.tag !== 'MMIX') continue
		for (const drop of makeIndexDropdowns(param, dataStore, labelConfigs, choicesMap, choicesCache)) {
			if (seenChinfoCh.has(drop.id) || drop.choices.length <= 1) continue
			seenChinfoCh.add(drop.id)
			const type = chinfoTypeMap[drop.id]
			if (!type) continue
			for (const ch of drop.choices) allChannelChoices.push({ id: `${type}:${ch.id}`, label: ch.label })
		}
	}
	for (const st of self.getMixer()?.getStereoChoices() ?? []) {
		const label = getChannelLabel('Stereo', st.id + 1, dataStore, labelConfigs.get('Stereo'), st.label)
		allChannelChoices.push({ id: `stereo:${st.id}`, label })
	}
	for (const choice of self.getMixer()?.getAdditionalChinfoChoices() ?? []) {
		if (choice.id.startsWith('dca:')) {
			const number = Number(choice.id.slice('dca:'.length))
			allChannelChoices.push({ ...choice, label: getChannelLabel('DCA', number, dataStore, labelConfigs.get('DCA')) })
		} else if (choice.id.startsWith('input_insert_out:')) {
			const number = Number(choice.id.slice('input_insert_out:'.length))
			const label = getChannelLabel('InputChannel', number, dataStore, labelConfigs.get('InputChannel'))
			allChannelChoices.push({ ...choice, label: `${label} — Insert Out` })
		} else {
			allChannelChoices.push(choice)
		}
	}
	const mixer = self.getMixer()
	const isDm3 = mixer?.getModelName() === 'DM3'
	const libraryChoices = !isDm3 ? (mixer?.getChannelLibraryChoices() ?? []) : []
	const libraryAChoices = isDm3 ? (mixer?.getChannelLibraryChoices('LibraryA') ?? []) : []
	const libraryBChoices = isDm3 ? (mixer?.getChannelLibraryChoices('LibraryB') ?? []) : []

	const actions: CompanionActionDefinitions = {}

	for (const param of params) {
		if (!self.getMixer()?.isMmsxlitAvailable(param.tag)) continue
		if (!hasKnownAccessType(param.metadata.accessType) || !hasWriteAccess(param.metadata.accessType)) {
			continue
		}

		const actionId = `${param.tag}.${param.id}`
		const scaling = param.metadata.scaling ?? 1
		const isBoolean = param.type !== 'string' && param.metadata.minimum === 0 && param.metadata.maximum === 1
		const isFaderMin = param.type !== 'string' && !isBoolean && param.metadata.minimum === FADER_OFF_RAW
		const isWriteOnly = (param.metadata.accessType ?? '').trim().toLowerCase() === 'w'
		const isSelectedBank = isDm7SelectedBank(param)

		const currentDescription = schema.getDescription(actionId)
		const action: CompanionActionDefinition = {
			name: makeParamLabel(param.tag, param.id),
			description: currentDescription || undefined,
			options: makeOptions(
				param,
				dataStore,
				labelConfigs,
				allChannelChoices,
				sourceInfoChoices,
				choicesMap,
				devMode,
				currentDescription,
				choicesCache,
			),
			learn: isWriteOnly
				? undefined
				: (event) => {
						const mixer = self.getMixer()
						if (!mixer) return undefined
						if ((param.metadata.paramKind ?? 'number') === 'bitmap') {
							const bitAxis = param.options.at(-1)
							if (!bitAxis) return undefined
							const assigned: number[] = []
							for (let bit = 1; bit <= bitAxis.count; bit++) {
								const bitPath = buildIndexedPath(param.id, param.options, {
									...(event.options as Record<string, number>),
									[bitAxis.name]: bit,
								})
								const bitStored = mixer.dataStore.get(param.tag, bitPath)
								if (bitStored !== null && Number(bitStored.value) === 1) assigned.push(bit)
							}
							return { value: assigned }
						}
						const path = buildIndexedPath(param.id, param.options, event.options as Record<string, number>)
						const stored = mixer.dataStore.get(param.tag, path)
						if (!stored) return undefined
						const raw = stored.value
						if (typeof raw === 'string') return { value: raw }
						if (typeof raw === 'boolean') return { value: raw ? 1 : 0 }
						if (isSourceInfoKind(param.metadata.paramKind ?? 'number') && typeof raw === 'number')
							return { value: `source:${raw >>> 0}` }
						if ((param.metadata.paramKind ?? 'number') === 'chinfo') {
							const ch = mixer.decodeChinfo(raw)
							if (!ch || ch.type === 'unknown') return undefined
							return { value: `${ch.type}:${ch.number}` }
						}
						return { value: rawToDisplay(raw, param.metadata.minimum ?? 0, scaling) }
					},
			callback: async (event, context) => {
				const controlId = (event as unknown as Record<string, unknown>)['controlId'] as string | undefined
				logger.debug(`Action fired at ${Date.now()} controlId=${controlId ?? 'none'} action=${actionId}`)
				const logAbort = () => logger.warn(`Action aborted: controlId=${controlId ?? 'none'} action=${actionId}`)
				context.signal.addEventListener('abort', logAbort, { once: true })

				if (devMode) {
					const opts = event.options as Record<string, unknown>
					if (opts['_editDesc'] === true) {
						const desc = opts['_description']
						const newDesc = typeof desc === 'string' ? desc : ''
						schema.updateDescription(actionId, newDesc)
					}
				}

				const mixer = self.getMixer()
				if (!mixer) {
					logger.warn(`${actionId}: no mixer connected`)
					return
				}

				const opts = event.options as Record<string, unknown>

				const paramKind = param.metadata.paramKind ?? 'number'

				if (paramKind === 'bitmap') {
					const bitAxis = param.options.at(-1)
					if (!bitAxis) {
						logger.error(`${actionId}: bitmap param has no option axes`)
						return
					}
					const rawSelection = opts['value']
					const selected = new Set((Array.isArray(rawSelection) ? rawSelection : []).map((v) => Number(v)))
					const bmFnName = TAG_TO_FUNCTION[param.tag] ?? param.tag
					const bmPath = param.id.startsWith(`${bmFnName}.`) ? param.id.slice(bmFnName.length + 1) : param.id
					const bmWireType = wireTypeFromParamType(param.type)
					const selections = expandOptionSelections(param.options.slice(0, -1), opts)
					logDetail(
						logger,
						`${actionId}: bitmap write — ${selections.length} target(s), ${selected.size}/${bitAxis.count} bits set`,
					)
					await Promise.all(
						selections.flatMap((selection) =>
							Array.from({ length: bitAxis.count }, (_, index) => index + 1).map(async (bit) => {
								const indexedPath = buildIndexedPath(bmPath, param.options, {
									...selection,
									[bitAxis.name]: bit,
								})
								const indices = mixer.schema.lookupByPath(param.tag, indexedPath)
								if (!indices) {
									logger.error(`${actionId}: could not resolve indices for path "${indexedPath}"`)
									return
								}
								await mixer.sendParameterChange(
									param.tag,
									bmFnName,
									indices.collectionIndices,
									indices.arrayIndices,
									selected.has(bit) ? 1 : 0,
									bmWireType,
									context.signal,
								)
							}),
						),
					)
					return
				}
				const fnName = TAG_TO_FUNCTION[param.tag] ?? param.tag
				const supportsOffsets =
					!isSelectedBank &&
					!isBoolean &&
					param.type !== 'string' &&
					paramKind !== 'chinfo' &&
					!isSourceInfoKind(paramKind)
				const isRelative = supportsOffsets && Boolean(opts['relative'])
				const isFade = supportsOffsets && Boolean(opts['fade'])
				await Promise.all(
					expandOptionSelections(param.options, opts).map(async (selection) => {
						const dataStorePath = buildIndexedPath(param.id, param.options, selection)
						let rawValue: number | string
						if (isSelectedBank) {
							const bank = Number(opts['value'])
							if (!Number.isInteger(bank) || bank < 0 || bank > (param.metadata.maximum ?? 0xffffffff)) {
								logger.warn(`${actionId}: invalid bank ID ${String(opts['value'])}`)
								return
							}
							rawValue = bank
						} else if (isSourceInfoKind(paramKind)) {
							const raw = typeof opts['value'] === 'string' ? opts['value'] : 'source:0'
							rawValue = Number(raw.slice('source:'.length)) >>> 0
						} else if (paramKind === 'chinfo') {
							const raw = typeof opts['value'] === 'string' ? opts['value'] : 'input:1'
							const colon = raw.indexOf(':')
							const type = raw.slice(0, colon) as ChinfoChannelType
							const n = Number(raw.slice(colon + 1))
							rawValue =
								mixer.buildChinfo(
									type,
									type === 'stereo' || type === 'stin' ? 1 : n,
									type === 'stereo' ? (n as 0 | 1 | 2 | 3) : 0,
								) ?? 0
						} else if (param.type === 'string') {
							const value = opts['value']
							rawValue =
								typeof value === 'string'
									? value
									: typeof value === 'number' || typeof value === 'boolean'
										? String(value)
										: ''
						} else {
							const current = mixer.dataStore.get(param.tag, dataStorePath)?.value
							const currentRaw = current != null ? Number(current) : 0
							const displayValue = Number(opts['value'] ?? 0)
							if (isBoolean)
								rawValue = displayValue === TOGGLE_VALUE ? (current === 0 || current === false ? 1 : 0) : displayValue
							else if (isRelative) {
								const rawOffset = Math.round(Number(opts['relative_value'] ?? 0) * scaling)
								const floor = isFaderMin ? Math.round(FADER_AUDIBLE_MIN * scaling) : null
								if (isFaderMin && currentRaw === FADER_OFF_RAW && rawOffset <= 0) rawValue = FADER_OFF_RAW
								else if (isFaderMin) {
									const result = (currentRaw === FADER_OFF_RAW ? floor! : currentRaw) + rawOffset
									rawValue = result < floor! ? FADER_OFF_RAW : Math.min(param.metadata.maximum ?? Infinity, result)
								} else
									rawValue = Math.max(
										param.metadata.minimum ?? -Infinity,
										Math.min(param.metadata.maximum ?? Infinity, currentRaw + rawOffset),
									)
							} else
								rawValue =
									param.metadata.minimum === FADER_OFF_RAW && displayValue < FADER_AUDIBLE_MIN
										? FADER_OFF_RAW
										: Math.round(displayValue * scaling)
						}
						const pathBase = param.options.some((option) => option.name === `${fnName}_2`)
							? param.id
							: param.id.startsWith(`${fnName}.`)
								? param.id.slice(fnName.length + 1)
								: param.id
						const indexedPath = buildIndexedPath(pathBase, param.options, selection)
						const indexedPathWithoutFn = indexedPath.startsWith(`${fnName}.`)
							? indexedPath.slice(fnName.length + 1)
							: indexedPath
						const indices = mixer.schema.lookupByPath(param.tag, indexedPathWithoutFn)
						if (!indices) {
							logger.error(`${actionId}: could not resolve indices for path "${indexedPathWithoutFn}"`)
							return
						}
						if (isFade && typeof rawValue === 'number')
							await mixer.startFade(
								param.tag,
								fnName,
								indices.collectionIndices,
								indices.arrayIndices,
								wireTypeFromParamType(param.type),
								dataStorePath,
								rawValue,
								Number(opts['fade_time'] ?? 1000),
								isFaderMin ? Math.round(FADER_OFF_STEP * scaling) : undefined,
								scaling,
								context.signal,
							)
						else
							await mixer.sendParameterChange(
								param.tag,
								fnName,
								indices.collectionIndices,
								indices.arrayIndices,
								rawValue,
								wireTypeFromParamType(param.type),
								context.signal,
							)
					}),
				)
			},
		}
		actions[actionId] = action
	}

	if (allChannelChoices.length > 0) {
		actions['eevt.select_channel'] = {
			name: 'Select Channel',
			options: [
				{
					id: 'channel',
					type: 'dropdown',
					label: 'Channel',
					default: allChannelChoices[0]?.id ?? 'input:1',
					choices: allChannelChoices,
				},
			],
			learn: (_event) => {
				const mixer = self.getMixer()
				if (!mixer) return undefined
				const id = mixer.getSelectedChannelId()
				return id ? { channel: id } : undefined
			},
			callback: async (event) => {
				const controlId = (event as unknown as Record<string, unknown>)['controlId'] as string | undefined
				logger.debug(`Action fired at ${Date.now()} controlId=${controlId ?? 'none'} action=eevt.select_channel`)

				const mixer = self.getMixer()
				if (!mixer) {
					logger.warn('eevt.select_channel: no mixer connected')
					return
				}

				const val = event.options['channel']
				const raw = typeof val === 'string' ? val : 'input:1'
				const colon = raw.indexOf(':')
				const type = raw.slice(0, colon) as ChinfoChannelType
				const n = Number(raw.slice(colon + 1))
				const num = type === 'stereo' || type === 'stin' ? 1 : n
				const si = type === 'stereo' ? (n as 0 | 1 | 2 | 3) : 0

				const chinfo = mixer.buildChinfo(type, num, si)
				if (chinfo === null) {
					logger.warn(`eevt.select_channel: type "${type}" unsupported on this mixer model`)
					return
				}

				logger.debug(`eevt.select_channel: type=${type} num=${num} chinfo=0x${chinfo.toString(16).toUpperCase()}`)
				mixer.sendEevt('ChangeSelectedCH', `CHINFO:${chinfo} CHINFO2:268435456`)
			},
		}
	}
	const libraryInputChoices = allChannelChoices.filter((choice) => choice.id.startsWith('input:'))
	const libraryOptions: SomeCompanionActionInputField[] = isDm3
		? [
				{
					id: 'libraryBank',
					type: 'dropdown',
					label: 'Library Bank',
					default: 'LibraryA',
					choices: [
						{ id: 'LibraryA', label: 'Library A' },
						{ id: 'LibraryB', label: 'Library B' },
					],
					disableAutoExpression: true,
				},
				{
					id: 'libraryA',
					type: 'dropdown',
					label: 'Channel Library',
					default: libraryAChoices[0]?.id ?? '',
					choices: libraryAChoices,
					isVisibleExpression: '$(options:libraryBank) == "LibraryA"',
				},
				{
					id: 'libraryB',
					type: 'dropdown',
					label: 'Channel Library',
					default: libraryBChoices[0]?.id ?? '',
					choices: libraryBChoices,
					isVisibleExpression: '$(options:libraryBank) == "LibraryB"',
				},
			]
		: [
				{
					id: 'library',
					type: 'dropdown',
					label: 'Channel Library',
					default: libraryChoices[0]?.id ?? '',
					choices: libraryChoices,
				},
			]
	actions['recall_channel_library'] = {
		name: 'Recall Channel Library',
		description: 'Recall a channel library to one or more input channels.',
		options: [
			...libraryOptions,
			{
				id: 'destination',
				type: 'multidropdown',
				label: 'Destination Channels',
				default: ['input:1'],
				choices: [{ id: ALL_INDICES, label: 'All' }, ...libraryInputChoices],
				sortSelection: true,
			},
			{
				id: 'includeHA',
				type: 'checkbox',
				label: 'Include HA',
				default: true,
			},
			{
				id: 'includePatch',
				type: 'checkbox',
				label: 'Include Patch',
				default: false,
			},
			{
				id: 'includeNameColor',
				type: 'checkbox',
				label: 'Include Name/Color',
				default: false,
			},
		],
		callback: (event) => {
			const mixer = self.getMixer()
			if (!mixer) {
				logger.warn('recall_channel_library: no mixer connected')
				return
			}
			if (!mixer.isReady()) {
				logger.warn('recall_channel_library: mixer is still synchronizing — try again when the connection is ready')
				return
			}

			const selectedBank = isDm3 && event.options['libraryBank'] === 'LibraryB' ? 'LibraryB' : 'LibraryA'
			const rawLibrary = isDm3
				? event.options[selectedBank === 'LibraryB' ? 'libraryB' : 'libraryA']
				: event.options['library']
			const library = typeof rawLibrary === 'string' || typeof rawLibrary === 'number' ? String(rawLibrary) : ''
			if (library.length === 0) {
				const rawLabel = typeof rawLibrary === 'string' || typeof rawLibrary === 'number' ? rawLibrary : 'unknown'
				logger.warn(`recall_channel_library: invalid library choice ${rawLabel}`)
				return
			}

			const rawDestinations = Array.isArray(event.options['destination'])
				? event.options['destination']
				: [event.options['destination']]
			const destinationIds = rawDestinations.map(String)
			const destinationChoices =
				destinationIds.includes(ALL_INDICES) || destinationIds.length === 0
					? libraryInputChoices
					: libraryInputChoices.filter((choice) => destinationIds.includes(choice.id))
			const destinationIndices = destinationChoices
				.map((choice) => Number(choice.id.slice('input:'.length)) - 1)
				.filter((index) => Number.isInteger(index) && index >= 0)
			if (destinationIndices.length === 0) {
				logger.warn('recall_channel_library: no valid destination channels selected')
				return
			}

			const filePath = mixer.getCachedLibraryFilePath(library)
			if (filePath === null) {
				logger.warn(`recall_channel_library: Library ${library} is not cached — sync the library files first`)
				return
			}

			const includeMixing = true
			const includeProcessing = event.options['includeHA'] === true
			const preservePatch = event.options['includePatch'] !== true
			const preserveNameColor = event.options['includeNameColor'] !== true
			logger.debug(
				`recall_channel_library: Library ${library} → ${destinationChoices.map((choice) => choice.label).join(', ')}`,
			)
			void mixer
				.sendChannelLibraryToChannels(
					filePath,
					destinationIndices,
					includeMixing,
					includeProcessing,
					preservePatch,
					preserveNameColor,
				)
				.then((success) => {
					logger.debug(`recall_channel_library: write ${success ? 'completed' : 'failed'}`)
					if (success) setTimeout(() => mixer.refreshMmsxlitState(), 500)
				})
				.catch((error) => {
					logger.warn(`recall_channel_library: write failed: ${String(error)}`)
				})
		},
	}

	actions['eevt.recorder'] = {
		name: 'Recorder',
		description: 'Control the built-in USB/SD recorder.',
		options: [
			{
				id: 'operation',
				type: 'dropdown',
				label: 'Operation',
				default: 'play',
				disableAutoExpression: true,
				choices: [
					{ id: 'play', label: 'Play Track' },
					{ id: 'pause_resume', label: 'Pause / Resume' },
					{ id: 'stop', label: 'Stop' },
					{ id: 'next', label: 'Next Track' },
					{ id: 'previous', label: 'Previous Track' },
					{ id: 'seek', label: 'Seek to Position' },
				],
			},
			{
				id: 'filename',
				type: 'textinput',
				label: 'Filename (e.g. 01 - Track Name.mp3)',
				default: '',
				isVisibleExpression: `$(options:operation) == 'play'`,
			},
			{
				id: 'positionSeconds',
				type: 'number',
				label: 'Position (seconds)',
				default: 0,
				min: 0,
				max: 359999,
				isVisibleExpression: `$(options:operation) == 'seek'`,
			},
		],
		callback: (event) => {
			const mixer = self.getMixer()
			if (!mixer) {
				logger.warn('eevt.recorder: no mixer connected')
				return
			}

			const operation = event.options['operation']

			switch (operation) {
				case 'play': {
					const filename = typeof event.options['filename'] === 'string' ? event.options['filename'] : ''
					if (!filename) {
						logger.warn('eevt.recorder: play requested with no filename')
						return
					}
					mixer.sendEevt('Transport', `OPERATE:Play FILENAME:${escapeRecorderFilename(filename)}`)
					return
				}
				case 'pause_resume':
					mixer.sendEevt('Transport', 'OPERATE:PlayOrPause')
					return
				case 'stop':
					mixer.sendEevt('Transport', 'OPERATE:Stop')
					return
				case 'next':
					mixer.sendEevt('Transport', 'OPERATE:Next')
					return
				case 'previous':
					mixer.sendEevt('Transport', 'OPERATE:Prev')
					return
				case 'seek': {
					const positionSeconds = Number(event.options['positionSeconds'] ?? 0)
					mixer.sendEevt('Transport', `OPERATE:SetPosition NUMBER:${Math.max(0, Math.round(positionSeconds))}`)
					return
				}
				default: {
					const operationLabel = typeof operation === 'string' ? operation : JSON.stringify(operation)
					logger.warn(`eevt.recorder: unrecognized operation "${operationLabel}"`)
				}
			}
		},
	}

	actions['kill_queue'] = {
		name: 'Kill Queue',
		description: 'Immediately stop all fades and clear all queued messages.',
		options: [],
		callback: () => {
			const mixer = self.getMixer()
			if (!mixer) {
				logger.warn('kill_queue: no mixer connected')
				return
			}
			mixer.killQueue()
		},
	}

	actions['set_useTiming'] = {
		name: 'Set useTiming',
		description: 'Control whether the Action Recorder preserves timing between moves.',
		options: [
			{
				id: 'value',
				type: 'dropdown',
				label: 'useTiming',
				default: 'toggle',
				choices: [
					{ id: 'on', label: 'On' },
					{ id: 'off', label: 'Off' },
					{ id: 'toggle', label: 'Toggle' },
				],
			},
		],
		learn: (_event) => {
			const mixer = self.getMixer()
			if (!mixer) return undefined
			return { value: mixer.recWait ? 'on' : 'off' }
		},
		callback: (event) => {
			const mixer = self.getMixer()
			if (!mixer) {
				logger.warn('set_useTiming: no mixer connected')
				return
			}
			const v = event.options['value']
			const next = v === 'toggle' ? !mixer.recWait : v === 'on'
			mixer.recWait = next
		},
	}

	logDetail(logger, `built ${Object.keys(actions).length} action definitions`)
	return actions
}
