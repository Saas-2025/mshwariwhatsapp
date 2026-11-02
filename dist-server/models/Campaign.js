import mongoose, { Schema } from 'mongoose';
const CampaignSchema = new Schema({
    userId: { type: String, required: true, index: true },
    sessionId: { type: String, default: '' },
    sessionName: { type: String, default: '' },
    type: { type: String, default: 'text' },
    preview: { type: String, default: '' },
    total: { type: Number, default: 0 },
    success: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    status: { type: String, enum: ['completed', 'stopped'], default: 'completed' }
}, { timestamps: true });
export const Campaign = mongoose.model('Campaign', CampaignSchema);
