import * as net from 'node:net'
import { InstanceStatus, createModuleLogger } from '@companion-module/base'
import { logDetail, logDevOnly } from './devMode.js'
import {
	HEADER_LENGTH,
	RR_INITIATOR,
	RR_ACKNOWLEDGER,
	FLAG_HASH_REQUEST,
	FLAG_HASH_REPLY,
	FLAG_COMPLETE_SIGNAL,
	FLAG_PARAMETER_CHANGE,
	FLAG_EEVT_CALL,
	FLAG_LIBRARY_REQUEST,
	FLAG_LIBRARY_ANNOUNCE,
	EEVT_SET_CLIENT_TYPE,
	LOG_KEEPALIVE,
	PARAMETER_CHANGE_MAGIC_MIXER_TO_EDITOR,
} from './protocol.js'
import {
	buildPacket,
	buildRootList,
	buildEevtRequest,
	buildEevtReply,
	buildKeepalivePacket,
	getPacketTag,
	encodeUint8,
	encodeUint16,
	encodeUint32,
	encodeString,
	encodeByteArray,
	splitPackets,
} from './packet.js'
import {
	decodePropsFromPacket,
	propToString,
	extractKey,
	extractValue,
	extractFunctionHash,
	rewriteMmsxlitProductName,
} from './parsing.js'
import { DM, type DmInstanceTypes, ConnectionState } from './DM.js'
import type { InstanceBase } from '@companion-module/base'

const logger = createModuleLogger('EditorServer')

const EDITOR_RECV_TIMEOUT_MS = 10000

function clearCachedEditorClientType(packet: Buffer): Buffer {
	const sanitized = Buffer.from(packet)
	const value = Buffer.from('Editor', 'ascii')
	let offset = sanitized.indexOf(value)
	while (offset !== -1) {
		sanitized.fill(0, offset, offset + value.length)
		offset = sanitized.indexOf(value, offset + value.length)
	}
	return sanitized
}

export type EditorInstanceTypes = DmInstanceTypes

export abstract class EditorServer<TConfig extends DmInstanceTypes> extends DM<TConfig> {
	private editorSyncDirection = 1
	private readonly editorRequestedSubscriptionTags = new Set<string>()
	private readonly editorSubscriptionTags = new Set<string>()
	private libraryAnnouncementsSent = false
	private tcpServer: net.Server | null = null
	private editorSocket: net.Socket | null = null
	private receiveBuffer: Buffer = Buffer.alloc(0)

	constructor(instance: InstanceBase<TConfig>, host: string, port: number) {
		super(instance, host, port)
	}

	protected override getParameterChangeMagic(): number {
		return PARAMETER_CHANGE_MAGIC_MIXER_TO_EDITOR
	}

	public override async connect(): Promise<void> {
		logDetail(logger, `Starting (${this.getModelName()})`)
		this.editorSubscriptionTags.clear()
		this.editorRequestedSubscriptionTags.clear()
		this.libraryAnnouncementsSent = false

		if (!(await this.schemaIndex.loadLatestSchema())) {
			const available = this.schemaIndex.getAvailableFirmwareVersions()
			const message =
				`No module schema is available for ${this.getModelName()} in Editor mode. ` +
				`Available firmware versions: ${available.length > 0 ? available.join(', ') : '(none)'}`
			logger.error(message)
			this.updateStatus(InstanceStatus.ConnectionFailure, message)
			return
		}

		if (this.getMmsxlitPacket('MPRO') === null) {
			logger.error('No MMSXLIT cache — connect to a real mixer first')
			this.updateStatus(InstanceStatus.BadConfig, 'Connect to a real mixer first to cache handshake data')
			return
		}
		for (const fn of this.getModelConfig().functionTags) {
			if (this.getMmsxlitPacket(fn.tag) !== null) this.markMmsxlitAvailable(fn.tag)
		}
		await this.prepareEditorStatus()
		this.updateStatus(InstanceStatus.Connecting, 'Waiting for Editor connection…')
		this.startEditorDiscovery()
		this.startTcpServer()
	}

