import { WhatsAppEngine, LiveStatus } from './whatsappEngine.js';
import { storage } from './storage.js';
import { ISession, Session } from '../models/Session.js';
import { wireIntegrationEvents, forgetIntegrationState } from './integrationEvents.js';
import { IntegrationWebhookConfig } from './integrationWebhooks.js';

export interface ActiveSession {
    id: string;
    name: string;
    userId: string;
    engine: WhatsAppEngine;
    webhookUrl?: string; // Legacy
    webhookUrls?: string[]; // Legacy
    webhooks?: { name: string; url: string }[]; // New
    integrationWebhook?: IntegrationWebhookConfig | null; // Signed integration-API webhook (secret never returned)
    createdAt?: string;
}

/** Initial integration status for a session loaded from the DB (before any live event). */
const seedStatus = (dbStatus?: string): LiveStatus =>
    (dbStatus === 'DISCONNECTED' || dbStatus === 'TERMINATED') ? 'DISCONNECTED' : 'IDLE';

export class SessionService {
    private static sessions = new Map<string, ActiveSession>();
    // socket.io server, used to refresh dashboards when a session changes via the REST/integration API
    private static io: any = null;
    // True once every stored session is registered in memory (resumes may still be in progress)
    private static ready = false;

    static setIO(io: any) {
        this.io = io;
    }

    static isReady(): boolean {
        return this.ready;
    }

    /** Ask the user's open dashboards to refresh their device list. */
    static notifyUser(userId: string) {
        this.io?.to(`user:${userId}`).emit('sessions-updated');
    }

    private static register(active: ActiveSession) {
        wireIntegrationEvents(active); // resets the engine's listeners, so add ours after it
        // Refresh open dashboards on every connection-state change (reconnecting / connected / ...),
        // so a device that reconnected on its own doesn't keep showing "ربط الجهاز" until a reload.
        active.engine.events.on('state', () => {
            this.io?.to(`user:${active.userId}`).emit('sessions-updated');
            this.io?.to('admins').emit('sessions-updated');
        });
        this.sessions.set(active.id, active);
    }

    /**
     * Initialize and load all sessions from storage in parallel.
     */
    static async loadSessions(): Promise<boolean> {
        try {
            console.log('Loading sessions from storage...');
            const storedSessions: ISession[] = await storage.getItems('sessions');
            console.log(`Found ${storedSessions.length} total sessions in storage.`);

            // Pass 1: register every session (so lists/lookups are complete immediately)
            const toResume: { s: ISession; engine: WhatsAppEngine }[] = [];
            for (const s of storedSessions) {
                if (!s.userId) continue;

                const engine = new WhatsAppEngine(s.userId, s.id);
                engine.seedLiveState({
                    status: seedStatus(s.status),
                    phone: s.phone || null,
                    pushName: s.pushName || null,
                    lastSeenAt: s.lastSeenAt ? new Date(s.lastSeenAt) : null
                });
                this.register({
                    id: s.id,
                    name: s.name,
                    userId: s.userId,
                    webhookUrl: s.webhookUrl,
                    webhookUrls: s.webhookUrls || [],
                    webhooks: s.webhooks || [],
                    integrationWebhook: s.integrationWebhook || null,
                    createdAt: s.createdAt,
                    engine
                });

                if (s.status === 'CONNECTED') toResume.push({ s, engine });
            }
            this.ready = true;

            // Pass 2: resume previously connected sessions one by one
            console.log(`Loaded ${this.sessions.size} active sessions in memory.`);
            for (const { s, engine } of toResume) {
                console.log(`[Startup] Attempting to resume session ${s.id} for user ${s.userId}...`);
                try {
                    await engine.startSession(
                        (qr) => console.log(`[Startup] QR generated for ${s.id}`),
                        () => console.log(`[Startup] Session ${s.id} resumed!`)
                    );
                    // Add a delay to prevent CPU/RAM spikes during simultaneous startups
                    await new Promise(resolve => setTimeout(resolve, 2000));
                } catch (err: any) {
                    console.error(`[Startup] Failed to resume ${s.id}`, err.message);
                }
            }
            return true;
        } catch (error) {
            console.error('Failed to load sessions:', error);
            return false;
        }
    }

    /**
     * Close every live socket and flush pending auth-key writes (used on SIGTERM).
     * Session statuses in the DB are left as-is so the next instance resumes them.
     */
    static async shutdownAll(): Promise<void> {
        await Promise.allSettled(Array.from(this.sessions.values()).map(s => s.engine.shutdown()));
    }

    static getSession(sessionId: string): ActiveSession | undefined {
        return this.sessions.get(sessionId);
    }

    static getAllSessions(): ActiveSession[] {
        return Array.from(this.sessions.values());
    }

    static getUserSessions(userId: string): ActiveSession[] {
        return Array.from(this.sessions.values()).filter(s => s.userId === userId);
    }

    /**
     * Device limit for a user: the plan's maxSessions when subscribed, else the per-user maxSessions.
     * 0 = unlimited. Admins are always unlimited. Shared by the socket UI and the integration API.
     */
    static async checkSessionLimit(userId: string, isAdmin: boolean): Promise<{ allowed: boolean; limit: number; used: number }> {
        const used = this.getUserSessions(userId).length;
        if (isAdmin) return { allowed: true, limit: 0, used };
        const me = await storage.getItem('users', { _id: userId });
        let limit = Number(me?.maxSessions) || 0;
        if (me?.planId) {
            try {
                const plan = await storage.getItem('plans', { _id: me.planId });
                if (plan) limit = Number(plan.maxSessions) || 0;
            } catch { /* invalid planId → fall back to maxSessions */ }
        }
        return { allowed: !(limit > 0 && used >= limit), limit, used };
    }

