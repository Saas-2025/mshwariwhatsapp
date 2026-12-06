/**
 * Integration API v1 — server-to-server REST API for external systems (e.g. the Mudawem HR system).
 * Mounted at /api/integration/v1 (see server.ts). Customer docs: docs/INTEGRATION_API_AR.md
 *
 *  - Auth: header `X-API-Key: ak_...` (the account API key; `Authorization: Bearer ak_...` also accepted).
 *    The tenant is the key's user; every device lookup is scoped to that user (admins included).
 *  - Envelope: { success: true, data } | { success: false, error_code, message }.
 */
import express from 'express';
import mongoose from 'mongoose';
import QRCode from 'qrcode';
import { storage } from './storage.js';
import { SessionService, ActiveSession } from './sessionService.js';
import { normalizePhone } from './phone.js';
import { base64Bytes, OutType } from './messagePayload.js';
import { deliverWebhook, isPublicHttpUrl, recentDeliveries, INTEGRATION_EVENTS, IntegrationWebhookConfig } from './integrationWebhooks.js';
import { ApiMessage, ChatLog, Contact, Session, AIAgent } from '../models/index.js';
import * as Agent from './agentService.js';
import { openMedia, saveMedia, purgeSessionMedia, MediaDescriptor } from './mediaStore.js';
import { transcodeToOggOpus } from './audio.js';
import { analyzeSentiment, hasAIKey } from './aiService.js';
import { UNTIL_RESUMED, isUntilResumed } from './handoff.js';
import { MutedChat } from '../models/index.js';

export const INTEGRATION_API_VERSION = '1.0.0';

const CONNECT_WAIT_MS = Number(process.env.INTEGRATION_CONNECT_WAIT_MS) || 15000;
const SEND_RATE_PER_MIN = Number(process.env.INTEGRATION_RATE_PER_MIN) || 30;
const CHECK_RATE_PER_MIN = Number(process.env.INTEGRATION_CHECK_RATE_PER_MIN) || 10;
const MAX_MEDIA_BYTES = (Number(process.env.INTEGRATION_MAX_MEDIA_MB) || 16) * 1024 * 1024;
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const DOC_EXTENSIONS = ['pdf', 'docx', 'txt', 'md', 'csv', 'json'];
const SEND_TYPES: OutType[] = ['text', 'image', 'document', 'audio', 'video'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export class ApiError extends Error {
    constructor(public status: number, public code: string, message: string, public extra?: Record<string, any>) {
        super(message);
    }
}

const ok = (res: any, data: any, status = 200) => res.status(status).json({ success: true, data });
const iso = (d: any): string | null => (d ? new Date(d).toISOString() : null);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const clampInt = (v: any, min: number, max: number, dflt: number) => {
    const n = parseInt(String(v ?? ''), 10);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, n));
};

/** `before` accepts ISO-8601, unix seconds or unix milliseconds → unix seconds. */
const parseBefore = (v: any): number | null => {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v);
    if (/^\d+$/.test(s)) { const n = Number(s); return n > 1e12 ? Math.floor(n / 1000) : n; }
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new ApiError(422, 'VALIDATION_ERROR', 'قيمة before غير صالحة (ISO-8601 أو Unix timestamp)');
    return Math.floor(t / 1000);
};

const str = (v: any, field: string, { required = false, max = 10000 }: { required?: boolean; max?: number } = {}): string | undefined => {
    if (v === undefined || v === null) {
        if (required) throw new ApiError(422, 'VALIDATION_ERROR', `الحقل ${field} مطلوب`);
        return undefined;
    }
    if (typeof v !== 'string') throw new ApiError(422, 'VALIDATION_ERROR', `الحقل ${field} يجب أن يكون نصاً`);
    const t = v.trim();
    if (required && !t) throw new ApiError(422, 'VALIDATION_ERROR', `الحقل ${field} مطلوب`);
    if (t.length > max) throw new ApiError(422, 'VALIDATION_ERROR', `الحقل ${field} أطول من المسموح (${max} حرف)`);
    return t;
};

// Sliding-window per-device rate limiter (in memory, per instance)
const windows = new Map<string, number[]>();
const takeSlot = (key: string, perMinute: number): number => {
    const now = Date.now();
    const arr = (windows.get(key) || []).filter(t => now - t < 60000);
    if (arr.length >= perMinute) {
        windows.set(key, arr);
        return Math.max(1, Math.ceil((60000 - (now - arr[0])) / 1000));
    }
    arr.push(now);
    windows.set(key, arr);
    return 0;
};
setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of windows) if (!arr.some(t => now - t < 60000)) windows.delete(k);
}, 5 * 60 * 1000).unref();

// Latest QR → PNG data URL (cached per raw QR string)
const qrCache = new Map<string, string>();
const qrPng = async (raw: string): Promise<string> => {
    const hit = qrCache.get(raw);
    if (hit) return hit;
    const png = await QRCode.toDataURL(raw, { margin: 1, width: 320, errorCorrectionLevel: 'M' });
    if (qrCache.size > 200) qrCache.clear();
    qrCache.set(raw, png);
    return png;
};

const effectiveStatus = (s: ActiveSession) =>
    s.engine.currentStatus === 'CONNECTED' ? 'CONNECTED' : s.engine.liveState.status;

const deviceView = (s: ActiveSession) => {
    const live = s.engine.liveState;
    return {
        id: s.id,
        name: s.name,
        status: effectiveStatus(s),
        phone: live.phone || null,
        pushName: live.pushName || null,
        lastSeenAt: iso(live.lastSeenAt),
        webhookUrl: s.integrationWebhook?.url || null,
        createdAt: iso(s.createdAt)
    };
};

