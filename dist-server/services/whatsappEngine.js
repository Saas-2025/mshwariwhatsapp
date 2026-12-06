/**
 * WhatsApp Engine (SaaS Core)
 * This engine is designed to work in a Node.js environment with Baileys and File Storage.
 */
import { makeWASocket, DisconnectReason, BufferJSON, fetchLatestWaWebVersion, DEFAULT_CONNECTION_CONFIG, downloadMediaMessage } from '@whiskeysockets/baileys';
import P from 'pino';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import NodeCache from 'node-cache';
import { v4 as uuidv4 } from 'uuid';
import { storage } from './storage.js';
import { AutoReplyService } from './autoReplyService.js';
import { useMongoDBAuthState } from './mongoAuth.js';
import { AuthState, Message, AIAgent, ChatLog, Session } from '../models/index.js';
import { getAIResponse, analyzeSentiment, summarizeHandoff, hasAIKey } from './aiService.js';
import { transcodeToOggOpus, transcodeToWav } from './audio.js';
import { saveMedia, MEDIA_MAX_BYTES, defaultFileName } from './mediaStore.js';
import { HANDOFF_TAG_RE, HANDOFF_INSTRUCTION, HUMAN_REQUEST_RE, UNTIL_RESUMED, holdingText, parseHandoffCategory, stripHandoffTags } from './handoff.js';
import { EventEmitter } from 'events';
import { toUserJid } from './phone.js';
import { buildMessageContent, detectIncomingType, mapWaStatus } from './messagePayload.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Cache to handle "Over 2000 messages into the future" decryption errors
const msgRetryCounterCache = new NodeCache();
// Cache to store sent messages for handling client-side decryption retries (Fix: "Waiting for this message")
const sentMessagesCache = new NodeCache({ stdTTL: 3600, checkperiod: 600 }); // Store for 1 hour
// Human takeover: minutes the bot stays silent after the owner replies manually, then auto-resumes.
const HUMAN_TAKEOVER_MINUTES = Number(process.env.HUMAN_TAKEOVER_MINUTES) || 60;
// Reply pacing ("human" delays). ENGINE_DELAY_SCALE=0 removes them (tests / harness only).
const DELAY_SCALE = Number.isFinite(Number(process.env.ENGINE_DELAY_SCALE)) && process.env.ENGINE_DELAY_SCALE !== undefined && process.env.ENGINE_DELAY_SCALE !== ''
    ? Number(process.env.ENGINE_DELAY_SCALE) : 1;
