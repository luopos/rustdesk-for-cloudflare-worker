/**
 * Account-isolation regressions for the rendezvous and relay Durable Objects.
 *
 * The legacy suite runs with `ACCOUNT_ISOLATION=0` (see vitest.config.ts). These
 * tests flip the same binding on, seed real account keys/device bindings in D1,
 * and prove that register, punch, ICE, relay and online enumeration cannot cross
 * an account boundary.
 */
import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	accountSigner,
	bindAccountDevice,
	ensureAccountKey,
} from '../src/account-key'
import { hashSessionToken, newSessionToken, SESSION_COOKIE } from '../src/auth'
import { insertSession, insertUser } from '../src/db'
import type { WorkerEnv } from '../src/env'
import {
	bytesToBase64,
	RELAY_DO_NAME,
} from '../src/protocol-utils'
import * as rendezvous from '../src/rendezvous'
import { applySchema } from './schema'

const testEnv = env as WorkerEnv
const RELAY_KEY = 'test-relay-key'
const ORIGINAL_ISOLATION = testEnv.ACCOUNT_ISOLATION

interface Account {
	id: string
	publicKey: string
	/** Access token stored in `sessions`; native PunchHoleRequest/RequestRelay carries it. */
	token: string
}

/**
 * RustDesk HTTP login sends `encode64(raw_uuid)`, while RegisterPk carries the
 * same uuid as raw bytes. Tests must use both forms, not the same text twice.
 */
function deviceUuid(seed: number): Uint8Array {
	const bytes = new Uint8Array(16)
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = (seed * 37 + i * 11) & 0xff
	}
	return bytes
}

function uuidText(raw: Uint8Array): string {
	return bytesToBase64(raw)
}

const UUID_A_RAW = deviceUuid(1)
const UUID_A = uuidText(UUID_A_RAW)
const UUID_A2_RAW = deviceUuid(2)
const UUID_A2 = uuidText(UUID_A2_RAW)
const UUID_B_RAW = deviceUuid(3)
const UUID_B = uuidText(UUID_B_RAW)

interface Client {
	socket: WebSocket
	/** Resolves with the next frame (an empty Uint8Array for heartbeats). */
	next(ms?: number): Promise<Uint8Array>
	closed: Promise<number>
}

function upgradeRequest(path = '/ws/id', cookie?: string): Request {
	return new Request(`https://relay.example.test${path}`, {
		headers: {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
			...(cookie ? { Cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
		},
	})
}

function hbbsStub(): DurableObjectStub {
	return env.HBBS.get(env.HBBS.idFromName('account-transport-hbbs'))
}

function hbbrStub(): DurableObjectStub {
	return env.HBBR.get(env.HBBR.idFromName(RELAY_DO_NAME))
}

async function toBytes(data: unknown): Promise<Uint8Array> {
	if (typeof data === 'string') {
		return new TextEncoder().encode(data)
	}
	if (data instanceof Blob) {
		return new Uint8Array(await data.arrayBuffer())
	}
	return new Uint8Array(data as ArrayBuffer)
}

async function connect(
	stub: DurableObjectStub,
	path = '/ws/id',
	cookie?: string,
): Promise<Client> {
	const response = await stub.fetch(upgradeRequest(path, cookie))
	expect(response.status).toBe(101)
	const socket = response.webSocket as WebSocket
	socket.accept()

	const frames: Promise<Uint8Array>[] = []
	const waiters: ((frame: Promise<Uint8Array>) => void)[] = []
	socket.addEventListener('message', (event) => {
		const frame = toBytes(event.data)
		const waiter = waiters.shift()
		if (waiter) {
			waiter(frame)
		} else {
			frames.push(frame)
		}
	})
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener('close', (event) => resolve(event.code))
	})

	return {
		socket,
		closed,
		next(ms = 2_000) {
			const frame = frames.shift()
			if (frame) {
				return frame
			}
			return new Promise((resolve, reject) => {
				let timer: ReturnType<typeof setTimeout> | undefined
				const waiter = (value: Promise<Uint8Array>): void => {
					if (timer !== undefined) clearTimeout(timer)
					value.then(resolve, reject)
				}
				timer = setTimeout(() => {
					// Do not leave a stale waiter behind: a later frame must be
					// queued for the next `next()` instead of vanishing into a
					// promise that already rejected.
					const index = waiters.indexOf(waiter)
					if (index >= 0) waiters.splice(index, 1)
					reject(new Error('timed out waiting for frame'))
				}, ms)
				waiters.push(waiter)
			})
		},
	}
}

function send(client: Client, union: rendezvous.RendezvousMessage['union']): void {
	client.socket.send(rendezvous.RendezvousMessage.toBinary({ union }))
}

async function receive(client: Client): Promise<rendezvous.RendezvousMessage['union']> {
	return rendezvous.RendezvousMessage.fromBinary(await client.next()).union
}

async function expectNoFrame(client: Client, ms = 200): Promise<void> {
	await expect(client.next(ms)).rejects.toThrow(/timed out/)
}

async function seedAccount(name: string): Promise<Account> {
	const id = crypto.randomUUID()
	const now = Date.now()
	await insertUser(env.DB, {
		id,
		username: `${name}-${id.slice(0, 8)}`,
		display_name: name,
		// These tests never authenticate through the console password path.
		password_hash: 'unused-in-transport-test',
		is_admin: 0,
		created_at: now,
	})
	const token = newSessionToken()
	await insertSession(env.DB, {
		token_hash: await hashSessionToken(token),
		user_id: id,
		created_at: now,
		expires_at: now + 3_600_000,
		user_agent: 'account-transport-test',
	})
	return {
		id,
		publicKey: await ensureAccountKey(testEnv, id),
		token,
	}
}

