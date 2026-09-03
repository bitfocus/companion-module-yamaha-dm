import { readFileSync, readdirSync, writeFile, copyFile, copyFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { createModuleLogger } from '@companion-module/base'
import { logDevOnly } from './devMode.js'
import { yieldToEventLoop, type ParameterDef, type ParameterMetadata, type ParameterOption } from './parsing.js'
import { getSchemaFallbackId } from './models.js'
import { optionPathInfo } from './schemaHelpers.js'

export type { ParameterDef, ParameterMetadata, ParameterOption }

export type SchemaTreeNode =
	| { type: 'collection'; name: string; arraysize: number; children: SchemaTreeNode[] }
	| { type: 'parameter'; name: string; paramType: string; arraysize: number }

const logger = createModuleLogger('SchemaLoader')

// Some Yamaha MMSXLIT responses have been observed with the first character
// missing for these choice parameters. Keep this scoped: values such as "CR"
// are valid choices even though they are also suffixes of values like "LCR".
const TRUNCATED_CHOICE_KEYS = new Set([
	'MMIX.Mixing.InputChannel.Signal.StereoInputType',
	'MSUP.Setup.Cue.Out.Mode',
	'MSUP.Setup.Oscillator.Mode',
	'MSUP.Setup.PY.Dante.WordClock.Fs',
	'MSUP.Setup.PY64-MD.Redundancy.Input.Priority',
	'MSUP.Setup.PY64-MD.InputPort.SRC.Clock',
	'MSUP.Setup.PY64-MD.OutputPort.SRC.Clock',
	'MSUP.Setup.PY-MIDI-GPI.Gpi.InputPort.Assign',
	'MSUP.Setup.PY-MIDI-GPI.Gpi.OutputPort.Assign',
	'MSUP.Setup.Gpi.InputPort.Assign',
	'MSUP.Setup.Gpi.OutputPort.Assign',
	'MSUP.Setup.MIDI.Port.Tx',
	'MSUP.Setup.MIDI.Port.Rx',
	'MSUP.Setup.PanNominalMode.Mono',
	'MSUP.Setup.DanteNetwork.Config.SoundNetworkMode',
	'MSUP.Setup.MixingMode.Mode',
	'MSUP.Setup.SurroundMonitor.Source.Select',
	'MSUP.Setup.SurroundMonitor.DownMix.Mode',
	'MSUP.Setup.WordClock.Source',
	'MSUP.Setup.NetworkConfig.Dante.Mode',
	'MSUP.Setup.DM7Control.Panner.Target',
	'MSUP.Setup.DM7Control.Scene.DecIncBehavior',
	'MSUP.Setup.DM7Control.JogWheel.Target',
	'MSUP.Setup.LoudnessMeter.Units',
	'MSUP.Setup.LoudnessMeter.Scale',
	'MSUP.Setup.LoudnessMeter.GUI.Format',
	'MSUP.Setup.MainMeter.Target',
	'MSTS.Status.Dante.Config.SoundNetworkMode',
	'MSTA.StaticSetup.Dante.Config.SoundNetworkMode',
])

function removeTruncatedChoices(choiceKey: string, values: string[]): void {
	if (!TRUNCATED_CHOICE_KEYS.has(choiceKey)) return
	for (let i = values.length - 1; i >= 0; i--) {
		const value = values[i]
		if (
			values.some(
				(candidate, candidateIndex) =>
					candidateIndex !== i && candidate.length === value.length + 1 && candidate.endsWith(value),
			)
		) {
			values.splice(i, 1)
		}
	}
}

export type SchemaRow = {
	actionId: string
	tag: string
	wireType: string
	paramKind: string
	option1Name: string
	option1Count: number
	option1Kind: string
	option2Name: string
	option2Count: number
	option2Kind: string
	option3Name: string
	option3Count: number
	option3Kind: string
	option4Name: string
	option4Count: number
	option4Kind: string
	scaling: number | null
	unit: string | null
	min: number | null
	max: number | null
	default: number | null
	step: number | null
	colIndex: number
	colPath: number[]
	accessType: string
	description: string
}

function parseCsvLine(line: string): string[] {
	const fields: string[] = []
	let field = ''
	let inQuotes = false
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]
		if (inQuotes) {
			if (ch === '"' && line[i + 1] === '"') {
				field += '"'
				i++
			} else if (ch === '"') inQuotes = false
			else field += ch
		} else {
			if (ch === '"') inQuotes = true
			else if (ch === ',') {
				fields.push(field)
				field = ''
			} else field += ch
		}
	}
	fields.push(field)
	return fields
}

