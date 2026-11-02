import mongoose, { Schema } from 'mongoose';
const ApiMessageSchema = new Schema({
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
export const ApiMessage = mongoose.model('ApiMessage', ApiMessageSchema);
