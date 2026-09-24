// tools/generate-schema.ts
// One-time script: reads DM or Rivage XML function files → schema CSV.
// Usage: npx ts-node tools/generate-schema.ts --xml xml_cache/DM3/v3.00 --model DM3 --firmware 3.00 --out schema
// Usage: npx ts-node tools/generate-schema.ts --family dm --xml xml_cache/DM7/v1.75 --model DM7 --firmware 1.75 --out schema
// Usage: npx ts-node tools/generate-schema.ts --family rivage --xml xml_cache/Rivage/v7.10 --model Rivage --firmware 7.10 --out schema --array-size INPUT=144 --array-size FXRACK=8
// Rivage requires --array-size NAME=COUNT for symbolic XML array sizes such as $INPUT and $FXRACK.
//
// Add --meter <path-to-mms_Meter.xml> for DM families to also (re)generate the meter block-map JSON:
// Usage: npx ts-node tools/generate-schema.ts --xml xml_cache/DM3/v3.00 --model DM3 --firmware 3.00 --out schema --meter xml_cache/DM3/v3.00/mms_Meter.xml
// Usage: npx ts-node tools/generate-schema.ts --xml xml_cache/DM7/v1.75 --model DM7 --firmware 1.75 --out schema --meter xml_cache/DM7/v1.75/mms_Meter.xml

import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'fs'
import { join } from 'path'

// ─────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────

type XmlParam = {
	kind: 'parameter'
	name: string
	paramType: string
	arraysize: number
	scaling: number | null
	unit: string | null
	minimum: number | null
	maximum: number | null
	default: number | null
	defaultText: string
	step: number | null
}

type XmlCollection = {
	kind: 'collection'
	name: string
	arraysize: number
	children: XmlNode[]
}

type XmlNode = XmlParam | XmlCollection

type OptionAxis = { name: string; count: number }

type ChoiceOption = { id: string | number; label: string }

type SchemaFamily = 'dm' | 'rivage'

function optionAxisName(pathSegments: string[], segmentName: string): string {
	const occurrence = pathSegments.filter((segment) => segment === segmentName).length + 1
	return occurrence === 1 ? segmentName : `${segmentName}_${occurrence}`
}

type CsvRow = {
	actionId: string
	wireType: string
	paramKind: string
	option1Name: string
	option1Count: string
	option1Kind: string
	option2Name: string
	option2Count: string
	option2Kind: string
	option3Name: string
	option3Count: string
	option3Kind: string
	option4Name: string
	option4Count: string
	option4Kind: string
	scaling: string
	unit: string
	min: string
	max: string
	default: string
	step: string
	colIndex: string
	colPath: string // comma-separated child positions at every tree depth e.g. "0,0,0,0"
	type: string
	description: string
}

// ─────────────────────────────────────────────────────────
// FUNCTION → TAG MAP  (mirrors protocol.ts)
// ─────────────────────────────────────────────────────────

const FUNCTION_TO_TAG: Record<string, string> = {
	Property: 'MPRO',
	Mixing: 'MMIX',
	Processing: 'MPRC',
	FX: 'MFX',
	ConsoleSetup: 'MCST',
	Setup: 'MSUP',
	Volatile: 'MVOL',
	Status: 'MSTS',
	SceneList: 'MSCL',
	SceneStatus: 'MSCS',
	PremiumRack: 'MPR',
	PresetList: 'MPSL',
	PresetStatus: 'MPSS',
	// Confirmed via live handshake — mixer echoed the matching MMS Name in the 0x0110 reply
	Calibration: 'MCAL',
	ConsoleStatus: 'MCSS',
	Security: 'MSEC',
	SceneInfo: 'MSCN',
	ProjectInfo: 'MPRJ',
	Diagnostics: 'MDIG',
	PresetInfo: 'MPST',
	StaticSetup: 'MSTA',
	// Unconfirmed guesses for XML functions that have not produced a matching 0x0110 reply.
	ConsoleVolatile: 'MCSV',
	Overlay: 'MOVR',
	RemoteInfo: 'MREM',
	Backup: 'MBKU',
	Fading: 'MFAD',
}

/** Normalise collection names that have known casing variants in XML files.
 *  Empty: 'ToFx'/'ToFX' were previously conflated here, but they are distinct
 *  collections in different functions (Mixing's ToFX vs Volatile's ToFx —
 *  different datasize, both confirmed correct against live wire data). */
const NAME_NORMALISE: Record<string, string> = {}
function normaliseName(name: string): string {
	return NAME_NORMALISE[name] ?? name
}

// ─────────────────────────────────────────────────────────
// XML HELPERS
// ─────────────────────────────────────────────────────────