function parseNum(s: string): number | null {
	if (!s) return null
	const n = parseFloat(s)
	return isNaN(n) ? null : n
}

function parseCsv(raw: string, file: string): SchemaRow[] {
	const lines = raw.split(/\r\n|\r|\n/).filter((l) => l.trim() !== '')
	if (lines.length < 2) {
		logger.warn(`SchemaLoader: no data rows in ${file}`)
		return []
	}

	const headers = parseCsvLine(lines[0])
	const col = (name: string): number => {
		const i = headers.indexOf(name)
		const optionalCols = new Set([
			'option3Name',
			'option3Count',
			'option3Kind',
			'option4Name',
			'option4Count',
			'option4Kind',
		])
		if (i === -1) {
			if (optionalCols.has(name))
				logDevOnly(logger, `SchemaLoader: missing column '${name}' in ${file} (optional — older CSV)`)
			else logger.warn(`SchemaLoader: missing column '${name}' in ${file}`)
		}
		return i
	}

	const iActionId = col('actionId')
	const iWireType = col('wireType')
	const iParamKind = col('paramKind')
	const iOpt1Name = col('option1Name')
	const iOpt1Count = col('option1Count')
	const iOpt1Kind = col('option1Kind')
	const iOpt2Name = col('option2Name')
	const iOpt2Count = col('option2Count')
	const iOpt2Kind = col('option2Kind')
	const iOpt3Name = col('option3Name')
	const iOpt3Count = col('option3Count')
	const iOpt3Kind = col('option3Kind')
	const iOpt4Name = col('option4Name')
	const iOpt4Count = col('option4Count')
	const iOpt4Kind = col('option4Kind')
	const iScaling = col('scaling')
	const iUnit = col('unit')
	const iMin = col('min')
	const iMax = col('max')
	const iDefault = col('default')
	const iStep = col('step')
	const iColIndex = col('colIndex')
	const iColPath = col('colPath')
	const iType = col('type')
	const iDesc = col('description')

	const rows: SchemaRow[] = []

	for (let i = 1; i < lines.length; i++) {
		const f = parseCsvLine(lines[i])
		const actionId = f[iActionId] ?? ''
		if (!actionId) continue

		const accessType = f[iType] ?? ''

		const dotIdx = actionId.indexOf('.')
		const tag = dotIdx === -1 ? actionId : actionId.slice(0, dotIdx)
		const colPathStr = f[iColPath] ?? ''

		rows.push({
			actionId,
			tag,
			wireType: f[iWireType] ?? '',
			paramKind: f[iParamKind] ?? 'number',
			option1Name: f[iOpt1Name] ?? '',
			option1Count: parseInt(f[iOpt1Count] ?? '0', 10) || 0,
			option1Kind: f[iOpt1Kind] ?? '',
			option2Name: f[iOpt2Name] ?? '',
			option2Count: parseInt(f[iOpt2Count] ?? '0', 10) || 0,
			option2Kind: f[iOpt2Kind] ?? '',
			option3Name: f[iOpt3Name] ?? '',
			option3Count: parseInt(f[iOpt3Count] ?? '0', 10) || 0,
			option3Kind: f[iOpt3Kind] ?? '',
			option4Name: f[iOpt4Name] ?? '',
			option4Count: parseInt(f[iOpt4Count] ?? '0', 10) || 0,
			option4Kind: f[iOpt4Kind] ?? '',
			scaling: parseNum(f[iScaling] ?? ''),
			unit: f[iUnit] || null,
			min: parseNum(f[iMin] ?? ''),
			max: parseNum(f[iMax] ?? ''),
			default: parseNum(f[iDefault] ?? ''),
			step: parseNum(f[iStep] ?? ''),
			colIndex: parseInt(f[iColIndex] ?? '0', 10),
			colPath: colPathStr ? colPathStr.split(',').map(Number) : [],
			accessType,
			description: f[iDesc] ?? '',
		})
	}

	logDevOnly(logger, `SchemaLoader: parsed ${rows.length} rows from ${file}`)
	return rows
}

