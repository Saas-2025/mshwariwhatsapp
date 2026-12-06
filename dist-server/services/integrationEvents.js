import { deliverWebhook } from './integrationWebhooks.js';
import { ApiMessage, Session } from '../models/index.js';
import { startMediaSweeper } from './mediaStore.js';
// Statuses worth a device.status webhook (CONNECTING blips during reconnects are skipped)
const NOTIFY_STATUSES = new Set(['QR', 'PAIRING', 'CONNECTED', 'DISCONNECTED', 'ERROR']);
const lastNotified = new Map();
// Which current statuses may move to the next one (atomic, so racing receipts never go backwards)
const ALLOWED_PREVIOUS = {
    sent: [],
    delivered: ['sent'],
    read: ['sent', 'delivered'],
    failed: ['sent']
};
const fire = (p) => { p.catch(e => console.error('[Integration] webhook error:', e?.message || e)); };
export const wireIntegrationEvents = (s) => {
    const engine = s.engine;
    engine.events.removeAllListeners();
    engine.setIntegrationProvider(() => (s.integrationWebhook && s.integrationWebhook.url ? s.integrationWebhook.events || [] : []));
    startMediaSweeper();
    engine.events.on('state', (live) => {
        if (live.status === 'CONNECTED') {
            Session.updateOne({ id: s.id }, { $set: { phone: live.phone || '', pushName: live.pushName || '', lastSeenAt: live.lastSeenAt || new Date() } })
                .catch(e => console.error('[Integration] persist phone failed:', e?.message));
        }
        else if (live.status === 'DISCONNECTED') {
            Session.updateOne({ id: s.id }, { $set: { lastSeenAt: new Date() } }).catch(() => { });
        }
        if (!NOTIFY_STATUSES.has(live.status) || lastNotified.get(s.id) === live.status)
            return;
        lastNotified.set(s.id, live.status);
        fire(deliverWebhook(s.id, () => s.integrationWebhook, 'device.status', {
            status: live.status,
            phone: live.phone || null,
            pushName: live.pushName || null
        }));
    });
    engine.events.on('message.in', (m) => {
        fire(deliverWebhook(s.id, () => s.integrationWebhook, 'message.in', {
            messageId: m.messageId,
            from: m.from,
            pushName: m.pushName || null,
            type: m.type,
            text: m.text || '',
            ...(m.media ? { media: m.media } : {}),
            ...(m.transcript ? { transcript: m.transcript } : {}),
            ...(m.sentiment ? { sentiment: m.sentiment } : {}),
            aiHandled: !!m.aiHandled,
            ...(m.handedOff ? { handedOff: true } : {}),
            timestamp: (m.timestamp instanceof Date ? m.timestamp : new Date()).toISOString()
        }));
    });
    engine.events.on('message.out', (m) => {
        fire(deliverWebhook(s.id, () => s.integrationWebhook, 'message.out', {
            messageId: m.messageId,
            to: m.to,
            type: m.type,
            text: m.text || '',
            ...(m.media ? { media: m.media } : {}),
            source: m.source,
            timestamp: (m.timestamp instanceof Date ? m.timestamp : new Date()).toISOString()
        }));
    });
    engine.events.on('conversation.handoff', (h) => {
        fire(deliverWebhook(s.id, () => s.integrationWebhook, 'conversation.handoff', {
            number: h.number,
            pushName: h.pushName || null,
            reason: h.reason,
            category: h.category,
            summary: h.summary || '',
            lastMessage: h.lastMessage || '',
            sentiment: h.sentiment || null,
            timestamp: (h.timestamp instanceof Date ? h.timestamp : new Date()).toISOString()
        }));
    });
    engine.events.on('message.status', (u) => {
        fire(handleStatus(s, u, 0));
    });
};
const handleStatus = async (s, u, attempt) => {
    const prev = ALLOWED_PREVIOUS[u.status];
    if (!prev || prev.length === 0)
        return;
    const set = { status: u.status };
    if (u.status === 'delivered')
        set.deliveredAt = u.timestamp;
    if (u.status === 'read') {
        set.readAt = u.timestamp;
    }
    if (u.status === 'failed')
        set.error = u.error || 'failed';
    const updated = await ApiMessage.findOneAndUpdate({ sessionId: s.id, messageId: u.messageId, status: { $in: prev } }, { $set: set }, { new: true }).lean();
    if (!updated) {
        // The receipt can race the ApiMessage insert right after sending — retry once.
        if (attempt === 0) {
            const exists = await ApiMessage.exists({ sessionId: s.id, messageId: u.messageId });
            if (!exists) {
                await new Promise(r => setTimeout(r, 2000));
                return handleStatus(s, u, 1);
            }
        }
        return; // not an API message, or not a forward transition
    }
    await deliverWebhook(s.id, () => s.integrationWebhook, 'message.status', {
        messageId: u.messageId,
        to: updated.to,
        status: u.status,
        timestamp: u.timestamp.toISOString(),
        ...(u.status === 'failed' ? { error: set.error } : {})
    });
};
export const forgetIntegrationState = (sessionId) => {
    lastNotified.delete(sessionId);
};