function getAttr(tagText: string, attr: string): string {
	const m = new RegExp(`${attr}="([^"]*)"`, 'i').exec(tagText)
	return m ? m[1] : ''
}

function extractChildTag(xml: string, tag: string): string {
	const open = `<${tag}>`
	const close = `</${tag}>`
	const start = xml.indexOf(open)
	if (start === -1) return ''
	const end = xml.indexOf(close, start)
	return end === -1 ? '' : xml.slice(start + open.length, end).trim()
}

function parseNum(s: string): number | null {
	if (s === '') return null
	const normalized = s.trim().replace(/UL$/i, '')
	const n = /^0x[0-9a-f]+$/i.test(normalized) ? Number.parseInt(normalized, 16) : Number.parseFloat(normalized)
	return isNaN(n) ? null : n
}

function parseArraySize(value: string, overrides: Record<string, number>): number {
	const normalized = value.replace(/^\$/, '').trim()
	if (value.startsWith('$')) {
		const division = normalized.match(/^([A-Za-z][A-Za-z0-9_]*)\s*\/\s*(\d+)$/)
		if (division) {
			const base = overrides[division[1]]
			if (base === undefined)
				throw new Error(`Missing --array-size ${division[1]}=COUNT override for arraysize="${value}"`)
			return Math.floor(base / Number.parseInt(division[2], 10))
		}
		const override = overrides[normalized]
		if (override === undefined)
			throw new Error(`Missing --array-size ${normalized}=COUNT override for arraysize="${value}"`)
		return override
	}
	return parseInt(value, 10) || 1
}

function findClose(xml: string, searchFrom: number, tag: string): number {
	const open = `<${tag}`
	const close = `</${tag}>`
	let depth = 1
	let pos = searchFrom
	while (pos < xml.length && depth > 0) {
		const nextOpen = xml.indexOf(open, pos)
		const nextClose = xml.indexOf(close, pos)
		if (nextClose === -1) return -1
		if (nextOpen !== -1 && nextOpen < nextClose) {
			depth++
			pos = nextOpen + open.length
		} else {
			depth--
			pos = nextClose + close.length
		}
	}
	return pos
}

function parseCollections(xml: string, arraySizeOverrides: Record<string, number> = {}): XmlNode[] {
	const nodes: XmlNode[] = []
	let pos = 0
	while (pos < xml.length) {
		const tagStart = xml.indexOf('<', pos)
		if (tagStart === -1) break
		const tagEnd = xml.indexOf('>', tagStart)
		if (tagEnd === -1) break
		const tagText = xml.slice(tagStart + 1, tagEnd)
		const elemName = tagText.split(/[\s/]/)[0]

		if (elemName === 'collection') {
			const name = getAttr(tagText, 'name')
			const arraysizeText = getAttr(tagText, 'arraysize') || '1'
			const arraysize = parseArraySize(arraysizeText, arraySizeOverrides)
			if (tagText.endsWith('/')) {
				nodes.push({ kind: 'collection', name, arraysize, children: [] })
				pos = tagEnd + 1
			} else {
				const innerStart = tagEnd + 1
				const closePos = findClose(xml, innerStart, 'collection')
				if (closePos === -1) {
					pos = tagEnd + 1
					continue
				}
				const innerXml = xml.slice(innerStart, closePos - '</collection>'.length)
				nodes.push({ kind: 'collection', name, arraysize, children: parseCollections(innerXml, arraySizeOverrides) })
				pos = closePos
			}
		} else if (elemName === 'parameter') {
			const name = getAttr(tagText, 'name')
			const arraysizeText = getAttr(tagText, 'arraysize') || '1'
			const arraysize = parseArraySize(arraysizeText, arraySizeOverrides)
			const paramType = getAttr(tagText, 'type') || 'unknown'
			if (tagText.endsWith('/')) {
				nodes.push({
					kind: 'parameter',
					name,
					paramType,
					arraysize,
					scaling: null,
					unit: null,
					minimum: null,
					maximum: null,
					default: null,
					defaultText: '',
					step: null,
				})
				pos = tagEnd + 1
			} else {
				const innerStart = tagEnd + 1
				const closePos = findClose(xml, innerStart, 'parameter')
				if (closePos === -1) {
					pos = tagEnd + 1
					continue
				}
				const innerXml = xml.slice(innerStart, closePos - '</parameter>'.length)
				const defaultText = extractChildTag(innerXml, 'default')
				nodes.push({
					kind: 'parameter',
					name,
					paramType,
					arraysize,
					scaling: parseNum(extractChildTag(innerXml, 'scaling')),
					unit: extractChildTag(innerXml, 'unit') || null,
					minimum: parseNum(extractChildTag(innerXml, 'minimum')),
					maximum: parseNum(extractChildTag(innerXml, 'maximum')),
					default: parseNum(defaultText),
					defaultText,
					step: parseNum(extractChildTag(innerXml, 'step')),
				})
				pos = closePos
			}
		} else {
			pos = tagEnd + 1
		}
	}
	return nodes
}

