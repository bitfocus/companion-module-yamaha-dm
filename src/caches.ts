import { createModuleLogger } from '@companion-module/base'
import { extractFunctionHash } from './parsing.js'
import { logDebug, logDevOnly } from './devMode.js'

const loggerHash1 = createModuleLogger('Hash1Cache')
const loggerMmsxlit = createModuleLogger('MmsxlitCache')

export interface Hash1CacheStore {
	load: () => string

	save: (hash1Json: string) => void
}

export class Hash1Cache {
	private cache: Map<string, string> = new Map()
	private store: Hash1CacheStore

	constructor(store: Hash1CacheStore) {
		this.store = store
		this.load()
	}

	private load(): void {
		const raw = this.store.load()
		if (!raw) {
			logDebug(loggerHash1, 'Hash1Cache: no cached hash1 values in config — will be learned from mixer')
			return
		}
		try {
			const parsed: unknown = JSON.parse(raw)
			if (typeof parsed === 'object' && parsed !== null) {
				for (const [tag, hash1] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof hash1 === 'string') {
						this.cache.set(tag, hash1)
					}
				}
			}
			logDebug(loggerHash1, `Hash1Cache: loaded ${this.cache.size} cached hash1 value(s) from config`)
		} catch (err) {
			loggerHash1.warn(`Hash1Cache: failed to parse hash1Json from config: ${String(err)}`)
		}
	}

	public get(tag: string): string | null {
		return this.cache.get(tag) ?? null
	}

	public set(tag: string, hash1: string): void {
		if (this.cache.get(tag) === hash1) return
		this.cache.set(tag, hash1)
		const obj = Object.fromEntries(this.cache.entries())
		this.store.save(JSON.stringify(obj))
		logDebug(loggerHash1, `Hash1Cache: saved ${this.cache.size} hash1 value(s) to config`)
	}
}

export interface MmsxlitCacheStore {
	load: () => string

	save: (mmsxlitJson: string) => void
}

export class MmsxlitCache {
	private cache: Map<string, Map<string, string>> = new Map()
	private store: MmsxlitCacheStore

	constructor(store: MmsxlitCacheStore) {
		this.store = store
		this.load()
	}

	private load(): void {
		const raw = this.store.load()
		if (!raw) {
			logDebug(loggerMmsxlit, 'MmsxlitCache: no cached blobs in config — will be learned from mixer')
			return
		}
		try {
			const parsed: unknown = JSON.parse(raw)
			let migratedCount = 0
			if (typeof parsed === 'object' && parsed !== null) {
				for (const [tag, variants] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof variants === 'string') {
						const packet = Buffer.from(variants, 'hex')
						const hash1 = extractFunctionHash(packet) ?? 'legacy'
						const variantMap = new Map<string, string>([[hash1, variants]])
						this.cache.set(tag, variantMap)
						migratedCount++
						continue
					}
					if (typeof variants !== 'object' || variants === null) continue
					const variantMap = new Map<string, string>()
					for (const [hash1, hex] of Object.entries(variants as Record<string, unknown>)) {
						if (typeof hex === 'string') variantMap.set(hash1, hex)
					}
					if (variantMap.size > 0) this.cache.set(tag, variantMap)
				}
			}
			const totalBlobs = [...this.cache.values()].reduce((sum, m) => sum + m.size, 0)
			logDebug(
				loggerMmsxlit,
				`MmsxlitCache: loaded ${totalBlobs} cached blob(s) across ${this.cache.size} tag(s) from config` +
					(migratedCount > 0 ? ` (migrated ${migratedCount} tag(s) from legacy flat format)` : ''),
			)
			if (migratedCount > 0) {
				const obj = Object.fromEntries([...this.cache.entries()].map(([t, m]) => [t, Object.fromEntries(m)]))
				this.store.save(JSON.stringify(obj))
				logDevOnly(loggerMmsxlit, `MmsxlitCache: persisted migration of ${migratedCount} legacy tag(s) to new format`)
			}
		} catch (err) {
			loggerMmsxlit.warn(`MmsxlitCache: failed to parse mmsxlitJson from config: ${String(err)}`)
		}
	}

	public getLatest(tag: string): Buffer | null {
		const variants = this.cache.get(tag)
		if (!variants || variants.size === 0) return null
		const hex = [...variants.values()].at(-1)
		return hex != null ? Buffer.from(hex, 'hex') : null
	}

	public set(tag: string, hash1: string, packet: Buffer): void {
		const hex = packet.toString('hex')
		let variants = this.cache.get(tag)
		if (!variants) {
			variants = new Map()
			this.cache.set(tag, variants)
		}
		if (variants.get(hash1) === hex) return
		variants.set(hash1, hex)
		const obj = Object.fromEntries([...this.cache.entries()].map(([t, m]) => [t, Object.fromEntries(m)]))
		this.store.save(JSON.stringify(obj))
		logDebug(
			loggerMmsxlit,
			`MmsxlitCache: saved blob for ${tag} (hash1=${hash1}, ${packet.byteLength} bytes, ` +
				`${variants.size} variant(s) now cached for this tag)`,
		)
	}
}
