import { createModuleLogger, ButtonGraphicsDecorationType, ButtonGraphicsShowStatusIcons } from '@companion-module/base'
import { logDetail } from './devMode.js'
import type {
	CompanionPresetDefinitions,
	CompanionPresetGroup,
	CompanionPresetSection,
	CompanionLayeredButtonPresetDefinition,
	CompanionPresetLocalVariable,
	CompanionButtonStepActions,
	SomeButtonGraphicsElement,
} from '@companion-module/base'
import { FADER_OFF_STEP } from './schemaHelpers.js'
import type ModuleInstance from './main.js'
import type { ModuleSchema } from './main.js'

const logger = createModuleLogger('Presets')

const PRESS_LEVELS_DB = [FADER_OFF_STEP, -20, -10, 0]
const ROTATE_STEP_DB = 1

const GAUGE_STOPS_LEVEL = [
	{ value: -60, color: 0x00ff00, gradient: false },
	{ value: -20, color: 0xffff00, gradient: false },
	{ value: -6, color: 0xff0000, gradient: false },
]

export type StripConfig = {
	presetId: string
	name: string
	faderParamId: string
	axisName: string
	labelParamId: string
	meterType: string
	levelPickPoint: string
	grPickPoint: string | null
	stereo: boolean
}

export const DEFAULT_STRIP_CONFIGS: readonly StripConfig[] = [
	{
		presetId: 'strip_input',
		name: 'Input Channel Strip',
		faderParamId: 'Mixing.InputChannel.Fader.Level',
		axisName: 'InputChannel',
		labelParamId: 'Mixing.InputChannel.Label.Name',
		meterType: 'InputChannel',
		levelPickPoint: 'PreHPF',
		grPickPoint: 'CompGR',
		stereo: false,
	},
	{
		presetId: 'strip_mix',
		name: 'Mix Strip',
		faderParamId: 'Mixing.Mix.Fader.Level',
		axisName: 'Mix',
		labelParamId: 'Mixing.Mix.Label.Name',
		meterType: 'Mix',
		levelPickPoint: 'PreFader',
		grPickPoint: 'CompGR',
		stereo: false,
	},
	{
		presetId: 'strip_matrix',
		name: 'Matrix Strip',
		faderParamId: 'Mixing.Matrix.Fader.Level',
		axisName: 'Matrix',
		labelParamId: 'Mixing.Matrix.Label.Name',
		meterType: 'Matrix',
		levelPickPoint: 'PreFader',
		grPickPoint: 'CompGR',
		stereo: false,
	},
	{
		presetId: 'strip_fxbus',
		name: 'FX Bus Strip',
		faderParamId: 'Mixing.FxBus.Fader.Level',
		axisName: 'FxBus',
		labelParamId: 'Mixing.FxBus.Label.Name',
		meterType: 'FxSend',
		levelPickPoint: 'PreFader',
		grPickPoint: null,
		stereo: false,
	},
	{
		presetId: 'strip_fxret',
		name: 'FX Return Strip',
		faderParamId: 'Mixing.FxRtnChannel.Fader.Level',
		axisName: 'FxRtnChannel',
		labelParamId: 'Mixing.FxRtnChannel.Label.Name',
		meterType: 'FxRtnChannel',
		levelPickPoint: 'PreFader',
		grPickPoint: null,
		stereo: true,
	},
	{
		presetId: 'strip_stereo',
		name: 'Stereo L/R Strip',
		faderParamId: 'Mixing.Stereo.Fader.Level',
		axisName: 'Stereo',
		labelParamId: 'Mixing.Stereo.Label.Name',
		meterType: 'Main',
		levelPickPoint: 'PostFader',
		grPickPoint: 'CompGR',
		stereo: true,
	},
]

export type PresetModelConfig = {
	tapTempo: { actionId: string; options: Record<string, number>; isBpm: boolean } | null
	stripConfigs: readonly StripConfig[]
}

type GaugeGeometry = { x: number; width: number }

type MeterKind = 'level' | 'peak' | 'gr'

function meterGauge(
	kind: MeterKind,
	id: string,
	name: string,
	geom: GaugeGeometry,
	valueVar: string,
): SomeButtonGraphicsElement {
	const gr = kind === 'gr'
	return {
		id,
		name,
		type: 'gauge',
		x: geom.x,
		y: 5,
		width: geom.width,
		height: 90,
		value: { isExpression: true, value: `$(local:${valueVar})` },
		min: gr ? 0 : -60,
		max: gr ? -36 : 0,
		origin: gr ? 0 : -60,
		orientation: 'vertical',
		...(gr ? { reverse: true } : {}),
		ringWidth: 20,
		roundedEnds: true,
		fillEnabled: kind !== 'peak',
		multiColour: gr,
		stops: gr ? [{ value: 0, color: 0xff0000, gradient: false }] : GAUGE_STOPS_LEVEL,
		markerEnabled: kind === 'peak',
		...(kind === 'peak' ? { markerColor: 0xffffff, markerWidth: 50 } : {}),
		trackStyle: 'transparent',
		trackAmount: kind === 'level' ? 0 : 10,
		trackWidth: 100,
	}
}

