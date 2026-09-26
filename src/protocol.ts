export const UDP_PORT = 54330

export const TCP_PORT = 50368
export const RIVAGE_TCP_PORT = 49472

export const HEADER_LENGTH = 8

export const KEEPALIVE_TIMEOUT_MS = 20000

export const YSDP_TAG = 'YSDP'
export const YMDP_TAG = 'YMDP'
export const YMDP_DM3_MULTICAST_GROUP = '239.192.0.164'
export const YMDP_DM7_MULTICAST_GROUP = '239.192.0.168'
export const YMDP_MULTICAST_GROUP = YMDP_DM3_MULTICAST_GROUP
export const YMDP_PORT = 50240
export const YMDP_UNICAST_PORT = 50272

export const YSDP_SERVICE = '_ypax-dm'

export const YSDP_STATUS_FULL = 1

export const FLAG_HASH_REQUEST = 0x0101
export const FLAG_COMPLETE_SIGNAL = 0x0104
export const FLAG_HASH_REPLY = 0x0110
export const FLAG_PARAMETER_CHANGE = 0x0111
export const FLAG_MMSXLIT_DUMP = 0x0114
export const FLAG_EEVT_CALL = 0x0301
export const FLAG_LIBRARY_ANNOUNCE = 0x0401
export const FLAG_LIBRARY_REQUEST = 0x0402
export const FLAG_LIBRARY_FILE = 0x0201

export const ROOT_LIST_MARKER = 0x11

export const RR_INITIATOR = 0x01
export const RR_ACKNOWLEDGER = 0x10

export const WIRE_UINT8 = 0x11
export const WIRE_UINT16 = 0x12
export const WIRE_UINT32 = 0x14
export const WIRE_INT8 = 0x21
export const WIRE_INT16 = 0x22
export const WIRE_INT32 = 0x24
export const WIRE_STRING = 0x31

// MMIX 0x0111 parameter-change packets identify the connection role rather
// than the mixer model.
export const PARAMETER_CHANGE_MAGIC_CLIENT_TO_MIXER = 0xa0
export const PARAMETER_CHANGE_MAGIC_MIXER_TO_EDITOR = 0xa1

export const EEVT_KEEPALIVE = 'KeepAlive'
export const EEVT_SET_CLIENT_TYPE = 'SetClientType'
export const EEVT_ON_SET_CLIENT_TYPE = 'onSetClientType'
export const KEEPALIVE_SEND_INTERVAL_MS = 1000
export const YSDP_REBROADCAST_INTERVAL_MS = 5000
export const EEVT_REQUEST_METER = 'RequestMeter'

export const YSDP_HEADER_LENGTH = 6

export const YSDP_VENDOR = 'Yamaha'

export interface FunctionTag {
	tag: string
	name: string
}

export type StereoChoice = { id: number; label: string }

export type ChinfoChannelType =
	| 'none'
	| 'input'
	| 'mix'
	| 'matrix'
	| 'stereo'
	| 'stin'
	| 'fxrtn'
	| 'fxbus'
	| 'input_insert_out'
	| 'usb'
	| 'dca'
	| 'mon'
	| 'cue'
	| 'send_main'
	| 'selected_ch'

export type ChinfoChoice = { id: string; label: string }

export interface ModelConfig {
	functionTags: FunctionTag[]
	hashRequestExtraProps?: boolean
	stereoChoices: readonly StereoChoice[]
	chinfoChoices?: readonly ChinfoChoice[]
}

export const ALL_FUNCTION_TAGS: ReadonlyArray<FunctionTag> = [
	{ tag: 'MMIX', name: 'Mixing' },
	{ tag: 'MPRC', name: 'Processing' },
	{ tag: 'MFX', name: 'FX' },
	{ tag: 'MCST', name: 'ConsoleSetup' },
	{ tag: 'MSUP', name: 'Setup' },
	{ tag: 'MVOL', name: 'Volatile' },
	{ tag: 'MSTS', name: 'Status' },
	{ tag: 'MSCL', name: 'SceneList' },
	{ tag: 'MSCS', name: 'SceneStatus' },
	{ tag: 'MPR', name: 'PremiumRack' },
	{ tag: 'MPSL', name: 'PresetList' },
	{ tag: 'MPSS', name: 'PresetStatus' },
	{ tag: 'MCAL', name: 'Calibration' },
	{ tag: 'MCSS', name: 'ConsoleStatus' },
	{ tag: 'MSEC', name: 'Security' },
	{ tag: 'MSCN', name: 'SceneInfo' },
	{ tag: 'MPRJ', name: 'ProjectInfo' },
	{ tag: 'MDIG', name: 'Diagnostics' },
	{ tag: 'MPST', name: 'PresetInfo' },
	{ tag: 'MSTA', name: 'StaticSetup' },
]

export const FUNCTION_TO_TAG: Readonly<{ [key: string]: string | undefined }> = Object.fromEntries([
	['Property', 'MPRO'],
	...ALL_FUNCTION_TAGS.map((fn) => [fn.name, fn.tag]),
])

export const LOG_KEEPALIVE = false
