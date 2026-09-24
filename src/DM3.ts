import { ALL_FUNCTION_TAGS, YMDP_DM3_MULTICAST_GROUP, type ChinfoChannelType, type ModelConfig } from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { EditorServer } from './editor.js'
import { Meter } from './meters.js'
import { DEFAULT_STRIP_CONFIGS, type PresetModelConfig } from './presets.js'

const DM3_INPUT_BANK = 0x000316c9
const DM3_MIX_BANK = 0x200280bc
const DM3_MATRIX_BANK = 0x3006800c
const DM3_STEREO_BANK = 0x300a80b8
const DM3_FXRTN_BANK = 0x100b110c
const DM3_STIN_BANK = 0x100f7609
const DM3_FXBUS_BANK = 0x30000000
const DM3_INPUT_INSERT_OUT_BANK = 0x10000001
const DM3_USB_INPUT_BANK = 0x00000000
const DM3_USB_INPUT_ALT_BANK = 0x00000001

const DM3_INPUT_IDX_BASE = 0xc0
const DM3_MIX_IDX_BASE = 0x40
const DM3_MATRIX_IDX_BASE = 0x80
const DM3_STEREO_IDX_BASE = 0x40
const DM3_STIN_IDX = 0x40
const DM3_FXRTN_IDX_BASE = 0x80
const DM3_FXBUS_IDX_BASE = 0xc0
const DM3_INPUT_INSERT_OUT_IDX_BASE = 0x3b
const DM3_USB_INPUT_IDX_BASE = 0x16

const BANK_MASK = 0xf00fffff
const CH_SHIFT = 20

const DM3_CONFIG: ModelConfig = {
	functionTags: ALL_FUNCTION_TAGS.filter((fn) => !['MPR', 'MPSL', 'MPSS'].includes(fn.tag)),
	stereoChoices: [
		{ id: 0, label: 'ST L' },
		{ id: 1, label: 'ST R' },
	],
	chinfoChoices: [
		...Array.from({ length: 16 }, (_, i) => ({
			id: `input_insert_out:${i + 1}`,
			label: `CH ${i + 1} Insert Out`,
		})),
		...Array.from({ length: 18 }, (_, i) => ({ id: `usb:${i + 1}`, label: `USB ${i + 1}` })),
	],
}

const DM3_PRESET_CONFIG: PresetModelConfig = {
	tapTempo: { actionId: 'MCST.ConsoleSetup.Tap.Interval', options: {}, isBpm: false },
	stripConfigs: DEFAULT_STRIP_CONFIGS,
}

class DM3Meter extends Meter {
	constructor() {
		super('DM3')
	}
}

function dm3DecodeChinfo(chinfo: number): DecodedChannel {
	if (chinfo === 0) return { type: 'none', number: 0, label: 'None', chinfo }

	const bank = chinfo & BANK_MASK
	const idx = (chinfo >> CH_SHIFT) & 0xff
	if (bank === DM3_INPUT_BANK) {
		const ch = idx - (DM3_INPUT_IDX_BASE - 1)
		return { type: 'input', number: ch, label: `CH ${ch}`, chinfo }
	}
	if (bank === DM3_MIX_BANK) {
		const ch = idx - (DM3_MIX_IDX_BASE - 1)
		return { type: 'mix', number: ch, label: `MIX ${ch}`, chinfo }
	}
	if (bank === DM3_MATRIX_BANK) {
		const ch = idx - (DM3_MATRIX_IDX_BASE - 1)
		return { type: 'matrix', number: ch, label: `MATRIX ${ch}`, chinfo }
	}
	if (bank === DM3_STEREO_BANK) {
		const name = idx === DM3_STEREO_IDX_BASE ? 'ST L' : 'ST R'
		return { type: 'stereo', number: idx - DM3_STEREO_IDX_BASE + 1, label: name, chinfo }
	}
	if (bank === DM3_STIN_BANK) {
		return { type: 'stin', number: 1, label: 'ST IN', chinfo }
	}
	if (bank === DM3_FXRTN_BANK) {
		const ch = ((idx - DM3_FXRTN_IDX_BASE) >> 1) + 1
		return { type: 'fxrtn', number: ch, label: `FXRTN ${ch}`, chinfo }
	}
	if (bank === DM3_FXBUS_BANK) {
		const ch = idx - DM3_FXBUS_IDX_BASE + 1
		return { type: 'fxbus', number: ch, label: `FXBUS ${ch}`, chinfo }
	}
	if (bank === DM3_INPUT_INSERT_OUT_BANK) {
		const ch = idx - DM3_INPUT_INSERT_OUT_IDX_BASE + 1
		return { type: 'input_insert_out', number: ch, label: `CH ${ch} Insert Out`, chinfo }
	}
	if (bank === DM3_USB_INPUT_BANK || bank === DM3_USB_INPUT_ALT_BANK) {
		const ch = idx - DM3_USB_INPUT_IDX_BASE + 1
		return { type: 'usb', number: ch, label: `USB ${ch}`, chinfo }
	}
	return { type: 'unknown', number: 0, label: `0x${chinfo.toString(16).toUpperCase().padStart(8, '0')}`, chinfo }
}