let resolvedSchemaDir: string | null = null

export function getSchemaDir(): string {
	if (resolvedSchemaDir !== null) return resolvedSchemaDir
	const candidates = [join(import.meta.dirname, 'schema'), join(import.meta.dirname, '..', 'schema')]
	for (const dir of candidates) {
		if (existsSync(dir)) {
			logDevOnly(logger, `getSchemaDir: import.meta.dirname="${import.meta.dirname}" → using "${dir}"`)
			resolvedSchemaDir = dir
			return dir
		}
	}
	logger.error(`getSchemaDir: no schema directory found — tried ${candidates.map((d) => `"${d}"`).join(' and ')}`)
	return candidates[0]
}

export function getCacheDir(): string {
	const dir = join(homedir(), '.yamaha-dm-companion-cache')
	try {
		mkdirSync(dir, { recursive: true })
	} catch (err) {
		logger.error(`getCacheDir: failed to create ${dir}: ${String(err)}`)
	}
	return dir
}

export function seedMmsxlitCache(modelName: string): void {
	const defaultModel =
		modelName === 'DM3S' ? 'DM3' : modelName === 'DM7C' ? 'DM7' : modelName.startsWith('TF') ? 'TF' : modelName
	const cacheFile = join(getCacheDir(), `${modelName}-mmsxlit.json`)
	if (existsSync(cacheFile)) {
		logDevOnly(logger, `seedMmsxlitCache: cache already present for ${modelName} — not seeding`)
		return
	}
	// Prefer a model-specific capture (for example DM3S-Default.json). Only
	// fall back to the family default when no variant-specific file is shipped.
	const modelSeedFile = join(getSchemaDir(), `${modelName}-Default.json`)
	const seedFile = existsSync(modelSeedFile) ? modelSeedFile : join(getSchemaDir(), `${defaultModel}-Default.json`)
	if (!existsSync(seedFile)) {
		logDevOnly(logger, `seedMmsxlitCache: no shipped default blob for ${modelName} at ${seedFile}`)
		return
	}
	try {
		copyFileSync(seedFile, cacheFile)
		logDevOnly(logger, `seedMmsxlitCache: seeded ${modelName} cache from shipped default ${seedFile}`)
	} catch (err) {
		logger.error(`seedMmsxlitCache: failed to copy ${seedFile} → ${cacheFile}: ${String(err)}`)
	}
}

function filesForModel(schemaDir: string, modelName: string): string[] {
	return readdirSync(schemaDir)
		.filter((f) => f.startsWith(modelName) && f.endsWith('-Schema.csv'))
		.sort()
}

function schemaModelName(modelName: string): string {
	return getSchemaFallbackId(modelName) ?? modelName
}

export function getAvailableFirmwareVersions(modelName: string): string[] {
	const schemaDir = getSchemaDir()
	const effectiveModelName = schemaModelName(modelName)
	try {
		return filesForModel(schemaDir, effectiveModelName)
			.map((file) => file.match(new RegExp(`^${effectiveModelName}-(.+)-Schema\\.csv$`))?.[1] ?? '')
			.filter(Boolean)
	} catch (err) {
		logger.error(`SchemaLoader: cannot list firmware schemas in ${schemaDir}: ${String(err)}`)
		return []
	}
}