// ─────────────────────────────────────────────────────────
// PARAM KIND DETECTION
// ─────────────────────────────────────────────────────────

function resolveParamKind(node: XmlParam, paramKindMap: Record<string, string>): string {
	if ((node.paramType === 'bit' || node.paramType === 'uint8_t') && node.maximum === 1 && node.arraysize > 1)
		return 'bitmap'
	if (
		paramKindMap[node.name] &&
		((node.paramType === 'uint32_t' &&
			node.minimum === 0 &&
			node.maximum === 0 &&
			node.unit === null &&
			node.scaling === null) ||
			node.paramType === 'string')
	)
		return paramKindMap[node.name]
	if (node.paramType === 'string') {
		if (node.defaultText !== '') return 'choices'
		return 'text'
	}
	return 'number'
}

// ─────────────────────────────────────────────────────────
// TREE WALKER
// colPath records the child position at every tree depth level.
// colIndex is per-tag, incremented for each leaf in document order.
// ─────────────────────────────────────────────────────────

function walkTree(
	nodes: XmlNode[],
	tag: string,
	pathSegments: string[],
	options: OptionAxis[],
	colIndices: number[],
	rows: CsvRow[],
	counter: { value: number },
	paramKindMap: Record<string, string>,
	existingFields: Map<string, HandEditedFields>,
	choicesMap: Record<string, ChoiceOption[]>,
): void {
	for (let childIdx = 0; childIdx < nodes.length; childIdx++) {
		const node = nodes[childIdx]
		const childColIndices = [...colIndices, childIdx]

		if (node.kind === 'collection') {
			const nodeName = normaliseName(node.name)
			const nextOptions =
				node.arraysize > 1
					? [...options, { name: optionAxisName(pathSegments, nodeName), count: node.arraysize }]
					: options
			walkTree(
				node.children,
				tag,
				[...pathSegments, nodeName],
				nextOptions,
				childColIndices,
				rows,
				counter,
				paramKindMap,
				existingFields,
				choicesMap,
			)
		} else {
			const actionId = `${tag}.${[...pathSegments, node.name].join('.')}`
			const paramKind = resolveParamKind(node, paramKindMap)
			// Bitmap parameters are arrays of individual boolean values. Preserve the
			// parameter's own array as the final option axis so actions.ts can render
			// it as a multi-select, after any outer collection axes.
			const parameterOptions =
				node.arraysize > 1
					? [...options, { name: optionAxisName(pathSegments, node.name), count: node.arraysize }]
					: options
			const opt1 = parameterOptions[0]
			const opt2 = parameterOptions[1]
			const opt3 = parameterOptions[2]
			const opt4 = parameterOptions[3]
			if (paramKind === 'choices') {
				const values = (choicesMap[actionId] ??= [])
				if (node.defaultText !== '' && !values.some((value) => value.id === node.defaultText))
					values.push({ id: node.defaultText, label: node.defaultText })
			}
			rows.push({
				actionId,
				wireType: node.paramType,
				paramKind: existingFields.get(actionId)?.paramKind || paramKind,
				option1Name: opt1?.name ?? '',
				option1Count: opt1 ? String(opt1.count) : '',
				option1Kind: opt1 ? existingFields.get(actionId)?.option1Kind || 'index' : '',
				option2Name: opt2?.name ?? '',
				option2Count: opt2 ? String(opt2.count) : '',
				option2Kind: opt2 ? existingFields.get(actionId)?.option2Kind || 'index' : '',
				option3Name: opt3?.name ?? '',
				option3Count: opt3 ? String(opt3.count) : '',
				option3Kind: opt3 ? existingFields.get(actionId)?.option3Kind || 'index' : '',
				option4Name: opt4?.name ?? '',
				option4Count: opt4 ? String(opt4.count) : '',
				option4Kind: opt4 ? existingFields.get(actionId)?.option4Kind || 'index' : '',
				scaling: node.scaling !== null ? String(node.scaling) : '',
				unit: node.unit ?? '',
				min: node.minimum !== null ? String(node.minimum) : '',
				max: node.maximum !== null ? String(node.maximum) : '',
				default: node.defaultText,
				step: node.step !== null ? String(node.step) : '',
				colIndex: String(counter.value++),
				colPath: childColIndices.join(','),
				type: existingFields.get(actionId)?.type ?? 'rw',
				description: existingFields.get(actionId)?.description ?? '',
			})
		}
	}
}

