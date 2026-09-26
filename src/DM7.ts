import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import {
	ALL_FUNCTION_TAGS,
	RR_ACKNOWLEDGER,
	YMDP_DM7_MULTICAST_GROUP,
	type ChinfoChannelType,
	type ModelConfig,
} from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { EditorServer } from './editor.js'
import { Meter, type MeterEntry } from './meters.js'
import { DEFAULT_STRIP_CONFIGS, type PresetModelConfig } from './presets.js'
import { getCacheDir } from './schemaLoader.js'
import { parseMmsxlit } from './parsing.js'
import {
	buildEevtRequestWithRr,
	buildLibraryUContentRequest,
	buildLibraryURequest,
	buildMmsxlitDumpPacket,
} from './packet.js'

const logger = createModuleLogger('DM7')

function extractChannelLibraryMmsxlit(file: Buffer, mmsName: string): Buffer | null {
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

	protected override getLibrarySyncAnnouncements(): readonly { tag: string; name: string }[] {
		return [
			{ tag: 'DS_A', name: 'SceneUA' },
			{ tag: 'DS_B', name: 'SceneUB' },
			{ tag: 'DL_U', name: 'LibraryU' },
		]
	}

	protected override getLibraryNamespace(_path: string): string {
		return 'LibraryU'
	}

	protected override getLibraryFileExtension(): string {
		return '.dm7p'
	}

	protected override onIncomingParameterChanged(
		tag: string,
		path: string,
		_previous: unknown,
		_current: unknown,
	): void {
		const isLibraryFilename = tag === 'MPSL' && /^PresetList\.User\.CHInput\.Info\[\d+\]\.FileName$/.test(path)
		const isLibraryTitle = tag === 'MPSS' && /^PresetStatus\.User\.CHInput\.Info\[\d+\]\.Title$/.test(path)
		if (!isLibraryFilename && !isLibraryTitle) return

		this.scheduleRebuild()
	}

	protected override sendLiveLibraryMetadataResponse(path: string, requestContents: boolean): boolean {
		void this.sendRaw(buildLibraryURequest(path, this.getLibraryNamespace(path)))
		if (requestContents) {
			void this.sendRaw(buildLibraryUContentRequest(path, this.getLibraryNamespace(path), 0, 0x800))
		}
		return true
	}

	protected override sendLibraryMetadataResponse(path: string, statusArgs: string, requestContents = true): void {
		// Match the Editor trace: metadata reply + sync status, followed by an
		// explicit first content-range request at offset zero. The initial range
		// request is essential; waiting for an unsolicited first chunk shifts the
		// mixer's range sequence and can leave a hole in the cached file.
		const metadataAndStatus = Buffer.concat([
			buildLibraryURequest(path, this.getLibraryNamespace(path)),
			buildEevtRequestWithRr('NotifySyncStatus', statusArgs, RR_ACKNOWLEDGER),
		])
		void this.sendRaw(metadataAndStatus)
		if (requestContents) {
			void this.sendRaw(buildLibraryUContentRequest(path, this.getLibraryNamespace(path), 0, 0x800))
		}
	}

	protected override requiresLibraryMetadataRequest(): boolean {
		return false
	}

	protected override getLibraryContentRequestOffsets(_path: string, _size: number): readonly number[] | null {
		return null
	}

	public override getCachedLibraryFilePath(library: string | number): string | null {
		const libraryNumber = Number(library)
		if (!Number.isInteger(libraryNumber) || libraryNumber < 1 || libraryNumber > 100) return null
		const filename = this.dataStore.get('MPSL', `PresetList.User.CHInput.Info[${libraryNumber}].FileName`)?.value
		if (typeof filename !== 'string' || !/^[0-9a-f]{32}\.dm7p$/i.test(filename)) return null
		return join(getCacheDir(), 'library', filename)
	}

	public override getChannelLibraryChoices(): Array<{ id: string; label: string }> {
		return Array.from({ length: 100 }, (_, index) => index + 1)
			.map((library) => {
				const filename = this.dataStore.get('MPSL', `PresetList.User.CHInput.Info[${library}].FileName`)?.value
				if (typeof filename !== 'string' || !/^[0-9a-f]{32}\.dm7p$/i.test(filename)) return null
				if (!existsSync(join(getCacheDir(), 'library', filename))) return null
				const title = this.dataStore.get('MPSS', `PresetStatus.User.CHInput.Info[${library}].Title`)?.value
				const name = typeof title === 'string' && title.trim().length > 0 ? title.trim() : filename
				return { id: String(library), label: `${library}: ${name}` }
			})
			.filter((choice): choice is { id: string; label: string } => choice !== null)
	}

	private async editDestinationMixing(
		mixing: Buffer,
		destinationChannelIndex: number,
		preservePatch: boolean,
		preserveNameColor: boolean,
	): Promise<Buffer | null> {
		const sourcePacket = buildMmsxlitDumpPacket('MMIX', 'Mixing', mixing, 0)
		const values = await parseMmsxlit(sourcePacket, 'MMIX', {
			getRootTree: (tag: string) => this.schemaIndex.getRootTreeAsXml(tag),
			resolvePartialPath: (tag, partialPath, partialValues) => this.resolvePartialPath(tag, partialPath, partialValues),
		})
		const edited = Buffer.from(mixing)
		const destinationChannel = destinationChannelIndex + 1
		let candidates = 0
		let copied = 0

		for (const value of values) {
			if (value.payloadOffset === undefined) continue
			const isPatchValue =
				value.path.endsWith('.InPatch.Select') ||
				(value.path.includes('.InPatch.Bank[') && value.path.endsWith('.Source')) ||
				value.path.endsWith('.VirtualSC.Source') ||
				(value.path.includes('.Insert.Module[') && value.path.endsWith('.Patch.Source'))
			const isNameColorValue =
				value.path.endsWith('.Label.Name') || value.path.endsWith('.Label.Color') || value.path.endsWith('.Label.Icon')
			if (!(preservePatch && isPatchValue) && !(preserveNameColor && isNameColorValue)) continue
			candidates++

			const destinationPath = value.path.replace(/InputChannel\[\d+\]/, `InputChannel[${destinationChannel}]`)
			const stored = this.dataStore.get('MMIX', destinationPath)?.value
			if (typeof stored !== 'number' && typeof stored !== 'string') continue
			if (isNameColorValue) {
				if (typeof stored !== 'string') continue
				const bytes = value.payloadBytes ?? 0
				if (!bytes) continue
				edited.fill(0, value.payloadOffset, value.payloadOffset + bytes)
				Buffer.from(stored, 'ascii').copy(edited, value.payloadOffset, 0, bytes)
				copied++
				continue
			}
			if (typeof stored !== 'number') continue
			if (value.bitIndex !== undefined) {
				const mask = 1 << value.bitIndex
				if (stored !== 0) edited[value.payloadOffset] |= mask
				else edited[value.payloadOffset] &= ~mask
				copied++
				continue
			}
			const bytes = value.payloadBytes ?? 0
			if (bytes === 1) edited.writeUInt8(stored & 0xff, value.payloadOffset)
			else if (bytes === 2) edited.writeUInt16LE(stored & 0xffff, value.payloadOffset)
			else if (bytes === 4) edited.writeUInt32LE(stored >>> 0, value.payloadOffset)
			else continue
			copied++
		}

		logger.debug(
			`editDestinationMixing: copied ${copied}/${candidates} destination values for InputChannel[${destinationChannel}]`,
		)
		if ((preservePatch || preserveNameColor) && (candidates === 0 || copied !== candidates)) {
			logger.warn(
				`editDestinationMixing: preservation incomplete for InputChannel[${destinationChannel}]; refusing to send library blob`,
			)
			return null
		}
		return edited
	}

	private getProcessingPortIndex(destinationChannelIndex: number): number | null {
		const channel = destinationChannelIndex + 1
		const selectPath = `Mixing.InputChannel[${channel}].InPatch.Select`
		const selectedBank = Number(this.dataStore.get('MMIX', selectPath)?.value ?? 0) + 1
		const sourcePath = `Mixing.InputChannel[${channel}].InPatch.Bank[${selectedBank}].Source`
		const source = this.dataStore.get('MMIX', sourcePath)?.value
		if (typeof source === 'number') {
			const unsignedSource = source >>> 0
			if ((unsignedSource & 0xffffff00) === 0x01401000) {
				const portIndex = unsignedSource & 0xff
				if (portIndex < 32) return portIndex
			}
			const decoded = this.decodeChinfo(source)
			if (decoded.type === 'input' && decoded.number > 0) return decoded.number - 1
			logger.warn(
				`getProcessingPortIndex: cannot map ${sourcePath} ChId=0x${unsignedSource.toString(16)} to an HA input port`,
			)
		} else {
			logger.warn(`getProcessingPortIndex: no numeric active patch source at ${sourcePath}`)
		}
		return null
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
			logger.warn(`sendChannelLibrary: cannot read ${filePath}: ${String(err)}`)
			return false
		}
		const mixing = includeMixing ? extractChannelLibraryMmsxlit(file, 'Mixing') : null
		const processing = includeProcessing ? extractChannelLibraryMmsxlit(file, 'Processing') : null
		if (
			(includeMixing && mixing === null) ||
			(includeProcessing && processing === null) ||
			(!includeMixing && !includeProcessing)
		) {
			logger.warn(`sendChannelLibrary: requested sections unavailable in ${filePath}`)
			return false
		}

		const writes: Array<{ tag: string; name: string; blob: Buffer; index: number }> = []
		for (const destinationChannelIndex of destinationChannelIndices) {
			const processingPortIndex = processing !== null ? this.getProcessingPortIndex(destinationChannelIndex) : null
			if (processing !== null && processingPortIndex === null) return false
			let destinationMixing = mixing
			if (mixing !== null && (preservePatch || preserveNameColor)) {
				destinationMixing = await this.editDestinationMixing(
					mixing,
					destinationChannelIndex,
					preservePatch,
					preserveNameColor,
				)
				if (destinationMixing === null) return false
			}
			if (destinationMixing !== null)
				writes.push({ tag: 'MMIX', name: 'Mixing', blob: destinationMixing, index: destinationChannelIndex })
			if (processing !== null && processingPortIndex !== null)
				writes.push({ tag: 'MPRC', name: 'Processing', blob: processing, index: processingPortIndex })
		}

		for (const write of writes) {
			void this.sendRaw(buildMmsxlitDumpPacket(write.tag, write.name, write.blob, write.index))
			logger.debug(
				`sendChannelLibrary: sent ${write.tag} ${write.name} to index ${write.index} (${write.blob.byteLength} bytes)`,
			)
		}
		return true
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
import { createModuleLogger } from '@companion-module/base'