	public override async disconnect(): Promise<void> {
		logDetail(logger, 'Shutting down')
		this.stopEditorTimers()
		this.stopEditorDiscovery()
		this.editorSocket?.destroy()
		this.editorSocket = null

		await new Promise<void>((resolve) => {
			if (!this.tcpServer) {
				resolve()
				return
			}
			this.tcpServer.close(() => resolve())
			this.tcpServer = null
		})

		this.receiveBuffer = Buffer.alloc(0)
		this.editorSubscriptionTags.clear()
		this.editorRequestedSubscriptionTags.clear()
		this.libraryAnnouncementsSent = false
		this.dataStore.clear()
		this.connected = false
		this.connectionState = ConnectionState.DISCONNECTED
		this.updateStatus(InstanceStatus.Disconnected)
	}

	protected override async openConnection(): Promise<void> {}
	protected override async closeConnection(): Promise<void> {}
	protected async prepareEditorStatus(): Promise<void> {}
	protected startEditorDiscovery(): void {}
	protected stopEditorDiscovery(): void {}
	protected editorWirePacket(packet: Buffer): Buffer {
		return packet
	}
	protected acceptsEditor(_address: string): boolean {
		return true
	}
	protected onEditorSocketConnected(): void {}
	protected handleEditorTransportPacket(_packet: Buffer): boolean {
		return false
	}
	protected override requiresExactFirmwareSchema(): boolean {
		return false
	}
	protected override async sendRaw(packet: Buffer, quiet = false): Promise<void> {
		if (this.editorSocket === null) {
			logger.warn('sendRaw: no Editor connected')
			return
		}
		if (!quiet) {
			logDetail(logger, `→ SENT tag=${getPacketTag(packet)} len=${packet.byteLength}`)
		}
		this.editorSocket.write(this.editorWirePacket(packet))

		if (packet.length >= HEADER_LENGTH + 9) {
			const flag = packet.readUInt16BE(13)
			if (flag === FLAG_PARAMETER_CHANGE) {
				try {
					const tag = getPacketTag(packet)
					const key = extractKey(packet)
					const value = extractValue(packet)
					const meta = this.schemaIndex.lookup(tag, key.collectionIndices, key.arrayIndices, 'sendRaw', quiet)
					if (meta !== null) {
						const path = `${key.functionName}.${meta.path}`
						this.dataStore.set(tag, path, value)
						const lookup = this.schemaIndex.lookupParam(tag, `${key.functionName}.${meta.path}`)
						if (lookup) {
							const feedbackId = `${tag}.${lookup.def.id}` as Extract<keyof TConfig['feedbacks'], string>
							void this.checkFeedbacks(feedbackId)
						} else {
							this.checkAllFeedbacks()
						}
					}
				} catch (err) {
					logger.warn(`sendRaw: failed to pre-write dataStore: ${String(err)}`)
				}
			}
		}
	}

	protected override resetKeepaliveTimer(): void {}
	protected override stopKeepaliveTimer(): void {}

	protected override onPacketReceived(packet: Buffer): void {
		if (this.handleEditorTransportPacket(packet)) return
		if (packet.length >= HEADER_LENGTH + 9) {
			const { tag, flag, rr } = this.readPacketHeader(packet)
			const isKeepAlive =
				tag === 'EEVT' && flag === FLAG_EEVT_CALL && propToString(decodePropsFromPacket(packet)[2]) === 'KeepAlive'
			if (LOG_KEEPALIVE || !isKeepAlive) {
				logger.debug(
					`Editor ← RAW tag=${tag} flag=0x${flag.toString(16).padStart(4, '0')} ` +
						`rr=0x${rr.toString(16)} len=${packet.length}`,
				)
			}
		} else {
			logger.debug(`Editor ← RAW short packet len=${packet.length}`)
		}

		if (this.connectionState === ConnectionState.READY) {
			if (packet.length >= HEADER_LENGTH + 9) {
				const { flag, tag, rr } = this.readPacketHeader(packet)
				if (this.handleCommonReadyPacket(packet)) return
				if (tag === 'MSUP' && flag === 0x0117) {
					logDevOnly(logger, `Editor MSUP bulk update 0x0117 hex=${packet.toString('hex')}`)
				}
				if (flag === FLAG_HASH_REQUEST) {
					this.onEditorHashRequest(tag, packet)
					return
				}
				if (flag === FLAG_COMPLETE_SIGNAL) {
					this.onCompleteSignal(tag, rr)
					return
				}
				if (flag === FLAG_LIBRARY_REQUEST) {
					this.onLibraryRequest(tag)
					return
				}
				logger.debug(
					`Editor post-READY packet not specially handled — logging only, not passed to mixer-mode ` +
						`handling: tag=${tag} flag=0x${flag.toString(16).padStart(4, '0')} ` +
						`len=${packet.length}`,
				)
				return
			}
			logger.warn(`Editor post-READY packet too short to inspect (${packet.length} bytes) — ignoring`)
			return
		}

		if (packet.length < HEADER_LENGTH + 9) return

		const { tag, flag, rr } = this.readPacketHeader(packet)

		logger.debug(
			`Editor → ${tag} flag=0x${flag.toString(16).padStart(4, '0')} rr=0x${rr.toString(16)} len=${packet.length}`,
		)

		if (tag === 'EEVT' && flag === FLAG_EEVT_CALL) {
			this.onEditorEevt(packet)
			return
		}

		switch (flag) {
			case FLAG_HASH_REQUEST:
				this.onEditorHashRequest(tag, packet)
				break
			case FLAG_HASH_REPLY:
				this.onEditorHashReply(tag, packet)
				break
			case FLAG_COMPLETE_SIGNAL:
				break
			case FLAG_PARAMETER_CHANGE:
				this.queue.enqueueIncoming(packet)
				this.processIncomingQueue()
				break
			default:
				logger.debug(`Unhandled handshake flag=0x${flag.toString(16)} tag=${tag}`)
		}
	}

