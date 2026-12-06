// Shared fakes for the mocked-engine tests and the e2e harness.
//  - a fake Baileys socket (captures sends, answers onWhatsApp)
//  - builders for inbound Baileys messages (text / image / voice note / document)
//  - an offline stub of the Groq chat + Whisper endpoints (reply / sentiment / summary / transcript)
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let seq = 0;

/** Attach a fake connected socket to a real WhatsAppEngine. Returns the list of captured sends. */
export const attachFakeSocket = (engine, { phone = '966555000900', pushName = 'Mudawem HR', notOnWhatsApp = (n) => String(n).endsWith('99') } = {}) => {
    const sends = [];
    const sock = {
        user: { id: `${phone}:1@s.whatsapp.net`, name: pushName },
        authState: { creds: { registered: true, me: { name: pushName } } },
        sendMessage: async (jid, content, opts) => {
            const id = `3EB0FAKE${String(++seq).padStart(8, '0')}`;
            sends.push({ jid, to: jid.split('@')[0], content, quoted: !!opts?.quoted, id, at: new Date().toISOString() });
            return { key: { id, remoteJid: jid, fromMe: true }, message: { conversation: content?.text || '' } };
        },
        sendPresenceUpdate: async () => { },
        onWhatsApp: async (...jids) => jids.map(j => ({ jid: j, exists: !notOnWhatsApp(j.split('@')[0]) })),
        updateMediaMessage: async (m) => m,
        logout: async () => { },
        end: () => { },
        ev: { on: () => { } }
    };
    engine.sock = sock;
    engine.status = 'CONNECTED';
    engine.downloadMedia = async (msg) => (msg.__bytes ? Buffer.from(msg.__bytes) : null);
    engine.seedLiveState({ status: 'CONNECTED', qr: null, pairingCode: null, phone, pushName, lastSeenAt: new Date() });
    engine.events.emit('state', engine.liveState);
    return sends;
};

const key = (from, id, fromMe = false) => ({ remoteJid: from.includes('@') ? from : `${from}@s.whatsapp.net`, fromMe, id: id || `IN${Date.now()}${++seq}` });
const ts = () => Math.floor(Date.now() / 1000);

export const inboundText = (from, text, { id, pushName = 'عميل' } = {}) =>
    ({ key: key(from, id), message: { conversation: text }, pushName, messageTimestamp: ts() });

export const inboundImage = (from, bytes, { id, caption, mimetype = 'image/jpeg', pushName = 'عميل', fileLength } = {}) =>
    ({ key: key(from, id), message: { imageMessage: { mimetype, caption, fileLength: fileLength || bytes.length } }, pushName, messageTimestamp: ts(), __bytes: bytes });

export const inboundVoice = (from, bytes, { id, seconds = 2, pushName = 'عميل' } = {}) =>
    ({ key: key(from, id), message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds, fileLength: bytes.length } }, pushName, messageTimestamp: ts(), __bytes: bytes });

export const inboundDocument = (from, bytes, { id, fileName = 'file.pdf', mimetype = 'application/pdf', caption, pushName = 'عميل', fileLength } = {}) =>
    ({ key: key(from, id), message: { documentMessage: { mimetype, fileName, caption, fileLength: fileLength || bytes.length } }, pushName, messageTimestamp: ts(), __bytes: bytes });

export const phoneReply = (to, text, { id } = {}) =>
    ({ key: key(to, id || `PHONE${Date.now()}${++seq}`, true), message: { conversation: text }, messageTimestamp: ts() });

/**
 * Replace global fetch for api.groq.com (chat + whisper). Everything else goes to the real fetch.
 * `script` decides the answers; counters let tests assert what was called.
 */
export const installFakeAI = (script = {}) => {
    const realFetch = globalThis.fetch;
    const state = {
        script,
        calls: { reply: 0, sentiment: 0, summary: 0, whisper: 0 },
        sentimentFor: (t) => /زفت|سيء|سيئ|غاضب|مستاء|تأخير|ما أحد يرد|angry|terrible/i.test(t)
            ? { label: 'negative', score: -0.8, emotion: 'angry' }
            : /شكر|ممتاز|رائع|thanks|great/i.test(t) ? { label: 'positive', score: 0.8, emotion: 'satisfied' } : { label: 'neutral', score: 0, emotion: 'neutral' },
        replyFor: (t) => /تغيير|تعديل/.test(t) ? 'سيتم تحويل طلبك [HANDOFF:change_request]'
            : /موظف|إنسان|انسان/.test(t) ? 'حاضر [HANDOFF:support]'
                : /شكوى/.test(t) ? 'نعتذر [HANDOFF:complaint]'
                    : 'يبدأ الدوام الساعة 7:30 صباحاً.'
    };
    const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
    globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.includes('api.groq.com/openai/v1/audio/transcriptions')) {
            state.calls.whisper++;
            return json({ text: state.script.transcript ?? 'أريد معرفة رصيد إجازاتي' });
        }
        if (u.includes('api.groq.com/openai/v1/chat/completions')) {
            const body = JSON.parse(init.body);
            const sys = body.messages?.[0]?.content || '';
            const user = body.messages?.[body.messages.length - 1]?.content || '';
            if (/classify the sentiment/i.test(sys)) {
                state.calls.sentiment++;
                const texts = JSON.parse(user);
                return json({ choices: [{ message: { content: JSON.stringify({ results: texts.map(t => state.script.sentiment || state.sentimentFor(t)) }) } }] });
            }
            if (/لخّص مشكلة العميل/.test(sys)) {
                state.calls.summary++;
                return json({ choices: [{ message: { content: state.script.summary ?? 'العميل يطلب المساعدة في مشكلة تحتاج تدخل موظف.' } }] });
            }
            state.calls.reply++;
            return json({ choices: [{ message: { content: state.script.reply ?? state.replyFor(user) } }] });
        }
        return realFetch(url, init);
    };
    state.restore = () => { globalThis.fetch = realFetch; };
    return state;
};

/** Tiny REAL audio samples generated with the bundled ffmpeg-static (sine tone). */
export const makeAudio = (format) => {
    const ffmpeg = require('ffmpeg-static');
    const fmt = {
        webm: ['-c:a', 'libopus', '-f', 'webm'],
        ogg: ['-c:a', 'libopus', '-f', 'ogg'],
        mp3: ['-c:a', 'libmp3lame', '-f', 'mp3'],
        wav: ['-f', 'wav']
    }[format];
    const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', ...fmt, 'pipe:1'], { maxBuffer: 10 * 1024 * 1024 });
    if (r.status !== 0) throw new Error('ffmpeg sample failed: ' + r.stderr?.toString());
    return r.stdout;
};
