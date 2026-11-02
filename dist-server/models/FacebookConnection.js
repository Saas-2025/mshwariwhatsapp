import mongoose, { Schema } from 'mongoose';
const FacebookConnectionSchema = new Schema({
    sessionId: { type: String, required: true, unique: true },
    userId: { type: String },
    pageId: { type: String, index: true },
    pageName: { type: String },
    pageAccessToken: { type: String },
    verifyToken: { type: String },
    replyToMessages: { type: Boolean, default: true },
    replyToComments: { type: Boolean, default: true },
    isActive: { type: Boolean, default: false }
}, { timestamps: true });
export const FacebookConnection = mongoose.model('FacebookConnection', FacebookConnectionSchema);
