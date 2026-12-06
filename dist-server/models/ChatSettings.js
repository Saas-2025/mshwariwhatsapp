import mongoose, { Schema } from 'mongoose';
const ChatSettingsSchema = new Schema({
    sessionId: { type: String, required: true },
    remoteJid: { type: String, required: true },
    aiDisabled: { type: Boolean, default: false },
    customPrompt: { type: String, default: '' },
    categoryId: { type: String, default: '' }
}, { timestamps: true });
ChatSettingsSchema.index({ sessionId: 1, remoteJid: 1 }, { unique: true });
export const ChatSettings = mongoose.model('ChatSettings', ChatSettingsSchema);