function findSchemaFile(modelName: string, firmwareVersion: string | null): string | null {
	const schemaDir = getSchemaDir()
	let files: string[]
	let effectiveModelName = modelName
	try {
		const fallbackId = getSchemaFallbackId(modelName)
		const requestedFiles = filesForModel(schemaDir, modelName)
		files = fallbackId === null ? requestedFiles : filesForModel(schemaDir, fallbackId)
		if (fallbackId !== null && files.length > 0) {
			effectiveModelName = fallbackId
			logDevOnly(logger, `using ${fallbackId}'s schema for ${modelName}`)
		}
	} catch (err) {
		logger.error(`SchemaLoader: cannot read schema dir ${schemaDir}: ${String(err)}`)
		return null
	}

	if (files.length === 0) {
		const fallbackId = getSchemaFallbackId(modelName)
		if (fallbackId !== null) {
			try {
				files = filesForModel(schemaDir, fallbackId)
			} catch (err) {
				logger.error(`SchemaLoader: cannot read schema dir ${schemaDir}: ${String(err)}`)
				return null
			}
			if (files.length > 0) {
				logDevOnly(logger, `SchemaLoader: no dedicated schema for ${modelName} — using ${fallbackId}'s schema instead`)
				effectiveModelName = fallbackId
			}
		}
	}

	if (files.length === 0) {
		if (modelName === 'DETECT') {
			logDevOnly(
				logger,
				`SchemaLoader: no CSV found for model DETECT in ${schemaDir} — expected, DMProbe never uses its schema`,
			)
		} else {
			logger.error(`SchemaLoader: no CSV found for model ${modelName} in ${schemaDir}`)
		}
		return null
	}

	if (firmwareVersion !== null) {
		const versionCore = firmwareVersion.match(/\d+(?:\.\d+)+/)?.[0] ?? firmwareVersion.replace(/^[Vv]/, '')
		const exact = files.find((f) => f === `${effectiveModelName}-${versionCore}-Schema.csv`)
		if (exact) return join(schemaDir, exact)
		logger.warn(`SchemaLoader: no exact schema for firmware ${firmwareVersion} (parsed as ${versionCore})`)
		return null
	}

	const latest = files.at(-1)!
	if (firmwareVersion === null) {
		logDevOnly(logger, `SchemaLoader: no firmware version yet — using ${latest}`)
	}
	return join(schemaDir, latest)
}

function buildTree(rows: SchemaRow[]): SchemaTreeNode[] {
	if (rows.length === 0) return []

	const rootName = rows[0].actionId.split('.')[1] ?? 'Unknown'
	const root: SchemaTreeNode & { type: 'collection' } = {
		type: 'collection',
		name: rootName,
		arraysize: 1,
		children: [],
	}

	for (const row of rows) {
		const segments = row.actionId.split('.').slice(2)
		const rowOptions = [
			{ name: row.option1Name, count: row.option1Count },
			{ name: row.option2Name, count: row.option2Count },
			{ name: row.option3Name, count: row.option3Count },
			{ name: row.option4Name, count: row.option4Count },
		].filter((option) => option.name)
		const optionCountByDepth = new Map<number, number>()
		for (const option of rowOptions) {
			const info = optionPathInfo(option.name)
			let seen = 0
			const depth = segments.findIndex((segment) => segment === info.segmentName && ++seen === info.occurrence)
			if (depth >= 0) optionCountByDepth.set(depth, option.count)
		}
		let current = root.children

		for (let i = 0; i < segments.length - 1; i++) {
			const seg = segments[i]
			let node = current.find((n) => n.name === seg)
			if (!node) {
				const arraysize = optionCountByDepth.get(i) ?? 1
				node = { type: 'collection', name: seg, arraysize, children: [] }
				current.push(node)
			}
			if (node.type === 'collection') current = node.children
		}

		const leafName = segments.at(-1) ?? ''
		if (!current.find((n) => n.name === leafName)) {
			current.push({
				type: 'parameter',
				name: leafName,
				paramType: row.wireType,
				arraysize: optionCountByDepth.get(segments.length - 1) ?? 1,
			})
		}
	}

	return [root]
}

export class SchemaLoader {
	private modelName: string
	private currentFile: string = ''
	private backedUp: boolean = false
	private choicesBackedUp: boolean = false
	private rows: SchemaRow[] = []
	private rawCsvLines: string[] = []
	private csvDescColIdx: number = -1
	private choicesMap: Record<string, string[]> = {}
	private choicesFile: string = ''
	private csvWriteTimer: NodeJS.Timeout | null = null
	private choicesWriteTimer: NodeJS.Timeout | null = null
	private rebuildCallback: (() => void) | null = null
	private firmwareSchemaMatched = false

