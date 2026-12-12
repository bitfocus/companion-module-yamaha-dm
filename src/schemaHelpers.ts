import { createModuleLogger } from '@companion-module/base'
import { FUNCTION_TO_TAG } from './protocol.js'
import type { ParameterDef, ParameterOption } from './parsing.js'
import type { ChoiceOption } from './parsing.js'
import type { DataStore } from './dataStore.js'

const logger = createModuleLogger('SchemaHelpers')

export function hasKnownAccessType(accessType: string | undefined): boolean {
	const normalized = (accessType ?? '').trim().toLowerCase()
	return normalized === 'r' || normalized === 'w' || normalized === 'rw'
}

export function hasReadAccess(accessType: string | undefined): boolean {
	return (accessType ?? '').trim().toLowerCase().includes('r')
}

export function hasWriteAccess(accessType: string | undefined): boolean {
	return (accessType ?? '').trim().toLowerCase().includes('w')
}

export const FADER_OFF_RAW = -32768

export const FADER_OFF_STEP = -139

export const FADER_AUDIBLE_MIN = -138

export function rawToDisplay(raw: number, minimum: number, scaling: number): number {
	const display = scaleForDisplay(raw, scaling)
	if (minimum === FADER_OFF_RAW && display < FADER_AUDIBLE_MIN) return FADER_OFF_STEP
	return display
}

export function valueFeedbackDisplay(
	raw: number | null | undefined,
	minimum: number | null | undefined,
	scaling: number,
): number | string {
	if (raw === FADER_OFF_RAW && minimum === FADER_OFF_RAW) return '-∞'
	return scaleForDisplay(raw, scaling)
}

export const TAG_TO_FUNCTION: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries(FUNCTION_TO_TAG).map(([name, tag]) => [tag, name]),
)

export const LABEL_SOURCE_MAP: Readonly<Record<string, string>> = {
	ToMix: 'Mix',
	ToMatrix: 'Matrix',
	ToFX: 'FxBus',
}

const CHANNEL_LABEL_PREFIXES: Readonly<Record<string, string>> = {
	InputChannel: 'CH',
	StInChannel: 'ST IN',
	StInputChannel: 'ST IN',
	Mix: 'MX',
	Matrix: 'MT',
	FxBus: 'FX',
	FxRtnChannel: 'FX RTN',
	DCA: 'DCA',
}

export function formatChannelChoice(axis: string, number: number, count?: number): string {
	if (axis === 'Stereo' && (count === 2 || count === 4)) {
		const side = number % 2 === 1 ? 'L' : 'R'
		return count === 2 ? `ST ${side}` : `ST ${number <= 2 ? 'A' : 'B'} ${side}`
	}
	return `${CHANNEL_LABEL_PREFIXES[axis] ?? axis} ${number}`
}

export const ALL_INDICES = '__all__'

const DM7_INPUT_BANK_BASE = 0x01000000
const DM7_INPUT_BANK_OFFSET = 0x10000
const DM7_INPUTS_PER_BANK = 12

export const DM7_INPUT_BANK_CHOICES = Array.from({ length: 10 }, (_, index) => ({
	id: DM7_INPUT_BANK_BASE + index * DM7_INPUT_BANK_OFFSET,
	label: `CH ${index * DM7_INPUTS_PER_BANK + 1}–${(index + 1) * DM7_INPUTS_PER_BANK}`,
}))

export function isDm7SelectedBank(param: ParameterDef): boolean {
	return param.tag === 'MMIX' && param.id === 'Mixing.Console.Course.FaderBank.SelectedBank'
}

export function optionPathInfo(optionName: string): { segmentName: string; occurrence: number } {
	const match = /^(.*)_(\d+)$/.exec(optionName)
	return match ? { segmentName: match[1], occurrence: Number(match[2]) } : { segmentName: optionName, occurrence: 1 }
}

export function scaleForDisplay(raw: number | null | undefined, scaling: number | null | undefined): number {
	if (raw === null || raw === undefined) return 0
	if (!scaling || scaling === 1) return raw
	return raw / scaling
}

export function makeParamLabel(tag: string, id: string): string {
	const fnName = TAG_TO_FUNCTION[tag] ?? tag
	const withoutFn = id.startsWith(`${fnName}.`) ? id.slice(fnName.length + 1) : id
	return `[${fnName}] ${withoutFn.replace(/\./g, '/')}`
}