	private onEditorEevt(packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const method = props[2] !== undefined ? propToString(props[2]) : ''
		const args = props[3] !== undefined ? propToString(props[3]) : ''
		const rr = packet[15] ?? 0

		logger.debug(`Editor EEVT method="${method}" args="${args}" rr=0x${rr.toString(16)}`)

		if (method === EEVT_SET_CLIENT_TYPE && rr === RR_INITIATOR) {
			this.editorSubscriptionTags.clear()
			this.editorRequestedSubscriptionTags.clear()
			this.libraryAnnouncementsSent = false
			logDetail(logger, 'SetClientType from Editor — completing handshake')
			const syncMatch = args.match(/(?:^|\s)SYNCDIR:(\d+)(?:\s|$)/)
			if (syncMatch) this.editorSyncDirection = parseInt(syncMatch[1], 10)
			void this.sendRaw(buildEevtReply(packet))
			void this.sendRaw(this.buildMproClientTypePacket('Editor'))

			void this.sendRaw(this.buildMproSyncDirPacket(this.editorSyncDirection))
			void this.sendRaw(buildKeepalivePacket(), !LOG_KEEPALIVE)
			void this.sendRaw(buildEevtRequest('onSetClientType', ''))

			this.enableLibraryUSyncAll()
			void this.sendRaw(
				buildEevtRequest(
					'NotifySyncStatus',
					'SCN0INI:0 SCN0REQ:0 SCN1INI:0 SCN1REQ:0 LIB0INI:0 LIB0REQ:0 LIB1INI:0 LIB1REQ:0 LIB2INI:0 LIB2REQ:0',
				),
			)
			this.connectionState = ConnectionState.READY
			this.connected = true
			this.startKeepaliveSend()
			this.onReady()
			this.scheduleRebuild()
			return
		}

		super.onEevt(packet)
	}

	protected override onCompleteSignal(tag: string, rr: number): void {
		super.onCompleteSignal(tag, rr)
		if (rr !== RR_INITIATOR || tag === 'MPRO' || this.libraryAnnouncementsSent) return

		this.editorSubscriptionTags.add(tag)
		if (
			this.editorRequestedSubscriptionTags.size > 0 &&
			[...this.editorRequestedSubscriptionTags].every((expectedTag) => this.editorSubscriptionTags.has(expectedTag))
		) {
			this.sendLibraryAnnouncements()
		}
	}

	private static readonly LIBRARY_NAMES: Readonly<Record<string, string>> = {
		DS_A: 'SceneUA',
		DS_B: 'SceneUB',
		DL_U: 'LibraryU',
	}

	private onLibraryRequest(tag: string): void {
		const name = EditorServer.LIBRARY_NAMES[tag]
		if (name === undefined) {
			logger.debug(`LibraryRequest from Editor for unrecognized tag ${tag} — no known announce to send`)
			return
		}
		logger.debug(`LibraryRequest from Editor for ${tag} — replying with LibraryAnnounce (${name})`)
		this.sendLibraryAnnouncement(tag, name)
	}

	private sendLibraryAnnouncements(): void {
		this.libraryAnnouncementsSent = true
		for (const [tag, name] of Object.entries(EditorServer.LIBRARY_NAMES)) this.sendLibraryAnnouncement(tag, name)
	}