	private lookupIndex: Map<string, Map<string, ParameterMetadata>> = new Map()
	private paramIndex: Map<string, ParameterDef> = new Map()
	private pathToIndices: Map<string, { collectionIndices: number[]; arrayIndices: number[] }> = new Map()
	private trees: Map<string, SchemaTreeNode[]> = new Map()
	private allParams: ParameterDef[] = []

	constructor(modelName: string) {
		this.modelName = modelName
	}

	public getFirmwareVersion(): string | null {
		const base = this.currentFile.split('/').at(-1) ?? ''
		const m = base.match(/^[^-]+-(.+)-Schema\.csv$/)
		return m ? (m[1] ?? null) : null
	}

	public hasExactFirmwareSchema(): boolean {
		return this.firmwareSchemaMatched
	}

	public getAvailableFirmwareVersions(): string[] {
		return getAvailableFirmwareVersions(this.modelName)
	}

	public setRebuildCallback(fn: () => void): void {
		this.rebuildCallback = fn
	}

	public resetBackupFlag(): void {
		this.backedUp = false
		this.choicesBackedUp = false
	}

	public getChoicesMap(): Record<string, string[]> {
		return this.choicesMap
	}

	public setChoicesMap(map: Record<string, string[]>, filePath: string): void {
		this.choicesMap = map
		for (const [choiceKey, values] of Object.entries(this.choicesMap)) removeTruncatedChoices(choiceKey, values)
		this.choicesFile = filePath
		if (!this.choicesBackedUp) {
			this.backupFile(filePath)
			this.choicesBackedUp = true
		}
	}

	public getDescription(actionId: string): string {
		return this.rows.find((r) => r.actionId === actionId)?.description ?? ''
	}

	public updateDescription(actionId: string, description: string): void {
		const row = this.rows.find((r) => r.actionId === actionId)
		if (!row) {
			logger.warn(`SchemaLoader: updateDescription — actionId not found: ${actionId}`)
			return
		}
		if (row.description === description) return
		row.description = description
		this.scheduleCsvWrite()
	}

	public updateChoices(choiceKey: string, value: string): void {
		if (!this.choicesFile) {
			logger.warn(`SchemaLoader: updateChoices — no choices file loaded`)
			return
		}
		const list = this.choicesMap[choiceKey]
		if (!list) {
			logger.warn(`SchemaLoader: updateChoices — key not found in choicesMap: ${choiceKey}`)
			return
		}
		if (list.includes(value)) return
		logDevOnly(logger, `SchemaLoader: updateChoices — adding "${value}" to ${choiceKey}`)
		list.push(value)
		removeTruncatedChoices(choiceKey, list)
		if (!list.includes(value)) return
		this.scheduleChoicesWrite()
	}

	private backupFile(src: string): void {
		const bak = src + '.bak'
		try {
			if (!existsSync(src)) {
				logger.warn(`SchemaLoader: backup skipped — source not found: ${src}`)
				return
			}
			copyFile(src, bak, (err) => {
				if (err) logger.error(`SchemaLoader: backup failed for ${src}: ${String(err)}`)
				else logDevOnly(logger, `SchemaLoader: backed up ${src} → ${bak}`)
			})
		} catch (err) {
			logger.error(`SchemaLoader: backup failed for ${src}: ${String(err)}`)
		}
	}

	private scheduleCsvWrite(): void {
		if (this.csvWriteTimer) clearTimeout(this.csvWriteTimer)
		this.csvWriteTimer = setTimeout(() => {
			this.csvWriteTimer = null
			this.writeCsv()
		}, 500)
	}

	private scheduleChoicesWrite(): void {
		if (this.choicesWriteTimer) clearTimeout(this.choicesWriteTimer)
		this.choicesWriteTimer = setTimeout(() => {
			this.choicesWriteTimer = null
			this.writeChoices()
		}, 500)
	}

