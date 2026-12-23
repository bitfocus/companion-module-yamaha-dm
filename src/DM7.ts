import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import {
	ALL_FUNCTION_TAGS,
	RR_ACKNOWLEDGER,
	WIRE_INT32,
	WIRE_UINT32,
	YMDP_DM7_MULTICAST_GROUP,
	type ChinfoChannelType,
	type ModelConfig,
} from './protocol.js'
import { DM, type DmInstanceTypes, type DecodedChannel } from './DM.js'
import { prepareRioStatus } from './rioEditorStatus.js'
import { EditorServer } from './editor.js'
import { Meter, weightedMeterDb, type MeterEntry, type MeterValue } from './meters.js'
import { DEFAULT_STRIP_CONFIGS, type PresetModelConfig } from './presets.js'
import { getCacheDir } from './schemaLoader.js'
import { parseMmsxlit, type ParameterDef } from './parsing.js'
import { DM7_MATRIX_SOURCE_BASE, DM7_MIX_SOURCE_BASE, DM7_STEREO_SOURCE_BASE } from './sourceInfo.js'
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

function extractChannelLibraryHeadAmp(file: Buffer): Buffer | null {
	let searchOffset = 0
	while ((searchOffset = file.indexOf(Buffer.from('MMSXLIT'), searchOffset, 'ascii')) >= 0) {
		if (searchOffset + 88 <= file.length) {
			const schemaSize = file.readUInt32LE(searchOffset + 80)
			const payloadSize = file.readUInt32LE(searchOffset + 84)
			const schemaStart = searchOffset + 88
			const end = schemaStart + schemaSize + payloadSize
			if (
				end <= file.length &&
				schemaSize >= 48 &&
				file.subarray(schemaStart, schemaStart + 4).toString('ascii') === 'COL0' &&
				file
					.subarray(schemaStart + 4, schemaStart + 32)
					.toString('ascii')
					.replace(/\0.*$/, '') === 'HeadAmp'
			) {
				return Buffer.from(file.subarray(searchOffset, end))
			}
		}
		searchOffset += 7
	}
	return null
}

