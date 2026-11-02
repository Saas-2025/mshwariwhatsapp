import mongoose, { Schema } from 'mongoose';
const PlanSchema = new Schema({
    name: { type: String, required: true },
    priceMonthly: { type: Number, default: 0 },
    priceYearly: { type: Number, default: 0 },
    currency: { type: String, default: 'ج.م' },
    priceMonthlySA: { type: Number, default: 0 },
    priceYearlySA: { type: Number, default: 0 },
    currencySA: { type: String, default: 'ر.س' },
    maxSessions: { type: Number, default: 1 },
    maxConversations: { type: Number, default: 0 },
    maxCampaignMessages: { type: Number, default: 0 },
    maxScheduled: { type: Number, default: 0 },
    features: { type: [String], default: [] },
    popular: { type: Boolean, default: false },
    order: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true }
}, { timestamps: true });
export const Plan = mongoose.model('Plan', PlanSchema);
