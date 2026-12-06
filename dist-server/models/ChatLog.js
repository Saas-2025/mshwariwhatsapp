import mongoose, { Schema } from 'mongoose';
const ChatLogSchema = new Schema({
    sessionId: { type: String, required: true },
    userId: { type: String },
    remoteJid: { type: String, required: true },
    senderNumber: { type: String, default: '' },
    role: { type: String, enum: ['user', 'assistant'], required: true },
    text: { type: String, default: '' },
    pushName: { type: String },
    source: { type: String, enum: ['ai', 'keyword', 'manual', 'api', 'phone', 'campaign', 'dashboard'], default: 'ai' },
    media: { type: Schema.Types.Mixed },
    transcript: { type: String },
    sentiment: { type: Schema.Types.Mixed },
    messageId: { type: String },
    type: { type: String, default: 'text' },
    timestamp: { type: Number, required: true }
}, { timestamps: true });
ChatLogSchema.index({ sessionId: 1, remoteJid: 1, timestamp: 1 });
ChatLogSchema.index({ sessionId: 1, timestamp: -1 });
// Keep ~30 days of history (bounded growth on the free tier).
ChatLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });
export const ChatLog = mongoose.model('ChatLog', ChatLogSchema);