const humanDelay = (ms) => new Promise(r => setTimeout(r, Math.max(0, ms * DELAY_SCALE)));
// Session lease: the server instance that owns a session writes a heartbeat to its DB document.
// Another instance takes a session over only when that heartbeat is stale (the owner is gone),
// so two instances on the same MongoDB never keep kicking each other off WhatsApp (440).
const LEASE_INTERVAL_MS = Number(process.env.SESSION_LEASE_INTERVAL_MS) || 60000;
const LEASE_STALE_MS = LEASE_INTERVAL_MS * 3;
const WA_VERSION_TTL_MS = 60 * 60000;
let waVersionCache = null;
let waVersionInFlight = null;
async function resolveWaVersion() {
    if (waVersionCache && Date.now() - waVersionCache.at < WA_VERSION_TTL_MS)
        return waVersionCache.version;
    if (!waVersionInFlight) {
        waVersionInFlight = (async () => {
            const latest = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
            if (latest.isLatest && !latest.error) {
                waVersionCache = { version: latest.version, at: Date.now() };
                console.log(`[Engine] Using live WhatsApp Web version ${latest.version.join('.')}`);
                return waVersionCache.version;
            }
            const fallback = (waVersionCache?.version || DEFAULT_CONNECTION_CONFIG.version);
            console.warn(`[Engine] Could not fetch the live WhatsApp Web version (${latest.error?.message || 'unknown'}); using ${fallback.join('.')}`);
            return fallback;
        })().finally(() => { waVersionInFlight = null; });
    }
    return waVersionInFlight;
}
/** WhatsApp refused our version (405): look it up again on the next connection attempt. */
function invalidateWaVersion() {
    waVersionCache = null;
}
export class WhatsAppEngine {
    userId;
    sessionId;
    instanceId;
    // CONNECTING = a socket is starting or a reconnect is scheduled (the device is still linked)
    status = 'IDLE';
    reconnectTimer = null;
    leaseTimer = null;
    sock = null;
    retryCount = 0;
    conflictCount = 0;
    refusedCount = 0; // consecutive 405 refusals
    decryptionErrorCount = 0;
    decryptionErrorTimer = null;
    connectionStabilityTimeout = null;
    sentMessageIds = new Set();
    isShuttingDown = false;
    flushAuth = null;
    // Bumped whenever a socket is replaced on purpose, so events from the old socket are ignored.
    generation = 0;
    pairingPhone = null;
    pairingRequested = false;
    // Integration API: events the session's integration webhook subscribes to (set by SessionService)
    integrationEventsProvider = () => [];
    negativeStreak = new Map(); // chat → consecutive negative messages
    lastHandoffAt = new Map(); // chat → last hand-off (ms)
    /**
     * Engine events (consumed by SessionService for the integration API):
     *  'state'          (LiveState)  — every connection-state change
     *  'message.in'     ({ messageId, from, jid, pushName, type, text, timestamp })
     *  'message.status' ({ messageId, jid, status, timestamp })
     */
    events = new EventEmitter();
    live = { status: 'IDLE', qr: null, pairingCode: null, phone: null, pushName: null, lastSeenAt: null, lastError: null, updatedAt: new Date() };
    constructor(userId, sessionId) {
        this.userId = userId;
        this.sessionId = sessionId;
        this.instanceId = uuidv4();
        this.events.setMaxListeners(20);
    }
    get liveState() {
        return { ...this.live };
    }
    /** Seed persisted info (phone / pushName / lastSeenAt / initial status) after a restart. */
    seedLiveState(seed) {
        this.live = { ...this.live, ...seed, updatedAt: new Date() };
    }
    setLive(patch) {
        this.live = { ...this.live, ...patch, updatedAt: new Date() };
        try {
            this.events.emit('state', this.liveState);
        }
        catch (e) {
            console.error('[Engine] state listener error:', e);
        }
    }
    touch() {
        this.live.lastSeenAt = new Date();
    }
    /** True while a Baileys socket exists (connecting, waiting for QR/pairing, or connected). */
    get hasSocket() {
        return !!this.sock;
    }
    /** The phone number the current pairing-code attempt is for (null in QR mode). */
    get pendingPairingPhone() {
        return this.pairingPhone;
    }
    /**
     * Drop the current (not yet connected) socket WITHOUT logging out or wiping auth data,
     * e.g. to switch from QR to pairing-code linking. Events from the old socket are ignored.
     */
    async resetSocket() {
        this.generation++;
        this.clearReconnect();
        const old = this.sock;
        this.sock = null;
        this.status = 'IDLE';
        if (this.connectionStabilityTimeout)
            clearTimeout(this.connectionStabilityTimeout);
        try {
            if (old)
                await old.end(undefined);
        }
        catch { /* ignore */ }
        this.setLive({ status: 'IDLE', qr: null, pairingCode: null });
    }
    // ---------------------------------------------------------------------------------------
    // Session ownership (lease) and reconnect scheduling
    // ---------------------------------------------------------------------------------------
    clearReconnect() {
        if (this.reconnectTimer)
            clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }
    /** True if this instance owns the session (or nobody has claimed it yet). */
    async ownsSession() {
        try {
            const doc = await Session.findOne({ id: this.sessionId }, { instanceId: 1, status: 1 }).lean();
            if (!doc || doc.status === 'TERMINATED')
                return false; // deleted, or replaced by a duplicate
            return !doc.instanceId || doc.instanceId === this.instanceId;
        }
        catch (err) {
            console.error(`[Engine] Ownership check failed for ${this.sessionId}:`, err?.message || err);
            return true; // a DB hiccup must not drop the device: keep trying
        }
    }
    /** Make this instance the session's owner (newest start wins). */
    async claimSession() {
        try {
            await Session.updateOne({ id: this.sessionId }, { $set: { instanceId: this.instanceId, ownerHeartbeatAt: new Date() } });
        }
        catch (err) {
            console.error(`[Engine] Failed to claim ${this.sessionId}:`, err?.message || err);
        }
    }
    /**
     * Another server instance owns this session: close our socket WITHOUT logging out or wiping
     * auth data, and without marking the session DISCONNECTED in the DB (the owner is using it).
     * The lease timer keeps watching and takes over if the owner disappears.
     */
    async stopAsNonOwner(reason) {
        console.warn(`[Engine] ${this.sessionId}: ${reason}. Stopping this copy (no logout).`);
        this.generation++; // ignore late events from the current socket
        this.clearReconnect();
        if (this.connectionStabilityTimeout)
            clearTimeout(this.connectionStabilityTimeout);
        const old = this.sock;
        this.sock = null;
        try {
            if (old)
                await old.end(undefined);
        }
        catch { /* ignore */ }
        this.status = 'IDLE';
        this.setLive({ status: 'IDLE', qr: null, pairingCode: null });
    }
    /** Reconnect after `delay`, unless another instance took the session over meanwhile. Never gives up. */
    scheduleReconnect(delay, onQR, onConnected, onError) {
        this.clearReconnect();
        this.status = 'CONNECTING';
        this.setLive({ status: 'CONNECTING', qr: null, pairingCode: null });
        console.log(`[Engine] Reconnecting ${this.sessionId} in ${Math.round(delay / 1000)}s...`);
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.isShuttingDown)
                return;
            try {
                if (!(await this.ownsSession())) {
                    await this.stopAsNonOwner('another server instance took over this session');
                    return;
                }
                await this.startSession(onQR, onConnected, onError, { reconnect: true });
            }
            catch (err) {
                // e.g. MongoDB briefly unreachable: try again later instead of leaving the device offline
                const next = Math.min(Math.pow(2, this.retryCount) * 1000, 60000);
                this.retryCount++;
                console.error(`[Engine] Reconnect of ${this.sessionId} failed (${err?.message || err}).`);
                this.scheduleReconnect(next, onQR, onConnected, onError);
            }
        }, delay);
    }
    /** Heartbeat while we own the session; take it over when the owning instance is gone. */
    startLease(onQR, onConnected, onError) {
        if (this.leaseTimer)
            return;
        this.leaseTimer = setInterval(() => {
            this.leaseTick(onQR, onConnected, onError).catch(err => console.error(`[Engine] Lease check failed for ${this.sessionId}:`, err?.message || err));
        }, LEASE_INTERVAL_MS);
        this.leaseTimer.unref?.();
    }
    stopLease() {
        if (this.leaseTimer)
            clearInterval(this.leaseTimer);
        this.leaseTimer = null;
    }
    async leaseTick(onQR, onConnected, onError) {
        if (this.isShuttingDown)
            return;
        const doc = await Session.findOne({ id: this.sessionId }, { instanceId: 1, ownerHeartbeatAt: 1, status: 1 }).lean();
        if (!doc) {
            this.stopLease();
            return;
        } // session deleted
        if (!doc.instanceId || doc.instanceId === this.instanceId) {
            await Session.updateOne({ id: this.sessionId, instanceId: doc.instanceId ?? null }, { $set: { instanceId: this.instanceId, ownerHeartbeatAt: new Date() } });
            return;
        }
        // Another instance owns it
        if (this.sock)
            await this.stopAsNonOwner('another server instance owns this session');
        const last = doc.ownerHeartbeatAt ? new Date(doc.ownerHeartbeatAt).getTime() : 0;
        if (doc.status !== 'CONNECTED' || Date.now() - last < LEASE_STALE_MS)
            return;
        // The owner stopped heart-beating: take over atomically (only one waiting instance wins)
        const res = await Session.updateOne({ id: this.sessionId, instanceId: doc.instanceId, ownerHeartbeatAt: doc.ownerHeartbeatAt ?? null }, { $set: { instanceId: this.instanceId, ownerHeartbeatAt: new Date() } });
        if (res.modifiedCount !== 1)
            return;
        console.warn(`[Engine] ${this.sessionId}: owner instance stopped responding, taking the session over.`);
        this.retryCount = 0;
        this.conflictCount = 0;
        this.scheduleReconnect(0, onQR, onConnected, onError);
    }
    /** On shutdown: let a waiting instance take over right away instead of after the stale timeout. */
    async releaseLease() {
        try {
            await Session.updateOne({ id: this.sessionId, instanceId: this.instanceId }, { $set: { ownerHeartbeatAt: new Date(0) } });
        }
        catch { /* best effort */ }
    }
    // Auth path is no longer needed but we keep folder logic just in case or remove if safe
    getAuthPath() {
        return path.join(__dirname, '../data/auth_info_baileys', this.sessionId);
    }
    /**
     * Initialize Session
     */
    async startSession(onQR, onConnected, onError, options) {
        if (options && 'pairingPhone' in options)
            this.pairingPhone = options.pairingPhone || null;
        if (this.isShuttingDown)
            return; // e.g. a pending reconnect firing after SIGTERM
        if (this.sock || this.status === 'CONNECTED') {
            console.log(`[Engine] Session ${this.sessionId} is already active/connecting. Ignoring start request.`);
            if (this.status === 'CONNECTED')
                onConnected();
            return;
        }
        const isReconnect = !!options?.reconnect;
        this.clearReconnect(); // a manual start replaces a pending automatic reconnect
        this.status = 'CONNECTING';
        const gen = ++this.generation;
        this.pairingRequested = false;
        this.setLive({ status: 'CONNECTING', lastError: null });
        console.log(`[Engine] Starting Baileys socket for session ${this.sessionId} (Mongo Auth)...`);
        try {
            const version = await resolveWaVersion();
            // Use MongoDB Auth Adapter
            const { state, saveCreds, flush } = await useMongoDBAuthState(this.sessionId);
            this.flushAuth = flush;
            // A fresh start (server boot, "ربط الجهاز", integration API) claims the session for this
            // instance; automatic reconnects only continue a claim we already hold.
            if (!isReconnect)
                await this.claimSession();
            this.startLease(onQR, onConnected, onError);
            // Create Socket
            this.sock = makeWASocket({
                auth: state,
                version,
                printQRInTerminal: false,
                mobile: false,
                logger: P({ level: 'error' }),
                browser: ['Mac OS', 'Safari', '10.15.7'], // v20: More stable identity
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                syncFullHistory: false, // v14: Disabled to prevent Signal congestion
                shouldSyncHistoryMessage: () => false,
                msgRetryCounterCache,
                getMessage: async (key) => {
                    // Only re-send messages this device sent (Baileys 7.0.2 retry-receipt hardening)
                    if (key.fromMe === false)
                        return undefined;
                    const jid = key.remoteJid;
                    console.log(`[Engine] [v19] Received RETRY request from ${jid}. ID: ${key.id}`);
                    // 1. Check memory cache first
                    const cached = sentMessagesCache.get(key.id);
                    if (cached) {
                        console.log(`[Engine] [SUCCESS] Fulfilled retry from memory for: ${key.id}`);
                        return cached.message || undefined;
                    }
                    // 2. Check MongoDB
                    try {
                        const stored = await Message.findOne({ id: key.id, sessionId: this.sessionId }).lean();
                        if (stored && stored.content) {
                            console.log(`[Engine] [SUCCESS] Fulfilled retry from MongoDB for: ${key.id}`);
                            // v20: Safely revive Protobuf buffers
                            const parsedContent = JSON.parse(stored.content, BufferJSON.reviver);
                            return parsedContent;
                        }
                    }
                    catch (err) {
                        console.error('[Engine] [ERROR] DB Fetch failed for retry:', err);
                    }
                    console.warn(`[Engine] [v17] [FAILURE] No content found for retry.`);
                    return undefined;
                },
                markOnlineOnConnect: true // v14: Helps refresh metadata
            });
            // Handle Connection Updates
            this.sock.ev.on('connection.update', async (update) => {
                // Errors here must never become unhandled rejections: Node would crash the whole
                // server and disconnect every device.
                try {
                    if (gen !== this.generation)
                        return; // stale socket (replaced via resetSocket)
                    const { connection, lastDisconnect, qr } = update;
                    if (qr) {
                        if (this.pairingPhone && !this.sock?.authState?.creds?.registered) {
                            // Pairing-code linking: ask WhatsApp for an 8-char code instead of showing the QR
                            if (!this.pairingRequested) {
                                this.pairingRequested = true;
                                try {
                                    const code = await this.sock.requestPairingCode(this.pairingPhone);
                                    console.log(`[Engine] Pairing code generated for ${this.sessionId}`);
                                    this.status = 'QR'; // waiting for the user to link (pairing code instead of a QR)
                                    if (gen === this.generation)
                                        this.setLive({ status: 'PAIRING', pairingCode: code, qr: null });
                                }
                                catch (e) {
                                    this.pairingRequested = false;
                                    console.error(`[Engine] requestPairingCode failed for ${this.sessionId}:`, e?.message || e);
                                    if (gen === this.generation)
                                        this.setLive({ status: 'ERROR', lastError: 'PAIRING_FAILED: ' + (e?.message || 'unknown') });
                                }
                            }
                        }
                        else {
                            console.log(`[Engine] QR Code generated for ${this.sessionId}`);
                            this.status = 'QR';
                            const qrDataUrl = `data:image/png;base64,${qr}`;
                            this.setLive({ status: 'QR', qr, pairingCode: null });
                            onQR(qrDataUrl);
                        }
                    }
                    if (connection === 'open') {
                        // Another instance may have claimed the session while we were connecting
                        if (!(await this.ownsSession())) {
                            await this.stopAsNonOwner('connected, but another server instance has claimed this session');
                            return;
                        }
                        console.log(`[Engine] Session ${this.sessionId} is now CONNECTED.`);
                        // -----------------------------------------------------
                        // UNIQUE SESSION ENFORCEMENT (One Number Policy)
                        // -----------------------------------------------------
                        const userJid = this.sock?.user?.id;
                        const phoneNumber = userJid ? userJid.split(':')[0] : null;
                        if (phoneNumber) {
                            console.log(`[Engine] Verifying uniqueness for number: ${phoneNumber}`);
                            await storage.saveItem('sessions', {
                                id: this.sessionId,
                                instanceId: this.instanceId,
                                ownerHeartbeatAt: new Date(),
                                userId: this.userId,
                                phoneNumber: phoneNumber,
                                status: 'CONNECTED',
                                updatedAt: new Date()
                            });
                            const allSessions = await storage.getItems('sessions', { phoneNumber });
                            const duplicates = allSessions.filter(s => s.id !== this.sessionId && s.status !== 'TERMINATED');
                            if (duplicates.length > 0) {
                                console.warn(`[Engine] SECURITY ALERT: Found ${duplicates.length} duplicate sessions for number ${phoneNumber}. Terminating them.`);
                                for (const dup of duplicates) {
                                    console.log(`[Engine] Killing duplicate session: ${dup.id}`);
                                    await storage.saveItem('sessions', { id: dup.id, status: 'TERMINATED' });
                                }
                            }
                        }
                        this.status = 'CONNECTED';
                        this.pairingPhone = null;
                        const me = this.sock?.user || {};
                        this.setLive({
                            status: 'CONNECTED', qr: null, pairingCode: null, lastError: null, lastSeenAt: new Date(),
                            phone: phoneNumber ? String(phoneNumber).split('@')[0].replace(/\D/g, '') : this.live.phone,
                            pushName: me.name || me.notify || this.sock?.authState?.creds?.me?.name || this.live.pushName
                        });
                        if (this.connectionStabilityTimeout)
                            clearTimeout(this.connectionStabilityTimeout);
                        this.connectionStabilityTimeout = setTimeout(() => {
                            this.retryCount = 0;
                            this.conflictCount = 0;
                            this.refusedCount = 0;
                            console.log(`[Engine] Session ${this.sessionId} connection stabilized. Retry counters reset.`);
                        }, 15000);
                        onConnected();
                    }
                    else if (connection === 'close') {
                        const reason = lastDisconnect?.error?.output?.statusCode;
                        console.log(`[Engine] Connection closed for ${this.sessionId}. Reason: ${reason}`);
                        // Closed on purpose for a process restart: don't reconnect and don't wipe auth data
                        if (this.isShuttingDown) {
                            this.sock = null;
                            this.status = 'IDLE';
                            if (this.connectionStabilityTimeout)
                                clearTimeout(this.connectionStabilityTimeout);
                            return;
                        }
                        this.sock = null;
                        if (this.connectionStabilityTimeout)
                            clearTimeout(this.connectionStabilityTimeout);
                        // 401: the phone (or WhatsApp) removed this linked device. The only case that needs a new QR.
                        if (reason === DisconnectReason.loggedOut) {
                            console.warn(`[Engine] ${this.sessionId} was logged out by WhatsApp (401). A new QR scan is required.`);
                            this.clearReconnect();
                            this.status = 'ERROR';
                            this.setLive({ status: 'DISCONNECTED', qr: null, pairingCode: null, lastError: '401' });
                            await this.cleanupData();
                            if (onError)
                                onError(reason);
                            return;
                        }
                        // A device that finished linking has creds.me; a new device waiting for its first scan has not
                        const linked = !!state.creds?.me?.id;
                        // 403: the account is banned/blocked. Stop, but KEEP the auth data.
                        if (reason === DisconnectReason.forbidden) {
                            console.warn(`[Engine] ${this.sessionId} was refused by WhatsApp (403). Not retrying; auth data kept.`);
                            this.clearReconnect();
                            this.status = 'ERROR';
                            this.setLive({ status: 'ERROR', qr: null, pairingCode: null, lastError: '403' });
                            return;
                        }
                        // 405: WhatsApp refused the connection, almost always because the announced WhatsApp Web version
                        // is outdated. Look the version up again and retry. Never wipe auth data for this.
                        if (reason === 405) {
                            invalidateWaVersion();
                            this.refusedCount++;
                            if (!linked && this.refusedCount > 3) {
                                console.warn(`[Engine] ${this.sessionId}: WhatsApp keeps refusing a new link (405).`);
                                this.clearReconnect();
                                this.refusedCount = 0;
                                this.status = 'ERROR';
                                this.setLive({ status: 'ERROR', qr: null, pairingCode: null, lastError: '405' });
                                return;
                            }
                            const delay = linked ? Math.min(30000 * this.refusedCount, 300000) : 3000;
                            console.warn(`[Engine] ${this.sessionId} refused by WhatsApp (405, attempt ${this.refusedCount}); retrying with a fresh WhatsApp Web version.`);
                            this.scheduleReconnect(delay, onQR, onConnected, onError);
                            return;
                        }
                        // New device: the QR codes expired without a scan. Stop instead of generating QR codes forever;
                        // the user presses "ربط الجهاز" again when ready.
                        if (!linked && reason === DisconnectReason.timedOut) {
                            console.log(`[Engine] QR for ${this.sessionId} expired without a scan.`);
                            this.clearReconnect();
                            this.status = 'IDLE';
                            this.setLive({ status: 'IDLE', qr: null, pairingCode: null, lastError: 'QR_EXPIRED' });
                            return;
                        }
                        // 440: another connection with the same login replaced this one. If that connection belongs to
                        // another server instance that now owns the session, step aside; otherwise take it back.
                        if (reason === DisconnectReason.connectionReplaced) {
                            this.conflictCount++;
                            console.warn(`[Engine] CONFLICT (440) for ${this.sessionId} (count ${this.conflictCount}).`);
                            if (!(await this.ownsSession())) {
                                await this.stopAsNonOwner('another server instance took over this session');
                                return;
                            }
                            this.scheduleReconnect(Math.min(20000 * this.conflictCount, 120000), onQR, onConnected, onError);
                            return;
                        }
                        // Anything else (timeouts, restart required, network drops): reconnect with backoff, forever
                        const delay = Math.min(Math.pow(2, this.retryCount) * 1000, 30000);
                        this.retryCount++;
                        this.scheduleReconnect(delay, onQR, onConnected, onError);
                    }
                }
                catch (err) {
                    console.error(`[Engine] connection.update handler failed for ${this.sessionId}:`, err);
                }
            });
            // Handle Creds Update
            this.sock.ev.on('creds.update', async () => {
                try {
                    await saveCreds();
                }
                catch (err) {
                    console.error('[Engine] Failed to save credentials:', err);
                }
                const credName = this.sock?.authState?.creds?.me?.name;
                if (gen === this.generation && this.status === 'CONNECTED' && credName && credName !== '~' && credName !== this.live.pushName) {
                    this.setLive({ pushName: credName });
                }
            });
            // --- Delivery receipts for messages we sent (integration API → message.status webhooks) ---
            this.sock.ev.on('messages.update', (updates) => {
                if (gen !== this.generation)
                    return;
                for (const u of updates || []) {
                    if (!u?.key?.fromMe || !u.key.id || u.update?.status === undefined || u.update?.status === null)
                        continue;
                    const status = mapWaStatus(u.update.status);
                    if (!status)
                        continue;
                    this.events.emit('message.status', { messageId: u.key.id, jid: u.key.remoteJid, status, timestamp: new Date() });
                }
            });
            this.sock.ev.on('message-receipt.update', (updates) => {
                if (gen !== this.generation)
                    return;
                for (const u of updates || []) {
                    if (!u?.key?.fromMe || !u.key.id)
                        continue;
                    const r = u.receipt || {};
                    const status = (r.readTimestamp || r.playedTimestamp) ? 'read' : (r.receiptTimestamp ? 'delivered' : null);
                    if (!status)
                        continue;
                    this.events.emit('message.status', { messageId: u.key.id, jid: u.key.remoteJid, status, timestamp: new Date() });
                }
            });
            // --- Contact Handling ---
            // 1. Initial Contact Sync from WhatsApp (Phonebook)
            this.sock.ev.on('contacts.upsert', async (contacts) => {
                console.log(`[Engine] Received ${contacts.length} contacts (Phonebook).`);
                if (contacts.length > 0)
                    console.log('[Engine] Sample contact:', JSON.stringify(contacts[0]));
                // Baileys v7 may key contacts by LID; the real number is then in c.phoneNumber
                const validContacts = contacts
                    .map(c => ({ ...c, id: c.id?.includes('@s.whatsapp.net') ? c.id : c.phoneNumber }))
                    .filter(c => c.id && c.id.includes('@s.whatsapp.net') && !c.id.includes('@lid') && !c.id.includes('@broadcast'))
                    .map(c => ({
                    sessionId: this.sessionId,
                    id: c.id,
                    name: c.name || undefined, // Strict name only
                    notify: c.notify,
                    verifiedName: c.verifiedName
                }));
                if (validContacts.length > 0) {
                    await storage.saveItems('contacts', validContacts);
                    console.log(`[Engine] Saved ${validContacts.length} numbers from Phonebook.`);
                }
            });
            // 2. Fallback: Parse Incoming Messages to extract sender number/name
            this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
                if (gen !== this.generation)
                    return;
                console.log(`[Engine] messages.upsert event: ${messages.length} messages, Type: ${type}`);
                this.touch();
                if (type === 'notify' || type === 'append') {
                    const contactsToUpdate = [];
                    for (const msg of messages) {
                        const r = await this.processMessage(msg, type);
                        if (r === 'stop')
                            return; // '#fix' ends the batch (legacy behaviour)
                        if (r)
                            contactsToUpdate.push(r);
                    }
                    if (contactsToUpdate.length > 0) {
                        await storage.saveItems('contacts', contactsToUpdate);
                    }
                }
            });
            // 3. conversation History (Chats) - REMOVED (Handled by messaging-history.set)
            this.sock.ev.on('chats.upsert', async (chats) => {
                // Helpful for incremental updates, but history sync covers initial.
                // keeping it for real-time new conversation updates
                const contactsToUpdate = chats
                    .filter(c => c.id.includes('@s.whatsapp.net') && !c.id.includes('@lid') && !c.id.includes('@broadcast'))
                    .map(c => ({
                    sessionId: this.sessionId,
                    id: c.id,
                    name: c.name || undefined,
                    hasMessaged: true
                }));
                if (contactsToUpdate.length > 0) {
                    await storage.saveItems('contacts', contactsToUpdate);
                }
            });
            // 4. Initial History Sync (The most reliable source for past chats)
            this.sock.ev.on('messaging-history.set', async (data) => {
                const { chats, contacts, messages } = data;
                const msgCount = messages?.length || 0;
                console.log(`[Engine] Received History Sync: ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${msgCount} messages.`);
                // Map to deduplicate and merge updates for this batch
                // Key: JID, Value: Partial<Contact>
                const contactsMap = new Map();
                const upsertContact = (id, data) => {
                    if (!id.includes('@s.whatsapp.net') || id.includes('@lid'))
                        return;
                    const existing = contactsMap.get(id) || { sessionId: this.sessionId, id };
                    // Merge logic: prefer new truthy values, but careful with 'name' vs 'notify'
                    contactsMap.set(id, { ...existing, ...data });
                };
                // 1. Process Contacts (Phonebook names & PushNames from direct contact sync)
                if (contacts) {
                    contacts.forEach((c) => {
                        const pnId = c.id?.includes('@s.whatsapp.net') ? c.id : c.phoneNumber;
                        if (!pnId)
                            return;
                        upsertContact(pnId, {
                            name: c.name || undefined, // Strict name only (Saved Name)
                            notify: c.notify, // Push Name (WhatsApp Name) if present
                            verifiedName: c.verifiedName
                        });
                    });
                }
                // 2. Process Chats (Conversations state)
                if (chats) {
                    chats.forEach((c) => {
                        // For chats, we primarily want to establish 'hasMessaged'
                        upsertContact(c.id, {
                            // chat.name can be a name for groups/contacts if set manually or synced
                            ...(c.name ? { name: c.name } : {}),
                            hasMessaged: true
                        });
                    });
                }
                // 3. Process Messages (CRITICAL: Extract PushNames for unsaved contacts)
                if (messages) {
                    messages.forEach((msg) => {
                        if (msg.pushName && !msg.key.fromMe) {
                            const isGroup = msg.key.remoteJid.endsWith('@g.us');
                            // For groups, sender is participant. For private, remoteJid is sender.
                            const sender = isGroup ? msg.key.participant : msg.key.remoteJid;
                            if (sender) {
                                upsertContact(sender, {
                                    notify: msg.pushName, // This solves "Missing WhatsApp Name"
                                    hasMessaged: true
                                });
                            }
                        }
                    });
                }
                const contactsToSave = Array.from(contactsMap.values());
                if (contactsToSave.length > 0) {
                    await storage.saveItems('contacts', contactsToSave);
                    console.log(`[Engine] Synced ${contactsToSave.length} unique contacts from history (with deep message scanning).`);
                }
            });
        }
        catch (error) {
            console.error('[Engine] Failed to start session:', error);
            // Drop a half-created socket so the next attempt isn't blocked by the "already active" guard
            if (this.sock) {
                this.generation++;
                const half = this.sock;
                this.sock = null;
                try {
                    await half.end(undefined);
                }
                catch { /* ignore */ }
            }
            // During an automatic reconnect the caller retries; don't flash ERROR to the dashboard/webhooks
            if (!isReconnect) {
                this.status = 'ERROR';
                this.setLive({ status: 'ERROR', qr: null, pairingCode: null, lastError: error?.message || 'start failed' });
            }
            throw error;
        }
    }
    /** Events the session's integration webhook subscribes to (set by SessionService; [] = no integration). */
    setIntegrationProvider(fn) {
        this.integrationEventsProvider = fn;
    }
    integrationWants(event) {
        let evs = [];
        try {
            evs = this.integrationEventsProvider() || [];
        }
        catch {
            evs = [];
        }
        return event ? evs.includes(event) : evs.length > 0;
    }
    /** Download the bytes of a received (or own) media message. Overridable in tests. */
    async downloadMedia(msg) {
        const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger: P({ level: 'silent' }), reuploadRequest: this.sock?.updateMediaMessage });
        return buf && buf.length ? buf : null;
    }
    /** Download + store the media of a message for the integration API (metadata only when over the cap). */
    async captureMedia(msg, mc, kind, direction) {
        const node = kind === 'document'
            ? (mc?.documentMessage || mc?.documentWithCaptionMessage?.message?.documentMessage)
            : mc?.[`${kind}Message`];
        if (!node)
            return null;
        const mimeType = String(node.mimetype || 'application/octet-stream');
        const fileName = node.fileName || (kind === 'document' ? defaultFileName(mimeType) : null);
        const durationSec = node.seconds ? Number(node.seconds) : undefined;
        const ptt = kind === 'audio' ? !!node.ptt : undefined;
        const caption = node.caption ? String(node.caption) : undefined;
        const declared = Number(node.fileLength || 0);
        const base = { mediaId: null, mimeType, fileName, size: declared, ...(durationSec ? { durationSec } : {}), ...(ptt ? { ptt } : {}), ...(caption ? { caption } : {}) };
        if (declared > MEDIA_MAX_BYTES)
            return { ...base, tooLarge: true };
        try {
            const buf = await this.downloadMedia(msg);
            if (!buf)
                return base;
            const stored = await saveMedia(this.sessionId, buf, { mimeType, fileName, durationSec, ptt, direction, messageId: msg?.key?.id });
            return { ...stored, ...(caption ? { caption } : {}) };
        }
        catch (e) {
            console.error(`[Media] capture failed for ${msg?.key?.id}:`, e?.message || e);
            return base;
        }
    }
    /** Real phone number for a chat JID (LID chats use the alt JID when WhatsApp provides it). */
    numberFor(jid, msgKey) {
        const alt = msgKey?.remoteJidAlt || msgKey?.senderPn;
        if (alt && String(alt).includes('@s.whatsapp.net'))
            return String(alt).split('@')[0].replace(/\D/g, '');
        return jid.includes('@s.whatsapp.net') ? jid.split('@')[0].replace(/\D/g, '') : jid.split('@')[0];
    }
    /** Emit `message.out` (integration) for something the device sent outside POST /devices/:id/messages. */
    emitOut(p) {
        if (!p.messageId || !this.integrationWants('message.out'))
            return;
        try {
            this.events.emit('message.out', {
                messageId: p.messageId,
                to: p.to || this.numberFor(p.jid),
                jid: p.jid,
                type: p.type,
                text: p.text || '',
                ...(p.media ? { media: p.media } : {}),
                source: p.source,
                timestamp: new Date()
            });
        }
        catch (e) {
            console.error('[Engine] message.out listener error:', e);
        }
    }
    trackSent(sent) {
        if (sent?.key?.id) {
            this.sentMessageIds.add(sent.key.id);
            sentMessagesCache.set(sent.key.id, sent);
            setTimeout(() => this.sentMessageIds.delete(sent.key.id), 15000);
        }
    }
    /**
     * Handle ONE message of a messages.upsert batch.
     * Returns a contact row to upsert, null to skip, or 'stop' to end the batch (legacy '#fix' behaviour).
     */
    async processMessage(msg, type) {
        const remoteJid = msg.key.remoteJid;
        console.log(`[Engine] Incoming msg from ${remoteJid}, fromMe: ${msg.key.fromMe}`);
        const m = msg.message;
        const messageContent = m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message || m;
        let textContent = (messageContent?.conversation || messageContent?.extendedTextMessage?.text || messageContent?.imageMessage?.caption
            || messageContent?.videoMessage?.caption || messageContent?.documentMessage?.caption
            || messageContent?.documentWithCaptionMessage?.message?.documentMessage?.caption || '').trim();
        const lowerText = textContent.toLowerCase();
        const hasMedia = !!(messageContent?.imageMessage || messageContent?.videoMessage || messageContent?.audioMessage || messageContent?.documentMessage);
        // --- v14/v15/v16: Auto Signal Repair for Decryption Issues ---
        // If the message is ciphertext (Type 1), we can't read it. We must reset the session.
        const isCiphertext = !!msg.messageStubType || (!msg.message && !msg.key.fromMe && !m?.protocolMessage && !m?.senderKeyDistributionMessage);
        if (isCiphertext) {
            console.warn(`[Engine] [v19] Decryption failure from ${remoteJid}. Letting Baileys internal retry handle it natively.`);
            return null; // Skip only this broken message, keep processing the rest of the batch
        }
        const isUnmuteCommand = ['#bot', '#unmute', '!bot', '/bot', 'unmute', '#تفعيل'].includes(lowerText);
        const isFixCommand = ['#fix', '#اصلاح', '#repair', 'تصليح'].includes(lowerText);
        if (isFixCommand) {
            console.log(`[Engine] Manual Repair requested for ${remoteJid}`);
            try {
                // Baileys v7 exposes deleteSession(jids); older builds had clearSession(jid)
                const repo = this.sock?.signalRepository;
                if (repo?.deleteSession || repo?.clearSession) {
                    if (repo.deleteSession)
                        await repo.deleteSession([remoteJid]);
                    else
                        await repo.clearSession(remoteJid);
                    await this.send(remoteJid, 'text', '✅ تم إصلاح التشفير لهذا الرقم. يرجى المحاولة مرة أخرى.', undefined, undefined, { source: 'system' });
                }
            }
            catch (e) {
                console.error('[Engine] Manual Fix failed:', e);
            }
            return 'stop';
        }
        // --- Global System Commands (#bot) ---
        if (isUnmuteCommand) {
            console.log(`[Engine] SYSTEM COMMAND detected (fromMe: ${msg.key.fromMe}): UNMUTE for ${remoteJid}`);
            try {
                await storage.deleteItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
                this.resetHandoff([remoteJid]);
            }
            catch (err) {
                console.error('[Engine] Failed to unmute chat:', err);
            }
            // Integration: the customer system mirrors the paused flag, so it must see the command
            // (customer → message.in, staff on the phone → message.out source=phone). Found in the v1.1 cross-test.
            if (type === 'notify' && remoteJid && !remoteJid.includes('@g.us') && !remoteJid.includes('@broadcast') && this.integrationWants()) {
                const number = this.numberFor(remoteJid, msg.key);
                if (msg.key.fromMe) {
                    if (!(msg.key.id && this.sentMessageIds.has(msg.key.id))) {
                        this.emitOut({ messageId: msg.key.id, jid: remoteJid, to: number, type: 'text', text: textContent, source: 'phone' });
                    }
                }
                else {
                    try {
                        this.events.emit('message.in', {
                            messageId: msg.key.id, from: number, jid: remoteJid, pushName: msg.pushName || null,
                            type: 'text', text: textContent, aiHandled: false,
                            timestamp: new Date((Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000)
                        });
                    }
                    catch (e) {
                        console.error('[Engine] message.in listener error:', e);
                    }
                }
            }
            // If it's a command, we don't want to trigger auto-replies or takeover
            return null;
        }
        if (msg.key.fromMe) {
            // Ignore bot's own messages (Auto-Replies) to prevent triggering Human Takeover
            if (msg.key.id && this.sentMessageIds.has(msg.key.id)) {
                return null;
            }
            // --- Human Takeover Logic (Muting) ---
            // If user replies manually, mute the bot for this chat
            const msgTimestamp = msg.messageTimestamp;
            const now = Math.floor(Date.now() / 1000);
            const isStale = msgTimestamp && (now - Number(msgTimestamp) > 60);
            if (remoteJid && !remoteJid.includes('@broadcast') && !remoteJid.includes('@g.us') && !isStale && type !== 'append') {
                // Ignore protocol/system messages
                if (m?.protocolMessage || m?.senderKeyDistributionMessage || m?.peerDataOperationRequestMessage)
                    return null;
                // Only proceed if there's actual content (already checked isUnmuteCommand above)
                if (!textContent && !hasMedia)
                    return null;
                const muteUntil = new Date(Date.now() + HUMAN_TAKEOVER_MINUTES * 60 * 1000);
                console.log(`[Human Takeover] MANUAL REPLY detected. Pausing bot for ${remoteJid} for ${HUMAN_TAKEOVER_MINUTES} min (until ${muteUntil.toISOString()}).`);
                try {
                    // Never shorten a longer pause (e.g. an integration hand-off that lasts until resumed)
                    const cur = await storage.getItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
                    if (!(cur?.mutedUntil && new Date(cur.mutedUntil).getTime() > muteUntil.getTime())) {
                        await storage.saveItem('muted_chats', {
                            sessionId: this.sessionId,
                            chatId: remoteJid,
                            mutedUntil: muteUntil
                        });
                    }
                }
                catch (err) {
                    console.error('[Human Takeover] Failed to mute chat:', err);
                }
                // Integration: a reply typed on the phone is part of the conversation (message.out source=phone)
                if (type === 'notify' && this.integrationWants()) {
                    const kind = detectIncomingType(messageContent);
                    const media = ['image', 'video', 'audio', 'document', 'sticker'].includes(kind)
                        ? await this.captureMedia(msg, messageContent, kind, 'out') : null;
                    const to = this.numberFor(remoteJid, msg.key);
                    if (await this.shouldSaveConversations()) {
                        await this.logChat(remoteJid, 'assistant', textContent, undefined, 'phone', to, msg.key.id, kind, { media });
                    }
                    this.emitOut({ messageId: msg.key.id, jid: remoteJid, to, type: kind === 'unknown' ? 'text' : kind, text: textContent, media, source: 'phone' });
                }
            }
            else if (isStale) {
                console.log(`[Human Takeover] Ignored stale manual reply from ${remoteJid} (Age: ${now - Number(msgTimestamp)}s)`);
            }
            return null;
        }
        // Allow @s.whatsapp.net AND @lid (Lightning IDs)
        if (!remoteJid || remoteJid.includes('@broadcast') || (!remoteJid.includes('@s.whatsapp.net') && !remoteJid.includes('@lid')))
            return null;
        const pushName = msg.pushName;
        const inType = detectIncomingType(messageContent);
        const integ = this.integrationWants();
        // --- Speech-to-Text: transcribe incoming voice notes so the bot understands them ---
        let transcript = null;
        if (!textContent && messageContent?.audioMessage) {
            transcript = await this.transcribeAudio(msg);
            if (transcript) {
                textContent = transcript;
                console.log(`[STT] Voice note from ${remoteJid} → "${transcript.slice(0, 80)}"`);
            }
        }
        // Resolve the customer's real phone number: for @lid chats it comes from key.remoteJidAlt
        // (Baileys v7; v6 called it senderPn), for normal chats it's the JID itself.
        // Stored so campaigns get the real mobile, not the LID.
        const altJid = msg.key?.remoteJidAlt || msg.key?.senderPn;
        const senderPn = altJid && altJid.includes('@s.whatsapp.net') ? altJid : undefined;
        const senderNumber = senderPn
            ? senderPn.split('@')[0].replace(/\D/g, '')
            : (remoteJid.includes('@s.whatsapp.net') ? remoteJid.split('@')[0].replace(/\D/g, '') : '');
        const fromNumber = this.numberFor(remoteJid, msg.key);
        // --- Integration: keep the media (≤ 16 MB, ≥ 7 days) so the customer system can show / play it ---
        let media = null;
        if (integ && type === 'notify' && ['image', 'video', 'audio', 'document', 'sticker'].includes(inType)) {
            media = await this.captureMedia(msg, messageContent, inType, 'in');
        }
        // --- Webhook Trigger (n8n & Multiple) ---
        try {
            const session = await storage.getItem('sessions', { id: this.sessionId });
            // Collect all unique URLs
            const targets = new Set();
            // 1. Legacy Single
            if (session?.webhookUrl)
                targets.add(session.webhookUrl);
            // 2. Legacy Array
            if (session?.webhookUrls && Array.isArray(session.webhookUrls)) {
                session.webhookUrls.forEach((url) => {
                    if (url && typeof url === 'string')
                        targets.add(url);
                });
            }
            // 3. New Named Webhooks
            if (session?.webhooks && Array.isArray(session.webhooks)) {
                session.webhooks.forEach((w) => {
                    if (w.url && typeof w.url === 'string')
                        targets.add(w.url);
                });
            }
            if (targets.size > 0) {
                console.log(`[Webhook] Reforwarding message from ${remoteJid} to ${targets.size} endpoints.`);
                // Determine message type and content
                let msgType = 'text';
                let msgContent = '';
                if (msg.message?.conversation) {
                    msgContent = msg.message.conversation;
                }
                else if (msg.message?.extendedTextMessage?.text) {
                    msgContent = msg.message.extendedTextMessage.text;
                }
                else if (msg.message?.imageMessage) {
                    msgType = 'image';
                    msgContent = '[Image]'; // We could potentially download and upload, or just notify
                }
                else if (msg.message?.videoMessage) {
                    msgType = 'video';
                    msgContent = '[Video]';
                }
                else if (msg.message?.audioMessage) {
                    msgType = 'audio';
                    msgContent = '[Audio]';
                }
                else if (msg.message?.documentMessage) {
                    msgType = 'document';
                    msgContent = '[Document]';
                }
                // v21: Clean extraction for both JID and LID to avoid @suffixes in webhooks
                const cleanFrom = remoteJid.split('@')[0];
                const payload = {
                    event: 'message.received',
                    session_id: this.sessionId,
                    from: cleanFrom,
                    pushName: pushName,
                    type: msgType,
                    content: msgContent,
                    timestamp: msg.messageTimestamp,
                    full_message: msg
                };
                // Dispatch to all targets (Fire and Forget)
                Array.from(targets).map(url => fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                }).catch(err => console.error(`[Webhook] Failed to send to ${url}:`, err.message)));
            }
        }
        catch (whErr) {
            console.error('[Webhook] Error:', whErr);
        }
        // --- Auto Reply: AI + Knowledge (primary), keyword rules (legacy fallback) ---
        let sentiment = null;
        let aiHandled = false;
        let handedOff = false;
        try {
            const sessionState = await storage.getItem('sessions', { id: this.sessionId });
            const replyDisabled = !!(sessionState && sessionState.autoReplyEnabled === false);
            const saveConvos = !(sessionState && sessionState.saveConversations === false);
            // Human takeover: muted only while within the takeover window; auto-resume after it elapses.
            let isMuted = false;
            const muteRec = await storage.getItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
            if (muteRec) {
                const until = muteRec.mutedUntil
                    ? new Date(muteRec.mutedUntil).getTime()
                    : new Date(muteRec.createdAt || 0).getTime() + HUMAN_TAKEOVER_MINUTES * 60 * 1000;
                if (Date.now() < until) {
                    isMuted = true;
                }
                else {
                    await storage.deleteItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
                    console.log(`[Human Takeover] Auto-resumed ${remoteJid} (takeover window elapsed).`);
                }
            }
            const agent = (textContent || (integ && media)) ? await this.getSessionAgent() : null;
            const handoffActive = this.integrationWants('conversation.handoff') && !!agent && agent.handoffEnabled !== false;
            // Integration: sentiment of the customer's text (one short JSON call; skipped without an AI key)
            if (integ && textContent && type === 'notify' && (this.integrationWants('message.in') || handoffActive) && hasAIKey(agent)) {
                try {
                    sentiment = (await analyzeSentiment(agent, [textContent]))?.[0] || null;
                }
                catch {
                    sentiment = null;
                }
                const k = remoteJid;
                if (sentiment?.label === 'negative')
                    this.negativeStreak.set(k, (this.negativeStreak.get(k) || 0) + 1);
                else if (sentiment)
                    this.negativeStreak.delete(k);
            }
            if (!textContent && integ && media && saveConvos) {
                // Media without text: still part of the conversation history the customer system reads
                await this.logChat(remoteJid, 'user', '', pushName, 'manual', senderNumber, msg.key.id, inType, { media });
            }
            if (textContent) {
                // Resolve the per-session AI agent and build memory BEFORE logging the
                // current turn, so the prompt history doesn't duplicate it.
                const chatCfg = await storage.getItem('chat_settings', { sessionId: this.sessionId, remoteJid });
                const aiBlocked = !!(chatCfg && chatCfg.aiDisabled);
                const aiActive = !!(agent && agent.isActive) && !aiBlocked;
                const history = ((aiActive || handoffActive) && saveConvos) ? await this.buildHistory(remoteJid) : [];
                // Record the inbound message (skipped if saving is disabled for this session)
                if (saveConvos)
                    await this.logChat(remoteJid, 'user', textContent, pushName, 'manual', senderNumber, msg.key.id, inType, { media, transcript: transcript || undefined, sentiment });
                const negLimit = Number(agent?.negativeHandoffAfter) || 0;
                const negativeTrigger = handoffActive && aiActive && negLimit > 0 && (this.negativeStreak.get(remoteJid) || 0) >= negLimit;
                if (replyDisabled) {
                    console.log(`[Reply] SKIP ${remoteJid}: auto-reply is OFF for this session (master switch "التشغيل العام").`);
                }
                else if (isMuted) {
                    console.log(`[Reply] SKIP ${remoteJid}: human takeover active — bot paused (until resumed / takeover window).`);
                }
                else if (aiBlocked) {
                    console.log(`[Reply] SKIP ${remoteJid}: AI disabled for this customer (per-chat setting).`);
                }
                else if (negativeTrigger) {
                    // Auto hand-off: the customer was negative N times in a row
                    await this.sendHoldingReply(remoteJid, msg, agent, saveConvos, fromNumber);
                    aiHandled = true;
                    handedOff = await this.handoff({ remoteJid, number: fromNumber, pushName, agent, history, lastMessage: textContent, sentiment, category: 'complaint', reason: 'negative_sentiment' });
                }
                else if (aiActive) {
                    // 1) AI Agent: voice answer fast-path → otherwise text via knowledge base + memory
                    try {
                        const richEntry = this.matchRichEntry(agent, textContent);
                        if (richEntry) {
                            await this.sendRichAnswer(remoteJid, richEntry, msg, saveConvos);
                            aiHandled = true;
                        }
                        else {
                            let agentForReply = (chatCfg && chatCfg.customPrompt)
                                ? { ...agent, systemPrompt: `${agent.systemPrompt || ''}\n\nتعليمات خاصة لهذا العميل تحديداً (لها الأولوية):\n${chatCfg.customPrompt}` }
                                : agent;
                            // Human-handoff: let the AI request escalation via a token when a supervisor phone is set
                            // and/or the integration webhook subscribes to conversation.handoff
                            const sessionRec = await storage.getItem('sessions', { id: this.sessionId });
                            const supervisorPhone = (sessionRec?.supervisorPhone || '').replace(/\D/g, '');
                            if (handoffActive) {
                                agentForReply = { ...agentForReply, systemPrompt: `${agentForReply.systemPrompt || ''}\n\n${HANDOFF_INSTRUCTION}` };
                            }
                            else if (supervisorPhone) {
                                agentForReply = { ...agentForReply, systemPrompt: `${agentForReply.systemPrompt || ''}\n\n[تعليمات التصعيد] إذا طلب العميل التحدث مع موظف/إنسان، أو كان غاضباً أو لديه شكوى لا تستطيع حلّها، أو واجه مشكلة تتطلب تدخلاً بشرياً، فأضِف الوسم [HUMAN_TAKEOVER] في نهاية ردّك. سيُحذف الوسم تلقائياً قبل الإرسال للعميل وسيتم إشعار المسؤول.` };
                            }
                            let aiReply = await getAIResponse(agentForReply, textContent, history);
                            let needsHuman = false;
                            let category = 'support';
                            if (aiReply && HANDOFF_TAG_RE.test(aiReply)) {
                                needsHuman = true;
                                category = parseHandoffCategory(aiReply);
                                aiReply = stripHandoffTags(aiReply);
                                if (handoffActive)
                                    aiReply = holdingText(agent);
                                else if (!aiReply)
                                    aiReply = 'تم تحويل محادثتك إلى أحد ممثلي خدمة العملاء، وسيتم التواصل معك في أقرب وقت. شكراً لتفهمك 🙏';
                            }
                            if (aiReply) {
                                await humanDelay(800 + Math.random() * 1500);
                                await this.sock.sendPresenceUpdate('composing', remoteJid);
                                await humanDelay(Math.min(6000, 1500 + aiReply.length * 25));
                                await this.sock.sendPresenceUpdate('paused', remoteJid);
                                const aiSent = await this.sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });
                                this.trackSent(aiSent);
                                if (saveConvos)
                                    await this.logChat(remoteJid, 'assistant', aiReply, undefined, 'ai', fromNumber, aiSent?.key?.id, 'text');
                                this.emitOut({ messageId: aiSent?.key?.id, jid: remoteJid, to: fromNumber, type: 'text', text: aiReply, source: 'ai' });
                                aiHandled = true;
                                console.log(`[AI] Sent AI response to ${remoteJid}`);
                                if (needsHuman && handoffActive) {
                                    const reason = category === 'complaint' ? 'complaint'
                                        : (category === 'change_request' || HUMAN_REQUEST_RE.test(textContent)) ? 'customer_request' : 'ai_cannot_answer';
                                    handedOff = await this.handoff({ remoteJid, number: fromNumber, pushName, agent, history, lastMessage: textContent, sentiment, category, reason });
                                }
                                // Escalation: notify the supervisor on WhatsApp + pause the bot for this chat
                                if (needsHuman && supervisorPhone) {
                                    await this.notifySupervisor(supervisorPhone, sessionRec, remoteJid, pushName, textContent);
                                    if (!handedOff) {
                                        try {
                                            await storage.saveItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid, mutedUntil: new Date(Date.now() + HUMAN_TAKEOVER_MINUTES * 60 * 1000) });
                                        }
                                        catch { /* ignore */ }
                                    }
                                }
                            }
                            else {
                                console.warn(`[Reply] NO REPLY ${remoteJid}: AI returned nothing — check GROQ_API_KEY / Groq rate limits.`);
                            }
                        }
                    }
                    catch (aiErr) {
                        console.error('[AI] Error generating AI reply:', aiErr);
                    }
                }
                else {
                    // 2) Legacy keyword auto-reply (only when no active AI agent)
                    const matchedRule = await AutoReplyService.getResponse(this.userId, textContent, this.sessionId);
                    if (matchedRule) {
                        console.log(`[AutoReply] Keyword match: ${matchedRule._id} | ${matchedRule.replyType || 'text'}`);
                        const isAudio = matchedRule.replyType === 'audio';
                        const presenceType = isAudio ? 'recording' : 'composing';
                        await humanDelay(1000 + Math.random() * 2000);
                        await this.sock.sendPresenceUpdate(presenceType, remoteJid);
                        const typingDelay = isAudio ? 4000 : Math.min(8000, 3000 + (matchedRule.response.length * 50));
                        await humanDelay(typingDelay);
                        await this.sock.sendPresenceUpdate('paused', remoteJid);
                        const responseText = matchedRule.response;
                        try {
                            let sentMsg;
                            if (matchedRule.replyType === 'image' && matchedRule.mediaUrl) {
                                sentMsg = await this.sock.sendMessage(remoteJid, { image: { url: matchedRule.mediaUrl }, caption: responseText }, { quoted: msg });
                            }
                            else if (matchedRule.replyType === 'video' && matchedRule.mediaUrl) {
                                sentMsg = await this.sock.sendMessage(remoteJid, { video: { url: matchedRule.mediaUrl }, caption: responseText }, { quoted: msg });
                            }
                            else if (matchedRule.replyType === 'document' && matchedRule.mediaUrl) {
                                sentMsg = await this.sock.sendMessage(remoteJid, { document: { url: matchedRule.mediaUrl }, mimetype: 'application/pdf', fileName: matchedRule.fileName || 'file.pdf', caption: responseText }, { quoted: msg });
                            }
                            else if (matchedRule.replyType === 'audio' && matchedRule.mediaUrl) {
                                sentMsg = await this.sock.sendMessage(remoteJid, { audio: { url: matchedRule.mediaUrl }, ptt: true }, { quoted: msg });
                            }
                            else {
                                sentMsg = await this.sock.sendMessage(remoteJid, { text: responseText }, { quoted: msg });
                            }
                            if (sentMsg?.key?.id) {
                                this.sentMessageIds.add(sentMsg.key.id);
                                sentMessagesCache.set(sentMsg.key.id, sentMsg);
                                try {
                                    await Message.create({
                                        sessionId: this.sessionId,
                                        remoteJid: remoteJid,
                                        fromMe: true,
                                        id: sentMsg.key.id,
                                        content: JSON.stringify(sentMsg.message, BufferJSON.replacer),
                                        timestamp: Math.floor(Date.now() / 1000)
                                    });
                                }
                                catch (dbErr) {
                                    console.error('[Engine] Failed to persist auto-reply for retry:', dbErr);
                                }
                                setTimeout(() => this.sentMessageIds.delete(sentMsg.key.id), 15000);
                            }
                            if (saveConvos)
                                await this.logChat(remoteJid, 'assistant', responseText || `[${matchedRule.replyType || 'text'}]`, undefined, 'keyword', fromNumber, sentMsg?.key?.id, matchedRule.replyType || 'text');
                            const rType = matchedRule.replyType || 'text';
                            this.emitOut({
                                messageId: sentMsg?.key?.id, jid: remoteJid, to: fromNumber, type: rType, text: responseText, source: 'autoreply',
                                media: rType !== 'text' && matchedRule.mediaUrl ? { mediaId: null, mimeType: rType === 'document' ? 'application/pdf' : `${rType}/*`, fileName: matchedRule.fileName || null, size: 0, url: matchedRule.mediaUrl } : null
                            });
                            aiHandled = true;
                            console.log(`[AutoReply] Sent ${matchedRule.replyType || 'text'} response.`);
                        }
                        catch (sendErr) {
                            console.error('[AutoReply] Failed to send response:', sendErr);
                            await this.sock.sendMessage(remoteJid, { text: `[Error sending media] ${responseText}` }, { quoted: msg });
                        }
                    }
                    else {
                        console.log(`[Reply] NO REPLY ${remoteJid}: no active AI agent for this session and no keyword rule matched.`);
                    }
                }
            }
        }
        catch (err) {
            console.error('[AutoReply] Error processing message:', err);
        }
        // --- Integration API event (after the reply, so aiHandled / handedOff are known) ---
        if (type === 'notify' && (inType !== 'unknown' || textContent)) {
            try {
                this.events.emit('message.in', {
                    messageId: msg.key.id,
                    from: fromNumber,
                    jid: remoteJid,
                    pushName: pushName || null,
                    type: inType,
                    text: textContent || '',
                    ...(media ? { media } : {}),
                    ...(transcript ? { transcript } : {}),
                    ...(sentiment ? { sentiment } : {}),
                    aiHandled,
                    ...(handedOff ? { handedOff: true } : {}),
                    timestamp: new Date((Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000)
                });
            }
            catch (e) {
                console.error('[Engine] message.in listener error:', e);
            }
        }
        return {
            sessionId: this.sessionId,
            id: remoteJid,
            notify: pushName,
            name: undefined, // Never overwrite name from a message upsert
            hasMessaged: true
        };
    }
    /** The bot was resumed for these chats: a new hand-off may fire again (new takeover window). */
    resetHandoff(jids) {
        for (const j of jids) {
            this.lastHandoffAt.delete(j);
            this.negativeStreak.delete(j);
        }
    }
    /** Send the short "transferring you to support" reply (integration hand-off). */
    async sendHoldingReply(remoteJid, quoted, agent, saveConvos, to) {
        const text = holdingText(agent);
        try {
            await humanDelay(600);
            const sent = await this.sock.sendMessage(remoteJid, { text }, { quoted });
            this.trackSent(sent);
            if (saveConvos)
                await this.logChat(remoteJid, 'assistant', text, undefined, 'ai', to, sent?.key?.id, 'text');
            this.emitOut({ messageId: sent?.key?.id, jid: remoteJid, to, type: 'text', text, source: 'ai' });
        }
        catch (e) {
            console.error('[Handoff] holding reply failed:', e);
        }
    }
    /**
     * Hand the chat off to the customer system: pause the bot for this chat UNTIL RESUMED (muted_chats),
     * summarise the issue with the AI and emit `conversation.handoff` — at most once per takeover window.
     */
    async handoff(p) {
        const last = this.lastHandoffAt.get(p.remoteJid) || 0;
        if (Date.now() - last < 10 * 60 * 1000)
            return false; // same window (e.g. pause write failed)
        this.lastHandoffAt.set(p.remoteJid, Date.now());
        this.negativeStreak.delete(p.remoteJid);
        try {
            await storage.saveItem('muted_chats', { sessionId: this.sessionId, chatId: p.remoteJid, mutedUntil: UNTIL_RESUMED });
        }
        catch (e) {
            console.error('[Handoff] pause failed:', e);
        }
        let summary = null;
        try {
            summary = await summarizeHandoff(p.agent, p.history, p.lastMessage);
        }
        catch {
            summary = null;
        }
        console.log(`[Handoff] ${p.remoteJid} → ${p.category} (${p.reason})`);
        try {
            this.events.emit('conversation.handoff', {
                number: p.number,
                jid: p.remoteJid,
                pushName: p.pushName || null,
                reason: p.reason,
                category: p.category,
                summary: summary || p.lastMessage.slice(0, 300),
                lastMessage: p.lastMessage,
                sentiment: p.sentiment || null,
                timestamp: new Date()
            });
        }
        catch (e) {
            console.error('[Engine] handoff listener error:', e);
        }
        return true;
    }
    async shouldSaveConversations() {
        const s = await storage.getItem('sessions', { id: this.sessionId });
        return !(s && s.saveConversations === false);
    }
    // Notify the configured supervisor on WhatsApp that a chat needs human intervention.
    async notifySupervisor(supervisorPhone, sessionRec, customerJid, pushName, lastMessage) {
        try {
            if (!this.sock || this.status !== 'CONNECTED')
                return;
            const supervisorJid = `${supervisorPhone}@s.whatsapp.net`;
            const customerNumber = (customerJid.split('@')[0] || '').replace(/\D/g, '');
            const deviceName = sessionRec?.name || this.sessionId;
            const text = `🚨 *طلب تدخل بشري*\n\n` +
                `📱 الجهاز: ${deviceName}\n` +
                `👤 العميل: ${pushName || 'غير معروف'}\n` +
                `☎️ رقم العميل: ${customerNumber}\n` +
                `💬 آخر رسالة: ${lastMessage || '—'}\n\n` +
                `يرجى التواصل مع العميل في أقرب وقت. (تم إيقاف الرد الآلي مؤقتاً لهذه المحادثة)`;
            await this.sock.sendMessage(supervisorJid, { text });
            console.log(`[Human Takeover] Notified supervisor ${supervisorPhone} for ${customerJid}`);
        }
        catch (e) {
            console.error('[Human Takeover] Failed to notify supervisor:', e?.message || e);
        }
    }
    /**
     * Send a message. Numbers are normalized (Saudi/Egypt local formats → international);
     * JIDs are used as-is. Returns the real WhatsApp message id.
     * Without `opts` the message content is exactly what it always was (legacy callers);
     * `opts` (mimeType / fileName) is used by the integration API.
     */
    async send(to, type, content, caption, opts, meta) {
        if (this.status !== 'CONNECTED' || !this.sock)
            throw new Error("Device is not connected!");
        const jid = toUserJid(to);
        console.log(`[API] Sending ${type} to ${to}...`);
        try {
            const payload = buildMessageContent(type, content, caption, opts);
            const sentMsg = await this.sock.sendMessage(jid, payload);
            if (sentMsg?.key?.id) {
                this.sentMessageIds.add(sentMsg.key.id);
                sentMessagesCache.set(sentMsg.key.id, sentMsg);
                // v13/v20: Persistent Store for retries
                try {
                    await Message.create({
                        sessionId: this.sessionId,
                        remoteJid: jid,
                        fromMe: true,
                        id: sentMsg.key.id,
                        // v20: Force stringify using Baileys replacer to protect Uint8Arrays
                        content: JSON.stringify(sentMsg.message, BufferJSON.replacer),
                        timestamp: Math.floor(Date.now() / 1000)
                    });
                }
                catch (dbErr) {
                    console.error('[Engine] Failed to persist sent message for retry:', dbErr);
                }
                setTimeout(() => this.sentMessageIds.delete(sentMsg.key.id), 15000);
            }
            this.touch();
            // Integration: everything the device sends outside POST /devices/:id/messages → message.out
            const source = meta?.source || 'dashboard';
            if (source !== 'integration' && source !== 'system' && sentMsg?.key?.id && this.integrationWants()) {
                this.describeOutgoing(type, content, caption, opts, sentMsg.key.id).then(async (media) => {
                    const text = type === 'text' ? content : (caption || '');
                    const number = jid.split('@')[0];
                    if (source === 'campaign' && await this.shouldSaveConversations()) {
                        await this.logChat(jid, 'assistant', text || `[${type}]`, undefined, 'campaign', number, sentMsg.key.id, type, { media });
                    }
                    this.emitOut({ messageId: sentMsg.key.id, jid, to: number, type, text, media, source });
                }).catch(e => console.error('[Engine] message.out failed:', e?.message || e));
            }
            return { success: true, timestamp: Date.now(), messageId: sentMsg?.key?.id || null, jid };
        }
        catch (error) {
            console.error(`[API] Send failed:`, error);
            throw error;
        }
    }
    /** Media descriptor for an outgoing message: bytes stored (de-duplicated) for base64 content, URL only otherwise. */
    async describeOutgoing(type, content, caption, opts, messageId) {
        if (type === 'text' || !content)
            return null;
        const isUrl = content.startsWith('http://') || content.startsWith('https://');
        const dataMime = content.startsWith('data:') && content.includes(';') ? content.slice(5, content.indexOf(';')) : '';
        const mimeType = opts?.mimeType || dataMime || (type === 'document' ? 'application/pdf' : `${type}/*`);
        const fileName = opts?.fileName || (type === 'document' ? (caption || (isUrl ? content.split('?')[0].split('/').pop() : null) || 'file.pdf') : null);
        if (isUrl)
            return { mediaId: null, mimeType, fileName, size: 0, url: content, ...(caption ? { caption } : {}) };
        const buf = Buffer.from(content.includes(',') ? content.split(',')[1] : content, 'base64');
        const stored = await saveMedia(this.sessionId, buf, { mimeType, fileName, ptt: type === 'audio' ? opts?.ptt !== false : undefined, direction: 'out', messageId });
        return { ...stored, ...(caption ? { caption } : {}) };
    }
    async logout() {
        this.clearReconnect();
        this.stopLease();
        try {
            console.log('[Engine] Logging out...');
            if (this.sock) {
                await this.sock.logout();
                this.sock.end(undefined);
                this.sock = null;
            }
        }
        catch (err) {
            console.error('[Engine] Error during logout:', err);
        }
        finally {
            await this.cleanupData();
            this.status = 'IDLE';
            this.pairingPhone = null;
            this.setLive({ status: 'DISCONNECTED', qr: null, pairingCode: null });
        }
    }
    /**
     * Close the socket for a process restart (deploy / SIGTERM) WITHOUT logging out.
     * The device stays linked and the session status in the DB is untouched, so the next
     * instance resumes it with the same keys. Pending auth-key writes are flushed first.
     */
    async shutdown() {
        this.isShuttingDown = true;
        this.clearReconnect();
        this.stopLease();
        await this.releaseLease();
        try {
            if (this.sock) {
                console.log(`[Engine] Closing socket for ${this.sessionId} (shutdown)...`);
                await this.sock.end(undefined);
                this.sock = null;
            }
        }
        catch (err) {
            console.error(`[Engine] Error closing socket for ${this.sessionId}:`, err);
        }
        try {
            if (this.flushAuth)
                await this.flushAuth();
        }
        catch (err) {
            console.error(`[Engine] Failed to flush auth keys for ${this.sessionId}:`, err);
        }
    }
    async cleanupData() {
        try {
            // 1. Clear MongoDB Auth State (SaaS Core)
            // The model name is 'AuthState', Mongoose pluralizes to 'authstates' or 'auth_states' 
            // but the storage.deleteItem uses the collection name passed.
            // Based on mongoAuth.ts, it uses the AuthState model.
            await AuthState.deleteMany({ sessionId: this.sessionId });
            // 2. Update Session Status in DB to prevent automatic resumption
            await storage.saveItem('sessions', { id: this.sessionId, status: 'DISCONNECTED' });
            // 3. Optional: Clear local files (Legacy/Fallback)
            const authPath = this.getAuthPath();
            await fs.rm(authPath, { recursive: true, force: true });
            console.log(`[Engine] Auth data and status for ${this.sessionId} cleared in DB & Disk.`);
        }
        catch (e) {
            console.error('[Engine] Failed to clear data:', e);
        }
    }
    async validateNumber(phone) {
        if (this.status !== 'CONNECTED' || !this.sock)
            return false;
        const jid = toUserJid(phone);
        try {
            const result = await this.sock.onWhatsApp(jid);
            return result && result.length > 0 && result[0].exists;
        }
        catch (err) {
            console.error(`Failed to validate number ${phone}`, err);
            return false;
        }
    }
    /**
     * Check many numbers in ONE WhatsApp query. Input must already be normalized digits.
     * Returns a map number → exists. Throws when not connected.
     */
    async checkNumbers(numbers) {
        if (this.status !== 'CONNECTED' || !this.sock)
            throw new Error('Device is not connected!');
        const out = {};
        numbers.forEach(n => { out[n] = false; });
        if (numbers.length === 0)
            return out;
        const res = (await this.sock.onWhatsApp(...numbers.map(n => `${n}@s.whatsapp.net`))) || [];
        for (const r of res) {
            const n = String(r?.jid || '').split('@')[0].split(':')[0];
            if (n in out)
                out[n] = !!r.exists;
        }
        return out;
    }
    // --- AI Agent helpers (per-session config + conversation memory) ---
    async getSessionAgent() {
        // Prefer the per-session agent; fall back to a legacy global agent (sessionId=null)
        let agent = await AIAgent.findOne({ userId: this.userId, sessionId: this.sessionId }).lean();
        if (!agent)
            agent = await AIAgent.findOne({ userId: this.userId, sessionId: null }).lean();
        return agent;
    }
    async buildHistory(remoteJid, limit = 12) {
        try {
            const rows = await ChatLog.find({ sessionId: this.sessionId, remoteJid })
                .sort({ timestamp: -1 })
                .limit(limit)
                .lean();
            return rows.reverse().filter(r => r.text).map(r => ({ role: (r.role === 'assistant' ? 'assistant' : 'user'), text: r.text }));
        }
        catch (e) {
            console.error('[Engine] buildHistory failed:', e);
            return [];
        }
    }
    async logChat(remoteJid, role, text, pushName, source = 'manual', senderNumber, messageId, msgType, extra) {
        try {
            await ChatLog.create({
                sessionId: this.sessionId,
                userId: this.userId,
                remoteJid,
                senderNumber: senderNumber || '',
                ...(messageId ? { messageId } : {}),
                ...(msgType && msgType !== 'unknown' ? { type: msgType } : {}),
                ...(extra?.media ? { media: extra.media } : {}),
                ...(extra?.transcript ? { transcript: extra.transcript } : {}),
                ...(extra?.sentiment ? { sentiment: extra.sentiment } : {}),
                role,
                text: (text || '').slice(0, 4000),
                pushName,
                source,
                timestamp: Math.floor(Date.now() / 1000)
            });
        }
        catch (e) {
            console.error('[Engine] logChat failed:', e);
        }
    }
    // Download an incoming voice note and transcribe it via Groq Whisper (session key pool → env key).
    async transcribeAudio(msg) {
        try {
            const agent = await this.getSessionAgent();
            const keys = (agent?.groqKeys || []).filter((k) => k && k.key).map((k) => k.key);
            if (process.env.GROQ_API_KEY)
                keys.push(process.env.GROQ_API_KEY);
            if (keys.length === 0) {
                console.warn('[STT] No Groq key available for transcription.');
                return null;
            }
            let audio = await this.downloadMedia(msg);
            if (!audio || !audio.length)
                return null;
            try {
                audio = await transcodeToWav(audio);
            }
            catch (e) {
                console.warn('[STT] WAV transcode failed, using raw:', e.message);
            }
            for (const key of keys) {
                try {
                    const form = new FormData();
                    form.append('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav');
                    form.append('model', 'whisper-large-v3-turbo');
                    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${key}` },
                        body: form
                    });
                    if (res.ok) {
                        const data = await res.json();
                        return (data.text || '').trim() || null;
                    }
                    if ([429, 401, 403].includes(res.status)) {
                        console.warn(`[STT] Groq key failed (${res.status}), trying next...`);
                        continue;
                    }
                    console.error('[STT] Groq transcription error', res.status, (await res.text().catch(() => '')).slice(0, 150));
                    return null;
                }
                catch (e) {
                    console.error('[STT] request error:', e);
                }
            }
            return null;
        }
        catch (e) {
            console.error('[STT] transcribeAudio error:', e);
            return null;
        }
    }
    // Find a voice/attachment knowledge entry whose question (fuzzy) matches the message.
    matchRichEntry(agent, text) {
        const entries = (agent?.knowledgeBase || []).filter((e) => e && (e.audio || e.media));
        if (entries.length === 0 || !text)
            return null;
        for (const entry of entries) {
            const keywords = String(entry.question || '').split(',').map((k) => k.trim()).filter((k) => k.length > 0);
            for (const kw of keywords) {
                if (AutoReplyService.fuzzyContains(text, kw))
                    return entry;
            }
        }
        return null;
    }
    // Dispatch a rich knowledge answer: voice note or media attachment.
    async sendRichAnswer(remoteJid, entry, quotedMsg, saveConvos) {
        if (entry.audio)
            return this.sendVoiceNote(remoteJid, entry, quotedMsg, saveConvos);
        if (entry.media)
            return this.sendMediaAnswer(remoteJid, entry, quotedMsg, saveConvos);
    }
    // Send a recorded voice note (and optional caption text) as the answer.
    async sendVoiceNote(remoteJid, entry, quotedMsg, saveConvos) {
        try {
            const base64 = entry.audio.includes(',') ? entry.audio.split(',')[1] : entry.audio;
            let audioBuffer = Buffer.from(base64, 'base64');
            let mime = entry.audioMime || 'audio/ogg; codecs=opus';
            // WhatsApp voice notes need ogg/opus. Browser recordings are usually webm/opus → transcode.
            if (!/ogg/i.test(mime)) {
                try {
                    audioBuffer = await transcodeToOggOpus(audioBuffer);
                    mime = 'audio/ogg; codecs=opus';
                    console.log('[Voice] Transcoded recording to ogg/opus.');
                }
                catch (e) {
                    console.error('[Voice] Transcode failed, sending raw audio:', e.message);
                }
            }
            await humanDelay(800 + Math.random() * 1200);
            await this.sock.sendPresenceUpdate('recording', remoteJid);
            await humanDelay(1500);
            await this.sock.sendPresenceUpdate('paused', remoteJid);
            const sent = await this.sock.sendMessage(remoteJid, { audio: audioBuffer, ptt: true, mimetype: mime }, { quoted: quotedMsg });
            if (sent?.key?.id) {
                this.sentMessageIds.add(sent.key.id);
                sentMessagesCache.set(sent.key.id, sent);
                setTimeout(() => this.sentMessageIds.delete(sent.key.id), 15000);
            }
            // Optional text caption after the voice note
            if (entry.answer && String(entry.answer).trim()) {
                const t = await this.sock.sendMessage(remoteJid, { text: String(entry.answer) });
                if (t?.key?.id) {
                    this.sentMessageIds.add(t.key.id);
                    setTimeout(() => this.sentMessageIds.delete(t.key.id), 15000);
                }
            }
            const to = this.numberFor(remoteJid, quotedMsg?.key);
            let voiceMedia = null;
            if (this.integrationWants()) {
                try {
                    voiceMedia = await saveMedia(this.sessionId, audioBuffer, { mimeType: mime, fileName: null, ptt: true, direction: 'out', messageId: sent?.key?.id });
                }
                catch {
                    voiceMedia = null;
                }
            }
            if (saveConvos)
                await this.logChat(remoteJid, 'assistant', '🎤 [رسالة صوتية]' + (entry.answer ? ` ${entry.answer}` : ''), undefined, 'ai', to, sent?.key?.id, 'audio', { media: voiceMedia });
            this.emitOut({ messageId: sent?.key?.id, jid: remoteJid, to, type: 'audio', text: entry.answer ? String(entry.answer) : '', media: voiceMedia, source: 'ai' });
            console.log(`[AI] Sent VOICE answer to ${remoteJid}`);
        }
        catch (e) {
            console.error('[AI] Failed to send voice answer:', e);
        }
    }
    // Send an image/video/document knowledge answer (base64 or URL) with optional caption.
    async sendMediaAnswer(remoteJid, entry, quotedMsg, saveConvos) {
        try {
            const media = entry.media;
            const isUrl = media.startsWith('http');
            const caption = entry.answer && String(entry.answer).trim() ? String(entry.answer) : undefined;
            const buf = () => Buffer.from(media.includes(',') ? media.split(',')[1] : media, 'base64');
            const dataMime = media.startsWith('data:') ? media.slice(5, media.indexOf(';')) : '';
            const presence = entry.mediaType === 'video' ? 'recording' : 'composing';
            await humanDelay(800 + Math.random() * 1200);
            await this.sock.sendPresenceUpdate(presence, remoteJid);
            await humanDelay(1200);
            await this.sock.sendPresenceUpdate('paused', remoteJid);
            let payload;
            if (entry.mediaType === 'image') {
                payload = { image: isUrl ? { url: media } : buf(), caption };
            }
            else if (entry.mediaType === 'video') {
                payload = { video: isUrl ? { url: media } : buf(), caption };
            }
            else {
                payload = { document: isUrl ? { url: media } : buf(), fileName: entry.fileName || 'file', mimetype: dataMime || 'application/octet-stream', caption };
            }
            const sent = await this.sock.sendMessage(remoteJid, payload, { quoted: quotedMsg });
            if (sent?.key?.id) {
                this.sentMessageIds.add(sent.key.id);
                sentMessagesCache.set(sent.key.id, sent);
                setTimeout(() => this.sentMessageIds.delete(sent.key.id), 15000);
            }
            const to = this.numberFor(remoteJid, quotedMsg?.key);
            let outMedia = null;
            if (this.integrationWants()) {
                const mt = dataMime || (entry.mediaType === 'image' ? 'image/jpeg' : entry.mediaType === 'video' ? 'video/mp4' : 'application/octet-stream');
                try {
                    outMedia = isUrl
                        ? { mediaId: null, mimeType: mt, fileName: entry.fileName || null, size: 0, url: media }
                        : await saveMedia(this.sessionId, buf(), { mimeType: mt, fileName: entry.fileName || null, direction: 'out', messageId: sent?.key?.id });
                }
                catch {
                    outMedia = null;
                }
            }
            if (saveConvos)
                await this.logChat(remoteJid, 'assistant', `📎 [${entry.mediaType}]` + (entry.answer ? ` ${entry.answer}` : ''), undefined, 'ai', to, sent?.key?.id, entry.mediaType, { media: outMedia });
            this.emitOut({ messageId: sent?.key?.id, jid: remoteJid, to, type: entry.mediaType || 'document', text: caption || '', media: outMedia, source: 'ai' });
            console.log(`[AI] Sent ${entry.mediaType} answer to ${remoteJid}`);
        }
        catch (e) {
            console.error('[AI] Failed to send media answer:', e);
        }
    }
    get currentStatus() {
        return this.status;
    }
}
