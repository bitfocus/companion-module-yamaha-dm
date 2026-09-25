import { ALL_FUNCTION_TAGS, YMDP_DM7_MULTICAST_GROUP, type ChinfoChannelType, type ModelConfig } from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { EditorServer } from './editor.js'
import { Meter, type MeterEntry } from './meters.js'
import { DEFAULT_STRIP_CONFIGS, type PresetModelConfig } from './presets.js'

const DM7_STEREO_NAMES = ['ST A L', 'ST A R', 'ST B L', 'ST B R'] as const
const DM7_DCA_BANK = 0x1c000000
const DM7_MON_BANK = 0x20000000
const DM7_CUE_BANK = 0x24000000
const DM7_SEND_MAIN_CHINFO = 0x04000000
const DM7_SELECTED_CH_CHINFO = 0x30000000
const DM7_INDEX_SHIFT = 16

const DM7_CONFIG: ModelConfig = {
	functionTags: [...ALL_FUNCTION_TAGS],
	hashRequestExtraProps: true,
	stereoChoices: [
		{ id: 0, label: 'ST A L' },
		{ id: 1, label: 'ST A R' },
		{ id: 2, label: 'ST B L' },
		{ id: 3, label: 'ST B R' },
	],
	chinfoChoices: [
		...Array.from({ length: 24 }, (_, i) => ({ id: `dca:${i + 1}`, label: `DCA ${i + 1}` })),
		{ id: 'mon:1', label: 'MON A' },
		{ id: 'mon:2', label: 'MON B' },
		{ id: 'cue:1', label: 'CUE A' },
		{ id: 'cue:2', label: 'CUE B' },
		{ id: 'send_main:1', label: 'SEND MAIN' },
		{ id: 'selected_ch:1', label: 'SELECTED CH' },
	],
}

const DM7_PRESET_CONFIG: PresetModelConfig = {
	tapTempo: { actionId: 'MMIX.Mixing.Tempo.Bpm', options: { Tempo: 1 }, isBpm: true },
	stripConfigs: DEFAULT_STRIP_CONFIGS,
}

class DM7Meter extends Meter {
	constructor() {
		super('DM7-5')
	}

	protected override getLogicalRawType(blockId: number, _rawType: number, entry: MeterEntry): number {
		if (entry.isGR) return 0x82
		return (blockId & 0xff) === 0x01 ? 0x81 : 0x80
	}

	public override supportsPeakHold(blockId: number): boolean {
		return !this.schema.get(blockId)?.isGR
	}
}

function dm7DecodeChinfo(chinfo: number): DecodedChannel {
	if (chinfo === 0) return { type: 'none', number: 0, label: 'None', chinfo }
	const unsignedChinfo = chinfo >>> 0
	if ((unsignedChinfo & 0xffff0000) === DM7_DCA_BANK) {
		const number = ((unsignedChinfo >>> DM7_INDEX_SHIFT) & 0xff) + 1
		return { type: 'dca', number, label: `DCA ${number}`, chinfo }
	}
	if ((unsignedChinfo & 0xffff0000) === DM7_MON_BANK) {
		const number = ((unsignedChinfo >>> DM7_INDEX_SHIFT) & 0xff) + 1
		return { type: 'mon', number, label: `MON ${number === 1 ? 'A' : 'B'}`, chinfo }
	}
	if ((unsignedChinfo & 0xffff0000) === DM7_CUE_BANK) {
		const number = ((unsignedChinfo >>> DM7_INDEX_SHIFT) & 0xff) + 1
		return { type: 'cue', number, label: `CUE ${number === 1 ? 'A' : 'B'}`, chinfo }
	}
	if (unsignedChinfo === DM7_SEND_MAIN_CHINFO) return { type: 'send_main', number: 1, label: 'SEND MAIN', chinfo }
	if (unsignedChinfo === DM7_SELECTED_CH_CHINFO) return { type: 'selected_ch', number: 1, label: 'SELECTED CH', chinfo }

	const bank = (chinfo >>> 24) & 0xff
	const index = (chinfo >>> 16) & 0xff
	if (bank === 0x0c) {
		const ch = index + 1
		return { type: 'input', number: ch, label: `CH ${ch}`, chinfo }
	}
	if (bank === 0x10) {
		const n = index + 1
		return { type: 'mix', number: n, label: `MIX ${n}`, chinfo }
	}
	if (bank === 0x14) {
		const n = index + 1
		return { type: 'matrix', number: n, label: `MATRIX ${n}`, chinfo }
	}
	if (bank === 0x18) {
		const name = DM7_STEREO_NAMES[index] ?? `ST ?${index}`
		return { type: 'stereo', number: index + 1, label: name, chinfo }
	}
	return { type: 'unknown', number: 0, label: `0x${chinfo.toString(16).toUpperCase().padStart(8, '0')}`, chinfo }
}

