/**
 * Pure helpers for building outgoing Baileys message content and for mapping
 * WhatsApp delivery statuses. Kept free of I/O so they can be unit-tested.
 */

export type OutType = 'text' | 'image' | 'audio' | 'video' | 'document';

export interface SendOptions {
    mimeType?: string;  // explicit MIME type (documents / audio)
    fileName?: string;  // explicit document file name; caption is then sent as a real caption
    ptt?: boolean;      // audio: true (default) = voice note, false = regular audio file
}

const EXT_MIME: Record<string, string> = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain',
    csv: 'text/csv',
    zip: 'application/zip',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    mp4: 'video/mp4', mov: 'video/quicktime',
    mp3: 'audio/mpeg', ogg: 'audio/ogg; codecs=opus', m4a: 'audio/mp4', wav: 'audio/wav', opus: 'audio/ogg; codecs=opus'
};

export const guessMime = (fileName?: string): string | undefined => {
    const ext = (fileName || '').split('?')[0].split('.').pop()?.toLowerCase() || '';
    return EXT_MIME[ext];
};

const isUrl = (s: string) => s.startsWith('http://') || s.startsWith('https://');

const toBuffer = (content: string): Buffer => {
    const base64Part = content.includes(',') ? content.split(',')[1] : content;
    if (!base64Part) throw new Error('Invalid media content: Base64 data missing');
    return Buffer.from(base64Part, 'base64');
};

const dataUrlMime = (content: string): string | undefined =>
    content.startsWith('data:') && content.includes(';') ? content.slice(5, content.indexOf(';')) : undefined;

/**
 * Build the Baileys `sendMessage` content object.
 * Without `opts` the output is byte-for-byte the legacy behaviour of WhatsAppEngine.send
 * (documents default to application/pdf and the caption doubles as the file name).
 */
export const buildMessageContent = (type: OutType, content: string, caption?: string, opts?: SendOptions): any => {
    if (type === 'text') return { text: content };
    if (!['image', 'audio', 'video', 'document'].includes(type)) throw new Error(`Unsupported message type: ${type}`);
    if (!content) throw new Error('Invalid media content: Base64 data missing');

    const url = isUrl(content);
    const media: any = url ? { url: content } : toBuffer(content);

    if (!opts) {
        // ---- Legacy behaviour (unchanged) ----
        if (type === 'image') return { image: media, caption };
        if (type === 'audio') return { audio: media, ptt: true };
        if (type === 'video') return { video: media, caption };
        return {
            document: media,
            mimetype: 'application/pdf',
            fileName: url ? (caption || content.split('/').pop() || 'file.pdf') : (caption || 'file.pdf')
        };
    }

    // ---- Explicit options (integration API) ----
    const fromUrlName = url ? decodeURIComponent(content.split('?')[0].split('/').pop() || '') : '';
    if (type === 'image') return { image: media, caption: caption || undefined };
    if (type === 'video') return { video: media, caption: caption || undefined };
    if (type === 'audio') {
        const mimetype = opts.mimeType || dataUrlMime(content) || guessMime(opts.fileName || fromUrlName);
        const ptt = opts.ptt !== false;
        return mimetype ? { audio: media, ptt, mimetype } : { audio: media, ptt };
    }
    const fileName = opts.fileName || fromUrlName || 'file';
    const mimetype = opts.mimeType || dataUrlMime(content) || guessMime(fileName) || 'application/octet-stream';
    return { document: media, mimetype, fileName, caption: caption || undefined };
};

/** Decoded size (bytes) of a base64 / data-URL string without decoding it. */
export const base64Bytes = (content: string): number => {
    const b64 = content.includes(',') ? content.split(',')[1] : content;
    const clean = (b64 || '').replace(/\s/g, '');
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(clean.length * 3 / 4) - padding);
};

// ---- Delivery status mapping ----

export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

/** proto.WebMessageInfo.Status: ERROR=0 PENDING=1 SERVER_ACK=2 DELIVERY_ACK=3 READ=4 PLAYED=5 */
export const mapWaStatus = (s: unknown): DeliveryStatus | null => {
    const n = Number(s);
    if (n === 0) return 'failed';
    if (n === 2) return 'sent';
    if (n === 3) return 'delivered';
    if (n === 4 || n === 5) return 'read';
    return null; // PENDING / unknown
};

export const STATUS_RANK: Record<string, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** True when moving from `current` to `next` is progress (never go back from read → delivered). */
export const isStatusProgress = (current: string | undefined, next: DeliveryStatus): boolean => {
    if (!current) return true;
    if (current === next) return false;
    if (current === 'failed') return false;
    if (next === 'failed') return current === 'pending' || current === 'sent';
    return (STATUS_RANK[next] ?? 0) > (STATUS_RANK[current] ?? 0);
};

/** Classify an incoming (already unwrapped) Baileys message content. */
export const detectIncomingType = (mc: any): string => {
    if (!mc) return 'unknown';
    if (mc.conversation || mc.extendedTextMessage) return 'text';
    if (mc.imageMessage) return 'image';
    if (mc.videoMessage) return 'video';
    if (mc.audioMessage) return 'audio';
    if (mc.documentMessage || mc.documentWithCaptionMessage) return 'document';
    if (mc.stickerMessage) return 'sticker';
    if (mc.locationMessage || mc.liveLocationMessage) return 'location';
    if (mc.contactMessage || mc.contactsArrayMessage) return 'contact';
    if (mc.reactionMessage) return 'reaction';
    if (mc.buttonsResponseMessage || mc.listResponseMessage || mc.templateButtonReplyMessage) return 'text';
    return 'unknown';
};
