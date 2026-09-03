import type { ModuleLogger } from '@companion-module/base'

let devModeEnabled = false

export function setDevMode(enabled: boolean): void {
	devModeEnabled = enabled
}

export function isDevMode(): boolean {
	return devModeEnabled
}

export function logDetail(logger: ModuleLogger, msg: string): void {
	if (devModeEnabled) {
		logger.info(msg)
	} else {
		logger.debug(msg)
	}
}

export function logDevOnly(logger: ModuleLogger, msg: string): void {
	if (devModeEnabled) logger.info(msg)
}

export function logDebug(logger: ModuleLogger, msg: string): void {
	if (devModeEnabled) logger.debug(msg)
}