async function bind(account: Account, peerId: string, uuid: string): Promise<void> {
	await bindAccountDevice(testEnv, account.id, peerId, uuid)
}

async function register(
	stub: DurableObjectStub,
	peerId: string,
	uuid: Uint8Array,
	pkFill = 7,
): Promise<Client> {
	const client = await connect(stub)
	send(client, {
		oneofKind: 'registerPk',
		registerPk: rendezvous.RegisterPk.create({
			id: peerId,
			uuid,
			pk: new Uint8Array(32).fill(pkFill),
		}),
	})
	const reply = await receive(client)
	expect(reply.oneofKind).toBe('registerPkResponse')
	if (reply.oneofKind === 'registerPkResponse') {
		expect(reply.registerPkResponse.result).toBe(rendezvous.RegisterPkResponse_Result.OK)
	}
	return client
}

async function registerRejected(
	stub: DurableObjectStub,
	peerId: string,
	uuid: Uint8Array,
): Promise<{ result: rendezvous.RegisterPkResponse_Result; client: Client }> {
	const client = await connect(stub)
	send(client, {
		oneofKind: 'registerPk',
		registerPk: rendezvous.RegisterPk.create({
			id: peerId,
			uuid,
			pk: new Uint8Array(32).fill(9),
		}),
	})
	const reply = await receive(client)
	expect(reply.oneofKind).toBe('registerPkResponse')
	const result = reply.oneofKind === 'registerPkResponse'
		? reply.registerPkResponse.result
		: rendezvous.RegisterPkResponse_Result.OK
	// NOT_DEPLOYED is the native "sign in / bind this device first" signal. It
	// must not close the socket, otherwise the client reconnect loop hammers D1.
	expect(result).toBe(rendezvous.RegisterPkResponse_Result.NOT_DEPLOYED)
	expect(client.socket.readyState).toBe(WebSocket.OPEN)
	return { result, client }
}

function punchRequest(
	id: string,
	licenceKey: string,
	token = '',
	overrides: Partial<rendezvous.PunchHoleRequest> = {},
): rendezvous.RendezvousMessage['union'] {
	return {
		oneofKind: 'punchHoleRequest',
		punchHoleRequest: rendezvous.PunchHoleRequest.create({
			id,
			licenceKey,
			token,
			...overrides,
		}),
	}
}

function relayRequest(
	uuid: string,
	licenceKey: string,
	id: string,
	token = '',
): Uint8Array {
	return rendezvous.RendezvousMessage.toBinary({
		union: {
			oneofKind: 'requestRelay',
			requestRelay: rendezvous.RequestRelay.create({
				id,
				uuid,
				socketAddr: new Uint8Array(16),
				relayServer: '',
				secure: true,
				licenceKey,
				token,
			}),
		},
	})
}

/**
 * The controller's native `request_relay()` frame: it carries the access token
 * and the caller's `secure` flag. Distinct from `relayRequest()`, which is what
 * an endpoint writes to hbbr after the rendezvous step.
 */
function nativeRelayRequest(
	id: string,
	uuid: string,
	token: string,
	secure: boolean,
): rendezvous.RendezvousMessage['union'] {
	return {
		oneofKind: 'requestRelay',
		requestRelay: rendezvous.RequestRelay.create({
			id,
			uuid,
			token,
			secure,
			relayServer: 'relay.example.test',
		}),
	}
}

async function allocateRelay(
	stub: DurableObjectStub,
	account: Account,
	uuid: string,
	targetId: string,
	targetUuid: string,
): Promise<boolean> {
	const rpc = stub as unknown as {
		registerRelayAllocation(
			accountId: string,
			uuid: string,
			targetId: string,
			targetUuid: string,
		): Promise<boolean>
	}
	return rpc.registerRelayAllocation(account.id, uuid, targetId, targetUuid)
}

async function assertSignedBy(
	signed: Uint8Array,
	signerAccount: Account,
	peerId: string,
	pkFill: number,
): Promise<void> {
	expect(signed.length).toBeGreaterThan(64)
	const signer = await accountSigner(testEnv, signerAccount.id)
	expect(await signer.verify(signed)).toBe(true)
	const idPk = rendezvous.IdPk.fromBinary(signed.subarray(64))
	expect(idPk.id).toBe(peerId)
	expect(bytesToBase64(idPk.pk)).toBe(bytesToBase64(new Uint8Array(32).fill(pkFill)))
}

beforeEach(async () => {
	await reset()
	await applySchema()
	testEnv.ACCOUNT_ISOLATION = '1'
})

afterEach(async () => {
	testEnv.ACCOUNT_ISOLATION = ORIGINAL_ISOLATION
	await reset()
})