	private writeCsv(): void {
		if (!this.currentFile || this.rawCsvLines.length < 2 || this.csvDescColIdx === -1) {
			logger.error(`SchemaLoader: writeCsv — cannot write, raw lines or description column not available`)
			return
		}
		const csvEscape = (val: string): string =>
			val.includes(',') || val.includes('"') || val.includes('\n') ? `"${val.replace(/"/g, '""')}"` : val

		const descMap = new Map<string, string>(this.rows.map((r) => [r.actionId, r.description]))
		const iActionId = parseCsvLine(this.rawCsvLines[0]).indexOf('actionId')
		const outLines = [this.rawCsvLines[0]]
		for (let i = 1; i < this.rawCsvLines.length; i++) {
			const fields = parseCsvLine(this.rawCsvLines[i])
			const actionId = fields[iActionId] ?? ''
			const newDesc = descMap.get(actionId)
			if (newDesc !== undefined) fields[this.csvDescColIdx] = newDesc
			outLines.push(fields.map(csvEscape).join(','))
		}
		const content = outLines.join('\n') + '\n'
		writeFile(this.currentFile, content, 'utf-8', (err) => {
			if (err) {
				logger.error(`SchemaLoader: failed to write CSV ${this.currentFile}: ${String(err)}`)
			} else {
				logDevOnly(logger, `SchemaLoader: wrote ${this.rows.length} rows to ${this.currentFile}`)
				this.rebuildCallback?.()
			}
		})
	}

	private writeChoices(): void {
		if (!this.choicesFile) return
		const content = JSON.stringify(this.choicesMap, null, 2)
		writeFile(this.choicesFile, content, 'utf-8', (err) => {
			if (err) {
				logger.error(`SchemaLoader: failed to write choices ${this.choicesFile}: ${String(err)}`)
			} else {
				logDevOnly(logger, `SchemaLoader: wrote choices to ${this.choicesFile}`)
				this.rebuildCallback?.()
			}
		})
	}

	public getAllParameters(): ParameterDef[] {
		return this.allParams
	}

	public lookup(
		tag: string,
		collectionIndices: number[],
		arrayIndices: number[],
		reason?: string,
	): ParameterMetadata | null {
		const key = `${collectionIndices.join(',')}|${arrayIndices.join(',')}`
		const meta = this.lookupIndex.get(tag)?.get(key) ?? null
		const suffix = reason ? ` (${reason})` : ''
		if (meta) {
			logDevOnly(logger, `SchemaLoader: lookup HIT tag=${tag} key=${key} → path=${meta.path}${suffix}`)
		} else {
			logDevOnly(logger, `SchemaLoader: lookup MISS tag=${tag} key=${key}${suffix}`)
		}
		return meta
	}

	public lookupByStringPath(tag: string, functionName: string, subPath: string, arrIndices: number[]): string | null {
		const fullId = `${functionName}.${subPath}`
		const key1 = `${tag}:${subPath}`
		const key2 = `${tag}:${fullId}`
		const paramData = this.paramIndex.get(key1) ?? this.paramIndex.get(key2)
		if (!paramData) {
			logDevOnly(logger, `lookupByStringPath: no param for tag=${tag} tried key1="${key1}" key2="${key2}"`)
			const sample = [...this.paramIndex.keys()].filter((k) => k.startsWith(tag)).slice(0, 3)
			logDevOnly(logger, `lookupByStringPath: sample paramIndex keys for ${tag}: ${sample.join(', ')}`)
			return null
		}
		const def = paramData
		const segments = def.id.split('.')
		const occurrences = new Map<string, number>()
		const optionsByPath = new Map(
			def.options.map((option) => {
				const info = optionPathInfo(option.name)
				return [`${info.segmentName}:${info.occurrence}`, option] as const
			}),
		)
		const indexedSegs = segments.map((seg, depth) => {
			const occurrence = (occurrences.get(seg) ?? 0) + 1
			occurrences.set(seg, occurrence)
			const opt = optionsByPath.get(`${seg}:${occurrence}`)
			if (opt) {
				const idx = (arrIndices[depth - 1] ?? 0) + 1
				return `${seg}[${idx}]`
			}
			return seg
		})
		const fnDot = indexedSegs.indexOf(functionName)
		const metaPath = fnDot >= 0 ? indexedSegs.slice(fnDot + 1).join('.') : indexedSegs.join('.')
		return `${functionName}.${metaPath}`
	}