function baseElements(): SomeButtonGraphicsElement[] {
	return [
		{
			id: 'box0',
			name: 'Background',
			type: 'box',
			x: 0,
			y: 0,
			width: 100,
			height: 100,
			color: 0x000000,
			borderWidth: 0,
			borderColor: 0x000000,
			borderPosition: 'inside',
		},
		{
			id: 'fader',
			name: 'Fader',
			type: 'gauge',
			x: 10,
			y: 0,
			width: 62,
			height: 100,
			value: { isExpression: true, value: 'isNumber($(local:f)) ? $(local:f) : -100' },
			min: -60,
			max: 10,
			origin: -60,
			orientation: 'ring',
			startAngle: 220,
			endAngle: 140,
			ringWidth: 15,
			roundedEnds: false,
			fillEnabled: true,
			multiColour: false,
			stops: [{ value: 0, color: 0xffff00, gradient: false }],
			markerEnabled: true,
			markerColor: 0x990000,
			markerWidth: 100,
			trackStyle: 'transparent',
			trackAmount: 0,
			trackWidth: 100,
		},
		{
			id: 'dB',
			name: 'dB',
			type: 'text',
			x: 16,
			y: 40,
			width: 47,
			height: 50,
			text: { isExpression: true, value: "$(local:f) > -100 ? `${toFixed($(local:f),2)}dB` : '-inf'" },
			color: 0xffffff,
			halign: 'center',
			valign: 'center',
			fontsize: 50,
			font: 'companion-sans',
		},
		{
			id: 'chname',
			name: 'Channel Name',
			type: 'text',
			x: 10,
			y: 11,
			width: 62,
			height: 50,
			text: { isExpression: true, value: '$(local:n)' },
			color: 0xffffff,
			halign: 'center',
			valign: 'center',
			fontsize: 50,
			font: 'companion-sans',
		},
	]
}

function stripSteps(cfg: StripConfig): CompanionButtonStepActions<ModuleSchema>[] {
	const faderActionId = `MMIX.${cfg.faderParamId}`
	const axisValue = cfg.stereo ? [1, 2] : { isExpression: true as const, value: '$(local:Channel)' }
	const setLevel = (db: number) => ({
		actionId: faderActionId,
		options: { [cfg.axisName]: axisValue, value: db, relative: false, relative_value: 0, fade_time: 1000 },
	})
	const nudge = (db: number) => ({
		actionId: faderActionId,
		options: { [cfg.axisName]: axisValue, value: db, relative: true, relative_value: db, fade_time: 1000 },
	})
	return PRESS_LEVELS_DB.map((db) => ({
		name: db <= FADER_OFF_STEP ? '-inf dB' : `${db} dB`,
		down: [setLevel(db)],
		up: [],
		rotate_left: [nudge(-ROTATE_STEP_DB)],
		rotate_right: [nudge(ROTATE_STEP_DB)],
	}))
}

type StripSide = { suffix: string; channel: number | { isExpression: true; value: string } }

function stripSides(cfg: StripConfig): StripSide[] {
	if (cfg.stereo) {
		return [
			{ suffix: 'l', channel: 1 },
			{ suffix: 'r', channel: 2 },
		]
	}
	return [{ suffix: '', channel: { isExpression: true, value: '$(local:Channel)' } }]
}

function stripLocalVariables(cfg: StripConfig): CompanionPresetLocalVariable<ModuleSchema['feedbacks']>[] {
	const meterId = `meter.${cfg.meterType}`
	const sides = stripSides(cfg)
	const primary = sides[0].channel
	const vars: CompanionPresetLocalVariable<ModuleSchema['feedbacks']>[] = []
	if (!cfg.stereo)
		vars.push({
			variableType: 'simple',
			variableName: 'Channel',
			headline: 'Choose the channel to show',
			startupValue: 1,
		})
	vars.push({
		variableType: 'feedback',
		variableName: 'n',
		feedbackId: `MMIX.${cfg.labelParamId}`,
		options: { [cfg.axisName]: primary },
	})
	vars.push({
		variableType: 'feedback',
		variableName: 'f',
		feedbackId: `MMIX.${cfg.faderParamId}`,
		options: { [cfg.axisName]: primary },
	})
	for (const side of sides) {
		for (const peakHold of [false, true]) {
			vars.push({
				variableType: 'feedback',
				variableName: `${peakHold ? 'p' : 'm'}${side.suffix}`,
				feedbackId: meterId,
				options: { pickPoint: cfg.levelPickPoint, channel: side.channel, peakHold },
			})
		}
	}
	if (cfg.grPickPoint !== null) {
		vars.push({
			variableType: 'feedback',
			variableName: 'c',
			feedbackId: meterId,
			options: { pickPoint: cfg.grPickPoint, channel: sides[0].channel, peakHold: false },
		})
	}
	return vars
}

