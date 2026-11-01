
/**
 * WhatsApp Engine (SaaS Core)
 * This engine is designed to work in a Node.js environment with Baileys and File Storage.
 */

import { makeWASocket, DisconnectReason, BufferJSON, AuthenticationCreds, fetchLatestBaileysVersion, Browsers, downloadMediaMessage } from '@whiskeysockets/baileys';
import P from 'pino';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import NodeCache from 'node-cache';
import { v4 as uuidv4 } from 'uuid';
import { storage } from './storage.js';
import { AutoReplyService } from './autoReplyService.js';
import { useMongoDBAuthState } from './mongoAuth.js';
import { AuthState, Message, AIAgent, ChatLog } from '../models/index.js';
import { getAIResponse } from './aiService.js';
import { EventEmitter } from 'events';
import { toUserJid } from './phone.js';
import { buildMessageContent, detectIncomingType, mapWaStatus, OutType, SendOptions } from './messagePayload.js';

/** Connection state exposed to the integration API (independent of any socket.io client). */
export type LiveStatus = 'IDLE' | 'CONNECTING' | 'QR' | 'PAIRING' | 'CONNECTED' | 'DISCONNECTED' | 'ERROR';
export interface LiveState {
  status: LiveStatus;
  qr: string | null;          // raw QR payload from Baileys (latest), only while status is QR
  pairingCode: string | null; // 8-char pairing code, only while status is PAIRING
  phone: string | null;
  pushName: string | null;
  lastSeenAt: Date | null;
  lastError: string | null;
  updatedAt: Date;
}


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Cache to handle "Over 2000 messages into the future" decryption errors
const msgRetryCounterCache = new NodeCache();

// Cache to store sent messages for handling client-side decryption retries (Fix: "Waiting for this message")
const sentMessagesCache = new NodeCache({ stdTTL: 3600, checkperiod: 600 }); // Store for 1 hour

// Human takeover: minutes the bot stays silent after the owner replies manually, then auto-resumes.
const HUMAN_TAKEOVER_MINUTES = Number(process.env.HUMAN_TAKEOVER_MINUTES) || 60;

// Convert recorded audio (e.g. browser webm/opus) to ogg/opus so WhatsApp accepts it as a voice note.
const transcodeToOggOpus = (input: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
  const ffmpegBin = ffmpegStatic as unknown as (string | null);
  if (!ffmpegBin) return reject(new Error('ffmpeg not available'));
  const ff = spawn(ffmpegBin, ['-i', 'pipe:0', '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-f', 'ogg', 'pipe:1']);
  const out: Buffer[] = [];
  const errs: Buffer[] = [];
  ff.stdout.on('data', (d: Buffer) => out.push(d));
  ff.stderr.on('data', (d: Buffer) => errs.push(d));
  ff.on('error', reject);
  ff.on('close', (code: number) => (code === 0 && out.length)
    ? resolve(Buffer.concat(out))
    : reject(new Error('ffmpeg failed: ' + Buffer.concat(errs).toString().slice(-200))));
  ff.stdin.on('error', () => { /* ignore EPIPE */ });
  ff.stdin.write(input);
  ff.stdin.end();
});

// Convert any audio to 16kHz mono WAV — the friendliest input for speech-to-text.
const transcodeToWav = (input: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
  const bin = ffmpegStatic as unknown as (string | null);
  if (!bin) return reject(new Error('ffmpeg not available'));
  const ff = spawn(bin, ['-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1']);
  const out: Buffer[] = [];
  const errs: Buffer[] = [];
  ff.stdout.on('data', (d: Buffer) => out.push(d));
  ff.stderr.on('data', (d: Buffer) => errs.push(d));
  ff.on('error', reject);
  ff.on('close', (code: number) => (code === 0 && out.length)
    ? resolve(Buffer.concat(out))
    : reject(new Error('ffmpeg wav failed: ' + Buffer.concat(errs).toString().slice(-200))));
  ff.stdin.on('error', () => { /* ignore EPIPE */ });
  ff.stdin.write(input);
  ff.stdin.end();
});

export class WhatsAppEngine {
  private userId: string;
  private sessionId: string;
  private instanceId: string;
  private status: 'IDLE' | 'QR' | 'CONNECTED' | 'ERROR' = 'IDLE';
  private sock: any = null;
  private retryCount = 0;
  private conflictCount = 0;
  private decryptionErrorCount = 0;
  private decryptionErrorTimer: NodeJS.Timeout | null = null;
  private connectionStabilityTimeout: NodeJS.Timeout | null = null;
  private sentMessageIds = new Set<string>();
  private isShuttingDown = false;
  private flushAuth: (() => Promise<void>) | null = null;
  // Bumped whenever a socket is replaced on purpose, so events from the old socket are ignored.
  private generation = 0;
  private pairingPhone: string | null = null;
  private pairingRequested = false;

  /**
   * Engine events (consumed by SessionService for the integration API):
   *  'state'          (LiveState)  — every connection-state change
   *  'message.in'     ({ messageId, from, jid, pushName, type, text, timestamp })
   *  'message.status' ({ messageId, jid, status, timestamp })
   */
  public readonly events = new EventEmitter();
  private live: LiveState = { status: 'IDLE', qr: null, pairingCode: null, phone: null, pushName: null, lastSeenAt: null, lastError: null, updatedAt: new Date() };

  constructor(userId: string, sessionId: string) {
    this.userId = userId;
    this.sessionId = sessionId;
    this.instanceId = uuidv4();
    this.events.setMaxListeners(20);
  }

  public get liveState(): LiveState {
    return { ...this.live };
  }

  /** Seed persisted info (phone / pushName / lastSeenAt / initial status) after a restart. */
  public seedLiveState(seed: Partial<LiveState>) {
    this.live = { ...this.live, ...seed, updatedAt: new Date() };
  }

  private setLive(patch: Partial<LiveState>) {
    this.live = { ...this.live, ...patch, updatedAt: new Date() };
    try { this.events.emit('state', this.liveState); } catch (e) { console.error('[Engine] state listener error:', e); }
  }