	private sendLibraryAnnouncement(tag: string, name: string): void {
		void this.sendRaw(
			buildPacket(
				tag,
				buildRootList(FLAG_LIBRARY_ANNOUNCE, RR_INITIATOR, [encodeUint32(0), encodeUint32(0xf0), encodeString(name)]),
			),
		)
	}

	private onEditorHashRequest(tag: string, packet: Buffer): void {
		if (tag !== 'MPRO') this.editorRequestedSubscriptionTags.add(tag)
		const props = decodePropsFromPacket(packet)
		const functionName = props[0] !== undefined ? propToString(props[0]) : tag
		logger.debug(`HashRequest from Editor for ${tag} (${functionName})`)

		const fn = this.getModelConfig().functionTags.find((f) => f.tag === tag)
		const name = fn?.name ?? functionName
		const mmsxlit = this.getMmsxlitPacket(tag)
		if (mmsxlit === null) {
			logger.warn(`No cached MMSXLIT blob for ${tag} — cannot respond to subscription`)
			return
		}
		const hash1 = extractFunctionHash(mmsxlit)
		if (hash1 === null) {
			logger.warn(
				`Cached MMSXLIT blob for ${tag} has no extractable Function Hash — cannot respond to subscription ` +
					`(${mmsxlit.byteLength} bytes)`,
			)
			return
		}
		this.respondToSubscription(tag, name, hash1)
	}

	private onEditorHashReply(tag: string, packet: Buffer): void {
		const props = decodePropsFromPacket(packet)
		const functionName = props[1] !== undefined ? propToString(props[1]) : tag
		const editorHash1 = props[2]?.data ?? Buffer.alloc(16)
		const editorPcHash = props[3]?.data ?? Buffer.alloc(16)

		logger.debug(
			`HashReply from Editor for ${tag} (${functionName}) — completing subscription ` +
				`editorHash1=${editorHash1.toString('hex')} editorPcHash=${editorPcHash.toString('hex')}`,
		)

		void this.sendRaw(
			buildPacket(
				tag,
				buildRootList(FLAG_HASH_REPLY, RR_INITIATOR, [
					encodeUint8(0x00),
					encodeString(functionName),
					encodeByteArray(editorHash1),
					encodeByteArray(editorPcHash),
				]),
			),
		)
		void this.sendRaw(buildPacket(tag, buildRootList(FLAG_COMPLETE_SIGNAL, RR_INITIATOR, [])))
		const mmsxlit = this.getMmsxlitPacket(tag)
		if (mmsxlit) {
			void this.sendRaw(tag === 'MPRO' ? this.prepareMproForEditor(mmsxlit) : mmsxlit)
		}
		void this.sendRaw(buildPacket(tag, buildRootList(FLAG_COMPLETE_SIGNAL, RR_ACKNOWLEDGER, [])))
	}

	private respondToSubscription(tag: string, name: string, hash1: string): void {
		logger.debug(`Responding to ${tag} subscription`)
		void this.sendRaw(
			buildPacket(
				tag,
				buildRootList(FLAG_HASH_REPLY, RR_INITIATOR, [
					encodeUint8(0x00),
					encodeString(name),
					encodeByteArray(Buffer.from(hash1, 'hex')),
					encodeByteArray(Buffer.alloc(16)),
				]),
			),
		)
		void this.sendRaw(buildPacket(tag, buildRootList(FLAG_COMPLETE_SIGNAL, RR_INITIATOR, [])))
		const mmsxlit = this.getMmsxlitPacket(tag)
		if (mmsxlit) {
			void this.sendRaw(tag === 'MPRO' ? this.prepareMproForEditor(mmsxlit) : mmsxlit)
		}
		void this.sendRaw(buildPacket(tag, buildRootList(FLAG_COMPLETE_SIGNAL, RR_ACKNOWLEDGER, [])))
	}

	private prepareMproForEditor(packet: Buffer): Buffer {
		const model = (this.getConfig() as { model?: string }).model || this.getModelName()
		return clearCachedEditorClientType(rewriteMmsxlitProductName(packet, model))
	}