function stripElements(cfg: StripConfig): SomeButtonGraphicsElement[] {
	const elements = baseElements()
	const sides = stripSides(cfg)
	const geoms: GaugeGeometry[] = cfg.stereo
		? [
				{ x: 78, width: 4 },
				{ x: 92, width: 4 },
			]
		: [{ x: 83, width: 5 }]
	const grGeom: GaugeGeometry = cfg.stereo ? { x: 85, width: 4 } : { x: 90, width: 5 }
	for (let i = 0; i < sides.length; i++) {
		const idSuffix = sides[i].suffix.toUpperCase()
		const nameSuffix = idSuffix ? ` ${idSuffix}` : ''
		elements.push(meterGauge('level', `level${idSuffix}`, `Level${nameSuffix}`, geoms[i], `m${sides[i].suffix}`))
		elements.push(meterGauge('peak', `peak${idSuffix}`, `Peak${nameSuffix}`, geoms[i], `p${sides[i].suffix}`))
		if (i === 0 && cfg.grPickPoint !== null) elements.push(meterGauge('gr', 'comp', 'Comp', grGeom, 'c'))
	}
	return elements
}

function stripPreset(cfg: StripConfig): CompanionLayeredButtonPresetDefinition<ModuleSchema> {
	return {
		type: 'layered',
		name: cfg.name,
		elements: stripElements(cfg),
		canvas: {
			decoration: ButtonGraphicsDecorationType.FollowDefault,
			showStatusIcons: ButtonGraphicsShowStatusIcons.FollowDefault,
		},
		steps: stripSteps(cfg),
		feedbacks: [],
		localVariables: stripLocalVariables(cfg),
	}
}

function tapTempoPreset(
	actionId: string,
	actionOptions: Record<string, number>,
	feedbackId: string,
	feedbackOptions: Record<string, number>,
	isBpm: boolean,
): CompanionLayeredButtonPresetDefinition<ModuleSchema> {
	const tempoOption = { isExpression: true as const, value: '$(local:Tempo)' }
	const tempoActionOptions = isBpm ? { ...actionOptions, Tempo: tempoOption } : actionOptions
	const tempoFeedbackOptions = isBpm ? { ...feedbackOptions, Tempo: tempoOption } : feedbackOptions

	return {
		type: 'layered',
		name: 'Tap Tempo',
		keywords: ['tap', 'tempo', 'bpm', 'interval'],
		elements: [
			{
				id: 'tap-background',
				name: 'Background',
				type: 'box',
				x: 0,
				y: 0,
				width: 100,
				height: 100,
				color: {
					isExpression: true,
					value: isBpm
						? '$(local:tap) > 0 ? blink(60000 / $(local:tap), 0.1) ? "rgb(255,0,0)" : 0 : 0'
						: 'blink($(local:tap), 0.1) ? "rgb(255,0,0)" : 0',
				},
			},
			{
				id: 'tap-interval',
				name: 'Interval',
				type: 'text',
				x: 0,
				y: 50,
				width: 100,
				height: 50,
				valign: 'center',
				text: {
					isExpression: isBpm,
					value: isBpm ? '$(local:tap) > 0 ? `${toFixed($(local:tap),0)} BPM` : "—"' : '$(local:tap)ms',
				},
			},
			{
				id: 'tap-label',
				name: 'Label',
				type: 'text',
				x: 0,
				y: 0,
				width: 100,
				height: 50,
				valign: 'center',
				text: { isExpression: false, value: 'TAP' },
			},
		],
		canvas: {},
		steps: [
			{
				down: [
					{
						actionId,
						options: {
							...tempoActionOptions,
							value: {
								isExpression: true,
								value: isBpm ? 'toFixed(60000 / $(local:diff),0)' : '$(local:diff)',
							},
							relative: false,
							relative_value: 0,
							fade_time: 1000,
						},
					},
					{
						actionId: 'internal:localVariableSet',
						options: {
							name: 'diff',
							value: {
								isExpression: true,
								value: 'let dt = unixNow() - $(local:time)\ndt < 2400 ? dt : $(local:diff)',
							},
						},
					},
					{
						actionId: 'internal:localVariableSet',
						options: {
							name: 'time',
							value: { isExpression: true, value: 'unixNow()' },
						},
					},
				],
				up: [],
			},
		],
		feedbacks: [],
		localVariables: [
			...(isBpm
				? [
						{ variableType: 'simple' as const, variableName: 'Tempo', startupValue: 1 },
						{
							variableType: 'feedback' as const,
							variableName: 'tap',
							feedbackId,
							options: tempoFeedbackOptions,
						},
					]
				: [
						{
							variableType: 'feedback' as const,
							variableName: 'tap',
							feedbackId,
							options: tempoFeedbackOptions,
						},
					]),
			{ variableType: 'simple', variableName: 'diff', startupValue: 500 },
			{ variableType: 'simple', variableName: 'time', startupValue: 0 },
		],
	}
}

