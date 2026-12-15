import { createModuleLogger } from '@companion-module/base'
import { readFileSync, readdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
	ALL_FUNCTION_TAGS,
	RR_INITIATOR,
	WIRE_UINT32,
	YMDP_DM3_MULTICAST_GROUP,
	type ChinfoChannelType,
	type ModelConfig,
} from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { EditorServer } from './editor.js'
import { Meter } from './meters.js'
import { DEFAULT_STRIP_CONFIGS, type PresetModelConfig } from './presets.js'
import { getCacheDir } from './schemaLoader.js'
import { parseMmsxlit } from './parsing.js'
import {
	buildMmsxlitDumpPacket,
	buildPacket,
	buildRootList,
	encodeByteArray,
	encodeString,
	encodeUint16,
	encodeUint32,
} from './packet.js'

const logger = createModuleLogger('DM3')

function extractDm3pSection(file: Buffer, mmsName: string): Buffer | null {
	let searchOffset = 0
	while ((searchOffset = file.indexOf(Buffer.from('MMSXLIT'), searchOffset, 'ascii')) >= 0) {
		const name = file
			.subarray(searchOffset + 8, searchOffset + 44)
			.toString('ascii')
			.replace(/\0.*$/, '')
		if (name === mmsName && searchOffset + 88 <= file.length) {
			const schemaSize = file.readUInt32LE(searchOffset + 80)
			const payloadSize = file.readUInt32LE(searchOffset + 84)
			const end = searchOffset + 88 + schemaSize + payloadSize
			if (end <= file.length) return Buffer.from(file.subarray(searchOffset, end))
		}
		searchOffset += 7
	}
	return null
}

function buildDm3ProcessingDump(blob: Buffer, inputPortIndex: number, dante: boolean): Buffer {
	const depth = 2
	const collectionIndices = [0, dante ? 3 : 0]
	const arrayIndices = [0, inputPortIndex]
	const indices = Buffer.allocUnsafe(5 + depth * 4)
	indices[0] = WIRE_UINT32
	indices.writeUInt32BE(depth, 1)
	for (let i = 0; i < depth; i++) indices.writeUInt32BE(collectionIndices[i], 5 + i * 4)
	const arrayIndexBuffer = Buffer.allocUnsafe(5 + depth * 4)
	arrayIndexBuffer[0] = WIRE_UINT32
	arrayIndexBuffer.writeUInt32BE(depth, 1)
	for (let i = 0; i < depth; i++) arrayIndexBuffer.writeUInt32BE(arrayIndices[i], 5 + i * 4)
	return buildPacket(
		'MPRC',
		buildRootList(0x0114, RR_INITIATOR, [
			encodeUint16(0),
			encodeString('Processing'),
			encodeString('Processing'),
			encodeUint16(depth),
			indices,
			arrayIndexBuffer,
			encodeUint32(0xa0),
			encodeByteArray(blob),
			encodeByteArray(Buffer.alloc(0)),
		]),
	)
}