function dm3BuildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
	if (type === 'none') return 0
	if (type === 'input') return DM3_INPUT_BANK | ((num + DM3_INPUT_IDX_BASE - 1) << CH_SHIFT)
	if (type === 'mix') return DM3_MIX_BANK | ((num + DM3_MIX_IDX_BASE - 1) << CH_SHIFT)
	if (type === 'matrix') return DM3_MATRIX_BANK | ((num + DM3_MATRIX_IDX_BASE - 1) << CH_SHIFT)
	if (type === 'stereo') return DM3_STEREO_BANK | ((DM3_STEREO_IDX_BASE + (stereoIndex & 1)) << CH_SHIFT)
	if (type === 'stin') return DM3_STIN_BANK | (DM3_STIN_IDX << CH_SHIFT)
	if (type === 'fxrtn') return DM3_FXRTN_BANK | ((DM3_FXRTN_IDX_BASE + (num - 1) * 2) << CH_SHIFT)
	if (type === 'fxbus') return DM3_FXBUS_BANK | ((DM3_FXBUS_IDX_BASE + num - 1) << CH_SHIFT)
	if (type === 'input_insert_out')
		return DM3_INPUT_INSERT_OUT_BANK | ((DM3_INPUT_INSERT_OUT_IDX_BASE + num - 1) << CH_SHIFT)
	if (type === 'usb') return DM3_USB_INPUT_BANK | ((DM3_USB_INPUT_IDX_BASE + num - 1) << CH_SHIFT)
	return null
}

export class DM3<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	public getModelName(): string {
		return 'DM3'
	}
	public override getMeterMulticastGroup(): string {
		return YMDP_DM3_MULTICAST_GROUP
	}
	protected override getCacheModelName(): string {
		return 'DM3'
	}
	protected override getSchemaModelName(): string {
		return 'DM3'
	}
	protected getModelConfig(): ModelConfig {
		return DM3_CONFIG
	}

	public override getPresetConfig(): PresetModelConfig {
		return DM3_PRESET_CONFIG
	}
	protected createMeter(): DM3Meter {
		return new DM3Meter()
	}

	public decodeChinfo(chinfo: number): DecodedChannel {
		return dm3DecodeChinfo(chinfo)
	}

	public buildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
		return dm3BuildChinfo(type, num, stereoIndex)
	}
}

export class DM3Editor<TConfig extends DmInstanceTypes> extends EditorServer<TConfig> {
	public getModelName(): string {
		return 'DM3'
	}
	protected override getCacheModelName(): string {
		return 'DM3'
	}
	protected getModelConfig(): ModelConfig {
		return DM3_CONFIG
	}
	public override getPresetConfig(): PresetModelConfig {
		return DM3_PRESET_CONFIG
	}
	public decodeChinfo(chinfo: number): DecodedChannel {
		return dm3DecodeChinfo(chinfo)
	}
	public buildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
		return dm3BuildChinfo(type, num, stereoIndex)
	}
	protected createMeter(): null {
		return null
	}
}

export class DM3S<TConfig extends DmInstanceTypes> extends DM3<TConfig> {
	public getModelName(): string {
		return 'DM3S'
	}
}

export class DM3SEditor<TConfig extends DmInstanceTypes> extends DM3Editor<TConfig> {
	public getModelName(): string {
		return 'DM3S'
	}
}