export function UpdatePresets(self: ModuleInstance): void {
	const mixer = self.getMixer()
	if (!mixer) {
		logDetail(logger, 'UpdatePresets: no mixer yet — registering no presets')
		self.setPresetDefinitions([], {})
		return
	}

	const params = mixer.schema.getAllParameters()
	const presets: CompanionPresetDefinitions<ModuleSchema> = {}
	const groups: CompanionPresetGroup<ModuleSchema>[] = []
	const utilityGroups: CompanionPresetGroup<ModuleSchema>[] = []
	const registered: string[] = []

	const modelPresetConfig = mixer.getPresetConfig()
	const tapTempo = modelPresetConfig.tapTempo
	if (
		tapTempo &&
		params.some(
			(param) =>
				param.tag === tapTempo.actionId.split('.')[0] &&
				param.id === tapTempo.actionId.slice(tapTempo.actionId.indexOf('.') + 1),
		)
	) {
		presets.tap_tempo = tapTempoPreset(
			tapTempo.actionId,
			tapTempo.options,
			tapTempo.actionId,
			tapTempo.options,
			tapTempo.isBpm,
		)
		const tapTempoGroup: CompanionPresetGroup<ModuleSchema> = tapTempo.isBpm
			? {
					id: 'section-utilities',
					type: 'template',
					name: 'Tap Tempo',
					presetId: 'tap_tempo',
					templateVariableName: 'Tempo',
					templateValues: [{ name: 'Tap Tempo', value: 1 }],
				}
			: {
					id: 'section-utilities',
					type: 'simple',
					name: 'Tap Tempo',
					presets: ['tap_tempo'],
				}
		utilityGroups.push(tapTempoGroup)
		registered.push(tapTempo.actionId)
	}

	for (const cfg of modelPresetConfig.stripConfigs) {
		const faderParam = params.find((p) => p.tag === 'MMIX' && p.id === cfg.faderParamId)
		if (!faderParam) {
			logDetail(
				logger,
				`UpdatePresets: ${cfg.faderParamId} not in ${mixer.getModelName()} schema — skipping ${cfg.name}`,
			)
			continue
		}
		presets[cfg.presetId] = stripPreset(cfg)
		registered.push(cfg.presetId)

		if (cfg.stereo) {
			groups.push({
				id: `${cfg.presetId}-group`,
				type: 'simple',
				name: cfg.name,
				presets: [cfg.presetId],
			})
		} else {
			groups.push({
				id: `${cfg.presetId}-group`,
				type: 'template',
				name: cfg.name,
				presetId: cfg.presetId,
				templateVariableName: 'Channel',
				templateValues: [{ name: cfg.name, value: 1 }],
			})
		}
	}

	if (registered.length === 0) {
		logDetail(logger, 'UpdatePresets: schema not ready — registering no presets')
		self.setPresetDefinitions([], {})
		return
	}

	const modelName = mixer.getModelName()
	const structure: CompanionPresetSection<ModuleSchema>[] = []
	if (groups.length > 0) {
		structure.push({
			id: `section-${modelName}-strips`,
			name: 'Channel Strips',
			description: 'Layered meter + fader strips. Set the channel on each linked preset.',
			definitions: groups,
		})
	}
	if (utilityGroups.length > 0) {
		structure.push({
			id: `section-${modelName}-utilities`,
			name: 'Utilities',
			description: 'Various functions.',
			definitions: utilityGroups,
		})
	}

	logDetail(logger, `UpdatePresets: registered ${registered.length} presets (${registered.join(', ')})`)
	self.setPresetDefinitions(structure, presets)
}
