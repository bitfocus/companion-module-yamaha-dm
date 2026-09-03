import type { WireValue } from './parsing.js'

export type StoredValue = {
	path: string
	value: WireValue
	tag: string
}

export class DataStore {
	private store: Map<string, StoredValue> = new Map()

	private makeKey(tag: string, path: string): string {
		return `${tag}:${path}`
	}

	public set(tag: string, path: string, value: WireValue): void {
		const key = this.makeKey(tag, path)
		this.store.set(key, { path, value, tag })
	}

	public get(tag: string, path: string): StoredValue | null {
		return this.store.get(this.makeKey(tag, path)) ?? null
	}

	public clear(): void {
		this.store.clear()
	}

	public size(): number {
		return this.store.size
	}
}