	private buildMproClientTypePacket(value: string): Buffer {
		const colBuf = Buffer.allocUnsafe(5 + 3 * 4)
		colBuf[0] = 0x14
		colBuf.writeUInt32BE(3, 1)
		colBuf.writeUInt32BE(0, 5)
		colBuf.writeUInt32BE(2, 9)
		colBuf.writeUInt32BE(0, 13)
		const arrBuf = Buffer.allocUnsafe(5 + 3 * 4)
		arrBuf[0] = 0x14
		arrBuf.writeUInt32BE(3, 1)
		arrBuf.writeUInt32BE(0, 5)
		arrBuf.writeUInt32BE(0, 9)
		arrBuf.writeUInt32BE(0, 13)
		return buildPacket(
			'MPRO',
			buildRootList(FLAG_PARAMETER_CHANGE, RR_INITIATOR, [
				encodeUint8(0x00),
				encodeString('Property'),
				encodeString('Property'),
				encodeUint16(3),
				colBuf,
				arrBuf,
				encodeUint32(0xa1),
				encodeString(value),
			]),
		)
	}

	private buildMproSyncDirPacket(value: number): Buffer {
		const colBuf = Buffer.allocUnsafe(5 + 3 * 4)
		colBuf[0] = 0x14
		colBuf.writeUInt32BE(3, 1)
		colBuf.writeUInt32BE(0, 5)
		colBuf.writeUInt32BE(2, 9)
		colBuf.writeUInt32BE(1, 13)
		const arrBuf = Buffer.allocUnsafe(5 + 3 * 4)
		arrBuf[0] = 0x14
		arrBuf.writeUInt32BE(3, 1)
		arrBuf.writeUInt32BE(0, 5)
		arrBuf.writeUInt32BE(0, 9)
		arrBuf.writeUInt32BE(0, 13)
		return buildPacket(
			'MPRO',
			buildRootList(FLAG_PARAMETER_CHANGE, RR_INITIATOR, [
				encodeUint8(0x00),
				encodeString('Property'),
				encodeString('Property'),
				encodeUint16(3),
				colBuf,
				arrBuf,
				encodeUint32(0xa1),
				encodeUint32(value),
			]),
		)
	}

	private startTcpServer(): void {
		this.tcpServer = net.createServer((socket) => {
			if (!this.acceptsEditor(socket.remoteAddress ?? '')) {
				socket.destroy()
				return
			}
			if (this.editorSocket !== null) {
				logger.warn(`Second connection rejected from ${socket.remoteAddress ?? '?'}`)
				socket.destroy()
				return
			}

			logDetail(logger, `Editor connected from ${socket.remoteAddress ?? '?'}`)
			this.editorSocket = socket
			this.receiveBuffer = Buffer.alloc(0)
			this.connectionState = ConnectionState.HANDSHAKE_PROPERTY
			this.onEditorSocketConnected()

			socket.on('data', (data: Buffer) => {
				this.resetKeepaliveRecvTimer()
				this.receiveBuffer = Buffer.concat([this.receiveBuffer, data])
				this.drainReceiveBuffer()
			})

			socket.on('close', () => {
				logger.warn('Editor disconnected')
				this.onEditorDisconnected()
			})

			socket.on('error', (err) => {
				logger.error(`Socket error: ${err.message}`)
				this.onEditorDisconnected()
			})

			this.resetKeepaliveRecvTimer()
		})

		this.tcpServer.on('error', (err) => {
			logger.error(`TCP server error: ${err.message}`)
			this.updateStatus(InstanceStatus.ConnectionFailure, err.message)
		})

		this.tcpServer.listen(this.getTcpPort(), () => {
			logDetail(logger, `TCP server listening on port ${this.getTcpPort()}`)
		})
	}

	private onEditorDisconnected(): void {
		this.editorSocket = null
		this.connected = false
		this.connectionState = ConnectionState.DISCONNECTED
		this.stopEditorTimers()
		this.dataStore.clear()
		this.updateStatus(InstanceStatus.Connecting, 'Waiting for Editor connection…')
	}

	private drainReceiveBuffer(): void {
		const result = splitPackets(this.receiveBuffer)
		this.receiveBuffer = result.remainder
		for (const packet of result.packets) this.onPacketReceived(packet)
	}

	private resetKeepaliveRecvTimer(): void {
		this.resetWatchdog(EDITOR_RECV_TIMEOUT_MS, () => {
			logger.warn('No data from Editor — timed out')
			this.editorSocket?.destroy()
		})
	}

	private stopEditorTimers(): void {
		this.resetSelectedChannelRequests()
		this.stopKeepaliveSend()
		this.stopWatchdog()
	}
}
