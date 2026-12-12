import type { ParameterDef } from './parsing.js'
import type { DataStore } from './dataStore.js'
import { getChannelLabel, type OptionLabelConfig } from './schemaHelpers.js'

export type SourceInfoChoice = { id: string; label: string }

export const DM7_MIX_SOURCE_BASE = 0x03e00000
export const DM7_MATRIX_SOURCE_BASE = 0x04000000
export const DM7_STEREO_SOURCE_BASE = 0x04200000

export function isSourceInfoKind(paramKind: string): boolean {
	return paramKind === 'sourceinfo' || paramKind.startsWith('sourceinfo_')
}

export function buildSourceInfoChoices(
	paramKind: string,
	params: ParameterDef[],
	inputPatchChoices: readonly SourceInfoChoice[],
	dataStore: DataStore | null,
	labelConfigs: ReadonlyMap<string, OptionLabelConfig>,
): SourceInfoChoice[] {
	const channelLabel = (axis: string, number: number, fallback?: string): string =>
		getChannelLabel(axis, number, dataStore, labelConfigs.get(axis), fallback)
	const patchLabel = (choice: SourceInfoChoice): SourceInfoChoice => {
		const raw = Number(choice.id.slice('source:'.length))
		const base = raw & 0xffff0000
		const index = raw & 0xffff
		if (base === DM7_MIX_SOURCE_BASE) return { ...choice, label: channelLabel('Mix', index + 1) }
		if (base === DM7_MATRIX_SOURCE_BASE) return { ...choice, label: channelLabel('Matrix', index + 1) }
		if (base === DM7_STEREO_SOURCE_BASE) {
			const number = (index >> 4) * 2 + (index & 1) + 1
			return { ...choice, label: channelLabel('Stereo', number, choice.label) }
		}
		return choice
	}

	if (paramKind === 'sourceinfo_rta') {
		const inputFader = params.find((param) => param.tag === 'MMIX' && param.id === 'Mixing.InputChannel.Fader.Level')
		const inputCount = inputFader?.options.find((option) => option.name === 'InputChannel')?.count ?? 0
		const inputChoices = Array.from({ length: inputCount }, (_, index) => ({
			// The console sends 0x03c20000 plus the zero-based input channel index for RTA.
			id: `source:${0x03c20000 + index}`,
			label: channelLabel('InputChannel', index + 1),
		}))
		return [...inputPatchChoices.map(patchLabel), ...inputChoices]
	}

	if (paramKind === 'sourceinfo_geq') {
		const getCount = (path: string, axis: string): number => {
			let count = 0
			for (const param of params) {
				if (param.tag !== 'MMIX' || !param.id.startsWith(path)) continue
				for (const option of param.options) {
					if (option.name === axis) count = Math.max(count, option.count)
				}
			}
			return count
		}
		const choices: SourceInfoChoice[] = [{ id: 'source:0', label: 'None' }]
		const add = (value: number, label: string): void => {
			choices.push({ id: `source:${value >>> 0}`, label })
		}
		const slots = getCount('Mixing.InputChannel.Insert.', 'Module') || 4
		const addChannels = (base: number, path: string, axis: string): void => {
			const count = getCount(path, axis)
			for (let channel = 1; channel <= count; channel++) {
				const label = channelLabel(axis, channel)
				for (let slot = 0; slot < slots; slot++) {
					const letter = String.fromCharCode(65 + slot)
					add(base + (slot << 12) + channel - 1, `${label} — Insert ${letter}`)
				}
			}
		}
		addChannels(0x13c00000, 'Mixing.InputChannel.', 'InputChannel')
		addChannels(0x13e00000, 'Mixing.Mix.', 'Mix')
		addChannels(0x14000000, 'Mixing.Matrix.', 'Matrix')
		const stereoPositions = [
			{ label: 'ST A L', value: 0 },
			{ label: 'ST A R', value: 1 },
			{ label: 'ST B L', value: 16 },
			{ label: 'ST B R', value: 17 },
		]
		for (let slot = 0; slot < slots; slot++) {
			const letter = String.fromCharCode(65 + slot)
			for (const [index, position] of stereoPositions.entries()) {
				const label = channelLabel('Stereo', index + 1, position.label)
				add(0x14200000 + (slot << 12) + position.value, `${label} — Insert ${letter}`)
			}
		}
		add(0x15000000, 'Insert Other: CUE AL')
		add(0x15000001, 'Insert Other: CUE AR')
		add(0x15000010, 'Insert Other: CUE BL')
		add(0x15000011, 'Insert Other: CUE BR')
		add(0x15200000, 'Insert Other: MON AL')
		add(0x15200012, 'Insert Other: MON BC')
		add(0x15400000, 'Insert Other: Phones L')
		add(0x15400001, 'Insert Other: Phones R')
		return choices
	}

	if (paramKind === 'sourceinfo_keyin') {
		const inputCount = Math.max(
			0,
			...params.flatMap((param) =>
				param.options.filter((option) => option.name === 'InputChannel').map((option) => option.count),
			),
		)
		const choices = inputPatchChoices.map((choice) => {
			const value = Number(choice.id.slice('source:'.length)) >>> 0
			const namedChoice = patchLabel(choice)
			return value >= DM7_MIX_SOURCE_BASE && value < DM7_MIX_SOURCE_BASE + 0x10000
				? { ...namedChoice, label: `${namedChoice.label} — Out` }
				: namedChoice
		})
		for (let channel = 1; channel <= inputCount; channel++) {
			choices.push({
				id: `source:${(0x03c18000 + channel - 1) >>> 0}`,
				label: `${channelLabel('InputChannel', channel)} — Other PRE-DYN1`,
			})
		}
		return choices
	}

	return inputPatchChoices.map(patchLabel)
}

export function getSourceInfoLabel(rawValue: number, choices: readonly SourceInfoChoice[]): string | undefined {
	return choices.find((choice) => Number(choice.id.slice('source:'.length)) === rawValue >>> 0)?.label
}
