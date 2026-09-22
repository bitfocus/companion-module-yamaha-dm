import { createModuleLogger } from '@companion-module/base'
import { logDebug } from './devMode.js'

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
			logDebug(loggerHash1, 'Hash1Cache: no cached hash1 values — will be learned from mixer')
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
			logDebug(loggerHash1, `Hash1Cache: loaded ${this.cache.size} cached hash1 value(s)`)
		} catch (err) {
			loggerHash1.warn(`Hash1Cache: failed to parse cache file: ${String(err)}`)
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
		logDebug(loggerHash1, `Hash1Cache: saved ${this.cache.size} hash1 value(s)`)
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
			logDebug(loggerMmsxlit, 'MmsxlitCache: no cached blobs — will be learned from mixer')
			return
		}
		try {
			const parsed: unknown = JSON.parse(raw)
			if (typeof parsed === 'object' && parsed !== null) {
				for (const [tag, variants] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof variants !== 'object' || variants === null) continue
					const entries = Object.entries(variants as Record<string, unknown>).filter(
						(entry): entry is [string, string] => typeof entry[1] === 'string',
					)
					const latest = entries.at(-1)
					if (latest !== undefined) this.cache.set(tag, new Map([latest]))
				}
			}
			const totalBlobs = [...this.cache.values()].reduce((sum, m) => sum + m.size, 0)
			logDebug(loggerMmsxlit, `MmsxlitCache: loaded ${totalBlobs} cached blob(s) across ${this.cache.size} tag(s)`)
		} catch (err) {
			loggerMmsxlit.warn(`MmsxlitCache: failed to parse cache file: ${String(err)}`)
		}
	}

	public getLatest(tag: string, preferredHash1: string | null = null): Buffer | null {
		const variants = this.cache.get(tag)
		if (!variants || variants.size === 0) return null
		if (preferredHash1 !== null) {
			const preferred = variants.get(preferredHash1)
			if (preferred !== undefined) return Buffer.from(preferred, 'hex')
		}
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
		if (variants.size === 1 && variants.get(hash1) === hex) return
		variants.clear()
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
