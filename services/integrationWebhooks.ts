/**
 * Signed outbound webhooks for the integration API (gateway → customer system, e.g. Mudawem).
 *
 *   POST <url>
 *   Content-Type: application/json
 *   X-Mshwari-Event: <event>
 *   X-Mshwari-Timestamp: <unix seconds>
 *   X-Mshwari-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>
 *   body: { event, deviceId, timestamp (ISO), data }
 *
 * Delivery: up to 3 attempts (0 s, 10 s, 60 s) on non-2xx / network error / 10 s timeout.
 * Legacy/n8n webhooks are NOT handled here and keep their old payload.
 */
import { createHmac, randomUUID } from 'crypto';

export const INTEGRATION_EVENTS = ['message.in', 'message.status', 'device.status', 'message.out', 'conversation.handoff'] as const;
export type IntegrationEvent = typeof INTEGRATION_EVENTS[number] | 'webhook.test';

export interface IntegrationWebhookConfig {
    name?: string;
    url: string;
    secret: string;
    events: string[];
}

export interface DeliveryRecord {
    id: string;
    event: string;
    attempts: number;
    ok: boolean;
    httpStatus: number | null;
    error: string | null;
    at: string;
}

const TIMEOUT_MS = Number(process.env.INTEGRATION_WEBHOOK_TIMEOUT_MS) || 10000;
const RETRY_DELAYS_MS: number[] = (process.env.INTEGRATION_WEBHOOK_RETRY_DELAYS_MS || '0,10000,60000')
    .split(',').map(v => Math.max(0, Number(v) || 0)).slice(0, 5);

export const signWebhook = (secret: string, timestamp: number | string, rawBody: string): string =>
    'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');

// Last deliveries per device (in memory, for monitoring through GET /devices/:id/webhook)
const recent = new Map<string, DeliveryRecord[]>();
const remember = (deviceId: string, rec: DeliveryRecord) => {
    const list = recent.get(deviceId) || [];
    const i = list.findIndex(r => r.id === rec.id);
    if (i >= 0) list[i] = rec; else list.unshift(rec);
    recent.set(deviceId, list.slice(0, 20));
};
export const recentDeliveries = (deviceId: string): DeliveryRecord[] => recent.get(deviceId) || [];

/**
 * Reject obviously internal targets (SSRF guard). Hostname-based only — DNS rebinding is not covered.
 * Set INTEGRATION_ALLOW_PRIVATE_URLS=true to allow localhost/private ranges (local testing only).
 */
export const isPublicHttpUrl = (raw: string): boolean => {
    let u: URL;
    try { u = new URL(raw); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (process.env.INTEGRATION_ALLOW_PRIVATE_URLS === 'true') return true;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return false;
    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) {
        const [a, b] = [Number(m[1]), Number(m[2])];
        if (a === 0 || a === 10 || a === 127) return false;
        if (a === 169 && b === 254) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 192 && b === 168) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
    }
    return true;
};

const postOnce = async (cfg: IntegrationWebhookConfig, event: string, rawBody: string): Promise<{ ok: boolean; status: number | null; error: string | null }> => {
    const ts = Math.floor(Date.now() / 1000);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
        const res = await fetch(cfg.url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'Mshwari-Webhooks/1.0',
                'X-Mshwari-Event': event,
                'X-Mshwari-Timestamp': String(ts),
                'X-Mshwari-Signature': signWebhook(cfg.secret, ts, rawBody)
            },
            body: rawBody,
            signal: ctrl.signal,
            redirect: 'manual'
        });
        // Drain the body so the connection can be reused
        try { await res.arrayBuffer(); } catch { /* ignore */ }
        return { ok: res.status >= 200 && res.status < 300, status: res.status, error: res.status >= 300 ? `HTTP ${res.status}` : null };
    } catch (e: any) {
        return { ok: false, status: null, error: e?.name === 'AbortError' ? 'timeout' : (e?.message || 'network error') };
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Fire-and-forget delivery with retries. Resolves with the final record (useful for tests and
 * the `webhook/test` endpoint); callers on hot paths should not await it.
 */
type CfgSource = IntegrationWebhookConfig | null | undefined | (() => IntegrationWebhookConfig | null | undefined);

const usable = (cfg: IntegrationWebhookConfig | null | undefined, event: IntegrationEvent): cfg is IntegrationWebhookConfig =>
    !!cfg && !!cfg.url && !!cfg.secret && (event === 'webhook.test' || (cfg.events || []).includes(event));

/**
 * `cfg` may be a getter: it is then re-read before EVERY attempt, so a retry after the customer
 * rotated the secret (or changed / removed the URL) is signed with the current secret and sent to
 * the current URL — or dropped when the webhook was removed / the event unsubscribed.
 */
export const deliverWebhook = async (deviceId: string, cfg: CfgSource, event: IntegrationEvent, data: any, maxAttempts = RETRY_DELAYS_MS.length): Promise<DeliveryRecord | null> => {
    const current = () => (typeof cfg === 'function' ? cfg() : cfg);
    if (!usable(current(), event)) return null;

    const rawBody = JSON.stringify({ event, deviceId, timestamp: new Date().toISOString(), data });
    const rec: DeliveryRecord = { id: randomUUID(), event, attempts: 0, ok: false, httpStatus: null, error: null, at: new Date().toISOString() };

    const attempts = Math.max(1, Math.min(maxAttempts, RETRY_DELAYS_MS.length));
    for (let i = 0; i < attempts; i++) {
        if (RETRY_DELAYS_MS[i] > 0) await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[i]));
        const cfgNow = current();
        if (!usable(cfgNow, event)) { rec.error = 'webhook removed or event unsubscribed'; remember(deviceId, rec); return rec; }
        const r = await postOnce(cfgNow, event, rawBody);
        rec.attempts = i + 1;
        rec.ok = r.ok;
        rec.httpStatus = r.status;
        rec.error = r.error;
        rec.at = new Date().toISOString();
        remember(deviceId, rec);
        if (r.ok) return rec;
        console.warn(`[IntegrationWebhook] ${event} → ${cfgNow.url} attempt ${i + 1}/${attempts} failed: ${r.error}`);
    }
    return rec;
};