// ─────────────────────────────────────────────────────────
// CSV SERIALISER
// ─────────────────────────────────────────────────────────

const CSV_HEADERS: (keyof CsvRow)[] = [
	'actionId',
	'wireType',
	'paramKind',
	'option1Name',
	'option1Count',
	'option1Kind',
	'option2Name',
	'option2Count',
	'option2Kind',
	'option3Name',
	'option3Count',
	'option3Kind',
	'option4Name',
	'option4Count',
	'option4Kind',
	'scaling',
	'unit',
	'min',
	'max',
	'default',
	'step',
	'colIndex',
	'colPath',
	'type',
	'description',
]

function csvEscape(val: string): string {
	return val.includes(',') || val.includes('"') || val.includes('\n') ? `"${val.replace(/"/g, '""')}"` : val
}

function parseCsvLine(line: string): string[] {
	const fields: string[] = []
	let current = ''
	let inQuotes = false
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]
		if (inQuotes) {
			if (ch === '"') {
				if (line[i + 1] === '"') {
					current += '"'
					i++
				} else {
					inQuotes = false
				}
			} else {
				current += ch
			}
		} else if (ch === '"') {
			inQuotes = true
		} else if (ch === ',') {
			fields.push(current)
			current = ''
		} else {
			current += ch
		}
	}
	fields.push(current)
	return fields
}

type HandEditedFields = {
	paramKind: string
	type: string
	description: string
	option1Kind: string
	option2Kind: string
	option3Kind: string
	option4Kind: string
}

function loadExistingHandEditedFields(outFile: string): Map<string, HandEditedFields> {
	const existing = new Map<string, HandEditedFields>()
	if (!existsSync(outFile)) return existing

	let content: string
	try {
		content = readFileSync(outFile, 'utf-8')
	} catch (err) {
		console.warn(`  Could not read existing ${outFile} to preserve hand-edited fields: ${String(err)}`)
		return existing
	}

	const lines = content.split(/\r?\n/).filter((l) => l.length > 0)
	if (lines.length === 0) return existing

	const headers = parseCsvLine(lines[0])
	const iActionId = headers.indexOf('actionId')
	const iParamKind = headers.indexOf('paramKind')
	const iType = headers.indexOf('type')
	const iDescription = headers.indexOf('description')
	const iOpt1Kind = headers.indexOf('option1Kind')
	const iOpt2Kind = headers.indexOf('option2Kind')
	const iOpt3Kind = headers.indexOf('option3Kind')
	const iOpt4Kind = headers.indexOf('option4Kind')
	if (iActionId === -1 || iType === -1 || iDescription === -1) {
		console.warn(
			`  Existing ${outFile} is missing actionId/type/description columns — cannot preserve hand-edited fields`,
		)
		return existing
	}

	for (let i = 1; i < lines.length; i++) {
		const fields = parseCsvLine(lines[i])
		const actionId = fields[iActionId]
		if (actionId)
			existing.set(actionId, {
				paramKind: (iParamKind !== -1 ? fields[iParamKind] : '') ?? '',
				type: fields[iType] ?? '',
				description: fields[iDescription] ?? '',
				option1Kind: (iOpt1Kind !== -1 ? fields[iOpt1Kind] : '') ?? '',
				option2Kind: (iOpt2Kind !== -1 ? fields[iOpt2Kind] : '') ?? '',
				option3Kind: (iOpt3Kind !== -1 ? fields[iOpt3Kind] : '') ?? '',
				option4Kind: (iOpt4Kind !== -1 ? fields[iOpt4Kind] : '') ?? '',
			})
	}
	console.log(`  Loaded ${existing.size} existing schema metadata value(s) from ${outFile} to preserve hand-edits`)
	return existing
}

function versionParts(version: string): number[] {
	return version
		.split('.')
		.map((part) => Number.parseInt(part, 10))
		.map((part) => (Number.isFinite(part) ? part : 0))
}

function compareVersions(a: string, b: string): number {
	const aParts = versionParts(a)
	const bParts = versionParts(b)
	const length = Math.max(aParts.length, bParts.length)
	for (let i = 0; i < length; i++) {
		const difference = (aParts[i] ?? 0) - (bParts[i] ?? 0)
		if (difference !== 0) return difference
	}
	return 0
}