export function buildIndexedPath(id: string, options: ParameterOption[], optionValues: Record<string, number>): string {
	if (options.length === 0) return id
	const optionsByPath = new Map(
		options.map((option) => {
			const info = optionPathInfo(option.name)
			return [`${info.segmentName}:${info.occurrence}`, option] as const
		}),
	)
	const occurrences = new Map<string, number>()
	return id
		.split('.')
		.map((seg) => {
			const occurrence = (occurrences.get(seg) ?? 0) + 1
			occurrences.set(seg, occurrence)
			const opt = optionsByPath.get(`${seg}:${occurrence}`)
			return opt !== undefined ? `${seg}[${optionValues[opt.name] ?? 1}]` : seg
		})
		.join('.')
}

export type OptionLabelConfig = {
	tag: string
	fnName: string
	namePath: string
	defaultNamePath: string | null
}

export function detectOptionLabelConfigs(params: ParameterDef[]): Map<string, OptionLabelConfig> {
	const nameInfo = new Map<string, { tag: string; fnName: string; subPath: string }>()
	const defaultInfo = new Map<string, string>()

	for (const param of params) {
		const segments = param.id.split('.')
		for (const opt of param.options) {
			const pathInfo = optionPathInfo(opt.name)
			let seen = 0
			const optIdx = segments.findIndex((segment) => segment === pathInfo.segmentName && ++seen === pathInfo.occurrence)
			if (optIdx < 0 || optIdx >= segments.length - 1) continue
			const subPath = segments.slice(optIdx + 1).join('.')
			const lc = subPath.toLowerCase()
			if (!lc.includes('label')) continue
			const fnName = TAG_TO_FUNCTION[param.tag] ?? param.tag
			if (lc.includes('default') && lc.endsWith('name')) {
				if (!defaultInfo.has(opt.name)) defaultInfo.set(opt.name, subPath)
			} else if (lc.endsWith('name')) {
				if (!nameInfo.has(opt.name)) nameInfo.set(opt.name, { tag: param.tag, fnName, subPath })
			}
		}
	}

	const configs = new Map<string, OptionLabelConfig>()
	for (const [optName, info] of nameInfo) {
		configs.set(optName, {
			tag: info.tag,
			fnName: info.fnName,
			namePath: info.subPath,
			defaultNamePath: defaultInfo.get(optName) ?? null,
		})
	}
	return configs
}

export function getChannelLabel(
	optName: string,
	idx: number,
	dataStore: DataStore | null,
	labelConfig?: OptionLabelConfig | null,
	fallback = formatChannelChoice(optName, idx),
): string {
	if (!dataStore || !labelConfig) {
		return fallback
	}

	const base = `${labelConfig.fnName}.${optName}[${idx}]`

	const nameKey = `${base}.${labelConfig.namePath}`
	const nameVal = dataStore.get(labelConfig.tag, nameKey)
	const name = nameVal ? String(nameVal.value).trim() : ''

	let prefix = fallback
	if (!CHANNEL_LABEL_PREFIXES[optName] && optName !== 'Stereo' && labelConfig.defaultNamePath) {
		const defVal = dataStore.get(labelConfig.tag, `${base}.${labelConfig.defaultNamePath}`)
		if (defVal) prefix = String(defVal.value).trim() || fallback
	}

	return name ? `${prefix}: ${name}` : prefix
}

export type ChannelChoicesCache = Map<string, { id: number; label: string }[]>

export type IndexDropdown = {
	id: string
	label: string
	choices: { id: number; label: string }[]
	multiSelectable: boolean
}

export function isMultiSelectableOption(
	option: ParameterOption,
	labelConfigs: Map<string, OptionLabelConfig> | null | undefined,
): boolean {
	const labelSourceName = LABEL_SOURCE_MAP[option.name] ?? option.name
	return labelConfigs?.has(labelSourceName) ?? false
}

export function selectedIndices(option: ParameterOption, value: unknown): number[] {
	const values = Array.isArray(value) ? value : [value]
	if (values.includes(ALL_INDICES)) return Array.from({ length: option.count }, (_, i) => i + 1)

	return [
		...new Set(values.map(Number).filter((index) => Number.isInteger(index) && index >= 1 && index <= option.count)),
	]
}

export function expandOptionSelections(
	options: ParameterOption[],
	values: Record<string, unknown>,
): Record<string, number>[] {
	let combinations: Record<string, number>[] = [{}]
	for (const option of options) {
		const selected = selectedIndices(option, values[option.name])
		if (selected.length === 0) return []
		combinations = combinations.flatMap((combination) =>
			selected.map((index) => ({ ...combination, [option.name]: index })),
		)
	}
	return combinations
}

