import { ALL_FUNCTION_TAGS, MAGIC_DM7, type ChinfoChannelType, type ModelConfig } from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { EditorServer } from './editor.js'
import { DM7Meter } from './meters.js'

const DM7_STEREO_NAMES = ['ST A L', 'ST A R', 'ST B L', 'ST B R'] as const

const DM7_CONFIG: ModelConfig = {
	functionTags: [...ALL_FUNCTION_TAGS],
	hashRequestExtraProps: true,
	magic: MAGIC_DM7,
	stereoChoices: [
		{ id: 0, label: 'ST A L' },
		{ id: 1, label: 'ST A R' },
		{ id: 2, label: 'ST B L' },
		{ id: 3, label: 'ST B R' },
	],
}

function dm7DecodeChinfo(chinfo: number): DecodedChannel {
	if (chinfo === 0) return { type: 'none', number: 0, label: 'None', chinfo }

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
	return null
}

export class DM7<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	public static readonly label: string = 'Yamaha DM7'
	public static readonly rawModelStrings: readonly string[] = ['DM7']

	public getModelName(): string {
		return 'DM7'
	}
	protected getModelConfig(): ModelConfig {
		return DM7_CONFIG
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
	protected getModelConfig(): ModelConfig {
		return DM7_CONFIG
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
	public static readonly label = 'Yamaha DM7C'
	public static readonly rawModelStrings: readonly string[] = ['DM7C']
	public getModelName(): string {
		return 'DM7C'
	}
}

export class DM7CEditor<TConfig extends DmInstanceTypes> extends DM7Editor<TConfig> {
	public getModelName(): string {
		return 'DM7C'
	}
}