const statusView = async (s: ActiveSession) => {
    const live = s.engine.liveState;
    const status = effectiveStatus(s);
    const out: any = { status, phone: live.phone || null, pushName: live.pushName || null, lastSeenAt: iso(live.lastSeenAt) };
    if (status === 'QR' && live.qr) out.qr = await qrPng(live.qr);
    if (status === 'PAIRING' && live.pairingCode) out.pairingCode = live.pairingCode;
    if (status === 'ERROR' && live.lastError) out.error = live.lastError;
    return out;
};

/** Download a public media URL with a size cap and timeout (used to transcode audio). */
const fetchMediaBytes = async (url: string, max: number): Promise<{ buf: Buffer; mime: string }> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 20000);
    try {
        const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
        if (!res.ok) throw new ApiError(422, 'MEDIA_FETCH_FAILED', `تعذّر تحميل الملف من الرابط (HTTP ${res.status})`);
        const len = Number(res.headers.get('content-length') || 0);
        if (len > max) throw new ApiError(422, 'MEDIA_TOO_LARGE', `حجم الملف أكبر من ${max / 1024 / 1024} ميجابايت`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > max) throw new ApiError(422, 'MEDIA_TOO_LARGE', `حجم الملف أكبر من ${max / 1024 / 1024} ميجابايت`);
        return { buf, mime: (res.headers.get('content-type') || '').split(';')[0] };
    } catch (e: any) {
        if (e instanceof ApiError) throw e;
        throw new ApiError(422, 'MEDIA_FETCH_FAILED', 'تعذّر تحميل الملف من الرابط');
    } finally {
        clearTimeout(t);
    }
};

const decodeBase64 = (content: string): Buffer => Buffer.from(content.includes(',') ? content.split(',')[1] : content, 'base64');

/** ChatLog source → contract source names. */
const SOURCE_OUT: Record<string, string> = { ai: 'ai', keyword: 'autoreply', manual: 'dashboard', api: 'api', phone: 'phone', campaign: 'campaign', dashboard: 'dashboard' };

/** Every JID a number can appear under in this session (phone JID + LID chats resolved to that number). */
const chatJidsFor = async (sessionId: string, number: string): Promise<string[]> => {
    const jids = new Set<string>([`${number}@s.whatsapp.net`]);
    (await ChatLog.distinct('remoteJid', { sessionId, senderNumber: number })).forEach((j: any) => { if (j) jids.add(String(j)); });
    return Array.from(jids);
};

const botView = (number: string, rows: any[]) => {
    const now = Date.now();
    const active = rows.filter(r => r.mutedUntil ? new Date(r.mutedUntil).getTime() > now : true);
    if (active.length === 0) return { number, paused: false, until: null };
    const forever = active.some(r => !r.mutedUntil || isUntilResumed(r.mutedUntil));
    const until = forever ? null : new Date(Math.max(...active.map(r => new Date(r.mutedUntil).getTime()))).toISOString();
    return { number, paused: true, until };
};

const DEFAULT_PROMPT: string = (AIAgent.schema.path('systemPrompt') as any)?.defaultValue || '';

const knowledgeView = (e: any) => ({
    id: e.id,
    title: e.question,
    content: e.answer || '',
    type: e.audio ? 'audio' : (e.media ? (e.mediaType || 'document') : 'text')
});

const documentView = (d: any) => ({
    id: d.id,
    fileName: d.name,
    size: d.size ?? d.chars ?? 0,
    chars: d.chars ?? (d.content ? String(d.content).length : 0),
    createdAt: iso(d.createdAt)
});

const agentView = (a: any) => ({
    enabled: !!a?.isActive,
    systemPrompt: a?.systemPrompt ?? DEFAULT_PROMPT,
    handoffEnabled: a ? a.handoffEnabled !== false : true,
    handoffMessage: a?.handoffMessage || '',
    negativeHandoffAfter: Number(a?.negativeHandoffAfter) || 0,
    knowledge: (a?.knowledgeBase || []).map(knowledgeView),
    documents: (a?.documents || []).map(documentView)
});

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

const authenticateApiKey = async (req: any, _res: any, next: any) => {
    const header = String(req.headers['x-api-key'] || '').trim();
    const authz = String(req.headers['authorization'] || '');
    const bearer = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
    const key = header || (bearer.startsWith('ak_') ? bearer : '');

    if (!key) throw new ApiError(401, 'UNAUTHORIZED', 'مطلوب مفتاح API في الترويسة X-API-Key');
    if (!key.startsWith('ak_') || key.length < 20 || key.length > 200) throw new ApiError(401, 'INVALID_API_KEY', 'مفتاح API غير صحيح');
    if (mongoose.connection.readyState !== 1 || !SessionService.isReady()) {
        throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'الخدمة قيد التشغيل، أعد المحاولة بعد لحظات');
    }

    const user = await storage.getItem('users', { apiKey: key });
    if (!user) throw new ApiError(401, 'INVALID_API_KEY', 'مفتاح API غير صحيح');
    if (user.isActive === false) throw new ApiError(403, 'ACCOUNT_SUSPENDED', 'الحساب موقوف');

    req.account = user;
    req.user = { userId: String(user._id), role: user.role };
    next();
};

/** Tenant-scoped device lookup: another user's device is indistinguishable from a missing one. */
const getDevice = (req: any): ActiveSession => {
    const s = SessionService.getSession(String(req.params.id || ''));
    if (!s || s.userId !== req.user.userId) throw new ApiError(404, 'DEVICE_NOT_FOUND', 'الجهاز غير موجود');
    return s;
};

