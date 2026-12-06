import mongoose, { Document, Schema } from 'mongoose';

/**
 * A message sent through the integration API (/api/integration/v1).
 * Tracks the real WhatsApp message id so delivery receipts (messages.update /
 * message-receipt.update) can be turned into signed `message.status` webhooks,
 * and gives idempotency on the caller's `clientRef`.
 */
export interface IApiMessage extends Document {
    sessionId: string;
    userId: string;
    messageId: string;      // WhatsApp message id (key.id)
    to: string;             // normalized number (digits)
    jid: string;
    type: string;
    preview: string;        // first chars of the text / caption
    clientRef?: string;
    status: 'sent' | 'delivered' | 'read' | 'failed';
    error?: string;
    sentAt: Date;
    deliveredAt?: Date;
    readAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
}

const ApiMessageSchema = new Schema<IApiMessage>({
    sessionId: { type: String, required: true },
    userId: { type: String, required: true },
    messageId: { type: String, required: true },
    to: { type: String, default: '' },
    jid: { type: String, default: '' },
    type: { type: String, default: 'text' },
    preview: { type: String, default: '' },
    clientRef: { type: String },
    status: { type: String, enum: ['sent', 'delivered', 'read', 'failed'], default: 'sent' },
    error: { type: String },
    sentAt: { type: Date, default: Date.now },
    deliveredAt: { type: Date },
    readAt: { type: Date }
}, { timestamps: true });

ApiMessageSchema.index({ sessionId: 1, messageId: 1 }, { unique: true });
ApiMessageSchema.index({ sessionId: 1, clientRef: 1 }, { sparse: true });
// Bounded growth: keep 30 days of tracking rows.
ApiMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

export const ApiMessage = mongoose.model<IApiMessage>('ApiMessage', ApiMessageSchema);