describe('registerPk is bound to the logged-in device', () => {
	it('accepts only the exact peer id + uuid binding and persists the tenant', async () => {
		const alice = await seedAccount('reg-alice')
		const bob = await seedAccount('reg-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()

		const device = await register(stub, 'dev-a', UUID_A_RAW)
		const accountId = await runInDurableObject(stub, (instance) => {
			const sessions = (instance as unknown as {
				sessions: Map<string, { accountId: string }>
			}).sessions
			return sessions.get('dev-a')?.accountId
		})
		expect(accountId).toBe(alice.id)
		// Hibernation rebuilds sessions from the socket attachment, so the
		// tenant must be written there, not only kept in the in-memory map.
		const attachments = await runInDurableObject(stub, (_instance, state) =>
			state.getWebSockets().map((socket) => socket.deserializeAttachment() as {
				kind?: string
				id?: string
				accountId?: string
			}))
		expect(attachments.some((attachment) =>
			attachment.kind === 'session'
			&& attachment.id === 'dev-a'
			&& attachment.accountId === alice.id)).toBe(true)

		// An unbound device may register (native clients connect before login),
		// but it gets no tenant until a punch resolves account_devices.
		await register(stub, 'ghost-device', deviceUuid(9))
		const unboundAccount = await runInDurableObject(stub, (instance) => {
			const sessions = (instance as unknown as {
				sessions: Map<string, { accountId: string }>
			}).sessions
			return sessions.get('ghost-device')?.accountId
		})
		expect(unboundAccount).toBe('')

		await registerRejected(stub, 'dev-a', UUID_B_RAW)
		// Knowing another account's peer id is not enough to register it.
		await registerRejected(stub, 'dev-b', UUID_A_RAW)

		// The legitimate device still owns the id after the failed attempts.
		expect(device.socket.readyState).toBe(WebSocket.OPEN)
	})

	it('lets a freshly logged-in uuid replace a stale session for the same account', async () => {
		const alice = await seedAccount('rebind-alice')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		const oldSession = await register(stub, 'dev-a', UUID_A_RAW)

		// Re-login on the same peer id updates account_devices.uuid; the old hbbs
		// session is now stale and must be replaceable by the new uuid.
		await bind(alice, 'dev-a', UUID_A2)
		const fresh = await register(stub, 'dev-a', UUID_A2_RAW)
		expect(await oldSession.closed).toBe(4009)
		expect(fresh.socket.readyState).toBe(WebSocket.OPEN)

		const stored = await runInDurableObject(stub, (instance) => {
			const sessions = (instance as unknown as {
				sessions: Map<string, { uuid: string; accountId: string }>
			}).sessions
			return sessions.get('dev-a') ?? null
		})
		expect(stored).toMatchObject({ uuid: UUID_A2, accountId: alice.id })
	})
})

describe('punch authentication is scoped to the account key', () => {
	it('rejects global keys, foreign keys and cross-account targets', async () => {
		const alice = await seedAccount('punch-alice')
		const bob = await seedAccount('punch-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()
		const targetA = await register(stub, 'dev-a', UUID_A_RAW)
		await register(stub, 'dev-b', UUID_B_RAW, 8)

		const globalKey = await connect(stub)
		send(globalKey, punchRequest('dev-a', RELAY_KEY, alice.token))
		const globalReply = await receive(globalKey)
		expect(globalReply.oneofKind).toBe('punchHoleResponse')
		if (globalReply.oneofKind === 'punchHoleResponse') {
			expect(globalReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH)
		}
		await expectNoFrame(targetA)

		const foreignKey = await connect(stub)
		send(foreignKey, punchRequest('dev-a', bob.publicKey, bob.token))
		const foreignReply = await receive(foreignKey)
		expect(foreignReply.oneofKind).toBe('punchHoleResponse')
		if (foreignReply.oneofKind === 'punchHoleResponse') {
			// The target exists, but not inside the requester's account. Answering
			// "ID not found" avoids confirming a foreign device is online.
			expect(foreignReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST)
		}
		await expectNoFrame(targetA)

		const foreignTarget = await connect(stub)
		send(foreignTarget, punchRequest('dev-b', alice.publicKey, alice.token))
		const foreignTargetReply = await receive(foreignTarget)
		expect(foreignTargetReply.oneofKind).toBe('punchHoleResponse')
		if (foreignTargetReply.oneofKind === 'punchHoleResponse') {
			expect(foreignTargetReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST)
		}

		const controller = await connect(stub)
		send(controller, punchRequest('dev-a', alice.publicKey, alice.token))
		const toController = await receive(controller)
		const toTarget = await receive(targetA)
		expect(toController.oneofKind).toBe('relayResponse')
		expect(toTarget.oneofKind).toBe('requestRelay')
		if (toController.oneofKind === 'relayResponse') {
			const pk = toController.relayResponse.union.oneofKind === 'pk'
				? toController.relayResponse.union.pk
				: new Uint8Array(0)
			await assertSignedBy(pk, alice, 'dev-a', 7)
			const bobSigner = await accountSigner(testEnv, bob.id)
			expect(await bobSigner.verify(pk)).toBe(false)
		}

		// A login that rebinds the uuid makes the old hbbs session stale until it
		// re-registers; punching it must not answer the wrong device identity.
		await bind(alice, 'dev-a', UUID_A2)
		const stale = await connect(stub)
		send(stale, punchRequest('dev-a', alice.publicKey, alice.token))
		const staleReply = await receive(stale)
		expect(staleReply.oneofKind).toBe('punchHoleResponse')
		if (staleReply.oneofKind === 'punchHoleResponse') {
			expect(staleReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.OFFLINE)
		}
		await expectNoFrame(targetA)
	})

	it('requires a cookie or access token, not just the public account key', async () => {
		const alice = await seedAccount('auth-alice')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		const targetA = await register(stub, 'dev-a', UUID_A_RAW)

		const bare = await connect(stub)
		send(bare, punchRequest('dev-a', alice.publicKey))
		const bareReply = await receive(bare)
		expect(bareReply.oneofKind).toBe('punchHoleResponse')
		if (bareReply.oneofKind === 'punchHoleResponse') {
			expect(bareReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH)
		}
		await expectNoFrame(targetA)

		const forged = await connect(stub)
		send(forged, punchRequest('dev-a', alice.publicKey, 'not-a-session'))
		const forgedReply = await receive(forged)
		expect(forgedReply.oneofKind).toBe('punchHoleResponse')
		if (forgedReply.oneofKind === 'punchHoleResponse') {
			expect(forgedReply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH)
		}
		await expectNoFrame(targetA)

		// Native path: access token in PunchHoleRequest.
		const native = await connect(stub)
		send(native, punchRequest('dev-a', alice.publicKey, alice.token))
		expect((await receive(native)).oneofKind).toBe('relayResponse')
		expect((await receive(targetA)).oneofKind).toBe('requestRelay')

		// Browser path: session cookie at upgrade, no token in the message.
		const browser = await connect(stub, '/ws/id', alice.token)
		send(browser, punchRequest('dev-a', alice.publicKey))
		expect((await receive(browser)).oneofKind).toBe('relayResponse')
		expect((await receive(targetA)).oneofKind).toBe('requestRelay')
	})

	it('rejects a registered requester that presents another account key', async () => {
		const alice = await seedAccount('requester-alice')
		const bob = await seedAccount('requester-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()
		const targetA = await register(stub, 'dev-a', UUID_A_RAW)
		const requesterB = await register(stub, 'dev-b', UUID_B_RAW, 8)

		send(requesterB, punchRequest('dev-a', alice.publicKey, alice.token))
		const reply = await receive(requesterB)
		expect(reply.oneofKind).toBe('punchHoleResponse')
		if (reply.oneofKind === 'punchHoleResponse') {
			expect(reply.punchHoleResponse.failure)
				.toBe(rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH)
		}
		await expectNoFrame(targetA)
	})
})

describe('WebRTC signalling validates the target and the sender', () => {
	it('drops PunchHoleSent/RelayResponse/ICE from another tenant and accepts the target', async () => {
		const alice = await seedAccount('rtc-alice')
		const bob = await seedAccount('rtc-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()
		const targetA = await register(stub, 'dev-a', UUID_A_RAW)
		const targetB = await register(stub, 'dev-b', UUID_B_RAW, 8)

		const controller = await connect(stub)
		const offer = 'offer'
		send(controller, punchRequest('dev-a', alice.publicKey, alice.token, { webrtcSdpOffer: offer }))
		const forwarded = await receive(targetA)
		expect(forwarded.oneofKind).toBe('punchHole')
		if (forwarded.oneofKind !== 'punchHole') throw new Error('missing punchHole')
		const route = forwarded.punchHole.socketAddr
		expect(route.length).toBeGreaterThan(0)
		// The punch route itself must survive hibernation with its tenant and
		// the target uuid it was authorized for.
		const punchAttachment = await runInDurableObject(stub, (_instance, state) => {
			const found = state.getWebSockets()
				.map((socket) => socket.deserializeAttachment() as {
					kind?: string
					accountId?: string
					targetUuid?: string
				})
				.find((attachment) => attachment.kind === 'punch')
			return found ?? null
		})
		expect(punchAttachment?.accountId).toBe(alice.id)
		expect(punchAttachment?.targetUuid).toBe(UUID_A)

		// A registered socket from account B cannot answer account A's route.
		send(targetB, {
			oneofKind: 'punchHoleSent',
			punchHoleSent: rendezvous.PunchHoleSent.create({
				socketAddr: route,
				id: 'dev-b',
				webrtcSdpAnswer: 'forged-answer',
			}),
		})
		await expectNoFrame(controller)

		// The native answerer uses a fresh connection; id + route identify it.
		const answerer = await connect(stub)
		send(answerer, {
			oneofKind: 'punchHoleSent',
			punchHoleSent: rendezvous.PunchHoleSent.create({
				socketAddr: route,
				id: 'dev-a',
				webrtcSdpAnswer: 'answer',
			}),
		})
		const answer = await receive(controller)
		expect(answer.oneofKind).toBe('punchHoleResponse')
		if (answer.oneofKind === 'punchHoleResponse') {
			expect(answer.punchHoleResponse.webrtcSdpAnswer).toBe('answer')
			await assertSignedBy(answer.punchHoleResponse.pk, alice, 'dev-a', 7)
		}

		// Native RelayResponse answers leave `id` empty; a foreign socket still
		// cannot use that to inject an answer into account A's route.
		send(targetB, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: route,
				webrtcSdpAnswer: 'forged-relay-answer',
			}),
		})
		await expectNoFrame(controller)

		const relayAnswerer = await connect(stub)
		send(relayAnswerer, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: route,
				webrtcSdpAnswer: 'relay-answer',
			}),
		})
		const relayAnswer = await receive(controller)
		expect(relayAnswer.oneofKind).toBe('punchHoleResponse')
		if (relayAnswer.oneofKind === 'punchHoleResponse') {
			expect(relayAnswer.punchHoleResponse.webrtcSdpAnswer).toBe('relay-answer')
			await assertSignedBy(relayAnswer.punchHoleResponse.pk, alice, 'dev-a', 7)
		}

		// Answerer -> controller candidates carry the route address.
		send(targetB, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				socketAddr: route,
				id: 'dev-b',
				candidate: 'candidate:forged',
			}),
		})
		await expectNoFrame(controller)

		send(relayAnswerer, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				socketAddr: route,
				candidate: 'candidate:answerer',
			}),
		})
		const answererIce = await receive(controller)
		expect(answererIce.oneofKind).toBe('iceCandidate')
		if (answererIce.oneofKind === 'iceCandidate') {
			expect(answererIce.iceCandidate.candidate).toBe('candidate:answerer')
		}

		// Controller -> target candidates must come back on the punch socket and
		// name a target in the same account.
		send(controller, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				id: 'dev-b',
				candidate: 'candidate:cross-tenant',
			}),
		})
		await expectNoFrame(targetB)

		send(controller, {
			oneofKind: 'iceCandidate',
			iceCandidate: rendezvous.IceCandidate.create({
				id: 'dev-a',
				candidate: 'candidate:same-tenant',
			}),
		})
		const targetIce = await receive(targetA)
		expect(targetIce.oneofKind).toBe('iceCandidate')
		if (targetIce.oneofKind === 'iceCandidate') {
			expect(targetIce.iceCandidate.candidate).toBe('candidate:same-tenant')
		}
	})
})