const requireConnected = (s: ActiveSession) => {
    if (s.engine.currentStatus !== 'CONNECTED') throw new ApiError(409, 'DEVICE_NOT_CONNECTED', 'الجهاز غير متصل بواتساب');
};

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export const createIntegrationRouter = () => {
    const router = express.Router();
    router.use((_req: any, res: any, next: any) => { res.set('Cache-Control', 'no-store'); next(); });
    router.use(authenticateApiKey);

    // ---- Account ----
    router.get('/ping', async (req: any, res: any) => {
        const u = req.account;
        let plan: any = null;
        if (u.planId) {
            try { plan = await storage.getItem('plans', { _id: u.planId }); } catch { plan = null; }
        }
        const limit = await SessionService.checkSessionLimit(req.user.userId, u.role === 'admin');
        ok(res, {
            version: INTEGRATION_API_VERSION,
            account: {
                id: String(u._id),
                name: u.name,
                email: u.username,
                plan: plan ? {
                    name: plan.name,
                    maxSessions: Number(plan.maxSessions) || 0,
                    maxConversations: Number(plan.maxConversations) || 0,
                    maxCampaignMessages: Number(plan.maxCampaignMessages) || 0
                } : null,
                devicesUsed: limit.used,
                deviceLimit: limit.limit // 0 = unlimited
            }
        });
    });

    // ---- Devices ----
    router.get('/devices', (req: any, res: any) => {
        const list = SessionService.getUserSessions(req.user.userId)
            .sort((a, b) => String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id)));
        ok(res, list.map(deviceView));
    });

    router.post('/devices', async (req: any, res: any) => {
        const name = str(req.body?.name, 'name', { required: true, max: 60 })!;
        const limit = await SessionService.checkSessionLimit(req.user.userId, req.user.role === 'admin');
        if (!limit.allowed) {
            throw new ApiError(409, 'PLAN_LIMIT', `وصلت للحد الأقصى من الأجهزة في باقتك (${limit.limit}). قم بترقية الباقة لإضافة المزيد.`, { limit: limit.limit, used: limit.used });
        }
        const id = await SessionService.createSession(req.user.userId, name);
        SessionService.notifyUser(req.user.userId);
        ok(res, deviceView(SessionService.getSession(id)!));
    });

    router.get('/devices/:id', (req: any, res: any) => ok(res, deviceView(getDevice(req))));

    router.post('/devices/:id/connect', async (req: any, res: any) => {
        const s = getDevice(req);
        const method = req.body?.method ?? 'qr';
        if (method !== 'qr' && method !== 'pairing') throw new ApiError(422, 'VALIDATION_ERROR', 'method يجب أن تكون qr أو pairing');
        let pairingPhone: string | null = null;
        if (method === 'pairing') {
            pairingPhone = normalizePhone(req.body?.phone);
            if (!pairingPhone) throw new ApiError(422, 'INVALID_NUMBER', 'رقم الجوال مطلوب وصالح لطريقة الربط بالرمز');
        }

        if (effectiveStatus(s) === 'CONNECTED') return ok(res, await statusView(s));

        const engine = s.engine;
        // Linking already in progress with another method / number → restart it cleanly
        if (engine.hasSocket && (engine.pendingPairingPhone || null) !== pairingPhone) await engine.resetSocket();

        const since = Date.now();
        if (!engine.hasSocket) {
            const r = await SessionService.startSessionConnection(s.id, s.userId, null, null, false, { pairingPhone });
            if (!r.ok) throw new ApiError(500, 'CONNECT_FAILED', 'تعذّر بدء الاتصال بواتساب، حاول مرة أخرى');
        }

        // Wait (bounded) for the first QR / pairing code / CONNECTED
        const deadline = since + CONNECT_WAIT_MS;
        while (Date.now() < deadline) {
            const live = engine.liveState;
            if (engine.currentStatus === 'CONNECTED') break;
            if (!pairingPhone && live.status === 'QR' && live.qr) break;
            if (pairingPhone && live.status === 'PAIRING' && live.pairingCode) break;
            if ((live.status === 'ERROR' || live.status === 'DISCONNECTED') && live.updatedAt.getTime() >= since) break;
            await sleep(250);
        }
        ok(res, await statusView(s));
    });

    router.get('/devices/:id/status', async (req: any, res: any) => ok(res, await statusView(getDevice(req))));

    router.post('/devices/:id/logout', async (req: any, res: any) => {
        const s = getDevice(req);
        await SessionService.logoutSession(s.id, s.userId, null, null);
        ok(res, { status: 'DISCONNECTED' });
    });

    router.delete('/devices/:id', async (req: any, res: any) => {
        const s = getDevice(req);
        await SessionService.deleteSession(s.id, s.userId);
        await ApiMessage.deleteMany({ sessionId: s.id }).catch(() => { /* TTL cleans up anyway */ });
        await purgeSessionMedia(s.id).catch(() => { /* sweeper cleans up anyway */ });
        SessionService.notifyUser(s.userId);
        ok(res, { deleted: true });
    });

    // ---- Webhook ----
    router.get('/devices/:id/webhook', (req: any, res: any) => {
        const s = getDevice(req);
        ok(res, {
            url: s.integrationWebhook?.url || null,
            events: s.integrationWebhook?.events || [],
            hasSecret: !!s.integrationWebhook?.secret,
            recentDeliveries: recentDeliveries(s.id)
        });
    });

    router.put('/devices/:id/webhook', async (req: any, res: any) => {
        const s = getDevice(req);
        const body = req.body || {};

        // url null/"" → remove the webhook
        if (body.url === null || body.url === '') {
            await Session.updateOne({ id: s.id }, { $set: { integrationWebhook: null } });
            SessionService.updateIntegrationWebhook(s.id, null);
            return ok(res, { url: null, events: [] });
        }

        const url = str(body.url, 'url', { required: true, max: 2000 })!;
        if (!isPublicHttpUrl(url)) throw new ApiError(422, 'INVALID_URL', 'رابط الـ Webhook غير صالح (يجب أن يكون http/https وعنواناً عاماً)');

        let secret = str(body.secret, 'secret', { max: 256 });
        if (!secret) secret = s.integrationWebhook?.secret; // keep the stored secret when omitted
        if (!secret || secret.length < 16) throw new ApiError(422, 'VALIDATION_ERROR', 'الحقل secret مطلوب (16 حرفاً على الأقل)');

        let events: string[] = [...INTEGRATION_EVENTS];
        if (body.events !== undefined) {
            if (!Array.isArray(body.events) || body.events.some((e: any) => !(INTEGRATION_EVENTS as readonly string[]).includes(e))) {
                throw new ApiError(422, 'VALIDATION_ERROR', `events يجب أن تكون من: ${INTEGRATION_EVENTS.join(', ')}`);
            }
            events = Array.from(new Set(body.events as string[]));
        }

        const cfg: IntegrationWebhookConfig & { updatedAt: Date } = {
            name: str(body.name, 'name', { max: 40 }) || 'mudawem',
            url, secret, events, updatedAt: new Date()
        };
        await Session.updateOne({ id: s.id }, { $set: { integrationWebhook: cfg } });
        SessionService.updateIntegrationWebhook(s.id, cfg);
        ok(res, { url, events });
    });

    // Send a signed `webhook.test` event once (no retries) and report the receiver's answer
    router.post('/devices/:id/webhook/test', async (req: any, res: any) => {
        const s = getDevice(req);
        if (!s.integrationWebhook) throw new ApiError(404, 'WEBHOOK_NOT_CONFIGURED', 'لم يتم إعداد Webhook لهذا الجهاز');
        const rec = await deliverWebhook(s.id, s.integrationWebhook, 'webhook.test', { message: 'Mshwari webhook test', status: effectiveStatus(s) }, 1);
        ok(res, rec);
    });

    // ---- Messages ----
    router.post('/devices/:id/messages', async (req: any, res: any) => {
        const s = getDevice(req);
        const b = req.body || {};

        const type: OutType = (b.type ?? 'text') as OutType;
        if (!SEND_TYPES.includes(type)) throw new ApiError(422, 'VALIDATION_ERROR', `type يجب أن يكون من: ${SEND_TYPES.join(', ')}`);

        const to = normalizePhone(b.to);
        if (!to) throw new ApiError(422, 'INVALID_NUMBER', 'رقم المستلم غير صالح');

        const text = str(b.text, 'text', { max: 4096 });
        const caption = str(b.caption, 'caption', { max: 1024 });
        const fileName = str(b.fileName, 'fileName', { max: 200 });
        const mimeType = str(b.mimeType, 'mimeType', { max: 120 });
        const clientRef = str(b.clientRef, 'clientRef', { max: 120 });
        const mediaUrl = str(b.mediaUrl, 'mediaUrl', { max: 2000 });
        const mediaBase64 = typeof b.mediaBase64 === 'string' ? b.mediaBase64.trim() : undefined;

        let content: string;
        if (type === 'text') {
            if (!text) throw new ApiError(422, 'VALIDATION_ERROR', 'الحقل text مطلوب لرسالة نصية');
            content = text;
        } else {
            if (!mediaUrl && !mediaBase64) throw new ApiError(422, 'VALIDATION_ERROR', 'mediaUrl أو mediaBase64 مطلوب لرسائل الوسائط');
            if (mediaUrl) {
                if (!isPublicHttpUrl(mediaUrl)) throw new ApiError(422, 'INVALID_URL', 'رابط الوسائط غير صالح (http/https وعنوان عام)');
                content = mediaUrl;
            } else {
                if (base64Bytes(mediaBase64!) > MAX_MEDIA_BYTES) throw new ApiError(422, 'MEDIA_TOO_LARGE', `حجم الملف أكبر من ${MAX_MEDIA_BYTES / 1024 / 1024} ميجابايت`);
                if (!/^(data:[\w/+.\-]+(;[\w=.\-]+)*;base64,)?[A-Za-z0-9+/=\s]+$/.test(mediaBase64!.slice(0, 200))) {
                    throw new ApiError(422, 'VALIDATION_ERROR', 'mediaBase64 ليس Base64 صالحاً');
                }
                content = mediaBase64!;
            }
        }

        const ptt = type === 'audio' ? b.ptt !== false : undefined;
        if (b.ptt !== undefined && typeof b.ptt !== 'boolean') throw new ApiError(422, 'VALIDATION_ERROR', 'ptt يجب أن تكون true أو false');

        // Idempotency on clientRef: a retried request returns the original result instead of re-sending
        if (clientRef) {
            const prev: any = await ApiMessage.findOne({ sessionId: s.id, clientRef }).lean();
            if (prev) return ok(res, { messageId: prev.messageId, to: prev.to, status: prev.status, timestamp: iso(prev.sentAt), duplicate: true });
        }

        requireConnected(s);

        const retryAfter = takeSlot(`send:${s.id}`, SEND_RATE_PER_MIN);
        if (retryAfter) {
            res.set('Retry-After', String(retryAfter));
            throw new ApiError(429, 'RATE_LIMITED', `تجاوزت حد الإرسال (${SEND_RATE_PER_MIN} رسالة/دقيقة لكل جهاز). أعد المحاولة بعد ${retryAfter} ثانية`, { retryAfter });
        }

        if (b.validate !== false) {
            const exists = await s.engine.validateNumber(to);
            if (!exists) throw new ApiError(422, 'NUMBER_NOT_REGISTERED', 'الرقم غير مسجل في واتساب');
        }

        // Voice note: any browser audio (webm/ogg/mp3/mp4/wav) → OGG/Opus mono, as WhatsApp requires
        let sendMime = mimeType;
        if (type === 'audio' && ptt) {
            const src = mediaUrl ? (await fetchMediaBytes(content, MAX_MEDIA_BYTES)).buf : decodeBase64(content);
            let ogg: Buffer;
            try {
                ogg = await transcodeToOggOpus(src);
            } catch (e: any) {
                console.error('[Integration] audio conversion failed:', e?.message);
                throw new ApiError(422, 'AUDIO_CONVERSION_FAILED', 'تعذّر تحويل الملف الصوتي إلى رسالة صوتية (تأكد أنه ملف صوتي صالح)');
            }
            sendMime = 'audio/ogg; codecs=opus';
            content = `data:audio/ogg;base64,${ogg.toString('base64')}`;
        }

        let sent;
        try {
            sent = await s.engine.send(to, type, content, type === 'text' ? undefined : (caption ?? text), { mimeType: sendMime, fileName, ...(type === 'audio' ? { ptt } : {}) }, { source: 'integration' });
        } catch (e: any) {
            if (/not connected/i.test(e?.message || '')) throw new ApiError(409, 'DEVICE_NOT_CONNECTED', 'الجهاز غير متصل بواتساب');
            console.error(`[Integration] send failed [${s.id}]:`, e?.message || e);
            throw new ApiError(500, 'SEND_FAILED', 'تعذّر إرسال الرسالة');
        }

        const now = new Date();
        const messageId = sent.messageId || `local_${now.getTime()}`;
        const preview = (type === 'text' ? content : (caption || text || `[${type}]`)).slice(0, 500);
        try {
            await ApiMessage.create({
                sessionId: s.id, userId: s.userId, messageId, to, jid: sent.jid, type, preview,
                ...(clientRef ? { clientRef } : {}), status: 'sent', sentAt: now
            });
        } catch (e: any) {
            console.error('[Integration] ApiMessage insert failed:', e?.message);
        }

        // Conversation history (same store as the dashboard), unless the session disabled saving
        try {
            const rec = await storage.getItem('sessions', { id: s.id });
            if (!(rec && rec.saveConversations === false)) {
                let media: MediaDescriptor | null = null;
                if (type !== 'text') {
                    const isUrlContent = content.startsWith('http://') || content.startsWith('https://');
                    media = isUrlContent
                        ? { mediaId: null, mimeType: sendMime || 'application/octet-stream', fileName: fileName || null, size: 0, url: content }
                        : await saveMedia(s.id, decodeBase64(content), { mimeType: sendMime || (content.startsWith('data:') ? content.slice(5, content.indexOf(';')) : 'application/octet-stream'), fileName: fileName || null, ptt, direction: 'out', messageId }).catch(() => null);
                    if (media && (caption || text)) media = { ...media, caption: caption || text };
                }
                await ChatLog.create({
                    sessionId: s.id, userId: s.userId, remoteJid: sent.jid, senderNumber: to,
                    role: 'assistant', text: (type === 'text' ? preview : (caption || text || '')).slice(0, 4000), source: 'api', messageId, type,
                    ...(media ? { media } : {}),
                    timestamp: Math.floor(now.getTime() / 1000)
                });
            }
        } catch (e: any) {
            console.error('[Integration] ChatLog insert failed:', e?.message);
        }

        ok(res, { messageId, to, status: 'sent', timestamp: now.toISOString() });
    });

    router.post('/devices/:id/check-numbers', async (req: any, res: any) => {
        const s = getDevice(req);
        const input = req.body?.numbers;
        if (!Array.isArray(input) || input.length === 0) throw new ApiError(422, 'VALIDATION_ERROR', 'numbers يجب أن تكون مصفوفة غير فارغة');
        if (input.length > 50) throw new ApiError(422, 'VALIDATION_ERROR', 'الحد الأقصى 50 رقماً في الطلب الواحد');
        requireConnected(s);

        const retryAfter = takeSlot(`check:${s.id}`, CHECK_RATE_PER_MIN);
        if (retryAfter) {
            res.set('Retry-After', String(retryAfter));
            throw new ApiError(429, 'RATE_LIMITED', `تجاوزت حد فحص الأرقام (${CHECK_RATE_PER_MIN} طلب/دقيقة). أعد المحاولة بعد ${retryAfter} ثانية`, { retryAfter });
        }

        const rows = input.map((raw: any) => ({ input: raw, number: normalizePhone(raw) }));
        const valid = Array.from(new Set(rows.map(r => r.number).filter((n): n is string => !!n)));
        let found: Record<string, boolean> = {};
        try {
            found = await s.engine.checkNumbers(valid);
        } catch (e: any) {
            if (/not connected/i.test(e?.message || '')) throw new ApiError(409, 'DEVICE_NOT_CONNECTED', 'الجهاز غير متصل بواتساب');
            throw new ApiError(500, 'CHECK_FAILED', 'تعذّر فحص الأرقام');
        }
        ok(res, rows.map(r => ({ input: r.input, number: r.number, exists: r.number ? !!found[r.number] : false })));
    });

    // ---- Conversations (from the persistent ChatLog) ----
    router.get('/devices/:id/conversations', async (req: any, res: any) => {
        const s = getDevice(req);
        const limit = clampInt(req.query.limit, 1, 100, 50);
        const before = parseBefore(req.query.before);

        const rows = await ChatLog.aggregate([
            { $match: { sessionId: s.id } },
            { $sort: { timestamp: -1 } },
            {
                $group: {
                    _id: '$remoteJid',
                    lastText: { $first: '$text' },
                    lastRole: { $first: '$role' },
                    lastTime: { $first: '$timestamp' },
                    pushName: { $max: '$pushName' },
                    senderNumber: { $max: '$senderNumber' },
                    lastOut: { $max: { $cond: [{ $eq: ['$role', 'assistant'] }, '$timestamp', 0] } }
                }
            },
            ...(before ? [{ $match: { lastTime: { $lt: before } } }] : []),
            { $sort: { lastTime: -1 } },
            { $limit: limit }
        ]);

        // "unread" = incoming messages after our last reply (no read-tracking exists in ChatLog)
        const unread: Record<string, number> = {};
        if (rows.length) {
            const counts = await ChatLog.aggregate([
                { $match: { sessionId: s.id, role: 'user', $or: rows.map((r: any) => ({ remoteJid: r._id, timestamp: { $gt: r.lastOut || 0 } })) } },
                { $group: { _id: '$remoteJid', n: { $sum: 1 } } }
            ]);
            counts.forEach((c: any) => { unread[c._id] = c.n; });
        }
        const contacts = rows.length ? await Contact.find({ sessionId: s.id, id: { $in: rows.map((r: any) => r._id) } }).lean() : [];
        const nameByJid: Record<string, string> = {};
        contacts.forEach((c: any) => { nameByJid[c.id] = c.name || c.notify || c.verifiedName || ''; });

        ok(res, rows.map((r: any) => {
            const jid: string = r._id || '';
            const jidNum = jid.split('@')[0];
            const number = jid.includes('@s.whatsapp.net') ? jidNum.replace(/\D/g, '') : (r.senderNumber || jidNum);
            return {
                number,
                name: nameByJid[jid] || r.pushName || null,
                lastMessage: r.lastText || '',
                lastDirection: r.lastRole === 'user' ? 'in' : 'out',
                lastAt: iso((r.lastTime || 0) * 1000),
                unread: unread[jid] || 0
            };
        }));
    });

    router.get('/devices/:id/conversations/:number/messages', async (req: any, res: any) => {
        const s = getDevice(req);
        const limit = clampInt(req.query.limit, 1, 100, 50);
        const before = parseBefore(req.query.before);
        const raw = decodeURIComponent(String(req.params.number || ''));

        let match: any;
        if (raw.includes('@')) {
            match = { remoteJid: raw };
        } else {
            const number = normalizePhone(raw) || raw.replace(/\D/g, '');
            if (!number) throw new ApiError(422, 'INVALID_NUMBER', 'رقم المحادثة غير صالح');
            match = { $or: [{ remoteJid: `${number}@s.whatsapp.net` }, { senderNumber: number }, { remoteJid: `${number}@lid` }] };
        }
        const filter: any = { sessionId: s.id, ...match };
        if (before) filter.timestamp = { $lt: before };

        const msgs = (await ChatLog.find(filter).sort({ timestamp: -1, _id: -1 }).limit(limit).lean()).reverse();
        const outIds = msgs.filter((m: any) => m.role === 'assistant' && m.messageId).map((m: any) => m.messageId);
        const statusById: Record<string, string> = {};
        if (outIds.length) {
            (await ApiMessage.find({ sessionId: s.id, messageId: { $in: outIds } }, { messageId: 1, status: 1 }).lean())
                .forEach((a: any) => { statusById[a.messageId] = a.status; });
        }

        ok(res, msgs.map((m: any) => ({
            messageId: m.messageId || String(m._id),
            direction: m.role === 'user' ? 'in' : 'out',
            type: m.type || 'text',
            text: m.text || '',
            status: m.role === 'user' ? 'received' : (statusById[m.messageId] || 'sent'),
            source: m.role === 'user' ? 'customer' : (SOURCE_OUT[m.source] || m.source || null),
            ...(m.media ? { media: m.media } : {}),
            ...(m.transcript ? { transcript: m.transcript } : {}),
            ...(m.sentiment ? { sentiment: m.sentiment } : {}),
            timestamp: iso(m.timestamp * 1000)
        })));
    });

    // ---- Media (received / sent media kept for the conversation view) ----
    router.get('/devices/:id/media/:mediaId', async (req: any, res: any) => {
        const s = getDevice(req);
        const mediaId = String(req.params.mediaId || '');
        if (!/^med_[a-f0-9]{32}$/.test(mediaId)) throw new ApiError(404, 'MEDIA_NOT_FOUND', 'الملف غير موجود');
        const r = await openMedia(s.id, mediaId);
        if (r.status === 'missing') throw new ApiError(404, 'MEDIA_NOT_FOUND', 'الملف غير موجود');
        if (r.status === 'expired') throw new ApiError(410, 'MEDIA_EXPIRED', 'انتهت مدة الاحتفاظ بالملف');
        const d = r.doc;
        const name = d.fileName || mediaId;
        res.status(200);
        res.set('Content-Type', d.mimeType || 'application/octet-stream');
        res.set('Content-Length', String(d.size));
        res.set('Content-Disposition', `${/^(image|audio|video)\//.test(d.mimeType) ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
        res.set('Cache-Control', 'private, max-age=86400');
        res.set('X-Content-Type-Options', 'nosniff');
        await new Promise<void>((resolve, reject) => {
            r.stream.on('error', reject).on('end', () => resolve());
            r.stream.pipe(res);
        });
    });

    // ---- Pause / resume the bot (AI + auto-replies) for one chat ----
    router.get('/devices/:id/chats/:number/bot', async (req: any, res: any) => {
        const s = getDevice(req);
        const number = normalizePhone(decodeURIComponent(String(req.params.number || '')));
        if (!number) throw new ApiError(422, 'INVALID_NUMBER', 'رقم المحادثة غير صالح');
        const jids = await chatJidsFor(s.id, number);
        ok(res, botView(number, await MutedChat.find({ sessionId: s.id, chatId: { $in: jids } }).lean()));
    });

    router.put('/devices/:id/chats/:number/bot', async (req: any, res: any) => {
        const s = getDevice(req);
        const number = normalizePhone(decodeURIComponent(String(req.params.number || '')));
        if (!number) throw new ApiError(422, 'INVALID_NUMBER', 'رقم المحادثة غير صالح');
        const b = req.body || {};
        if (typeof b.paused !== 'boolean') throw new ApiError(422, 'VALIDATION_ERROR', 'paused يجب أن تكون true أو false');
        let minutes: number | null = null;
        if (b.minutes !== undefined && b.minutes !== null) {
            minutes = Number(b.minutes);
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60 * 24 * 365) throw new ApiError(422, 'VALIDATION_ERROR', 'minutes من 1 إلى 525600 (أو احذفه للإيقاف حتى الاستئناف)');
        }
        const jids = await chatJidsFor(s.id, number);
        if (b.paused) {
            const until = minutes ? new Date(Date.now() + minutes * 60000) : UNTIL_RESUMED;
            for (const chatId of jids) {
                await MutedChat.updateOne({ sessionId: s.id, chatId }, { $set: { mutedUntil: until }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
            }
        } else {
            await MutedChat.deleteMany({ sessionId: s.id, chatId: { $in: jids } });
            s.engine.resetHandoff(jids);
        }
        ok(res, botView(number, await MutedChat.find({ sessionId: s.id, chatId: { $in: jids } }).lean()));
    });

    // ---- Sentiment (batch, ≤ 20 texts, one AI call) ----
    router.post('/devices/:id/sentiment', async (req: any, res: any) => {
        const s = getDevice(req);
        const texts = req.body?.texts;
        if (!Array.isArray(texts) || texts.length === 0 || texts.length > 20 || texts.some((t: any) => typeof t !== 'string')) {
            throw new ApiError(422, 'VALIDATION_ERROR', 'texts يجب أن تكون مصفوفة نصوص من 1 إلى 20');
        }
        const agent = await Agent.getAgent(s.userId, s.id) || await Agent.getAgent(s.userId, null);
        if (!hasAIKey(agent)) throw new ApiError(503, 'AI_UNAVAILABLE', 'لا يوجد مفتاح ذكاء اصطناعي مفعّل لهذا الجهاز');
        const retryAfter = takeSlot(`sentiment:${s.id}`, 20);
        if (retryAfter) {
            res.set('Retry-After', String(retryAfter));
            throw new ApiError(429, 'RATE_LIMITED', `تجاوزت حد تحليل المشاعر (20 طلب/دقيقة). أعد المحاولة بعد ${retryAfter} ثانية`, { retryAfter });
        }
        const out = await analyzeSentiment(agent, texts);
        if (!out) throw new ApiError(503, 'AI_UNAVAILABLE', 'خدمة الذكاء الاصطناعي غير متاحة حالياً، حاول لاحقاً');
        ok(res, out);
    });

    // ---- Analytics ----
    router.get('/devices/:id/analytics', async (req: any, res: any) => {
        const s = getDevice(req);
        const days = clampInt(req.query.days, 1, 90, 14);
        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        const start = new Date(today.getTime() - (days - 1) * 86400000);
        const since = Math.floor(start.getTime() / 1000);

        const daily = await ChatLog.aggregate([
            { $match: { sessionId: s.id, timestamp: { $gte: since } } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m-%d', date: { $toDate: { $multiply: ['$timestamp', 1000] } } } },
                    in: { $sum: { $cond: [{ $eq: ['$role', 'user'] }, 1, 0] } },
                    out: { $sum: { $cond: [{ $eq: ['$role', 'assistant'] }, 1, 0] } }
                }
            }
        ]);
        const byDate: Record<string, { in: number; out: number }> = {};
        daily.forEach((d: any) => { byDate[d._id] = { in: d.in, out: d.out }; });
        const series = Array.from({ length: days }, (_, i) => {
            const date = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
            return { date, in: byDate[date]?.in || 0, out: byDate[date]?.out || 0 };
        });
        const conversations = (await ChatLog.distinct('remoteJid', { sessionId: s.id, timestamp: { $gte: since } })).length;

        const delivery = { sent: 0, delivered: 0, read: 0, failed: 0 } as Record<string, number>;
        (await ApiMessage.aggregate([
            { $match: { sessionId: s.id, sentAt: { $gte: start } } },
            { $group: { _id: '$status', n: { $sum: 1 } } }
        ])).forEach((r: any) => { if (r._id in delivery) delivery[r._id] = r.n; });

        ok(res, {
            totals: {
                in: series.reduce((a, d) => a + d.in, 0),
                out: series.reduce((a, d) => a + d.out, 0),
                conversations
            },
            daily: series,
            apiDelivery: delivery // messages sent through this API in the window, by current status
        });
    });

    // ---- AI agent + knowledge base + documents (per device) ----
    router.get('/devices/:id/agent', async (req: any, res: any) => {
        const s = getDevice(req);
        ok(res, agentView(await Agent.getAgent(s.userId, s.id)));
    });

    router.put('/devices/:id/agent', async (req: any, res: any) => {
        const s = getDevice(req);
        const b = req.body || {};
        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new ApiError(422, 'VALIDATION_ERROR', 'enabled يجب أن تكون true أو false');
        const systemPrompt = str(b.systemPrompt, 'systemPrompt', { max: 8000 });
        if (b.handoffEnabled !== undefined && typeof b.handoffEnabled !== 'boolean') throw new ApiError(422, 'VALIDATION_ERROR', 'handoffEnabled يجب أن تكون true أو false');
        const handoffMessage = b.handoffMessage === null ? '' : str(b.handoffMessage, 'handoffMessage', { max: 500 });
        let negativeHandoffAfter: number | undefined;
        if (b.negativeHandoffAfter !== undefined) {
            negativeHandoffAfter = Number(b.negativeHandoffAfter);
            if (!Number.isInteger(negativeHandoffAfter) || negativeHandoffAfter < 0 || negativeHandoffAfter > 20) throw new ApiError(422, 'VALIDATION_ERROR', 'negativeHandoffAfter رقم صحيح من 0 إلى 20 (0 = إيقاف)');
        }
        const saved = await Agent.setAgentFields(s.userId, s.id, { isActive: b.enabled, systemPrompt, handoffEnabled: b.handoffEnabled, handoffMessage, negativeHandoffAfter });
        ok(res, agentView(saved));
    });

    router.post('/devices/:id/agent/knowledge', async (req: any, res: any) => {
        const s = getDevice(req);
        const title = str(req.body?.title, 'title', { required: true, max: 500 })!;
        const content = str(req.body?.content, 'content', { required: true, max: 20000 })!;
        const { entry } = await Agent.addKnowledgeEntry(s.userId, s.id, { question: title, answer: content });
        ok(res, knowledgeView(entry));
    });

    router.put('/devices/:id/agent/knowledge/:entryId', async (req: any, res: any) => {
        const s = getDevice(req);
        const title = str(req.body?.title, 'title', { max: 500 });
        const content = str(req.body?.content, 'content', { max: 20000 });
        if (title === '') throw new ApiError(422, 'VALIDATION_ERROR', 'الحقل title لا يمكن أن يكون فارغاً');
        const r = await Agent.updateKnowledgeEntry(s.userId, s.id, req.params.entryId, { question: title, answer: content });
        if (!r || !r.entry) throw new ApiError(404, 'ENTRY_NOT_FOUND', 'عنصر المعرفة غير موجود');
        ok(res, knowledgeView(r.entry));
    });

    router.delete('/devices/:id/agent/knowledge/:entryId', async (req: any, res: any) => {
        const s = getDevice(req);
        const r = await Agent.removeKnowledgeEntry(s.userId, s.id, req.params.entryId);
        if (!r || !r.removed) throw new ApiError(404, 'ENTRY_NOT_FOUND', 'عنصر المعرفة غير موجود');
        ok(res, { deleted: true });
    });

    router.post('/devices/:id/agent/documents', async (req: any, res: any) => {
        const s = getDevice(req);
        const fileName = str(req.body?.fileName, 'fileName', { required: true, max: 200 })!;
        const base64 = typeof req.body?.base64 === 'string' ? req.body.base64.trim() : '';
        if (!base64) throw new ApiError(422, 'VALIDATION_ERROR', 'الحقل base64 مطلوب');
        const mimeType = str(req.body?.mimeType, 'mimeType', { max: 120 }) || '';
        const ext = (fileName.split('.').pop() || '').toLowerCase();
        if (!DOC_EXTENSIONS.includes(ext)) throw new ApiError(422, 'UNSUPPORTED_FILE_TYPE', `نوع الملف غير مدعوم (المسموح: ${DOC_EXTENSIONS.join(', ')})`);
        if (base64Bytes(base64) > MAX_DOC_BYTES) throw new ApiError(422, 'FILE_TOO_LARGE', 'حجم الملف أكبر من 10 ميجابايت');
        try {
            const { entry, truncated } = await Agent.addDocument(s.userId, s.id, { name: fileName, mimeType, dataBase64: base64 });
            ok(res, { ...documentView(entry), truncated });
        } catch (e: any) {
            if (e instanceof Agent.AgentError) throw new ApiError(422, e.code, e.message);
            throw e;
        }
    });

    router.delete('/devices/:id/agent/documents/:docId', async (req: any, res: any) => {
        const s = getDevice(req);
        const r = await Agent.removeDocument(s.userId, s.id, req.params.docId);
        if (!r || !r.removed) throw new ApiError(404, 'DOCUMENT_NOT_FOUND', 'المستند غير موجود');
        ok(res, { deleted: true });
    });

    // Unknown path inside the namespace
    router.use((_req: any, _res: any) => {
        throw new ApiError(404, 'NOT_FOUND', 'المسار غير موجود في واجهة التكامل');
    });

    return router;
};

/** Error handler for /api/integration/v1 (also catches body-parser errors raised before the router). */
export const integrationErrorHandler = (err: any, _req: any, res: any, next: any) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError) {
        return res.status(err.status).json({ success: false, error_code: err.code, message: err.message, ...(err.extra || {}) });
    }
    if (err?.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, error_code: 'INVALID_JSON', message: 'جسم الطلب ليس JSON صالحاً' });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({ success: false, error_code: 'PAYLOAD_TOO_LARGE', message: 'حجم الطلب أكبر من المسموح' });
    }
    console.error('[Integration] unhandled error:', err);
    return res.status(500).json({ success: false, error_code: 'INTERNAL_ERROR', message: 'حدث خطأ داخلي، حاول مرة أخرى' });
};