function findPreviousSchemaFile(outDir: string, model: string, firmware: string): string | null {
	const schemaModel = schemaFileModel(model)
	const targetVersion = firmware.replace(/^[Vv]/, '')
	const prefix = `${schemaModel}-`
	const suffix = '-Schema.csv'
	try {
		const candidates = readdirSync(outDir)
			.filter((file) => file.startsWith(prefix) && file.endsWith(suffix))
			.map((file) => ({
				version: file.slice(prefix.length, -suffix.length),
				path: join(outDir, file),
			}))
			.filter(({ version }) => compareVersions(version, targetVersion) < 0)
		candidates.sort((a, b) => compareVersions(b.version, a.version))
		return candidates[0]?.path ?? null
	} catch (err) {
		console.warn(`  Could not inspect ${outDir} for a previous schema: ${String(err)}`)
		return null
	}
}

function rowToCsv(row: CsvRow): string {
	return CSV_HEADERS.map((h) => csvEscape(row[h])).join(',')
}

// ─────────────────────────────────────────────────────────
// ARGS + JSON LOADERS
// ─────────────────────────────────────────────────────────

function parseArgs(): {
	family: SchemaFamily
	xmlDir: string
	model: string
	firmware: string
	outDir: string
	meterXml: string | null
	arraySizeOverrides: Record<string, number>
} {
	const args = process.argv.slice(2)
	const get = (flag: string): string => {
		const idx = args.indexOf(flag)
		if (idx === -1 || idx + 1 >= args.length)
			throw new Error(
				`Missing argument: ${flag}\nUsage: generate-schema.ts --xml <dir> --model <model> --firmware <version> --out <dir> [--meter <mms_Meter.xml>]`,
			)
		return args[idx + 1]
	}
	const getOpt = (flag: string): string | null => {
		const idx = args.indexOf(flag)
		return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null
	}
	const familyValue = getOpt('--family') ?? 'dm'
	if (familyValue !== 'dm' && familyValue !== 'rivage') throw new Error(`Unsupported schema family: ${familyValue}`)
	const arraySizeOverrides: Record<string, number> = {}
	for (let i = 0; i < args.length; i++) {
		if (args[i] !== '--array-size') continue
		const value = args[i + 1]
		const match = value?.match(/^\$?([A-Za-z][A-Za-z0-9_]*)=(\d+)$/)
		if (!match) throw new Error(`Invalid --array-size value: ${value ?? '(missing)'} (expected NAME=COUNT)`)
		arraySizeOverrides[match[1]] = Number.parseInt(match[2], 10)
	}
	return {
		family: familyValue,
		xmlDir: get('--xml'),
		model: get('--model'),
		firmware: get('--firmware'),
		outDir: get('--out'),
		meterXml: getOpt('--meter'),
		arraySizeOverrides,
	}
}

function loadJson<T>(path: string, label: string): T {
	try {
		return JSON.parse(readFileSync(path, 'utf-8')) as T
	} catch (err) {
		throw new Error(`Cannot load ${label} from ${path}: ${String(err)}`, { cause: err })
	}
}

function choicesFileModel(model: string): string {
	if (['DM7', 'DM7C', 'DM5', 'DM5C'].includes(model)) return 'DM7-5'
	if (['DM3', 'DM3S'].includes(model)) return 'DM3'
	if (['TF', 'TF1', 'TF3', 'TF5', 'TFRack'].includes(model)) return 'TF'
	return model
}

function schemaFileModel(model: string): string {
	return ['DM7', 'DM7C', 'DM5', 'DM5C'].includes(model) ? 'DM7-5' : model
}

function xmlFunctionName(filename: string, family: SchemaFamily): string | null {
	if (!filename.endsWith('.xml')) return null
	const stem = filename.slice(0, -4)
	if (family === 'dm') return stem.startsWith('mms_') ? stem.slice(4) : null
	return stem.startsWith('mms_') ? stem.slice(4) : stem
}

function normalizeChoices(raw: Record<string, unknown[]>): Record<string, ChoiceOption[]> {
	const normalized: Record<string, ChoiceOption[]> = {}
	for (const [key, values] of Object.entries(raw)) {
		normalized[key] = values.flatMap((value) => {
			if (typeof value === 'string' || typeof value === 'number') return [{ id: value, label: String(value) }]
			if (
				value !== null &&
				typeof value === 'object' &&
				'id' in value &&
				'label' in value &&
				(typeof value.id === 'string' || typeof value.id === 'number') &&
				typeof value.label === 'string'
			)
				return [{ id: value.id, label: value.label }]
			return []
		})
	}
	return normalized
}