  private touch() {
    this.live.lastSeenAt = new Date();
  }

  /** True while a Baileys socket exists (connecting, waiting for QR/pairing, or connected). */
  public get hasSocket(): boolean {
    return !!this.sock;
  }

  /** The phone number the current pairing-code attempt is for (null in QR mode). */
  public get pendingPairingPhone(): string | null {
    return this.pairingPhone;
  }

  /**
   * Drop the current (not yet connected) socket WITHOUT logging out or wiping auth data,
   * e.g. to switch from QR to pairing-code linking. Events from the old socket are ignored.
   */
  async resetSocket() {
    this.generation++;
    const old = this.sock;
    this.sock = null;
    this.status = 'IDLE';
    if (this.connectionStabilityTimeout) clearTimeout(this.connectionStabilityTimeout);
    try { if (old) await old.end(undefined); } catch { /* ignore */ }
    this.setLive({ status: 'IDLE', qr: null, pairingCode: null });
  }

  // Auth path is no longer needed but we keep folder logic just in case or remove if safe
  private getAuthPath() {
    return path.join(__dirname, '../data/auth_info_baileys', this.sessionId);
  }

  /**
   * Initialize Session
   */
  async startSession(onQR: (qr: string) => void, onConnected: () => void, onError?: (reason: any) => void, options?: { pairingPhone?: string | null }) {
    if (options && 'pairingPhone' in options) this.pairingPhone = options.pairingPhone || null;
    if (this.isShuttingDown) return; // e.g. a pending reconnect firing after SIGTERM
    if (this.sock || this.status === 'CONNECTED') {
      console.log(`[Engine] Session ${this.sessionId} is already active/connecting. Ignoring start request.`);
      if (this.status === 'CONNECTED') onConnected();
      return;
    }

    this.status = 'QR';
    const gen = ++this.generation;
    this.pairingRequested = false;
    this.setLive({ status: 'CONNECTING', lastError: null });
    console.log(`[Engine] Starting Baileys socket for session ${this.sessionId} (Mongo Auth)...`);

    try {
      // Fetch latest version with a hardcoded fallback to avoid 405 errors
      let version: [number, number, number] = [2, 3000, 1017531287];
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
        console.log(`[Engine] Using fetched version ${version.join('.')} for ${this.sessionId}`);
      } catch (e) {
        console.warn(`[Engine] Failed to fetch latest version, using fallback ${version.join('.')}`);
      }

      // Use MongoDB Auth Adapter
      const { state, saveCreds, flush } = await useMongoDBAuthState(this.sessionId);
      this.flushAuth = flush;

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
          const jid = key.remoteJid!;
          console.log(`[Engine] [v19] Received RETRY request from ${jid}. ID: ${key.id}`);

          // 1. Check memory cache first
          const cached = sentMessagesCache.get(key.id!);
          if (cached) {
            console.log(`[Engine] [SUCCESS] Fulfilled retry from memory for: ${key.id}`);
            return (cached as any).message || undefined;
          }

          // 2. Check MongoDB
          try {
            const stored = await Message.findOne({ id: key.id, sessionId: this.sessionId }).lean();
            if (stored && stored.content) {
              console.log(`[Engine] [SUCCESS] Fulfilled retry from MongoDB for: ${key.id}`);
              // v20: Safely revive Protobuf buffers
              const parsedContent = JSON.parse(stored.content as string, BufferJSON.reviver);
              return parsedContent;
            }
          } catch (err) {
            console.error('[Engine] [ERROR] DB Fetch failed for retry:', err);
          }

          console.warn(`[Engine] [v17] [FAILURE] No content found for retry.`);
          return undefined;
        },
        markOnlineOnConnect: true // v14: Helps refresh metadata
      });

      // Handle Connection Updates
      this.sock.ev.on('connection.update', async (update: any) => {
        if (gen !== this.generation) return; // stale socket (replaced via resetSocket)
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          if (this.pairingPhone && !this.sock?.authState?.creds?.registered) {
            // Pairing-code linking: ask WhatsApp for an 8-char code instead of showing the QR
            if (!this.pairingRequested) {
              this.pairingRequested = true;
              try {
                const code = await this.sock.requestPairingCode(this.pairingPhone);
                console.log(`[Engine] Pairing code generated for ${this.sessionId}`);
                if (gen === this.generation) this.setLive({ status: 'PAIRING', pairingCode: code, qr: null });
              } catch (e: any) {
                this.pairingRequested = false;
                console.error(`[Engine] requestPairingCode failed for ${this.sessionId}:`, e?.message || e);
                if (gen === this.generation) this.setLive({ status: 'ERROR', lastError: 'PAIRING_FAILED: ' + (e?.message || 'unknown') });
              }
            }
          } else {
            console.log(`[Engine] QR Code generated for ${this.sessionId}`);
            const qrDataUrl = `data:image/png;base64,${qr}`;
            this.setLive({ status: 'QR', qr, pairingCode: null });
            onQR(qrDataUrl);
          }
        }

        if (connection === 'open') {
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
          if (this.connectionStabilityTimeout) clearTimeout(this.connectionStabilityTimeout);
          this.connectionStabilityTimeout = setTimeout(() => {
            this.retryCount = 0;
            console.log(`[Engine] Session ${this.sessionId} connection stabilized. Retry count reset.`);
          }, 15000);

          onConnected();
        } else if (connection === 'close') {
          const reason = (lastDisconnect?.error as any)?.output?.statusCode;
          console.log(`[Engine] Connection closed for ${this.sessionId}. Reason: ${reason}`);

          // Closed on purpose for a process restart: don't reconnect and don't wipe auth data
          if (this.isShuttingDown) {
            this.sock = null;
            this.status = 'IDLE';
            if (this.connectionStabilityTimeout) clearTimeout(this.connectionStabilityTimeout);
            return;
          }

          if (this.status !== 'ERROR') {
            this.status = 'IDLE';
          }
          this.sock = null;
          if (this.connectionStabilityTimeout) clearTimeout(this.connectionStabilityTimeout);

          const isConflict = reason === 440;
          const isInvalidSession = reason === 405 || reason === 401 || reason === DisconnectReason.loggedOut;

          let shouldReconnect = !isInvalidSession;

          if (isConflict) {
            this.conflictCount++;
            console.warn(`[Engine] CONFLICT detected for ${this.sessionId} (Count: ${this.conflictCount}).`);
            if (this.conflictCount > 3) {
              shouldReconnect = false;
            } else {
              await new Promise(resolve => setTimeout(resolve, 3000));
              const currentSession = await storage.getItem('sessions', { id: this.sessionId });
              const isOwner = currentSession?.instanceId === this.instanceId;
              if (!isOwner || !currentSession || currentSession.status === 'TERMINATED' || currentSession.status === 'DISCONNECTED') {
                shouldReconnect = false;
              } else {
                const phoneNumber = currentSession.phoneNumber;
                if (phoneNumber) {
                  const allSessions = await storage.getItems('sessions', { phoneNumber });
                  const newerActive = allSessions.find(s => s.id !== this.sessionId && s.status === 'CONNECTED');
                  if (newerActive) shouldReconnect = false;
                }
              }
            }
          }

          if (shouldReconnect) {
            const delay = isConflict ? 20000 : Math.min(Math.pow(2, this.retryCount) * 1000, 30000);
            this.retryCount++;
            this.setLive({ status: 'CONNECTING', qr: null, pairingCode: null });
            setTimeout(() => this.startSession(onQR, onConnected), delay);
          } else {
            this.status = 'ERROR';
            this.setLive({ status: reason === 440 ? 'ERROR' : 'DISCONNECTED', qr: null, pairingCode: null, lastError: String(reason || 'stopped') });
            if (reason !== 440) await this.cleanupData();
            if (onError) onError(reason || 'stopped');
          }
        }
      });

      // Handle Creds Update
      this.sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch (err) {
          console.error('[Engine] Failed to save credentials:', err);
        }
        const credName = this.sock?.authState?.creds?.me?.name;
        if (gen === this.generation && this.status === 'CONNECTED' && credName && credName !== '~' && credName !== this.live.pushName) {
          this.setLive({ pushName: credName });
        }
      });

      // --- Delivery receipts for messages we sent (integration API → message.status webhooks) ---
      this.sock.ev.on('messages.update', (updates: any[]) => {
        if (gen !== this.generation) return;
        for (const u of updates || []) {
          if (!u?.key?.fromMe || !u.key.id || u.update?.status === undefined || u.update?.status === null) continue;
          const status = mapWaStatus(u.update.status);
          if (!status) continue;
          this.events.emit('message.status', { messageId: u.key.id, jid: u.key.remoteJid, status, timestamp: new Date() });
        }
      });
      this.sock.ev.on('message-receipt.update', (updates: any[]) => {
        if (gen !== this.generation) return;
        for (const u of updates || []) {
          if (!u?.key?.fromMe || !u.key.id) continue;
          const r = u.receipt || {};
          const status = (r.readTimestamp || r.playedTimestamp) ? 'read' : (r.receiptTimestamp ? 'delivered' : null);
          if (!status) continue;
          this.events.emit('message.status', { messageId: u.key.id, jid: u.key.remoteJid, status, timestamp: new Date() });
        }
      });

      // --- Contact Handling ---

      // 1. Initial Contact Sync from WhatsApp (Phonebook)
      this.sock.ev.on('contacts.upsert', async (contacts: any[]) => {
        console.log(`[Engine] Received ${contacts.length} contacts (Phonebook).`);
        if (contacts.length > 0) console.log('[Engine] Sample contact:', JSON.stringify(contacts[0]));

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
      this.sock.ev.on('messages.upsert', async ({ messages, type }: { messages: any[], type: string }) => {
        if (gen !== this.generation) return;
        console.log(`[Engine] messages.upsert event: ${messages.length} messages, Type: ${type}`);
        this.touch();

        if (type === 'notify' || type === 'append') {
          const contactsToUpdate = [];
          for (const msg of messages) {
            let remoteJid = msg.key.remoteJid;
            console.log(`[Engine] Incoming msg from ${remoteJid}, fromMe: ${msg.key.fromMe}`);

            const m = msg.message;
            const messageContent = m?.ephemeralMessage?.message || m?.viewOnceMessage?.message || m?.viewOnceMessageV2?.message || m;
            let textContent = (messageContent?.conversation || messageContent?.extendedTextMessage?.text || messageContent?.imageMessage?.caption || '').trim();
            const lowerText = textContent.toLowerCase();
            const hasMedia = !!(messageContent?.imageMessage || messageContent?.videoMessage || messageContent?.audioMessage || messageContent?.documentMessage);

            // --- v14/v15/v16: Auto Signal Repair for Decryption Issues ---
            // If the message is ciphertext (Type 1), we can't read it. We must reset the session.
            const isCiphertext = !!msg.messageStubType || (!msg.message && !msg.key.fromMe && !m?.protocolMessage && !m?.senderKeyDistributionMessage);

            if (isCiphertext) {
              console.warn(`[Engine] [v19] Decryption failure from ${remoteJid}. Letting Baileys internal retry handle it natively.`);
              continue; // Skip only this broken message, keep processing the rest of the batch
            }

            const isUnmuteCommand = ['#bot', '#unmute', '!bot', '/bot', 'unmute', '#تفعيل'].includes(lowerText);
            const isFixCommand = ['#fix', '#اصلاح', '#repair', 'تصليح'].includes(lowerText);

            if (isFixCommand) {
              console.log(`[Engine] Manual Repair requested for ${remoteJid}`);
              try {
                // Baileys v7 exposes deleteSession(jids); older builds had clearSession(jid)
                const repo = this.sock?.signalRepository;
                if (repo?.deleteSession || repo?.clearSession) {
                  if (repo.deleteSession) await repo.deleteSession([remoteJid]);
                  else await repo.clearSession(remoteJid);
                  await this.send(remoteJid, 'text', '✅ تم إصلاح التشفير لهذا الرقم. يرجى المحاولة مرة أخرى.');
                }
              } catch (e) {
                console.error('[Engine] Manual Fix failed:', e);
              }
              return;
            }

            // --- Global System Commands (#bot) ---
            if (isUnmuteCommand) {
              console.log(`[Engine] SYSTEM COMMAND detected (fromMe: ${msg.key.fromMe}): UNMUTE for ${remoteJid}`);
              try {
                await storage.deleteItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
                // Optional: Notify on successful unmute (Only once)
                // if (!msg.key.fromMe) await this.sock.sendMessage(remoteJid, { text: "🤖 Bot Re-enabled!" });
              } catch (err) {
                console.error('[Engine] Failed to unmute chat:', err);
              }
              // If it's a command, we don't want to trigger auto-replies or takeover
              continue;
            }

            if (msg.key.fromMe) {
              // Ignore bot's own messages (Auto-Replies) to prevent triggering Human Takeover
              if (msg.key.id && this.sentMessageIds.has(msg.key.id)) {
                continue;
              }

              // --- Human Takeover Logic (Muting) ---
              // If user replies manually, mute the bot for this chat
              const msgTimestamp = msg.messageTimestamp;
              const now = Math.floor(Date.now() / 1000);
              const isStale = msgTimestamp && (now - Number(msgTimestamp) > 60);

              if (remoteJid && !remoteJid.includes('@broadcast') && !remoteJid.includes('@g.us') && !isStale && type !== 'append') {
                // Ignore protocol/system messages
                if (m?.protocolMessage || m?.senderKeyDistributionMessage || m?.peerDataOperationRequestMessage) continue;

                // Only proceed if there's actual content (already checked isUnmuteCommand above)
                if (!textContent && !hasMedia) continue;

                const muteUntil = new Date(Date.now() + HUMAN_TAKEOVER_MINUTES * 60 * 1000);
                console.log(`[Human Takeover] MANUAL REPLY detected. Pausing bot for ${remoteJid} for ${HUMAN_TAKEOVER_MINUTES} min (until ${muteUntil.toISOString()}).`);
                try {
                  await storage.saveItem('muted_chats', {
                    sessionId: this.sessionId,
                    chatId: remoteJid,
                    mutedUntil: muteUntil
                  });
                } catch (err) {
                  console.error('[Human Takeover] Failed to mute chat:', err);
                }
              } else if (isStale) {
                console.log(`[Human Takeover] Ignored stale manual reply from ${remoteJid} (Age: ${now - Number(msgTimestamp)}s)`);
              }
              continue;
            }

            // Allow @s.whatsapp.net AND @lid (Lightning IDs)
            if (!remoteJid || remoteJid.includes('@broadcast') || (!remoteJid.includes('@s.whatsapp.net') && !remoteJid.includes('@lid'))) continue;

            const pushName = msg.pushName;

            // --- Speech-to-Text: transcribe incoming voice notes so the bot understands them ---
            if (!textContent && messageContent?.audioMessage) {
              const transcript = await this.transcribeAudio(msg);
              if (transcript) {
                textContent = transcript;
                console.log(`[STT] Voice note from ${remoteJid} → "${transcript.slice(0, 80)}"`);
              }
            }

            // --- Integration API event (signed webhook dispatched by SessionService) ---
            if (type === 'notify') {
              const inType = detectIncomingType(messageContent);
              if (inType !== 'unknown' || textContent) {
                const alt = (msg.key as any)?.remoteJidAlt || (msg.key as any)?.senderPn;
                const fromNumber = (alt && String(alt).includes('@s.whatsapp.net'))
                  ? String(alt).split('@')[0].replace(/\D/g, '')
                  : (remoteJid.includes('@s.whatsapp.net') ? remoteJid.split('@')[0].replace(/\D/g, '') : remoteJid.split('@')[0]);
                try {
                  this.events.emit('message.in', {
                    messageId: msg.key.id,
                    from: fromNumber,
                    jid: remoteJid,
                    pushName: pushName || null,
                    type: inType,
                    text: textContent || '',
                    timestamp: new Date((Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000)
                  });
                } catch (e) { console.error('[Engine] message.in listener error:', e); }
              }
            }

            // --- Webhook Trigger (n8n & Multiple) ---
            try {
              const session = await storage.getItem('sessions', { id: this.sessionId });

              // Collect all unique URLs
              const targets = new Set<string>();

              // 1. Legacy Single
              if (session?.webhookUrl) targets.add(session.webhookUrl);

              // 2. Legacy Array
              if (session?.webhookUrls && Array.isArray(session.webhookUrls)) {
                session.webhookUrls.forEach((url: string) => {
                  if (url && typeof url === 'string') targets.add(url);
                });
              }

              // 3. New Named Webhooks
              if (session?.webhooks && Array.isArray(session.webhooks)) {
                session.webhooks.forEach((w: any) => {
                  if (w.url && typeof w.url === 'string') targets.add(w.url);
                });
              }

              if (targets.size > 0) {
                console.log(`[Webhook] Reforwarding message from ${remoteJid} to ${targets.size} endpoints.`);

                // Determine message type and content
                let msgType = 'text';
                let msgContent = '';

                if (msg.message?.conversation) {
                  msgContent = msg.message.conversation;
                } else if (msg.message?.extendedTextMessage?.text) {
                  msgContent = msg.message.extendedTextMessage.text;
                } else if (msg.message?.imageMessage) {
                  msgType = 'image';
                  msgContent = '[Image]'; // We could potentially download and upload, or just notify
                } else if (msg.message?.videoMessage) {
                  msgType = 'video';
                  msgContent = '[Video]';
                } else if (msg.message?.audioMessage) {
                  msgType = 'audio';
                  msgContent = '[Audio]';
                } else if (msg.message?.documentMessage) {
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
                const promises = Array.from(targets).map(url =>
                  fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                  }).catch(err => console.error(`[Webhook] Failed to send to ${url}:`, err.message))
                );

                // We don't await all to avoid blocking, but maybe we should await Promise.allSettled slightly?
                // The original code didn't await. Let's keep it async.
              }
            } catch (whErr) {
              console.error('[Webhook] Error:', whErr);
            }

            // --- Auto Reply: AI + Knowledge (primary), keyword rules (legacy fallback) ---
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
                } else {
                  await storage.deleteItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid });
                  console.log(`[Human Takeover] Auto-resumed ${remoteJid} (takeover window elapsed).`);
                }
              }

              if (textContent) {
                // Resolve the per-session AI agent and build memory BEFORE logging the
                // current turn, so the prompt history doesn't duplicate it.
                const agent = await this.getSessionAgent();
                const chatCfg = await storage.getItem('chat_settings', { sessionId: this.sessionId, remoteJid });
                const aiBlocked = !!(chatCfg && chatCfg.aiDisabled);
                const aiActive = !!(agent && agent.isActive) && !aiBlocked;
                const history = (aiActive && saveConvos) ? await this.buildHistory(remoteJid) : [];

                // Resolve the customer's real phone number: for @lid chats it comes from key.remoteJidAlt
                // (Baileys v7; v6 called it senderPn), for normal chats it's the JID itself.
                // Stored so campaigns get the real mobile, not the LID.
                const altJid = (msg.key as any)?.remoteJidAlt || (msg.key as any)?.senderPn;
                const senderPn = altJid && altJid.includes('@s.whatsapp.net') ? altJid as string : undefined;
                const senderNumber = senderPn
                    ? senderPn.split('@')[0].replace(/\D/g, '')
                    : (remoteJid.includes('@s.whatsapp.net') ? remoteJid.split('@')[0].replace(/\D/g, '') : '');

                // Record the inbound message (skipped if saving is disabled for this session)
                if (saveConvos) await this.logChat(remoteJid, 'user', textContent, pushName, 'manual', senderNumber, msg.key.id, detectIncomingType(messageContent));

                if (replyDisabled) {
                  console.log(`[Reply] SKIP ${remoteJid}: auto-reply is OFF for this session (master switch "التشغيل العام").`);
                } else if (isMuted) {
                  console.log(`[Reply] SKIP ${remoteJid}: human takeover active — bot paused, auto-resumes within ${HUMAN_TAKEOVER_MINUTES} min (or send #bot).`);
                } else if (aiBlocked) {
                  console.log(`[Reply] SKIP ${remoteJid}: AI disabled for this customer (per-chat setting).`);
                } else if (aiActive) {
                  // 1) AI Agent: voice answer fast-path → otherwise text via knowledge base + memory
                  try {
                    const richEntry = this.matchRichEntry(agent, textContent);
                    if (richEntry) {
                      await this.sendRichAnswer(remoteJid, richEntry, msg, saveConvos);
                    } else {
                    let agentForReply: any = (chatCfg && chatCfg.customPrompt)
                      ? { ...(agent as any), systemPrompt: `${(agent as any).systemPrompt || ''}\n\nتعليمات خاصة لهذا العميل تحديداً (لها الأولوية):\n${chatCfg.customPrompt}` }
                      : agent;

                    // Human-handoff: if a supervisor phone is set, let the AI request escalation via a token
                    const sessionRec = await storage.getItem('sessions', { id: this.sessionId });
                    const supervisorPhone = (sessionRec?.supervisorPhone || '').replace(/\D/g, '');
                    if (supervisorPhone) {
                      agentForReply = { ...(agentForReply as any), systemPrompt: `${(agentForReply as any).systemPrompt || ''}\n\n[تعليمات التصعيد] إذا طلب العميل التحدث مع موظف/إنسان، أو كان غاضباً أو لديه شكوى لا تستطيع حلّها، أو واجه مشكلة تتطلب تدخلاً بشرياً، فأضِف الوسم [HUMAN_TAKEOVER] في نهاية ردّك. سيُحذف الوسم تلقائياً قبل الإرسال للعميل وسيتم إشعار المسؤول.` };
                    }

                    let aiReply = await getAIResponse(agentForReply as any, textContent, history);
                    let needsHuman = false;
                    if (aiReply && /\[HUMAN[_\s-]?TAKEOVER\]/i.test(aiReply)) {
                      needsHuman = true;
                      aiReply = aiReply.replace(/\[HUMAN[_\s-]?TAKEOVER\]/ig, '').trim();
                      if (!aiReply) aiReply = 'تم تحويل محادثتك إلى أحد ممثلي خدمة العملاء، وسيتم التواصل معك في أقرب وقت. شكراً لتفهمك 🙏';
                    }
                    if (aiReply) {
                      await new Promise(r => setTimeout(r, 800 + Math.random() * 1500));
                      await this.sock.sendPresenceUpdate('composing', remoteJid);
                      await new Promise(r => setTimeout(r, Math.min(6000, 1500 + aiReply.length * 25)));
                      await this.sock.sendPresenceUpdate('paused', remoteJid);
                      const aiSent = await this.sock.sendMessage(remoteJid, { text: aiReply }, { quoted: msg });
                      if (aiSent?.key?.id) {
                        this.sentMessageIds.add(aiSent.key.id);
                        sentMessagesCache.set(aiSent.key.id, aiSent);
                        setTimeout(() => this.sentMessageIds.delete(aiSent.key.id!), 15000);
                      }
                      if (saveConvos) await this.logChat(remoteJid, 'assistant', aiReply, undefined, 'ai');
                      console.log(`[AI] Sent AI response to ${remoteJid}`);

                      // Escalation: notify the supervisor on WhatsApp + pause the bot for this chat
                      if (needsHuman && supervisorPhone) {
                        await this.notifySupervisor(supervisorPhone, sessionRec, remoteJid, pushName, textContent);
                        try {
                          await storage.saveItem('muted_chats', { sessionId: this.sessionId, chatId: remoteJid, mutedUntil: new Date(Date.now() + HUMAN_TAKEOVER_MINUTES * 60 * 1000) });
                        } catch { /* ignore */ }
                      }
                    } else {
                      console.warn(`[Reply] NO REPLY ${remoteJid}: AI returned nothing — check GROQ_API_KEY / Groq rate limits.`);
                    }
                    }
                  } catch (aiErr) {
                    console.error('[AI] Error generating AI reply:', aiErr);
                  }
                } else {
                  // 2) Legacy keyword auto-reply (only when no active AI agent)
                  const matchedRule = await AutoReplyService.getResponse(this.userId, textContent, this.sessionId);
                  if (matchedRule) {
                    console.log(`[AutoReply] Keyword match: ${matchedRule._id} | ${matchedRule.replyType || 'text'}`);
                    const isAudio = matchedRule.replyType === 'audio';
                    const presenceType = isAudio ? 'recording' : 'composing';
                    await new Promise(r => setTimeout(r, 1000 + Math.random() * 2000));
                    await this.sock.sendPresenceUpdate(presenceType, remoteJid);
                    const humanDelay = isAudio ? 4000 : Math.min(8000, 3000 + (matchedRule.response.length * 50));
                    await new Promise(r => setTimeout(r, humanDelay));
                    await this.sock.sendPresenceUpdate('paused', remoteJid);

                    const responseText = matchedRule.response;
                    try {
                      let sentMsg;
                      if (matchedRule.replyType === 'image' && matchedRule.mediaUrl) {
                        sentMsg = await this.sock.sendMessage(remoteJid, { image: { url: matchedRule.mediaUrl }, caption: responseText }, { quoted: msg });
                      } else if (matchedRule.replyType === 'video' && matchedRule.mediaUrl) {
                        sentMsg = await this.sock.sendMessage(remoteJid, { video: { url: matchedRule.mediaUrl }, caption: responseText }, { quoted: msg });
                      } else if (matchedRule.replyType === 'document' && matchedRule.mediaUrl) {
                        sentMsg = await this.sock.sendMessage(remoteJid, { document: { url: matchedRule.mediaUrl }, mimetype: 'application/pdf', fileName: matchedRule.fileName || 'file.pdf', caption: responseText }, { quoted: msg });
                      } else if (matchedRule.replyType === 'audio' && matchedRule.mediaUrl) {
                        sentMsg = await this.sock.sendMessage(remoteJid, { audio: { url: matchedRule.mediaUrl }, ptt: true }, { quoted: msg });
                      } else {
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
                        } catch (dbErr) {
                          console.error('[Engine] Failed to persist auto-reply for retry:', dbErr);
                        }
                        setTimeout(() => this.sentMessageIds.delete(sentMsg.key.id!), 15000);
                      }
                      if (saveConvos) await this.logChat(remoteJid, 'assistant', responseText || `[${matchedRule.replyType || 'text'}]`, undefined, 'keyword');
                      console.log(`[AutoReply] Sent ${matchedRule.replyType || 'text'} response.`);
                    } catch (sendErr) {
                      console.error('[AutoReply] Failed to send response:', sendErr);
                      await this.sock.sendMessage(remoteJid, { text: `[Error sending media] ${responseText}` }, { quoted: msg });
                    }
                  } else {
                    console.log(`[Reply] NO REPLY ${remoteJid}: no active AI agent for this session and no keyword rule matched.`);
                  }
                }
              }
            } catch (err) {
              console.error('[AutoReply] Error processing message:', err);
            }
            // ------------------------

            contactsToUpdate.push({
              sessionId: this.sessionId,
              id: remoteJid,
              notify: pushName,
              name: undefined, // Never overwrite name from a message upsert
              hasMessaged: true
            });
          }

          if (contactsToUpdate.length > 0) {
            await storage.saveItems('contacts', contactsToUpdate);
          }
        }
      });

      // 3. conversation History (Chats) - REMOVED (Handled by messaging-history.set)
      this.sock.ev.on('chats.upsert', async (chats: any[]) => {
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
      this.sock.ev.on('messaging-history.set', async (data: any) => {
        const { chats, contacts, messages } = data;
        const msgCount = messages?.length || 0;
        console.log(`[Engine] Received History Sync: ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${msgCount} messages.`);

        // Map to deduplicate and merge updates for this batch
        // Key: JID, Value: Partial<Contact>
        const contactsMap = new Map<string, any>();

        const upsertContact = (id: string, data: any) => {
          if (!id.includes('@s.whatsapp.net') || id.includes('@lid')) return;
          const existing = contactsMap.get(id) || { sessionId: this.sessionId, id };
          // Merge logic: prefer new truthy values, but careful with 'name' vs 'notify'
          contactsMap.set(id, { ...existing, ...data });
        };

        // 1. Process Contacts (Phonebook names & PushNames from direct contact sync)
        if (contacts) {
          contacts.forEach((c: any) => {
            const pnId = c.id?.includes('@s.whatsapp.net') ? c.id : c.phoneNumber;
            if (!pnId) return;
            upsertContact(pnId, {
              name: c.name || undefined, // Strict name only (Saved Name)
              notify: c.notify, // Push Name (WhatsApp Name) if present
              verifiedName: c.verifiedName
            });
          });
        }

        // 2. Process Chats (Conversations state)
        if (chats) {
          chats.forEach((c: any) => {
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
          messages.forEach((msg: any) => {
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


    } catch (error) {
      console.error('[Engine] Failed to start session:', error);
      this.status = 'ERROR';
      this.setLive({ status: 'ERROR', qr: null, pairingCode: null, lastError: (error as any)?.message || 'start failed' });
      throw error;
    }
  }

  // Notify the configured supervisor on WhatsApp that a chat needs human intervention.
  private async notifySupervisor(supervisorPhone: string, sessionRec: any, customerJid: string, pushName: string | undefined, lastMessage: string) {
    try {
      if (!this.sock || this.status !== 'CONNECTED') return;
      const supervisorJid = `${supervisorPhone}@s.whatsapp.net`;
      const customerNumber = (customerJid.split('@')[0] || '').replace(/\D/g, '');
      const deviceName = sessionRec?.name || this.sessionId;
      const text =
        `🚨 *طلب تدخل بشري*\n\n` +
        `📱 الجهاز: ${deviceName}\n` +
        `👤 العميل: ${pushName || 'غير معروف'}\n` +
        `☎️ رقم العميل: ${customerNumber}\n` +
        `💬 آخر رسالة: ${lastMessage || '—'}\n\n` +
        `يرجى التواصل مع العميل في أقرب وقت. (تم إيقاف الرد الآلي مؤقتاً لهذه المحادثة)`;
      await this.sock.sendMessage(supervisorJid, { text });
      console.log(`[Human Takeover] Notified supervisor ${supervisorPhone} for ${customerJid}`);
    } catch (e: any) {
      console.error('[Human Takeover] Failed to notify supervisor:', e?.message || e);
    }
  }

  /**
   * Send a message. Numbers are normalized (Saudi/Egypt local formats → international);
   * JIDs are used as-is. Returns the real WhatsApp message id.
   * Without `opts` the message content is exactly what it always was (legacy callers);
   * `opts` (mimeType / fileName) is used by the integration API.
   */
  async send(to: string, type: OutType, content: string, caption?: string, opts?: SendOptions): Promise<{ success: true; timestamp: number; messageId: string | null; jid: string }> {
    if (this.status !== 'CONNECTED' || !this.sock) throw new Error("Device is not connected!");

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
        } catch (dbErr) {
          console.error('[Engine] Failed to persist sent message for retry:', dbErr);
        }

        setTimeout(() => this.sentMessageIds.delete(sentMsg.key.id!), 15000);
      }
      this.touch();

      return { success: true, timestamp: Date.now(), messageId: sentMsg?.key?.id || null, jid };
    } catch (error) {
      console.error(`[API] Send failed:`, error);
      throw error;
    }
  }

  async logout() {
    try {
      console.log('[Engine] Logging out...');
      if (this.sock) {
        await this.sock.logout();
        this.sock.end(undefined);
        this.sock = null;
      }
    } catch (err) {
      console.error('[Engine] Error during logout:', err);
    } finally {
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
    try {
      if (this.sock) {
        console.log(`[Engine] Closing socket for ${this.sessionId} (shutdown)...`);
        await this.sock.end(undefined);
        this.sock = null;
      }
    } catch (err) {
      console.error(`[Engine] Error closing socket for ${this.sessionId}:`, err);
    }
    try {
      if (this.flushAuth) await this.flushAuth();
    } catch (err) {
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
    } catch (e) {
      console.error('[Engine] Failed to clear data:', e);
    }
  }

  async validateNumber(phone: string): Promise<boolean> {
    if (this.status !== 'CONNECTED' || !this.sock) return false;
    const jid = toUserJid(phone);
    try {
      const result = await this.sock.onWhatsApp(jid);
      return result && result.length > 0 && result[0].exists;
    } catch (err) {
      console.error(`Failed to validate number ${phone}`, err);
      return false;
    }
  }

  /**
   * Check many numbers in ONE WhatsApp query. Input must already be normalized digits.
   * Returns a map number → exists. Throws when not connected.
   */
  async checkNumbers(numbers: string[]): Promise<Record<string, boolean>> {
    if (this.status !== 'CONNECTED' || !this.sock) throw new Error('Device is not connected!');
    const out: Record<string, boolean> = {};
    numbers.forEach(n => { out[n] = false; });
    if (numbers.length === 0) return out;
    const res: any[] = (await this.sock.onWhatsApp(...numbers.map(n => `${n}@s.whatsapp.net`))) || [];
    for (const r of res) {
      const n = String(r?.jid || '').split('@')[0].split(':')[0];
      if (n in out) out[n] = !!r.exists;
    }
    return out;
  }

  // --- AI Agent helpers (per-session config + conversation memory) ---

  private async getSessionAgent(): Promise<any | null> {
    // Prefer the per-session agent; fall back to a legacy global agent (sessionId=null)
    let agent = await AIAgent.findOne({ userId: this.userId, sessionId: this.sessionId }).lean();
    if (!agent) agent = await AIAgent.findOne({ userId: this.userId, sessionId: null }).lean();
    return agent;
  }

  private async buildHistory(remoteJid: string, limit = 12): Promise<{ role: 'user' | 'assistant'; text: string }[]> {
    try {
      const rows = await ChatLog.find({ sessionId: this.sessionId, remoteJid })
        .sort({ timestamp: -1 })
        .limit(limit)
        .lean();
      return rows.reverse().map(r => ({ role: (r.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant', text: r.text }));
    } catch (e) {
      console.error('[Engine] buildHistory failed:', e);
      return [];
    }
  }

  private async logChat(remoteJid: string, role: 'user' | 'assistant', text: string, pushName?: string, source: 'ai' | 'keyword' | 'manual' = 'manual', senderNumber?: string, messageId?: string, msgType?: string) {
    try {
      await ChatLog.create({
        sessionId: this.sessionId,
        userId: this.userId,
        remoteJid,
        senderNumber: senderNumber || '',
        ...(messageId ? { messageId } : {}),
        ...(msgType && msgType !== 'unknown' ? { type: msgType } : {}),
        role,
        text: (text || '').slice(0, 4000),
        pushName,
        source,
        timestamp: Math.floor(Date.now() / 1000)
      });
    } catch (e) {
      console.error('[Engine] logChat failed:', e);
    }
  }

  // Download an incoming voice note and transcribe it via Groq Whisper (session key pool → env key).
  private async transcribeAudio(msg: any): Promise<string | null> {
    try {
      const agent = await this.getSessionAgent();
      const keys: string[] = (agent?.groqKeys || []).filter((k: any) => k && k.key).map((k: any) => k.key);
      if (process.env.GROQ_API_KEY) keys.push(process.env.GROQ_API_KEY);
      if (keys.length === 0) { console.warn('[STT] No Groq key available for transcription.'); return null; }

      let audio = await downloadMediaMessage(
        msg, 'buffer', {},
        { logger: P({ level: 'silent' }) as any, reuploadRequest: this.sock.updateMediaMessage }
      ) as Buffer;
      if (!audio || !audio.length) return null;

      try { audio = await transcodeToWav(audio); } catch (e) { console.warn('[STT] WAV transcode failed, using raw:', (e as any).message); }

      for (const key of keys) {
        try {
          const form = new FormData();
          form.append('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav');
          form.append('model', 'whisper-large-v3-turbo');
          const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}` },
            body: form as any
          });
          if (res.ok) {
            const data: any = await res.json();
            return (data.text || '').trim() || null;
          }
          if ([429, 401, 403].includes(res.status)) { console.warn(`[STT] Groq key failed (${res.status}), trying next...`); continue; }
          console.error('[STT] Groq transcription error', res.status, (await res.text().catch(() => '')).slice(0, 150));
          return null;
        } catch (e) {
          console.error('[STT] request error:', e);
        }
      }
      return null;
    } catch (e) {
      console.error('[STT] transcribeAudio error:', e);
      return null;
    }
  }

  // Find a voice/attachment knowledge entry whose question (fuzzy) matches the message.
  private matchRichEntry(agent: any, text: string): any | null {
    const entries = (agent?.knowledgeBase || []).filter((e: any) => e && (e.audio || e.media));
    if (entries.length === 0 || !text) return null;
    for (const entry of entries) {
      const keywords = String(entry.question || '').split(',').map((k: string) => k.trim()).filter((k: string) => k.length > 0);
      for (const kw of keywords) {
        if (AutoReplyService.fuzzyContains(text, kw)) return entry;
      }
    }
    return null;
  }

  // Dispatch a rich knowledge answer: voice note or media attachment.
  private async sendRichAnswer(remoteJid: string, entry: any, quotedMsg: any, saveConvos: boolean) {
    if (entry.audio) return this.sendVoiceNote(remoteJid, entry, quotedMsg, saveConvos);
    if (entry.media) return this.sendMediaAnswer(remoteJid, entry, quotedMsg, saveConvos);
  }

  // Send a recorded voice note (and optional caption text) as the answer.
  private async sendVoiceNote(remoteJid: string, entry: any, quotedMsg: any, saveConvos: boolean) {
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
        } catch (e) {
          console.error('[Voice] Transcode failed, sending raw audio:', (e as any).message);
        }
      }

      await new Promise(r => setTimeout(r, 800 + Math.random() * 1200));
      await this.sock.sendPresenceUpdate('recording', remoteJid);
      await new Promise(r => setTimeout(r, 1500));
      await this.sock.sendPresenceUpdate('paused', remoteJid);

      const sent = await this.sock.sendMessage(
        remoteJid,
        { audio: audioBuffer, ptt: true, mimetype: mime },
        { quoted: quotedMsg }
      );
      if (sent?.key?.id) {
        this.sentMessageIds.add(sent.key.id);
        sentMessagesCache.set(sent.key.id, sent);
        setTimeout(() => this.sentMessageIds.delete(sent.key.id!), 15000);
      }

      // Optional text caption after the voice note
      if (entry.answer && String(entry.answer).trim()) {
        const t = await this.sock.sendMessage(remoteJid, { text: String(entry.answer) });
        if (t?.key?.id) {
          this.sentMessageIds.add(t.key.id);
          setTimeout(() => this.sentMessageIds.delete(t.key.id!), 15000);
        }
      }

      if (saveConvos) await this.logChat(remoteJid, 'assistant', '🎤 [رسالة صوتية]' + (entry.answer ? ` ${entry.answer}` : ''), undefined, 'ai');
      console.log(`[AI] Sent VOICE answer to ${remoteJid}`);
    } catch (e) {
      console.error('[AI] Failed to send voice answer:', e);
    }
  }

  // Send an image/video/document knowledge answer (base64 or URL) with optional caption.
  private async sendMediaAnswer(remoteJid: string, entry: any, quotedMsg: any, saveConvos: boolean) {
    try {
      const media: string = entry.media;
      const isUrl = media.startsWith('http');
      const caption = entry.answer && String(entry.answer).trim() ? String(entry.answer) : undefined;
      const buf = () => Buffer.from(media.includes(',') ? media.split(',')[1] : media, 'base64');
      const dataMime = media.startsWith('data:') ? media.slice(5, media.indexOf(';')) : '';

      const presence = entry.mediaType === 'video' ? 'recording' : 'composing';
      await new Promise(r => setTimeout(r, 800 + Math.random() * 1200));
      await this.sock.sendPresenceUpdate(presence, remoteJid);
      await new Promise(r => setTimeout(r, 1200));
      await this.sock.sendPresenceUpdate('paused', remoteJid);

      let payload: any;
      if (entry.mediaType === 'image') {
        payload = { image: isUrl ? { url: media } : buf(), caption };
      } else if (entry.mediaType === 'video') {
        payload = { video: isUrl ? { url: media } : buf(), caption };
      } else {
        payload = { document: isUrl ? { url: media } : buf(), fileName: entry.fileName || 'file', mimetype: dataMime || 'application/octet-stream', caption };
      }

      const sent = await this.sock.sendMessage(remoteJid, payload, { quoted: quotedMsg });
      if (sent?.key?.id) {
        this.sentMessageIds.add(sent.key.id);
        sentMessagesCache.set(sent.key.id, sent);
        setTimeout(() => this.sentMessageIds.delete(sent.key.id!), 15000);
      }
      if (saveConvos) await this.logChat(remoteJid, 'assistant', `📎 [${entry.mediaType}]` + (entry.answer ? ` ${entry.answer}` : ''), undefined, 'ai');
      console.log(`[AI] Sent ${entry.mediaType} answer to ${remoteJid}`);
    } catch (e) {
      console.error('[AI] Failed to send media answer:', e);
    }
  }

  public get currentStatus() {
    return this.status;
  }
}
