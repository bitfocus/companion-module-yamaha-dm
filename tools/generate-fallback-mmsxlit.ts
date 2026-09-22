import { existsSync, readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'

type Cache = Record<string, Record<string, string>>

function argument(name: string): string {
	const index = process.argv.indexOf(name)
	const value = index >= 0 ? process.argv[index + 1] : undefined
	if (!value) throw new Error(`Missing ${name}`)
	return value
}

function replaceIdentity(packet: string, source: string, target: string): string {
	const bytes = Buffer.from(packet, 'hex')
	const sourceBytes = Buffer.from(source, 'ascii')
	const targetBytes = Buffer.from(target, 'ascii')
	for (let offset = 0; offset <= bytes.length - sourceBytes.length; offset++) {
		if (!bytes.subarray(offset, offset + sourceBytes.length).equals(sourceBytes)) continue
		let fieldEnd = offset + sourceBytes.length
		while (fieldEnd < bytes.length && bytes[fieldEnd] === 0) fieldEnd++
		if (targetBytes.length >= fieldEnd - offset) continue
		if (offset > 0 && bytes[offset - 1] !== 0) continue
		bytes.fill(0, offset, fieldEnd)
		targetBytes.copy(bytes, offset)
	}
	return bytes.toString('hex')
}

function main(): void {
	const sourcePath = resolve(argument('--source'))
	const outputPath = resolve(argument('--out'))
	const sourceModel = process.argv.includes('--source-model') ? argument('--source-model') : 'DM3'
	const targetModel = argument('--model')
	if (!existsSync(sourcePath)) throw new Error(`Source cache does not exist: ${sourcePath}`)
	const source = JSON.parse(readFileSync(sourcePath, 'utf8')) as Cache
	const output: Cache = {}
	for (const [tag, variants] of Object.entries(source)) {
		output[tag] = {}
		for (const [hash, packet] of Object.entries(variants)) {
			output[tag][hash] = tag === 'MPRO' ? replaceIdentity(packet, sourceModel, targetModel) : packet
		}
	}
	if (existsSync(outputPath) && !process.argv.includes('--force')) throw new Error(`Output exists: ${outputPath}`)
	writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8')
	console.log(
		`Wrote ${Object.values(output).reduce((n, variants) => n + Object.keys(variants).length, 0)} MMSXLIT blobs to ${outputPath}`,
	)
}

main()
