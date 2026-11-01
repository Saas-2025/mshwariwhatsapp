/**
 * Media storage for the integration API: bytes in MongoDB GridFS (bucket `integration_media`),
 * metadata in `IntegrationMedia`. No local disk (Render's disk is ephemeral).
 *
 *  - 16 MB cap per file (INTEGRATION_MEDIA_MAX_MB).
 *  - Bytes kept INTEGRATION_MEDIA_RETENTION_DAYS (default 7, never less than 7), then purged by an
 *    hourly sweep; the metadata row stays 90 days as a tombstone so GET answers 410 MEDIA_EXPIRED.
 *  - Identical bytes in the same session are stored once (sha256 de-duplication, e.g. a campaign image).
 */
import mongoose, { Schema } from 'mongoose';
import { createHash, randomUUID } from 'crypto';
import { Readable } from 'stream';

export const MEDIA_MAX_BYTES = (Number(process.env.INTEGRATION_MEDIA_MAX_MB) || 16) * 1024 * 1024;
export const MEDIA_RETENTION_DAYS = Math.max(7, Number(process.env.INTEGRATION_MEDIA_RETENTION_DAYS) || 7);

export interface MediaDescriptor {
    mediaId: string | null;
    mimeType: string;
    fileName: string | null;
    size: number;
    durationSec?: number;
    caption?: string;
    ptt?: boolean;
    url?: string;          // outgoing media sent by URL (bytes not stored)
    tooLarge?: boolean;    // over the cap: metadata only, no bytes
}

const IntegrationMediaSchema = new Schema({
    mediaId: { type: String, required: true, unique: true },
    sessionId: { type: String, required: true },
    gridId: { type: Schema.Types.ObjectId },
    sha256: { type: String },
    mimeType: { type: String, default: 'application/octet-stream' },
    fileName: { type: String, default: null },
    size: { type: Number, default: 0 },
    durationSec: { type: Number },
    ptt: { type: Boolean },
    direction: { type: String, enum: ['in', 'out'], default: 'in' },
    messageId: { type: String },
    expiresAt: { type: Date, required: true },
    expired: { type: Boolean, default: false }
}, { timestamps: true });
IntegrationMediaSchema.index({ sessionId: 1, sha256: 1 });
IntegrationMediaSchema.index({ expired: 1, expiresAt: 1 });
IntegrationMediaSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 }); // tombstones

export const IntegrationMedia = mongoose.model('IntegrationMedia', IntegrationMediaSchema);

const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db as any, { bucketName: 'integration_media' });

const EXT: Record<string, string> = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
    'application/pdf': 'pdf'
};
export const defaultFileName = (mimeType: string, prefix = 'file') => {
    const base = (mimeType || '').split(';')[0].trim().toLowerCase();
    return `${prefix}.${EXT[base] || base.split('/')[1] || 'bin'}`;
};

export const toPublicDescriptor = (doc: any, extra: Partial<MediaDescriptor> = {}): MediaDescriptor => ({
    mediaId: doc.mediaId,
    mimeType: doc.mimeType,
    fileName: doc.fileName || null,
    size: doc.size,
    ...(doc.durationSec ? { durationSec: doc.durationSec } : {}),
    ...(doc.ptt ? { ptt: true } : {}),
    ...extra
});

/** Store bytes (de-duplicated per session). Throws when the DB is unavailable. */
export const saveMedia = async (sessionId: string, buffer: Buffer, meta: {
    mimeType: string; fileName?: string | null; durationSec?: number; ptt?: boolean; direction?: 'in' | 'out'; messageId?: string;
}): Promise<MediaDescriptor> => {
    const mimeType = meta.mimeType || 'application/octet-stream';
    if (buffer.length > MEDIA_MAX_BYTES) {
        return { mediaId: null, mimeType, fileName: meta.fileName || null, size: buffer.length, tooLarge: true };
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const existing: any = await IntegrationMedia.findOne({ sessionId, sha256, expired: false, expiresAt: { $gt: new Date(Date.now() + 86400000) } }).lean();
    if (existing) return toPublicDescriptor(existing);

    const mediaId = 'med_' + randomUUID().replace(/-/g, '');
    const gridId = await new Promise<any>((resolve, reject) => {
        const up = bucket().openUploadStream(mediaId, { metadata: { sessionId, mimeType } } as any);
        Readable.from(buffer).pipe(up).on('error', reject).on('finish', () => resolve(up.id));
    });
    const doc = await IntegrationMedia.create({
        mediaId, sessionId, gridId, sha256, mimeType,
        fileName: meta.fileName || null, size: buffer.length,
        durationSec: meta.durationSec, ptt: meta.ptt, direction: meta.direction || 'in', messageId: meta.messageId,
        expiresAt: new Date(Date.now() + MEDIA_RETENTION_DAYS * 86400000)
    });
    return toPublicDescriptor(doc.toObject());
};

/** Lookup for GET /devices/:id/media/:mediaId — tenant scoping by sessionId. */
export const openMedia = async (sessionId: string, mediaId: string): Promise<
    { status: 'ok'; doc: any; stream: NodeJS.ReadableStream } | { status: 'expired' } | { status: 'missing' }
> => {
    const doc: any = await IntegrationMedia.findOne({ mediaId, sessionId }).lean();
    if (!doc) return { status: 'missing' };
    if (doc.expired || new Date(doc.expiresAt).getTime() <= Date.now() || !doc.gridId) return { status: 'expired' };
    return { status: 'ok', doc, stream: bucket().openDownloadStream(doc.gridId) };
};

/** Delete the bytes of expired media (metadata stays as a tombstone). */
export const purgeExpiredMedia = async (): Promise<number> => {
    if (mongoose.connection.readyState !== 1) return 0;
    const due: any[] = await IntegrationMedia.find({ expired: false, expiresAt: { $lte: new Date() } }).limit(500).lean();
    let n = 0;
    for (const d of due) {
        try { if (d.gridId) await bucket().delete(d.gridId); } catch { /* already gone */ }
        await IntegrationMedia.updateOne({ _id: d._id }, { $set: { expired: true } });
        n++;
    }
    if (n) console.log(`[Media] Purged ${n} expired media file(s).`);
    return n;
};

/** Delete every stored file of a deleted device (bytes + metadata). */
export const purgeSessionMedia = async (sessionId: string): Promise<void> => {
    const docs: any[] = await IntegrationMedia.find({ sessionId }).lean();
    for (const d of docs) { try { if (d.gridId && !d.expired) await bucket().delete(d.gridId); } catch { /* gone */ } }
    await IntegrationMedia.deleteMany({ sessionId });
};

let sweeper: NodeJS.Timeout | null = null;
export const startMediaSweeper = () => {
    if (sweeper) return;
    sweeper = setInterval(() => { purgeExpiredMedia().catch(e => console.error('[Media] purge failed:', e?.message)); }, 60 * 60 * 1000);
    sweeper.unref();
};