describe('native relay acknowledgements', () => {
	it('does not reject the id/uuid-less RelayResponse a native target sends', async () => {
		const alice = await seedAccount('ack-alice')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		await register(stub, 'dev-a', UUID_A_RAW)

		// create_relay(initiate=false) sets only socket_addr/version; id, uuid
		// and relay_server stay empty. There is nothing to forward, but the
		// socket must not be treated as a cross-tenant violation.
		const ack = await connect(stub)
		send(ack, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: new Uint8Array(16).fill(3),
				version: '1.5.3',
			}),
		})
		await new Promise((resolve) => setTimeout(resolve, 150))
		expect(ack.socket.readyState).toBe(WebSocket.OPEN)
		await expectNoFrame(ack, 100)
	})
})

describe('online enumeration and the internal peers endpoint', () => {
	it('onlineRequest only reveals sessions in the requester account', async () => {
		const alice = await seedAccount('online-alice')
		const bob = await seedAccount('online-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()
		const targetA = await register(stub, 'dev-a', UUID_A_RAW)
		const targetB = await register(stub, 'dev-b', UUID_B_RAW, 8)

		// A registered device with a matching binding may query its tenant.
		send(targetA, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'dev-a',
				peers: ['dev-a', 'dev-b', 'missing-device'],
			}),
		})
		const replyA = await receive(targetA)
		expect(replyA.oneofKind).toBe('onlineResponse')
		if (replyA.oneofKind === 'onlineResponse') {
			expect([...replyA.onlineResponse.states]).toEqual([0x80])
		}

		send(targetB, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'dev-b',
				peers: ['dev-a', 'dev-b'],
			}),
		})
		const replyB = await receive(targetB)
		expect(replyB.oneofKind).toBe('onlineResponse')
		if (replyB.oneofKind === 'onlineResponse') {
			expect([...replyB.onlineResponse.states]).toEqual([0x40])
		}

		// A cookie-authenticated browser socket may query its own tenant even if
		// it lies about req.id.
		const browser = await connect(stub, '/ws/id', alice.token)
		send(browser, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'dev-b',
				peers: ['dev-a', 'dev-b'],
			}),
		})
		const replyBrowser = await receive(browser)
		expect(replyBrowser.oneofKind).toBe('onlineResponse')
		if (replyBrowser.oneofKind === 'onlineResponse') {
			expect([...replyBrowser.onlineResponse.states]).toEqual([0x80])
		}

		// A native client queries online states on a fresh socket with no token.
		// Its own id is already bound, so it can learn states inside that tenant,
		// but never across tenants.
		const native = await connect(stub)
		send(native, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'dev-a',
				peers: ['dev-a', 'dev-b'],
			}),
		})
		const replyNative = await receive(native)
		expect(replyNative.oneofKind).toBe('onlineResponse')
		if (replyNative.oneofKind === 'onlineResponse') {
			expect([...replyNative.onlineResponse.states]).toEqual([0x80])
		}

		// An id with no binding cannot turn a self-reported string into a tenant.
		const spoof = await connect(stub)
		send(spoof, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'unbound-device',
				peers: ['dev-a', 'dev-b'],
			}),
		})
		const replySpoof = await receive(spoof)
		expect(replySpoof.oneofKind).toBe('onlineResponse')
		if (replySpoof.oneofKind === 'onlineResponse') {
			expect([...replySpoof.onlineResponse.states]).toEqual([0])
		}
	})

	it('onlineRequest and /peers adopt a session that registered before binding', async () => {
		const alice = await seedAccount('online-lazy')
		const stub = hbbsStub()
		// Real clients register first and only bind after the user signs in.
		const target = await register(stub, 'dev-a', UUID_A_RAW)
		expect(target).toBeTruthy()
		await bind(alice, 'dev-a', UUID_A)

		const native = await connect(stub)
		send(native, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'dev-a',
				peers: ['dev-a'],
			}),
		})
		const reply = await receive(native)
		expect(reply.oneofKind).toBe('onlineResponse')
		if (reply.oneofKind === 'onlineResponse') {
			expect([...reply.onlineResponse.states]).toEqual([0x80])
		}

		const peersResponse = await stub.fetch(
			`https://hbbs.internal/peers?userId=${encodeURIComponent(alice.id)}`,
		)
		const peersBody = await peersResponse.json() as { peers: { id: string }[] }
		expect(peersBody.peers.map((peer) => peer.id)).toEqual(['dev-a'])
	})

	it('internal /peers requires userId and only returns that account', async () => {
		const alice = await seedAccount('peers-alice')
		const bob = await seedAccount('peers-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbsStub()
		await register(stub, 'dev-a', UUID_A_RAW)
		await register(stub, 'dev-b', UUID_B_RAW, 8)

		const aliceResponse = await stub.fetch(
			`https://hbbs.internal/peers?userId=${encodeURIComponent(alice.id)}`,
		)
		const aliceBody = await aliceResponse.json() as { peers: { id: string }[] }
		expect(aliceBody.peers.map((peer) => peer.id)).toEqual(['dev-a'])

		const bobResponse = await stub.fetch(
			`https://hbbs.internal/peers?userId=${encodeURIComponent(bob.id)}`,
		)
		const bobBody = await bobResponse.json() as { peers: { id: string }[] }
		expect(bobBody.peers.map((peer) => peer.id)).toEqual(['dev-b'])

		const noUser = await stub.fetch('https://hbbs.internal/peers')
		const noUserBody = await noUser.json() as { peers: { id: string }[] }
		expect(noUserBody.peers).toEqual([])
	})
})

