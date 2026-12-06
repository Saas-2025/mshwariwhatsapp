import mongoose, { Document, Schema } from 'mongoose';

export interface ISession extends Document {
  id: string; // The session ID string (e.g. sess_123)
  instanceId?: string; // Unique ID for the current running instance
  ownerHeartbeatAt?: Date; // Last time the owning instance confirmed it is alive (session lease)
  name: string;
  userId: string;
  status: 'IDLE' | 'QR' | 'CONNECTED' | 'DISCONNECTED' | 'TERMINATED';
  webhookUrl?: string; // Legacy
  webhookUrls?: string[]; // Legacy (Keep for migration if needed, or deprecate)
  webhooks?: { name: string; url: string }[]; // New: Named Webhooks
  autoReplyEnabled?: boolean; // Toggles all auto-replies for this session
  saveConversations?: boolean; // If false, this session's chats are not stored (no logs/analytics/memory)
  aiApiKey?: string; // Public key letting an external website use this session's AI
  supervisorPhone?: string; // Admin/supervisor WhatsApp number to notify on [HUMAN_TAKEOVER]
  phone?: string;           // linked WhatsApp number (digits), refreshed on every connect
  pushName?: string;        // WhatsApp profile name of the linked number
  lastSeenAt?: Date;        // last connection activity
  // Signed webhook used by the integration API (/api/integration/v1). Kept apart from
  // `webhooks` so the legacy/n8n dispatcher never posts its unsigned payload to it.
  integrationWebhook?: { name?: string; url: string; secret: string; events: string[]; updatedAt?: Date } | null;
  createdAt?: string;
  updatedAt?: string;
}

const WebhookSchema = new Schema({
  name: { type: String, required: true },
  url: { type: String, required: true }
}, { _id: false });

const SessionSchema = new Schema<ISession>({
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

export const Session = mongoose.model<ISession>('Session', SessionSchema);