function dm7BuildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
	if (type === 'none') return 0
	if (type === 'input') return (0x0c << 24) | ((num - 1) << 16)
	if (type === 'mix') return (0x10 << 24) | ((num - 1) << 16)
	if (type === 'matrix') return (0x14 << 24) | ((num - 1) << 16)
	if (type === 'stereo') return (0x18 << 24) | (stereoIndex << 16) | 0x01
	if (type === 'dca' && num >= 1 && num <= 24) return DM7_DCA_BANK | ((num - 1) << DM7_INDEX_SHIFT)
	if (type === 'mon' && num >= 1 && num <= 2) return DM7_MON_BANK | ((num - 1) << DM7_INDEX_SHIFT)
	if (type === 'cue' && num >= 1 && num <= 2) return DM7_CUE_BANK | ((num - 1) << DM7_INDEX_SHIFT)
	if (type === 'send_main' && num === 1) return DM7_SEND_MAIN_CHINFO
	if (type === 'selected_ch' && num === 1) return DM7_SELECTED_CH_CHINFO
	return null
}

export class DM7<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	public getModelName(): string {
		return 'DM7'
	}
	public override getMeterMulticastGroup(): string {
		return YMDP_DM7_MULTICAST_GROUP
	}
	protected override getCacheModelName(): string {
		return 'DM7-5'
	}
	protected override getSchemaModelName(): string {
		return 'DM7-5'
	}
	protected override getDefaultSeedModelName(): string {
		return 'DM7'
	}
	protected getModelConfig(): ModelConfig {
		return DM7_CONFIG
	}

	public override getPresetConfig(): PresetModelConfig {
		return DM7_PRESET_CONFIG
	}
	protected createMeter(): DM7Meter {
		return new DM7Meter()
	}

	public decodeChinfo(chinfo: number): DecodedChannel {
		return dm7DecodeChinfo(chinfo)
	}

	public buildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
		return dm7BuildChinfo(type, num, stereoIndex)
	}
}

export class DM7Editor<TConfig extends DmInstanceTypes> extends EditorServer<TConfig> {
	public getModelName(): string {
		return 'DM7'
	}
	protected override getSchemaModelName(): string {
		return 'DM7-5'
	}
	protected override getCacheModelName(): string {
		return 'DM7-5'
	}
	protected getModelConfig(): ModelConfig {
		return DM7_CONFIG
	}
	public override getPresetConfig(): PresetModelConfig {
		return DM7_PRESET_CONFIG
	}
	public decodeChinfo(chinfo: number): DecodedChannel {
		return dm7DecodeChinfo(chinfo)
	}
	public buildChinfo(type: ChinfoChannelType, num: number, stereoIndex: 0 | 1 | 2 | 3 = 0): number | null {
		return dm7BuildChinfo(type, num, stereoIndex)
	}
	protected createMeter(): null {
		return null
	}
}

export class DM7C<TConfig extends DmInstanceTypes> extends DM7<TConfig> {
	public getModelName(): string {
		return 'DM7C'
	}
}

export class DM7CEditor<TConfig extends DmInstanceTypes> extends DM7Editor<TConfig> {
	public getModelName(): string {
		return 'DM7C'
	}
}