function mergeChoices(
	existing: Record<string, ChoiceOption[]>,
	generated: Record<string, ChoiceOption[]>,
): Record<string, ChoiceOption[]> {
	const merged: Record<string, ChoiceOption[]> = {}
	for (const [actionId, defaults] of Object.entries(generated)) {
		const values = [...(existing[actionId] ?? []), ...defaults]
		merged[actionId] = values.filter(
			(value, index) => values.findIndex((candidate) => candidate.id === value.id) === index,
		)
	}
	for (const [key, values] of Object.entries(existing)) {
		if (!(key in merged)) {
			merged[key] = values
			console.warn(`  choices: key "${key}" not generated this run — carried over unchanged`)
		}
	}
	return merged
}

function serializeChoices(choicesMap: Record<string, ChoiceOption[]>): Record<string, Array<string | ChoiceOption>> {
	return Object.fromEntries(
		Object.entries(choicesMap).map(([key, choices]) => [
			key,
			[...choices]
				.sort((a, b) => Number(a.id === '') - Number(b.id === ''))
				.map((choice) => (typeof choice.id === 'string' && choice.id === choice.label ? choice.id : choice)),
		]),
	)
}

// ─────────────────────────────────────────────────────────
// METER JSON GENERATION
// Block IDs confirmed from pcap captures and MixingStation
// protocol reference. XML provides pick point names and
// metadata. Block hi byte is keyed directly — not derived
// from XML document order which does not match YMDP sequence.
// ─────────────────────────────────────────────────────────

type MeterEntry = {
	blockId: number
	channelType: string
	pickPoint: string
	isGR: boolean
	scaling: number | null
	unit: string | null
	min: number | null
	max: number | null
}

type MeterBlockDef = {
	blockId: number
	channelType: string
	xmlChannelType: string | null
	pickPoint: string
}