function renameChannelLibraryMmsxlit(blob: Buffer, mmsName: string): Buffer {
	const renamed = Buffer.from(blob)
	if (renamed.length >= 44 && renamed.subarray(0, 7).toString('ascii') === 'MMSXLIT') {
		renamed.fill(0, 8, 44)
		Buffer.from(mmsName, 'ascii').copy(renamed, 8, 0, 36)
	}
	return renamed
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

	protected override convertReading(raw: number, entry: MeterEntry): MeterValue {
		return entry.isGR ? super.convertReading(raw, entry) : weightedMeterDb(raw)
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

function buildDm7InputPatchSourceChoices(params: ParameterDef[], model: string): Array<{ id: string; label: string }> {
	const getSchemaCount = (tag: string, path: string, axis: string, fallback: number): number => {
		let count = 0
		for (const param of params) {
			if (param.tag !== tag || !param.id.startsWith(path)) continue
			for (const option of param.options) {
				if (option.name === axis) count = Math.max(count, option.count)
			}
		}
		return count || fallback
	}
	const choices: Array<{ id: string; label: string }> = [{ id: 'source:0', label: 'None' }]
	const add = (value: number, label: string): void => {
		choices.push({ id: `source:${value >>> 0}`, label })
	}
	const omniCount =
		model === 'DM7C' || model === 'DM5' || model === 'DM5C'
			? 16
			: getSchemaCount('MPRC', 'Processing.Omni.InputPort.', 'InputPort', 32)
	for (let n = 1; n <= omniCount; n++) add(0x01401000 + n - 1, `OMNI ${n}`)
	const danteCount = getSchemaCount('MPRC', 'Processing.Dante.OutputPort.', 'OutputPort', 144)
	for (let n = 1; n <= danteCount; n++) add(0x01a00000 + n - 1, `DANTE ${n}`)
	for (let n = 1; n <= 18; n++) add(0x01c00000 + n - 1, `USB ${n}`)
	const pyCount = getSchemaCount('MPRC', 'Processing.PY.OutputPort.', 'OutputPort', 64)
	for (let n = 1; n <= pyCount; n++) add(0x02c00000 + n - 1, `PY ${n}`)
	for (let group = 0; group < 4; group++) {
		for (let n = 1; n <= 16; n++) {
			const letter = String.fromCharCode(65 + group)
			for (let side = 0; side < 2; side++) {
				add(0x06600000 + (group << 15) + ((n - 1) << 4) + side, `Premium ${letter}${n} ${side === 0 ? 'L' : 'R'}`)
			}
		}
	}
	for (let n = 1; n <= 16; n++) {
		add(0x06c00000 + ((n - 1) << 4), `FX ${n}L(A)`)
		add(0x06c00000 + ((n - 1) << 4) + 1, `FX ${n}R(B)`)
	}
	const mixCount = getSchemaCount('MMIX', 'Mixing.Mix.', 'Mix', 48)
	for (let n = 1; n <= mixCount; n++) add(DM7_MIX_SOURCE_BASE + n - 1, `MX ${n}`)
	const matrixCount = getSchemaCount('MMIX', 'Mixing.Matrix.', 'Matrix', 12)
	for (let n = 1; n <= matrixCount; n++) add(DM7_MATRIX_SOURCE_BASE + n - 1, `MT ${n}`)
	const stereoCount = Math.min(4, getSchemaCount('MMIX', 'Mixing.Stereo.', 'Stereo', 4))
	const stereoLabels = ['ST A L', 'ST A R', 'ST B L', 'ST B R']
	for (let n = 0; n < stereoCount; n++) add(DM7_STEREO_SOURCE_BASE + ((n >> 1) << 4) + (n & 1), stereoLabels[n])
	for (let bus = 0; bus < 2; bus++) {
		for (let side = 0; side < 2; side++)
			add(0x05000000 + (bus << 4) + side, `CUE${bus === 0 ? 'A' : 'B'} ${side === 0 ? 'L' : 'R'}`)
	}
	add(0x07801000, 'PB L')
	add(0x07801001, 'PB R')
	return choices
}

export class DM7<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	public override getInputPatchSourceChoices(): readonly { id: string; label: string }[] {
		const configuredModel = String((this.getConfig() as unknown as { model?: string }).model ?? '')
		const model = configuredModel.startsWith('DM') ? configuredModel : this.getModelName()
		return buildDm7InputPatchSourceChoices(this.schema.getAllParameters(), model)
	}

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

	private getHaDestination(
		destinationChannelIndex: number,
	):
		| { type: 'omni'; portIndex: number }
		| { type: 'dante'; ioUnitIndex: number; inputPortIndex: number }
		| { type: 'none' }
		| null {
		const channel = destinationChannelIndex + 1
		const selectPath = `Mixing.InputChannel[${channel}].InPatch.Select`
		const selectedBank = Number(this.dataStore.get('MMIX', selectPath)?.value ?? 0) + 1
		const sourcePath = `Mixing.InputChannel[${channel}].InPatch.Bank[${selectedBank}].Source`
		const source = this.dataStore.get('MMIX', sourcePath)?.value
		if (typeof source === 'number') {
			const unsignedSource = source >>> 0
			if ((unsignedSource & 0xffffff00) === 0x01401000) {
				const portIndex = unsignedSource & 0xff
				if (portIndex < 32) return { type: 'omni', portIndex }
			}
			const decoded = this.decodeChinfo(source)
			if (decoded.type === 'input' && decoded.number > 0) return { type: 'omni', portIndex: decoded.number - 1 }

			if ((unsignedSource & 0x0ff00000) === 0x01a00000) {
				const dantePoolInput = (unsignedSource & 0xff) + 1
				const networkMatches = new Map<string, { ioUnitIndex: number; inputPortIndex: number }>()
				for (let networkIndex = 1; networkIndex <= 2; networkIndex++) {
					const networkPatchPath = `Setup.DanteNetwork[${networkIndex}].InputPort[${dantePoolInput}].Patch.Source`
					const configuredSource = this.dataStore.get('MSUP', networkPatchPath)?.value
					const statusSource = this.dataStore.get(
						'MSTS',
						`Status.DanteNetwork[${networkIndex}].InputPort[${dantePoolInput}].Patch.Source`,
					)?.value
					const networkSource = typeof configuredSource === 'number' ? configuredSource : statusSource
					if (typeof networkSource !== 'number') continue
					const unsignedNetworkSource = networkSource >>> 0
					if ((unsignedNetworkSource & 0xffff0000) !== 0x44000000) continue

					const ioUnitIndex = (unsignedNetworkSource >>> 12) & 0xff
					const inputPortIndex = (unsignedNetworkSource & 0xff) + 1
					if (ioUnitIndex < 1 || ioUnitIndex > 24 || inputPortIndex > 128) continue
					networkMatches.set(`${ioUnitIndex}:${inputPortIndex}`, { ioUnitIndex, inputPortIndex })
				}
				const networkDestinations = [...networkMatches.values()]
				if (networkDestinations.length === 1) {
					const destination = networkDestinations[0]
					let hasWirelessMicAssignment = false
					for (let micIndex = 1; micIndex <= 8; micIndex++) {
						const micAssignPath = `Setup.DanteRemoteControl.IOUnit[${destination.ioUnitIndex}].WirelessMic.Mic[${micIndex}].PortAssign`
						const micAssignment = this.dataStore.get('MSUP', micAssignPath)?.value
						if (typeof micAssignment === 'number' && micAssignment > 0) {
							hasWirelessMicAssignment = true
							break
						}
					}
					if (hasWirelessMicAssignment) {
						logger.debug(
							`getHaDestination: Dante IOUnit ${destination.ioUnitIndex} is assigned to wireless mic control; skipping HA recall`,
						)
						return { type: 'none' }
					}
					return { type: 'dante', ...destination }
				}
				if (networkDestinations.length > 1) {
					logger.warn(
						`getHaDestination: Dante pool input ${dantePoolInput} maps to multiple remote HA ports: ${networkDestinations.map((match) => `IOUnit ${match.ioUnitIndex} port ${match.inputPortIndex}`).join(', ')}`,
					)
					return null
				}
				const matches: Array<{ ioUnitIndex: number; inputPortIndex: number }> = []
				for (let ioUnitIndex = 1; ioUnitIndex <= 24; ioUnitIndex++) {
					const mounted = this.dataStore.get(
						'MSUP',
						`Setup.DanteRemoteControl.IOUnit[${ioUnitIndex}].DeviceMount`,
					)?.value
					if (typeof mounted === 'number' && mounted === 0) continue

					for (let inputPortIndex = 1; inputPortIndex <= 256; inputPortIndex++) {
						const assignPath = `Setup.DantePool.IOUnit[${ioUnitIndex}].Port[${inputPortIndex}].Assign`
						const assignedInput = this.dataStore.get('MSUP', assignPath)?.value
						if (typeof assignedInput !== 'number' || assignedInput !== dantePoolInput) continue

						if (inputPortIndex > 128) continue
						let hasWirelessMicAssignment = false
						for (let micIndex = 1; micIndex <= 8; micIndex++) {
							const micAssignPath = `Setup.DanteRemoteControl.IOUnit[${ioUnitIndex}].WirelessMic.Mic[${micIndex}].PortAssign`
							const micAssignment = this.dataStore.get('MSUP', micAssignPath)?.value
							if (typeof micAssignment === 'number' && micAssignment > 0) {
								hasWirelessMicAssignment = true
								break
							}
						}
						if (hasWirelessMicAssignment) {
							logger.warn(
								`getHaDestination: Dante IOUnit ${ioUnitIndex} has wireless mic assignments; wireless recall is not supported`,
							)
							continue
						}
						matches.push({ ioUnitIndex, inputPortIndex })
					}
				}
				if (matches.length === 1) return { type: 'dante', ...matches[0] }
				logger.warn(
					`getHaDestination: ${matches.length === 0 ? 'no' : 'multiple'} DantePool.IOUnit.Port.Assign entries map to input ${dantePoolInput}${matches.length > 1 ? `: ${matches.map((match) => `IOUnit ${match.ioUnitIndex} port ${match.inputPortIndex}`).join(', ')}` : ''} for ${sourcePath}`,
				)
				return null
			}
			logger.debug(
				`getHaDestination: ${sourcePath} ChId=0x${unsignedSource.toString(16)} has no HA endpoint; skipping HA recall`,
			)
			return { type: 'none' }
		} else {
			logger.debug(`getHaDestination: no numeric active patch source at ${sourcePath}; skipping HA recall`)
			return { type: 'none' }
		}
	}

	private getChannelLibraryHaValues(haBlob: Buffer): Map<string, number> | null {
		if (haBlob.length < 88 || haBlob.subarray(0, 7).toString('ascii') !== 'MMSXLIT') return null
		const schemaSize = haBlob.readUInt32LE(80)
		const payloadSize = haBlob.readUInt32LE(84)
		const schemaStart = 88
		const payloadStart = schemaStart + schemaSize
		if (
			payloadStart + payloadSize > haBlob.length ||
			schemaSize < 48 ||
			haBlob.subarray(schemaStart, schemaStart + 4).toString('ascii') !== 'COL0' ||
			haBlob
				.subarray(schemaStart + 4, schemaStart + 32)
				.toString('ascii')
				.replace(/\0.*$/, '') !== 'HeadAmp' ||
			haBlob.readUInt32LE(schemaStart + 40) !== payloadSize
		) {
			return null
		}

		const haValues = new Map<string, number>()
		const expectedTypes = new Map([
			['48V', { type: 2, itemSize: 0 }],
			['Gain', { type: 1, itemSize: 2 }],
			['CompensationOn', { type: 2, itemSize: 0 }],
			['CompensationGain', { type: 1, itemSize: 2 }],
		])
		let schemaOffset = schemaStart + 48
		let valueOffset = payloadStart
		while (schemaOffset < payloadStart) {
			if (
				schemaOffset + 32 > payloadStart ||
				haBlob.subarray(schemaOffset, schemaOffset + 3).toString('ascii') !== 'PR '
			) {
				return null
			}
			const name = haBlob
				.subarray(schemaOffset + 8, schemaOffset + 32)
				.toString('ascii')
				.replace(/\0.*$/, '')
			const type = haBlob[schemaOffset + 3]
			const itemSize = haBlob.readUInt16LE(schemaOffset + 4)
			const arraySize = haBlob.readUInt16LE(schemaOffset + 6)
			const expected = expectedTypes.get(name)
			const storedSize = (itemSize || 1) * arraySize
			if (
				!expected ||
				type !== expected.type ||
				itemSize !== expected.itemSize ||
				arraySize !== 1 ||
				valueOffset + storedSize > payloadStart + payloadSize
			) {
				return null
			}
			const value = itemSize === 2 ? haBlob.readInt16LE(valueOffset) : haBlob.readUInt8(valueOffset)
			haValues.set(name, value)
			schemaOffset += 32
			valueOffset += storedSize
		}
		if (schemaOffset !== payloadStart || valueOffset !== payloadStart + payloadSize || haValues.size !== 4) {
			logger.warn(`getChannelLibraryHaValues: expected four HeadAmp fields, parsed ${haValues.size}`)
			return null
		}
		return haValues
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
		const processing = includeProcessing ? extractChannelLibraryHeadAmp(file) : null
		if ((includeMixing && mixing === null) || (!includeMixing && (!includeProcessing || processing === null))) {
			logger.warn(`sendChannelLibrary: requested sections unavailable in ${filePath}`)
			return false
		}
		if (includeProcessing && processing === null) {
			logger.debug(`sendChannelLibrary: no HA section in ${filePath}; recalling Mixing only`)
		}

		const haValues = processing !== null ? this.getChannelLibraryHaValues(processing) : null
		if (processing !== null && haValues === null) return false

		const writes: Array<{ tag: string; name: string; blob: Buffer; index: number }> = []
		const danteWrites: Array<{ ioUnitIndex: number; inputPortIndex: number }> = []
		for (const destinationChannelIndex of destinationChannelIndices) {
			const haDestination = processing !== null ? this.getHaDestination(destinationChannelIndex) : null
			if (processing !== null && haDestination === null) {
				logger.warn(
					`sendChannelLibrary: HA destination could not be resolved for InputChannel[${destinationChannelIndex + 1}]`,
				)
				return false
			}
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
			if (processing !== null && haDestination?.type === 'omni')
				writes.push({
					tag: 'MPRC',
					name: 'Processing',
					blob: renameChannelLibraryMmsxlit(processing, 'Processing'),
					index: haDestination.portIndex,
				})
			if (processing !== null && haDestination?.type === 'dante') danteWrites.push(haDestination)
		}

		const danteParameterWrites: Array<{
			collectionIndices: number[]
			arrayIndices: number[]
			value: number
			wireType: number
		}> = []
		if (haValues !== null) {
			const fields: Array<{ name: string; wireType: number }> = [
				{ name: '48V', wireType: WIRE_UINT32 },
				{ name: 'Gain', wireType: WIRE_INT32 },
				{ name: 'CompensationOn', wireType: WIRE_UINT32 },
				{ name: 'CompensationGain', wireType: WIRE_INT32 },
			]
			for (const destination of danteWrites) {
				for (const field of fields) {
					const path = `DanteRemoteControl.IOUnit[${destination.ioUnitIndex}].InputPort[${destination.inputPortIndex}].HeadAmp.${field.name}`
					const indices = this.schemaIndex.lookupByPath('MMIX', path)
					const value = haValues.get(field.name)
					if (!indices || value === undefined) {
						logger.warn(`sendChannelLibrary: cannot resolve Dante HA field Mixing.${path}`)
						return false
					}
					danteParameterWrites.push({ ...indices, value, wireType: field.wireType })
				}
			}
		}

		for (const write of writes) {
			void this.sendRaw(buildMmsxlitDumpPacket(write.tag, write.name, write.blob, write.index))
			logger.debug(
				`sendChannelLibrary: sent ${write.tag} ${write.name} to index ${write.index} (${write.blob.byteLength} bytes)`,
			)
		}
		for (const write of danteParameterWrites) {
			await this.sendParameterChange(
				'MMIX',
				'Mixing',
				write.collectionIndices,
				write.arrayIndices,
				write.value,
				write.wireType,
				undefined,
				true,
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
	private editorStatus: Buffer | null = null

	protected override async prepareEditorStatus(): Promise<void> {
		this.editorStatus = null
		const setup = super.getMmsxlitPacket('MSUP')
		const status = super.getMmsxlitPacket('MSTS')
		if (!setup || !status) return
		try {
			const prepared = await prepareRioStatus(setup, status, this.schemaIndex)
			if (!prepared.equals(status)) {
				this.editorStatus = prepared
				logger.info('Prepared Rio head amp status from the mounted devices and Dante patches for Editor')
			}
		} catch (err) {
			logger.warn(`Using original Editor status after Rio lookup failed: ${String(err)}`)
		}
	}

	public override getMmsxlitPacket(tag: string): Buffer | null {
		if (tag === 'MSTS' && this.editorStatus) return Buffer.from(this.editorStatus)
		return super.getMmsxlitPacket(tag)
	}

	public override getInputPatchSourceChoices(): readonly { id: string; label: string }[] {
		const configuredModel = String((this.getConfig() as unknown as { model?: string }).model ?? '')
		const model = configuredModel.startsWith('DM') ? configuredModel : this.getModelName()
		return buildDm7InputPatchSourceChoices(this.schema.getAllParameters(), model)
	}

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