	public lookupParam(
		tag: string,
		indexedPath: string,
	): { def: ParameterDef; optionValues: Record<string, number> } | null {
		const stripped = indexedPath.replace(/\[\d+\]/g, '')
		const def = this.paramIndex.get(`${tag}:${stripped}`)
		if (!def) {
			logDevOnly(logger, `SchemaLoader: lookupParam miss tag=${tag} path=${indexedPath}`)
			return null
		}
		const optionValues: Record<string, number> = {}
		for (const opt of def.options) {
			const info = optionPathInfo(opt.name)
			const matches = [...indexedPath.matchAll(new RegExp(`${info.segmentName}\\[(\\d+)\\]`, 'g'))]
			const match = matches[info.occurrence - 1]
			if (match) optionValues[opt.name] = parseInt(match[1], 10)
		}
		return { def, optionValues }
	}

	public lookupByPath(
		tag: string,
		indexedPath: string,
	): { collectionIndices: number[]; arrayIndices: number[] } | null {
		const entry = this.pathToIndices.get(`${tag}:${indexedPath}`) ?? null
		if (!entry) logDevOnly(logger, `SchemaLoader: lookupByPath miss tag=${tag} path=${indexedPath}`)
		return entry
	}

	public getRootTree(tag: string): SchemaTreeNode[] | null {
		return this.trees.get(tag) ?? null
	}

	public getRootTreeAsXml(tag: string): any[] | null {
		return this.trees.get(tag) ?? null
	}

	public async updateFirmwareVersion(firmwareVersion: string): Promise<boolean> {
		const newFile = findSchemaFile(this.modelName, firmwareVersion)
		if (!newFile) {
			this.firmwareSchemaMatched = false
			this.clearLoadedSchema()
			return true
		}
		if (newFile === this.currentFile && this.firmwareSchemaMatched) return false
		logDevOnly(logger, `SchemaLoader: reloading for firmware ${firmwareVersion} — ${newFile}`)
		const loaded = await this.load(firmwareVersion)
		this.firmwareSchemaMatched = loaded
		if (!loaded) return false
		if (!this.backedUp && this.currentFile) {
			this.backupFile(this.currentFile)
			this.backedUp = true
		}
		return true
	}

	public async loadLatestSchema(): Promise<boolean> {
		const loaded = await this.load(null)
		this.firmwareSchemaMatched = loaded
		return loaded
	}

	private clearLoadedSchema(): void {
		this.currentFile = ''
		this.rows = []
		this.rawCsvLines = []
		this.csvDescColIdx = -1
		this.choicesMap = {}
		this.choicesFile = ''
		this.lookupIndex.clear()
		this.paramIndex.clear()
		this.pathToIndices.clear()
		this.trees.clear()
		this.allParams = []
	}

	private async load(firmwareVersion: string | null): Promise<boolean> {
		const file = findSchemaFile(this.modelName, firmwareVersion)
		if (!file) return false

		logDevOnly(logger, `SchemaLoader: loading ${file}`)
		let raw: string
		try {
			raw = readFileSync(file, 'utf-8')
		} catch (err) {
			logger.error(`SchemaLoader: cannot read ${file}: ${String(err)}`)
			return false
		}

		const rows = parseCsv(raw, file)
		if (rows.length === 0) return false

		this.currentFile = file
		this.rows = rows
		this.rawCsvLines = raw.split(/\r\n|\r|\n/).filter((l) => l.trim() !== '')
		this.csvDescColIdx = parseCsvLine(this.rawCsvLines[0]).indexOf('description')
		await this.buildIndices(rows)

		const choicesPath = file.replace(/-Schema\.csv$/, '-choices.json')
		try {
			const choicesRaw = readFileSync(choicesPath, 'utf-8')
			const choicesMap = JSON.parse(choicesRaw) as Record<string, string[]>
			this.setChoicesMap(choicesMap, choicesPath)
			logDevOnly(logger, `SchemaLoader: loaded choices from ${choicesPath}`)
		} catch {
			logDevOnly(logger, `SchemaLoader: no choices file at ${choicesPath}`)
		}
		return true
	}

