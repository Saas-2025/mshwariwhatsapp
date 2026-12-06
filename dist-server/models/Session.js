import mongoose, { Schema } from 'mongoose';
const WebhookSchema = new Schema({
    name: { type: String, required: true },
    url: { type: String, required: true }
}, { _id: false });
const SessionSchema = new Schema({
    id: { type: String, required: true, unique: true },
    instanceId: { type: String },
    ownerHeartbeatAt: { type: Date },
    name: { type: String, required: true },
    userId: { type: String, required: true },
    webhookUrl: { type: String }, // Legacy
    webhookUrls: { type: [String], default: [] }, // Legacy
    webhooks: {
        type: [WebhookSchema],
        default: []
    },
    status: {
        type: String,
        enum: ['IDLE', 'QR', 'CONNECTED', 'DISCONNECTED', 'TERMINATED'],
        default: 'IDLE'
    },
    autoReplyEnabled: {
        type: Boolean,
        default: true
    },
    saveConversations: {
        type: Boolean,
        default: true
    },
    aiApiKey: { type: String, default: '', index: true },
    supervisorPhone: { type: String, default: '' },
    phone: { type: String, default: '' },
    pushName: { type: String, default: '' },
    lastSeenAt: { type: Date },
    integrationWebhook: {
        type: new Schema({
            name: { type: String, default: 'mudawem' },
            url: { type: String, required: true },
            secret: { type: String, required: true },
            events: { type: [String], default: [] },
            updatedAt: { type: Date }
        }, { _id: false }),
        default: null
    }
}, {
    timestamps: true
});
export const Session = mongoose.model('Session', SessionSchema);