export function invalidateChoicesForPath(choicesCache: ChannelChoicesCache, changedPath: string): void {
	const candidates = changedPath
		.split('.')
		.map((seg) => seg.replace(/\[\d+\]$/, ''))
		.filter((seg) => seg.length > 0)

	const deleted: string[] = []
	for (const candidate of candidates) {
		const labelSourceName = LABEL_SOURCE_MAP[candidate] ?? candidate
		for (const key of [...choicesCache.keys()]) {
			if (key.includes(`:${labelSourceName}:`)) {
				choicesCache.delete(key)
				deleted.push(key)
			}
		}
	}

	logger.debug(
		`invalidateChoicesForPath: changedPath="${changedPath}" candidates=[${candidates.join(', ')}] ` +
			`deleted=[${deleted.join(', ') || '(none)'}] cacheSizeAfter=${choicesCache.size}`,
	)
}

export function makeIndexDropdowns(
	param: ParameterDef,
	dataStore: DataStore | null,
	labelConfigs?: Map<string, OptionLabelConfig> | null,
	choicesMap?: Record<string, ChoiceOption[]>,
	choicesCache?: ChannelChoicesCache | null,
): IndexDropdown[] {
	return param.options.map((opt) => {
		const labelSourceName = LABEL_SOURCE_MAP[opt.name] ?? optionPathInfo(opt.name).segmentName
		const isGeqRack = param.tag === 'MMIX' && param.id.includes('.GEQRack2.') && opt.name === 'GEQRack2'
		const isGeqAb = param.tag === 'MMIX' && param.id.includes('.GEQRack2.') && opt.name === 'AB'
		const isGeqBand = param.tag === 'MMIX' && param.id.includes('.GEQRack2.') && opt.name === 'Band' && opt.count === 31
		const premiumRackBank = param.tag === 'MPR' && opt.name === 'PremiumRack2'
		const premiumRackLr = param.tag === 'MPR' && opt.name === 'LR'
		const labelConfig = labelConfigs?.get(labelSourceName) ?? null
		const cacheKey = `${param.tag}:${param.id}:${opt.name}:${opt.count}:${opt.kind}`
		let choices = choicesCache?.get(cacheKey)
		if (!choices) {
			const configuredChoices = choicesMap?.[opt.name]
				?.filter(
					(choice): choice is ChoiceOption & { id: number } =>
						typeof choice.id === 'number' && choice.id >= 1 && choice.id <= opt.count,
				)
				.map((choice) => ({ id: choice.id, label: choice.label }))
			const useConfiguredChoices =
				configuredChoices !== undefined &&
				(opt.kind === 'choices' ? configuredChoices.length > 0 : configuredChoices.length === opt.count)
			choices = useConfiguredChoices
				? configuredChoices
				: dataStore && labelConfig
					? Array.from({ length: opt.count }, (_, i) => ({
							id: i + 1,
							label: getChannelLabel(
								labelSourceName,
								i + 1,
								dataStore,
								labelConfig,
								formatChannelChoice(labelSourceName, i + 1, opt.count),
							),
						}))
					: Array.from({ length: opt.count }, (_, i) => ({
							id: i + 1,
							label: isGeqRack
								? `Rack ${i + 1}`
								: isGeqAb
									? (['A', 'B'][i] ?? `AB ${i + 1}`)
									: isGeqBand
										? ([
												'20',
												'25',
												'31.5',
												'40',
												'50',
												'63',
												'80',
												'100',
												'125',
												'160',
												'200',
												'250',
												'315',
												'400',
												'500',
												'630',
												'800',
												'1k',
												'1.25k',
												'1.6k',
												'2k',
												'2.5k',
												'3.15k',
												'4k',
												'5k',
												'6.3k',
												'8k',
												'10k',
												'12.5k',
												'16k',
												'20k',
											][i] ?? `Band ${i + 1}`)
										: premiumRackBank
											? String.fromCharCode(65 + i)
											: premiumRackLr
												? (['L', 'R'][i] ?? `LR ${i + 1}`)
												: formatChannelChoice(labelSourceName, i + 1, opt.count),
						}))
			choicesCache?.set(cacheKey, choices)
		}
		if (opt.choiceFormat)
			choices = choices.map((choice) => ({
				...choice,
				label: opt.choiceFormat!.replaceAll('{index}', String(choice.id)),
			}))
		return {
			id: opt.name,
			label: isGeqRack ? 'GEQ' : isGeqAb ? 'A/B' : premiumRackBank ? 'BANK' : labelSourceName,
			choices,
			multiSelectable: isMultiSelectableOption(opt, labelConfigs),
		}
	})
}