describe('relay pairing is namespaced by account', () => {
	for (const acceptorFirst of [false, true]) {
		it(`pairs native tokenless endpoints with ${acceptorFirst ? 'acceptor' : 'controller'} arriving first`, async () => {
			const alice = await seedAccount('relay-native')
			await bind(alice, 'dev-a', UUID_A)
			const stub = hbbrStub()
			const uuid = `native-${crypto.randomUUID()}`
			await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)
			const controller = await connect(stub, '/ws/relay')
			const acceptor = await connect(stub, '/ws/relay')
			const first = acceptorFirst ? acceptor : controller
			const second = acceptorFirst ? controller : acceptor
			first.socket.send(relayRequest(uuid, alice.publicKey, acceptorFirst ? '' : 'dev-a'))
			first.socket.send(new TextEncoder().encode('FIRST-BUFFERED'))
			second.socket.send(relayRequest(uuid, alice.publicKey, acceptorFirst ? 'dev-a' : ''))
			expect(new TextDecoder().decode(await second.next())).toBe('FIRST-BUFFERED')
			second.socket.send(new TextEncoder().encode('REPLY'))
			expect(new TextDecoder().decode(await first.next())).toBe('REPLY')

			// Re-registering the same allocation must not replenish either role.
			await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)
			for (const id of ['dev-a', '']) {
				const replay = await connect(stub, '/ws/relay')
				replay.socket.send(relayRequest(uuid, alice.publicKey, id))
				expect(await replay.closed).toBe(4001)
			}
		})
	}

	it('does not consume a valid ticket for a wrong target or explicit invalid token', async () => {
		const alice = await seedAccount('relay-ticket-validation')
		await bind(alice, 'dev-a', UUID_A)
		await bind(alice, 'dev-other', UUID_A2)
		const stub = hbbrStub()
		const uuid = `validate-${crypto.randomUUID()}`
		await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)
		for (const [id, token] of [['dev-other', ''], ['dev-a', 'invalid-session-token']]) {
			const rejected = await connect(stub, '/ws/relay')
			rejected.socket.send(relayRequest(uuid, alice.publicKey, id!, token!))
			expect(await rejected.closed).toBe(4001)
		}
		const controller = await connect(stub, '/ws/relay')
		const acceptor = await connect(stub, '/ws/relay')
		controller.socket.send(relayRequest(uuid, alice.publicKey, 'dev-a'))
		acceptor.socket.send(relayRequest(uuid, alice.publicKey, ''))
		controller.socket.send(new TextEncoder().encode('VALID-AFTER-REJECTION'))
		expect(new TextDecoder().decode(await acceptor.next())).toBe('VALID-AFTER-REJECTION')
	})

	it('rejects ticket target changes and tickets issued before device rebinding', async () => {
		const alice = await seedAccount('relay-rebind')
		await bind(alice, 'dev-a', UUID_A)
		await bind(alice, 'dev-other', UUID_A2)
		const stub = hbbrStub()
		const uuid = `rebind-${crypto.randomUUID()}`
		await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)
		expect(await allocateRelay(stub, alice, uuid, 'dev-other', UUID_A2)).toBe(false)
		expect(await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A2)).toBe(false)
		await bind(alice, 'dev-a', UUID_A2)
		for (const id of ['dev-a', '']) {
			const rejected = await connect(stub, '/ws/relay')
			rejected.socket.send(relayRequest(uuid, alice.publicKey, id))
			expect(await rejected.closed).toBe(4001)
		}
	})

	it('pairs the full classic non-WebRTC punch relay path', async () => {
		const alice = await seedAccount('classic-relay-full-path')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		const target = await register(stub, 'dev-a', UUID_A_RAW)
		const controller = await connect(stub)

		send(controller, punchRequest('dev-a', alice.publicKey, alice.token))
		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
		if (reply.oneofKind !== 'relayResponse') throw new Error('missing relay response')
		const uuid = reply.relayResponse.uuid
		expect(uuid).toBeTruthy()
		const targetRequest = await receive(target)
		expect(targetRequest.oneofKind).toBe('requestRelay')
		if (targetRequest.oneofKind === 'requestRelay') {
			expect(targetRequest.requestRelay.uuid).toBe(uuid)
		}

		const relayController = await connect(hbbrStub(), '/ws/relay')
		relayController.socket.send(relayRequest(uuid, alice.publicKey, 'dev-a'))
		const relayAcceptor = await connect(hbbrStub(), '/ws/relay')
		relayAcceptor.socket.send(relayRequest(uuid, alice.publicKey, ''))
		relayController.socket.send(new TextEncoder().encode('CLASSIC-RELAY-PATH'))
		expect(new TextDecoder().decode(await relayAcceptor.next())).toBe('CLASSIC-RELAY-PATH')
	})

	it('pairs the full native non-WebRTC relay request path', async () => {
		const alice = await seedAccount('native-relay-full-path')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		const target = await register(stub, 'dev-a', UUID_A_RAW)
		const controller = await connect(stub)
		const uuid = `native-${crypto.randomUUID()}`

		// The controller calls request_relay() with secure=false (no signed id).
		// hbbs must forward that flag unchanged; forcing true makes the target
		// wait for a PublicKey the controller will never send.
		send(controller, nativeRelayRequest('dev-a', uuid, alice.token, false))
		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
		if (reply.oneofKind !== 'relayResponse') throw new Error('missing relay response')
		expect(reply.relayResponse.refuseReason).toBe('')
		expect(reply.relayResponse.uuid).toBe(uuid)
		const targetRequest = await receive(target)
		expect(targetRequest.oneofKind).toBe('requestRelay')
		if (targetRequest.oneofKind === 'requestRelay') {
			expect(targetRequest.requestRelay.uuid).toBe(uuid)
			expect(targetRequest.requestRelay.secure).toBe(false)
		}

		const relayController = await connect(hbbrStub(), '/ws/relay')
		relayController.socket.send(relayRequest(uuid, alice.publicKey, 'dev-a'))
		const relayAcceptor = await connect(hbbrStub(), '/ws/relay')
		relayAcceptor.socket.send(relayRequest(uuid, alice.publicKey, ''))
		relayController.socket.send(new TextEncoder().encode('NATIVE-RELAY-PATH'))
		expect(new TextDecoder().decode(await relayAcceptor.next())).toBe('NATIVE-RELAY-PATH')
		relayAcceptor.socket.send(new TextEncoder().encode('NATIVE-RELAY-REPLY'))
		expect(new TextDecoder().decode(await relayController.next())).toBe('NATIVE-RELAY-REPLY')
	})

	it('pipelines the identity frame right after RequestRelay without closing', async () => {
		const alice = await seedAccount('relay-pipelined-identity')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbrStub()
		const uuid = `pipelined-${crypto.randomUUID()}`
		await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)

		const initiator = await connect(stub, '/ws/relay')
		initiator.socket.send(relayRequest(uuid, alice.publicKey, 'dev-a'))
		// A native endpoint immediately follows its relay handshake with a
		// SignedId frame on the same stream, before hbbr finished the async
		// ticket/D1 checks. This used to be decoded as a second rendezvous
		// handshake and closed with 1003 "unsupported relay handshake".
		initiator.socket.send(new TextEncoder().encode('SIGNED-ID-FRAME'))

		const acceptor = await connect(stub, '/ws/relay')
		acceptor.socket.send(relayRequest(uuid, alice.publicKey, ''))
		expect(new TextDecoder().decode(await acceptor.next())).toBe('SIGNED-ID-FRAME')
		acceptor.socket.send(new TextEncoder().encode('PUBLIC-KEY-FRAME'))
		expect(new TextDecoder().decode(await initiator.next())).toBe('PUBLIC-KEY-FRAME')
		expect(initiator.socket.readyState).toBe(WebSocket.OPEN)
		expect(acceptor.socket.readyState).toBe(WebSocket.OPEN)
	})

	it('rebrokers a WebRTC relay fallback with a server-issued ticket', async () => {
		const alice = await seedAccount('rtc-relay-fallback')
		await bind(alice, 'dev-a', UUID_A)
		const stub = hbbsStub()
		const target = await register(stub, 'dev-a', UUID_A_RAW)
		const controller = await connect(stub)
		send(controller, punchRequest('dev-a', alice.publicKey, alice.token, {
			webrtcSdpOffer: 'offer',
		}))
		const punch = await receive(target)
		expect(punch.oneofKind).toBe('punchHole')
		if (punch.oneofKind !== 'punchHole') throw new Error('missing punchHole')
		const route = punch.punchHole.socketAddr

		// The answerer reached its relay branch but lost the encrypted WebRTC
		// answer. Native create_relay() dials hbbr with this self-issued uuid
		// before the Worker can authorize it.
		const racedUuid = `raced-${crypto.randomUUID()}`
		const answerer = await connect(stub)
		// Native create_relay(initiate=false) answers on a fresh socket with
		// only socket_addr/version — no id, uuid or relay_server of its own.
		send(answerer, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: route,
				version: '1.5.3',
			}),
		})

		const request = await receive(target)
		expect(request.oneofKind).toBe('requestRelay')
		if (request.oneofKind !== 'requestRelay') throw new Error('missing rebrokered RequestRelay')
		const brokerUuid = request.requestRelay.uuid
		expect(brokerUuid).not.toBe(racedUuid)
		expect(request.requestRelay.relayServer).toBe(punch.punchHole.relayServer)

		const reply = await receive(controller)
		expect(reply.oneofKind).toBe('relayResponse')
		if (reply.oneofKind !== 'relayResponse') throw new Error('missing fallback reply')
		expect(reply.relayResponse.uuid).toBe(brokerUuid)

		// The target's acknowledgement of our replacement uuid is a passthrough,
		// not another fallback that would loop forever.
		send(answerer, {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: route,
				uuid: brokerUuid,
				relayServer: punch.punchHole.relayServer,
				version: '1.5.3',
			}),
		})
		const acknowledgement = await receive(controller)
		expect(acknowledgement.oneofKind).toBe('relayResponse')
		if (acknowledgement.oneofKind === 'relayResponse') {
			expect(acknowledgement.relayResponse.uuid).toBe(brokerUuid)
		}
		await expectNoFrame(target, 100)

		// The replacement uuid must actually work at hbbr without a token.
		const hbbr = hbbrStub()
		const relayController = await connect(hbbr, '/ws/relay')
		relayController.socket.send(relayRequest(brokerUuid, alice.publicKey, 'dev-a'))
		const relayAcceptor = await connect(hbbr, '/ws/relay')
		relayAcceptor.socket.send(relayRequest(brokerUuid, alice.publicKey, ''))
		relayController.socket.send(new TextEncoder().encode('REBROKERED'))
		expect(new TextDecoder().decode(await relayAcceptor.next())).toBe('REBROKERED')
	})

	it('never pairs the same uuid across accounts and keeps frames isolated', async () => {
		const alice = await seedAccount('relay-alice')
		const bob = await seedAccount('relay-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbrStub()
		const uuid = `shared-${crypto.randomUUID()}`

		const a1 = await connect(stub, '/ws/relay')
		const b1 = await connect(stub, '/ws/relay')
		a1.socket.send(relayRequest(uuid, alice.publicKey, 'dev-a', alice.token))
		b1.socket.send(relayRequest(uuid, bob.publicKey, 'dev-b', bob.token))
		await new Promise((resolve) => setTimeout(resolve, 250))

		a1.socket.send(new TextEncoder().encode('A-SECRET'))
		b1.socket.send(new TextEncoder().encode('B-SECRET'))
		await expectNoFrame(a1, 150)
		await expectNoFrame(b1, 150)

		// A second endpoint in each account must pair inside its own namespace.
		// Native acceptors send only licence_key + uuid; `id` is empty and the
		// hbbs-issued one-shot ticket is what authorizes them.
		await allocateRelay(stub, alice, uuid, 'dev-a', UUID_A)
		await allocateRelay(stub, bob, uuid, 'dev-b', UUID_B)
		const a2 = await connect(stub, '/ws/relay')
		const b2 = await connect(stub, '/ws/relay')
		a2.socket.send(relayRequest(uuid, alice.publicKey, ''))
		b2.socket.send(relayRequest(uuid, bob.publicKey, ''))

		expect(new TextDecoder().decode(await a2.next())).toBe('A-SECRET')
		expect(new TextDecoder().decode(await b2.next())).toBe('B-SECRET')

		a2.socket.send(new TextEncoder().encode('A-TO-A'))
		expect(new TextDecoder().decode(await a1.next())).toBe('A-TO-A')
		b2.socket.send(new TextEncoder().encode('B-TO-B'))
		expect(new TextDecoder().decode(await b1.next())).toBe('B-TO-B')
	})

	it('rejects the global RELAY_KEY and a peer bound to another account', async () => {
		const alice = await seedAccount('relay-auth-alice')
		const bob = await seedAccount('relay-auth-bob')
		await bind(alice, 'dev-a', UUID_A)
		await bind(bob, 'dev-b', UUID_B)
		const stub = hbbrStub()

		const globalKey = await connect(stub, '/ws/relay')
		globalKey.socket.send(relayRequest(`global-${crypto.randomUUID()}`, RELAY_KEY, 'dev-a'))
		expect(await globalKey.closed).toBe(4001)

		const bareController = await connect(stub, '/ws/relay')
		bareController.socket.send(
			relayRequest(`bare-${crypto.randomUUID()}`, alice.publicKey, 'dev-a'),
		)
		expect(await bareController.closed).toBe(4001)

		const foreignTarget = await connect(stub, '/ws/relay')
		foreignTarget.socket.send(
			relayRequest(`foreign-${crypto.randomUUID()}`, alice.publicKey, 'dev-b', alice.token),
		)
		expect(await foreignTarget.closed).toBe(4001)

		const bareAcceptor = await connect(stub, '/ws/relay')
		bareAcceptor.socket.send(
			relayRequest(`acceptor-${crypto.randomUUID()}`, alice.publicKey, ''),
		)
		expect(await bareAcceptor.closed).toBe(4001)

		const ownTarget = await connect(stub, '/ws/relay')
		ownTarget.socket.send(
			relayRequest(`own-${crypto.randomUUID()}`, alice.publicKey, 'dev-a', alice.token),
		)
		await new Promise((resolve) => setTimeout(resolve, 200))
		expect(ownTarget.socket.readyState).toBe(WebSocket.OPEN)

		// Browser relay controller: cookie authentication, no token field.
		const browser = await connect(stub, '/ws/relay', alice.token)
		browser.socket.send(
			relayRequest(`browser-${crypto.randomUUID()}`, alice.publicKey, 'dev-a'),
		)
		await new Promise((resolve) => setTimeout(resolve, 200))
		expect(browser.socket.readyState).toBe(WebSocket.OPEN)
	})
})