	private async buildIndices(rows: SchemaRow[]): Promise<void> {
		const lookupIndex = new Map<string, Map<string, ParameterMetadata>>()
		const paramIndex = new Map<string, ParameterDef>()
		const pathToIndices = new Map<string, { collectionIndices: number[]; arrayIndices: number[] }>()
		const trees = new Map<string, SchemaTreeNode[]>()
		const allParams: ParameterDef[] = []
		const byTag = new Map<string, SchemaRow[]>()

		for (const row of rows) {
			if (!byTag.has(row.tag)) byTag.set(row.tag, [])
			byTag.get(row.tag)!.push(row)
		}

		for (const [tag, tagRows] of byTag) {
			const tagLookup = new Map<string, ParameterMetadata>()

			for (const row of tagRows) {
				const dotIdx = row.actionId.indexOf('.')
				const fullPath = dotIdx === -1 ? '' : row.actionId.slice(dotIdx + 1)
				const fnDot = fullPath.indexOf('.')
				const metaBasePath = fnDot === -1 ? fullPath : fullPath.slice(fnDot + 1)

				const options: ParameterOption[] = []
				if (row.option1Name) options.push({ name: row.option1Name, count: row.option1Count, kind: row.option1Kind })
				if (row.option2Name) options.push({ name: row.option2Name, count: row.option2Count, kind: row.option2Kind })
				if (row.option3Name) options.push({ name: row.option3Name, count: row.option3Count, kind: row.option3Kind })
				if (row.option4Name) options.push({ name: row.option4Name, count: row.option4Count, kind: row.option4Kind })

				const baseMeta: ParameterMetadata = {
					name: row.actionId.split('.').at(-1) ?? '',
					type: row.wireType,
					path: metaBasePath,
					scaling: row.scaling,
					unit: row.unit,
					minimum: row.min,
					maximum: row.max,
					default: row.default,
					step: row.step,
					paramKind: row.paramKind,
					accessType: row.accessType,
				}

				allParams.push({ tag, id: fullPath, type: row.wireType, options, metadata: baseMeta })
				paramIndex.set(`${tag}:${fullPath}`, { tag, id: fullPath, type: row.wireType, options, metadata: baseMeta })

				const segments = fullPath.split('.')
				const optionDepths = options.map((option) => {
					const info = optionPathInfo(option.name)
					let seen = 0
					return segments.findIndex((segment) => segment === info.segmentName && ++seen === info.occurrence)
				})
				const optionSelections: number[][] = []
				const enumerateSelections = (depth: number, current: number[]): void => {
					if (depth === options.length) {
						optionSelections.push(current)
						return
					}
					for (let index = 0; index < options[depth].count; index++) {
						enumerateSelections(depth + 1, [...current, index])
					}
				}
				enumerateSelections(0, [])

				for (const selection of optionSelections) {
					const collectionIndices = row.colPath.slice(1)
					const arrayIndices = new Array<number>(collectionIndices.length).fill(0)
					const indexedSegments = [...segments]
					for (let optionIndex = 0; optionIndex < options.length; optionIndex++) {
						const segmentDepth = optionDepths[optionIndex]
						if (segmentDepth < 0) continue
						arrayIndices[segmentDepth - 1] = selection[optionIndex]
						indexedSegments[segmentDepth] = `${segments[segmentDepth]}[${selection[optionIndex] + 1}]`
					}

					const lookupKey = `${collectionIndices.join(',')}|${arrayIndices.join(',')}`
					const indexedPath = indexedSegments.join('.')
					const fnDotIdx = indexedPath.indexOf('.')
					const indexedMetaPath = fnDotIdx === -1 ? indexedPath : indexedPath.slice(fnDotIdx + 1)

					tagLookup.set(lookupKey, { ...baseMeta, path: indexedMetaPath })
					pathToIndices.set(`${tag}:${indexedMetaPath}`, { collectionIndices, arrayIndices })
				}
				if (row !== tagRows.at(-1)) await yieldToEventLoop()
			}

			lookupIndex.set(tag, tagLookup)
			trees.set(tag, buildTree(tagRows))
			logDevOnly(logger, `SchemaLoader: indexed ${tagRows.length} params for tag ${tag}`)
		}

		this.lookupIndex = lookupIndex
		this.paramIndex = paramIndex
		this.pathToIndices = pathToIndices
		this.trees = trees
		this.allParams = allParams

		logDevOnly(logger, `SchemaLoader: ready — ${allParams.length} params across ${byTag.size} tags`)
	}
}