function extractDm3pPresetInfo(file: Buffer): Buffer | null {
	let searchOffset = 0
	while ((searchOffset = file.indexOf(Buffer.from('MMSXLIT'), searchOffset, 'ascii')) >= 0) {
		const name = file
			.subarray(searchOffset + 8, searchOffset + 44)
			.toString('ascii')
			.replace(/\0.*$/, '')
		if (name === 'PresetInfo' && searchOffset + 88 <= file.length) {
			const schemaSize = file.readUInt32LE(searchOffset + 80)
			const payloadSize = file.readUInt32LE(searchOffset + 84)
			const end = searchOffset + 88 + schemaSize + payloadSize
			if (end <= file.length) return Buffer.from(file.subarray(searchOffset, end))
		}
		searchOffset += 7
	}
	return null
}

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
	public override getInputPatchSourceChoices(): readonly { id: string; label: string }[] {
		const choices: Array<{ id: string; label: string }> = [{ id: 'source:0', label: 'None' }]
		const add = (value: number, label: string): void => {
			choices.push({ id: `source:${value >>> 0}`, label })
		}
		// DM3 patch IDs differ from DM7. These bases match the values in the supplied log.
		for (let n = 1; n <= 16; n++) add(0x01400000 + n - 1, `In: ${n}`)
		for (let n = 1; n <= 16; n++) add(0x01800000 + n - 1, `Dante: ${n}`)
		for (let n = 1; n <= 18; n++) add(0x01600000 + n - 1, `USB: ${n}`)
		add(0x07800000, 'PB: L')
		add(0x07800001, 'PB: R')
		for (let n = 1; n <= 16; n++) {
			add(0x06400000 + ((n - 1) << 4), `FX${n}: L`)
			add(0x06400001 + ((n - 1) << 4), `FX${n}: R`)
		}
		return choices
	}

	private readonly librarySlotByPath = new Map<string, number>()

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

	protected override getLibrarySyncAnnouncements(): readonly { tag: string; name: string }[] {
		return [
			{ tag: 'DS_A', name: 'SceneA' },
			{ tag: 'DS_B', name: 'SceneB' },
			{ tag: 'DL_A', name: 'LibraryA' },
			{ tag: 'DL_B', name: 'LibraryB' },
			{ tag: 'DL_D', name: 'LibraryDante' },
		]
	}

	protected override getLibraryNamespace(path: string): string {
		const namespace = path.split('/')[0]
		return namespace === 'LibraryA' || namespace === 'LibraryB' || namespace === 'LibraryDante' ? namespace : 'LibraryA'
	}

	protected override getLibraryTransportTags(): readonly string[] {
		return ['d020', 'd030', 'd040']
	}

	protected override getLibraryTransportTag(path: string): string {
		const namespace = this.getLibraryNamespace(path)
		return namespace === 'LibraryB' ? 'd030' : namespace === 'LibraryDante' ? 'd040' : 'd020'
	}

	protected override getLibraryFileExtension(): string {
		return '.dm3p'
	}

	protected override requiresLibraryMetadataRequest(): boolean {
		return true
	}

	protected override getLibraryContentRequestOffsets(_path: string, size: number): readonly number[] {
		const offsets: number[] = []
		for (let offset = 0; offset < size; offset += 0x800) offsets.push(offset)
		return offsets
	}

	protected override onLibraryMetadataAnnounced(path: string): void {
		if (!this.librarySlotByPath.has(path)) this.librarySlotByPath.set(path, this.librarySlotByPath.size + 1)
	}

	public override enableLibraryUSyncAll(): void {
		this.librarySlotByPath.clear()
		super.enableLibraryUSyncAll()
	}

	protected override onLibraryFileCached(path: string, file: Buffer): void {
		const filename = path.split('/').pop() ?? ''
		const destination = join(getCacheDir(), 'library', `${filename}.json`)
		const libraryIndex = this.librarySlotByPath.get(path)
		const presetInfo = extractDm3pPresetInfo(file)
		if (presetInfo === null) return
		void parseMmsxlit(buildMmsxlitDumpPacket('MPST', 'PresetInfo', presetInfo), 'MPST', {
			getRootTree: (tag: string) => this.schemaIndex.getRootTreeAsXml(tag),
		}).then((values) => {
			const title = values.find((value) => value.path.endsWith('.Title'))?.value
			const name = values.find((value) => value.path.endsWith('.Name'))?.value
			const displayName =
				typeof title === 'string' && title.trim() ? title.trim() : typeof name === 'string' ? name.trim() : ''
			try {
				writeFileSync(
					destination,
					JSON.stringify(
						{
							bank: this.getLibraryNamespace(path),
							...(libraryIndex !== undefined ? { libraryIndex } : {}),
							...(displayName ? { name: displayName } : {}),
						},
						null,
						2,
					) + '\n',
					'utf8',
				)
				this.scheduleRebuild()
			} catch {
				// The preset file is already cached. Its display metadata is optional.
			}
		})
	}

	public override getChannelLibraryChoices(bank = 'LibraryA'): Array<{ id: string; label: string }> {
		try {
			return readdirSync(join(getCacheDir(), 'library'))
				.filter((filename) => /^[0-9a-f]{32}\.dm3p$/i.test(filename))
				.map((filename) => {
					let libraryIndex: number | undefined
					let name: string | undefined
					try {
						const metadata = JSON.parse(readFileSync(join(getCacheDir(), 'library', `${filename}.json`), 'utf8')) as {
							bank?: unknown
							libraryIndex?: unknown
							name?: unknown
						}
						if (metadata.bank !== bank) return null
						if (typeof metadata.libraryIndex === 'number') libraryIndex = metadata.libraryIndex
						if (typeof metadata.name === 'string' && metadata.name.trim()) name = metadata.name.trim()
					} catch {
						// Fall back to the filename if the metadata is missing or unreadable.
					}
					return { filename, libraryIndex, name }
				})
				.filter(
					(entry): entry is { filename: string; libraryIndex: number | undefined; name: string | undefined } =>
						entry !== null,
				)
				.sort((a, b) =>
					(a.name ?? a.filename).localeCompare(b.name ?? b.filename, undefined, { numeric: true, sensitivity: 'base' }),
				)
				.map(({ filename, name }) => ({
					id: filename,
					label: name ?? filename,
				}))
		} catch {
			return []
		}
	}

	public override getCachedLibraryFilePath(library: string | number): string | null {
		if (typeof library !== 'string' || !/^[0-9a-f]{32}\.dm3p$/i.test(library)) return null
		return join(getCacheDir(), 'library', library)
	}

	public override async sendChannelLibraryToChannels(
		filePath: string,
		destinationChannelIndices: number[],
		includeMixing: boolean,
		includeProcessing: boolean,
		preservePatch = false,
		preserveNameColor = false,
	): Promise<boolean> {
		let file: Buffer
		try {
			file = readFileSync(filePath)
		} catch (err) {
			logger.warn(`DM3 sendChannelLibrary: cannot read ${filePath}: ${String(err)}`)
			return false
		}
		const mixing = includeMixing ? extractDm3pSection(file, 'Mixing') : null
		const processing = includeProcessing ? extractDm3pSection(file, 'Processing') : null
		if (
			(!includeMixing && !includeProcessing) ||
			(includeMixing && mixing === null) ||
			(includeProcessing && processing === null)
		) {
			logger.warn(`DM3 sendChannelLibrary: requested sections unavailable in ${filePath}`)
			return false
		}

		const writes: Buffer[] = []
		for (const destinationIndex of destinationChannelIndices) {
			if (destinationIndex < 0 || destinationIndex >= 16) return false
			if (mixing !== null) {
				let channelBlob = mixing
				if (preservePatch || preserveNameColor) {
					const parsed = await parseMmsxlit(buildMmsxlitDumpPacket('MMIX', 'Mixing', mixing), 'MMIX', {
						getRootTree: (tag: string) => this.schemaIndex.getRootTreeAsXml(tag),
					})
					channelBlob = Buffer.from(mixing)
					let candidates = 0
					let copied = 0
					for (const value of parsed) {
						if (value.payloadOffset === undefined) continue
						const isPatch = value.path.endsWith('.Patch.Source')
						const isNameColor = /\.Label\.(Name|Color|Icon)$/.test(value.path)
						if (!(preservePatch && isPatch) && !(preserveNameColor && isNameColor)) continue
						candidates++
						const destinationPath = value.path.replace(/InputChannel\[\d+\]/, `InputChannel[${destinationIndex + 1}]`)
						const stored = this.dataStore.get('MMIX', destinationPath)?.value
						if (typeof stored !== 'number' && typeof stored !== 'string') continue
						const bytes = value.payloadBytes ?? 0
						if (typeof stored === 'string' && isNameColor && bytes > 0) {
							channelBlob.fill(0, value.payloadOffset, value.payloadOffset + bytes)
							Buffer.from(stored, 'ascii').copy(channelBlob, value.payloadOffset, 0, bytes)
							copied++
						} else if (typeof stored === 'number' && isPatch) {
							if (bytes === 4) channelBlob.writeUInt32LE(stored >>> 0, value.payloadOffset)
							else continue
							copied++
						}
					}
					if (candidates === 0 || copied !== candidates) {
						logger.warn(
							`DM3 sendChannelLibrary: could not preserve all destination fields on channel ${destinationIndex + 1}`,
						)
						return false
					}
				}
				writes.push(buildMmsxlitDumpPacket('MMIX', 'Mixing', channelBlob, destinationIndex))
			}
			if (processing !== null) {
				const source = this.dataStore.get('MMIX', `Mixing.InputChannel[${destinationIndex + 1}].Patch.Source`)?.value
				if (typeof source !== 'number') {
					logger.warn(`DM3 sendChannelLibrary: no active input patch found for channel ${destinationIndex + 1}`)
					return false
				}
				const unsignedSource = source >>> 0
				const builtInBase = 0x01400000
				const danteBase = 0x01401000
				const isBuiltIn = (unsignedSource & 0xfffff000) === builtInBase
				const isDante = (unsignedSource & 0xfffff000) === danteBase
				const inputPortIndex = unsignedSource & 0x0fff
				if ((!isBuiltIn && !isDante) || inputPortIndex >= 16) {
					logger.warn(`DM3 sendChannelLibrary: cannot map patch 0x${unsignedSource.toString(16)} to a DM3 HA port`)
					return false
				}
				writes.push(buildDm3ProcessingDump(processing, inputPortIndex, isDante))
			}
		}
		for (const packet of writes) void this.sendRaw(packet)
		return writes.length > 0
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