    static async createSession(userId: string, name: string): Promise<string> {
        const sessionId = 'sess_' + Date.now();
        const engine = new WhatsAppEngine(userId, sessionId);
        const webhookUrl = ''; // Default empty
        const webhookUrls: string[] = []; // Default empty
        const webhooks: { name: string; url: string }[] = []; // Default empty

        this.register({ id: sessionId, name, userId, engine, webhookUrl, webhookUrls, webhooks, integrationWebhook: null, createdAt: new Date().toISOString() });

        try {
            await storage.saveItem('sessions', { id: sessionId, name, userId, status: 'IDLE', webhookUrl });
        } catch (saveError) {
            console.error('Failed to save session to storage:', saveError);
            this.sessions.delete(sessionId);
            // We might want to throw here to prevent in-memory only sessions
            throw saveError;
        }

        return sessionId;
    }

    static async deleteSession(sessionId: string, userId: string, isAdmin = false): Promise<boolean> {
        const session = this.sessions.get(sessionId);
        if (!session || (session.userId !== userId && !isAdmin)) return false;

        session.integrationWebhook = null; // no device.status webhook for a deleted device
        await session.engine.logout();
        session.engine.events.removeAllListeners();
        this.sessions.delete(sessionId);
        forgetIntegrationState(sessionId);

        try {
            await storage.deleteItem('sessions', { id: sessionId, userId: session.userId });
        } catch (e) {
            console.error('Failed to delete session from storage:', e);
        }
        return true;
    }

    /**
     * Start (or resume) the WhatsApp connection of a session.
     * `socket` is optional: the dashboard passes its socket.io client to receive QR/status events;
     * the integration API passes null and reads the engine's live state instead.
     * `options.pairingPhone` switches linking from QR to an 8-char pairing code.
     */
    static async startSessionConnection(sessionId: string, userId: string, socket: any | null, io: any | null, isAdmin = false, options?: { pairingPhone?: string | null }): Promise<{ ok: boolean; error?: string }> {
        const session = this.sessions.get(sessionId);
        if (!session || (session.userId !== userId && !isAdmin)) {
            socket?.emit('error', 'Session not found');
            return { ok: false, error: 'Session not found' };
        }
        const ioRef = io || this.io;
        const ownerId = session.userId;
        const notifyRoom = () => ioRef?.to(`user:${ownerId}`).to('admins').emit('sessions-updated');
        // Send to every open dashboard of the owner (and admins), not only the socket that pressed
        // "ربط الجهاز": that socket may have reconnected or been closed since, and the QR is refreshed
        // every ~20s for the whole linking window. Statuses use the engine's names (QR, CONNECTED, ...).
        const emitToViewers = (event: string, payload: any) => {
            if (ioRef) ioRef.to(`user:${ownerId}`).to('admins').emit(event, payload);
            else socket?.emit(event, payload);
        };

        try {
            emitToViewers('session-status', { sessionId, status: 'CONNECTING' });

            await session.engine.startSession(
                (qrCodeDataUrl) => {
                    emitToViewers('session-qr', { sessionId, qr: qrCodeDataUrl });
                    emitToViewers('session-status', { sessionId, status: 'QR' });

                    this.updateSessionStatusInStorage(sessionId, 'QR');
                    notifyRoom();
                },
                () => {
                    console.log(`Session ${sessionId} connected!`);
                    emitToViewers('session-status', { sessionId, status: 'CONNECTED' });

                    this.updateSessionStatusInStorage(sessionId, 'CONNECTED');
                    notifyRoom();
                },
                (reason) => {
                    console.error(`Session ${sessionId} connection error:`, reason);
                    emitToViewers('session-status', { sessionId, status: 'ERROR' });
                    this.updateSessionStatusInStorage(sessionId, 'DISCONNECTED');
                    notifyRoom();
                },
                options
            );
            return { ok: true };
        } catch (error: any) {
            console.error('Session start error:', error);
            emitToViewers('session-status', { sessionId, status: 'ERROR' });
            return { ok: false, error: error?.message || 'start failed' };
        }
    }

    static async logoutSession(sessionId: string, userId: string, socket: any | null, io: any | null, isAdmin = false): Promise<boolean> {
        const session = this.sessions.get(sessionId);
        if (session && (session.userId === userId || isAdmin)) {
            await session.engine.logout();
            socket?.emit('session-status', { sessionId, status: 'IDLE' });

            this.updateSessionStatusInStorage(sessionId, 'DISCONNECTED');
            (io || this.io)?.to(`user:${session.userId}`).to('admins').emit('sessions-updated');
            return true;
        }
        return false;
    }

    private static updateSessionStatusInStorage(sessionId: string, status: string) {
        // Targeted $set (no read-modify-write of the whole document), so a concurrent webhook /
        // settings update made between the read and the write can't be overwritten.
        Session.updateOne({ id: sessionId }, { $set: { status } })
            .catch(e => console.error('Failed to update session status:', e?.message || e));
    }

    static updateSessionWebhooks(sessionId: string, webhooks: { name: string, url: string }[]) {
        const session = this.sessions.get(sessionId);
        if (session) {
            session.webhooks = webhooks;
            // Also clear legacy fields to avoid confusion
            session.webhookUrl = '';
            session.webhookUrls = [];
            this.sessions.set(sessionId, session);
        }
    }

    /** Update the in-memory copy of the signed integration webhook (mutated in place: event wiring holds the object). */
    static updateIntegrationWebhook(sessionId: string, cfg: IntegrationWebhookConfig | null) {
        const session = this.sessions.get(sessionId);
        if (session) session.integrationWebhook = cfg;
    }
}