const DM3_BLOCK_MAP: MeterBlockDef[] = [
	{ blockId: 0x00, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'PreDG' },
	{ blockId: 0x01, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'PreHPF' },
	{ blockId: 0x02, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'PostPEQ' },
	{ blockId: 0x03, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'Dyn1Sidechain' },
	{ blockId: 0x04, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'GateGR' },
	{ blockId: 0x05, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'Dyn1Output' },
	{ blockId: 0x06, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'Dyn2Sidechain' },
	{ blockId: 0x07, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'CompGR' },
	{ blockId: 0x08, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'Dyn2Output' },
	{ blockId: 0x09, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'PreFader' },
	{ blockId: 0x0a, channelType: 'InputChannel', xmlChannelType: 'InputChannel', pickPoint: 'PostFader' },
	{ blockId: 0x0b, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PreDG' },
	{ blockId: 0x0c, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PreEQ' },
	{ blockId: 0x0d, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PostEQ' },
	{ blockId: 0x0e, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PreLeveler' },
	{ blockId: 0x0f, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'LevelerGR' },
	{ blockId: 0x10, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'LevelerOutput' },
	{ blockId: 0x11, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PreDucker' },
	{ blockId: 0x12, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'DuckerGR' },
	{ blockId: 0x13, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'DuckerOutput' },
	{ blockId: 0x14, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PreFader' },
	{ blockId: 0x15, channelType: 'StInChannel', xmlChannelType: 'StInChannel', pickPoint: 'PostFader' },
	{ blockId: 0x16, channelType: 'FxRtnChannel', xmlChannelType: 'FxRtnChannel', pickPoint: 'PreDG' },
	{ blockId: 0x17, channelType: 'FxRtnChannel', xmlChannelType: 'FxRtnChannel', pickPoint: 'PreFader' },
	{ blockId: 0x21, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'Input' },
	{ blockId: 0x22, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'PostPEQ' },
	{ blockId: 0x23, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'PostGEQ' },
	{ blockId: 0x24, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'Dyn2Sidechain' },
	{ blockId: 0x25, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'CompGR' },
	{ blockId: 0x26, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'Dyn2Output' },
	{ blockId: 0x27, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'PreFader' },
	{ blockId: 0x28, channelType: 'Mix', xmlChannelType: 'Group', pickPoint: 'PostFader' },
	{ blockId: 0x29, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'Input' },
	{ blockId: 0x2a, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'PostPEQ' },
	{ blockId: 0x2b, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'PostGEQ' },
	{ blockId: 0x2c, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'CompGR' },
	{ blockId: 0x2d, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'Dyn2Output' },
	{ blockId: 0x2e, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'PreFader' },
	{ blockId: 0x2f, channelType: 'Matrix', xmlChannelType: 'Mix', pickPoint: 'PostFader' },
	{ blockId: 0x30, channelType: 'FxSend', xmlChannelType: null, pickPoint: 'PreFader' },
	{ blockId: 0x31, channelType: 'FxSend', xmlChannelType: null, pickPoint: 'PostFader' },
	{ blockId: 0x32, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'Input' },
	{ blockId: 0x33, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'PostPEQ' },
	{ blockId: 0x34, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'PostGEQ' },
	{ blockId: 0x35, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'Dyn2Sidechain' },
	{ blockId: 0x36, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'CompGR' },
	{ blockId: 0x37, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'Dyn2Output' },
	{ blockId: 0x38, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'PreFader' },
	{ blockId: 0x39, channelType: 'Main', xmlChannelType: 'Stereo', pickPoint: 'PostFader' },
	{ blockId: 0x42, channelType: 'Monitor', xmlChannelType: 'Monitor', pickPoint: 'Level' },
	{ blockId: 0x43, channelType: 'Cue', xmlChannelType: 'Cue', pickPoint: 'Level' },
	{ blockId: 0x44, channelType: 'Oscillator', xmlChannelType: 'Oscillator', pickPoint: 'Level' },
]

const GR_PICK_POINTS = new Set(['GateGR', 'CompGR', 'LevelerGR', 'DuckerGR'])

function extractXmlMetadata(
	xml: string,
): Map<string, { scaling: number | null; unit: string | null; min: number | null; max: number | null }> {
	const meta = new Map<
		string,
		{ scaling: number | null; unit: string | null; min: number | null; max: number | null }
	>()
	const paramRe = /<parameter name="([^"]+)"[^>]*>([\s\S]*?)<\/parameter>/g
	let m: RegExpExecArray | null
	while ((m = paramRe.exec(xml)) !== null) {
		const name = m[1]
		const inner = m[2]
		const gv = (tag: string): string | null => {
			const mm = inner.match(new RegExp(`<${tag}>([^<]+)</${tag}>`))
			return mm ? mm[1].trim() : null
		}
		meta.set(name, {
			scaling: gv('scaling') !== null ? parseNum(gv('scaling')!) : null,
			unit: gv('unit'),
			min: gv('minimum') !== null ? parseNum(gv('minimum')!) : null,
			max: gv('maximum') !== null ? parseNum(gv('maximum')!) : null,
		})
	}
	return meta
}

function generateMeterJson(meterXmlPath: string, model: string, outDir: string): void {
	let xml: string
	try {
		xml = readFileSync(meterXmlPath, 'utf-8')
	} catch (err) {
		throw new Error(`Cannot read ${meterXmlPath}: ${String(err)}`, { cause: err })
	}

	const xmlMeta = extractXmlMetadata(xml)
	const blockMap = model === 'DM3' || model === 'DM7' || model === 'TF' ? DM3_BLOCK_MAP : []

	if (blockMap.length === 0) {
		throw new Error(`No meter block map defined for model ${model}`)
	}

	const entries: MeterEntry[] = blockMap.map((def) => {
		const meta = xmlMeta.get(def.pickPoint) ?? { scaling: 100, unit: 'dBFS', min: -12000, max: 1 }
		return {
			blockId: def.blockId,
			channelType: def.channelType,
			pickPoint: def.pickPoint,
			isGR: GR_PICK_POINTS.has(def.pickPoint),
			scaling: meta.scaling,
			unit: meta.unit,
			min: meta.min,
			max: meta.max,
		}
	})

	console.log(`  ${model} block map → ${entries.length} meter entries`)

	const outFile = join(outDir, `${choicesFileModel(model)}-meters.json`)
	try {
		writeFileSync(outFile, JSON.stringify(entries, null, 2) + '\n', 'utf-8')
	} catch (err) {
		throw new Error(`Cannot write ${outFile}: ${String(err)}`, { cause: err })
	}
	console.log(`  Wrote ${outFile}`)
}

// ─────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────

function main(): void {
	const { family, xmlDir, model, firmware, outDir, meterXml, arraySizeOverrides } = parseArgs()
	console.log(`Reading XML from: ${xmlDir}`)
	console.log(`Output dir: ${outDir}`)

	const paramKindMapPath = join(outDir, 'paramKindMap.json')
	const paramKindMap = existsSync(paramKindMapPath)
		? loadJson<Record<string, string>>(paramKindMapPath, 'paramKindMap')
		: {}

	console.log(`Loaded paramKindMap (${Object.keys(paramKindMap).length} entries)`)

	let files: string[]
	try {
		files = readdirSync(xmlDir).filter((f: string) => xmlFunctionName(f, family) !== null)
	} catch (err) {
		throw new Error(`Cannot read XML directory ${xmlDir}: ${String(err)}`, { cause: err })
	}

	if (files.length === 0) throw new Error(`No ${family} XML function files found in ${xmlDir}`)
	console.log(`Found ${files.length} XML files`)

	try {
		mkdirSync(outDir, { recursive: true })
	} catch (err) {
		throw new Error(`Cannot create output directory ${outDir}: ${String(err)}`, { cause: err })
	}

	const fwNorm = firmware.replace(/^[Vv]/, '')
	const outFile = join(outDir, `${schemaFileModel(model)}-${fwNorm}-Schema.csv`)
	const choicesFile = join(outDir, `${choicesFileModel(model)}-choices.json`)
	const isNewSchema = !existsSync(outFile)
	const existingFields = loadExistingHandEditedFields(outFile)
	if (isNewSchema) {
		const previousSchemaFile = findPreviousSchemaFile(outDir, model, fwNorm)
		if (previousSchemaFile !== null) {
			const previousFields = loadExistingHandEditedFields(previousSchemaFile)
			let inherited = 0
			for (const [actionId, fields] of previousFields) {
				if (!existingFields.has(actionId)) {
					existingFields.set(actionId, fields)
					inherited++
				}
			}
			console.log(`  Inherited ${inherited} matching metadata value(s) from ${previousSchemaFile}`)
		}
	}
	const generatedChoices: Record<string, ChoiceOption[]> = {}

	const rows: CsvRow[] = []
	let skipped = 0

	for (const filename of files.sort()) {
		const fnName = xmlFunctionName(filename, family)
		if (fnName === null) continue
		const tag = FUNCTION_TO_TAG[fnName]
		if (tag === undefined) {
			console.warn(`  SKIP ${filename} — no tag mapping for '${fnName}'`)
			skipped++
			continue
		}

		let xml: string
		try {
			xml = readFileSync(join(xmlDir, filename), 'utf-8')
		} catch (err) {
			console.error(`  ERROR reading ${filename}: ${String(err)}`)
			skipped++
			continue
		}

		const openTag = '<collections>'
		const closeTag = '</collections>'
		const start = xml.indexOf(openTag)
		const end = xml.lastIndexOf(closeTag)
		const collectionsXml = start !== -1 && end !== -1 ? xml.slice(start + openTag.length, end) : xml

		const funcMatch = xml.match(/<function\s+name="([^"]*)"/)
		const rootName = funcMatch ? funcMatch[1] : fnName

		const tree = parseCollections(collectionsXml, arraySizeOverrides)
		const wrapped: XmlCollection = { kind: 'collection', name: rootName, arraysize: 1, children: tree }

		const counter = { value: 0 }
		const beforeCount = rows.length
		walkTree([wrapped], tag, [], [], [], rows, counter, paramKindMap, existingFields, generatedChoices)
		console.log(`  ${filename} → ${rows.length - beforeCount} parameters`)
	}

	if (existsSync(outFile)) {
		const backupFile = `${outFile}.bak`
		try {
			copyFileSync(outFile, backupFile)
			console.log(`Backed up existing ${outFile} → ${backupFile}`)
		} catch (err) {
			throw new Error(`Cannot back up ${outFile} to ${backupFile}: ${String(err)}`, { cause: err })
		}
	}

	try {
		writeFileSync(outFile, [CSV_HEADERS.join(','), ...rows.map(rowToCsv)].join('\n') + '\n', 'utf-8')
	} catch (err) {
		throw new Error(`Cannot write ${outFile}: ${String(err)}`, { cause: err })
	}

	console.log(`\nWrote ${rows.length} rows to ${outFile}`)

	let existingChoices: Record<string, ChoiceOption[]> = {}
	if (existsSync(choicesFile)) {
		try {
			existingChoices = normalizeChoices(loadJson<Record<string, unknown[]>>(choicesFile, 'existing choices'))
			copyFileSync(choicesFile, `${choicesFile}.bak`)
			console.log(`Backed up existing ${choicesFile} → ${choicesFile}.bak`)
		} catch (err) {
			throw new Error(`Cannot preserve existing choices from ${choicesFile}: ${String(err)}`, { cause: err })
		}
	}

	const choices = mergeChoices(existingChoices, generatedChoices)
	try {
		writeFileSync(choicesFile, JSON.stringify(serializeChoices(choices), null, 2) + '\n', 'utf-8')
	} catch (err) {
		throw new Error(`Cannot write ${choicesFile}: ${String(err)}`, { cause: err })
	}
	console.log(`Wrote ${Object.keys(choices).length} choice key(s) to ${choicesFile}`)

	if (skipped > 0) console.warn(`Skipped ${skipped} files`)

	if (meterXml !== null) {
		console.log(`\nGenerating meter JSON from ${meterXml}`)
		generateMeterJson(meterXml, model, outDir)
	}
}

try {
	main()
} catch (err) {
	console.error(`Fatal: ${err instanceof Error ? err.message : String(err)}`)
	throw err
}
