import mongoose, { Schema } from 'mongoose';
const MessageSchema = new Schema({
    from: { type: String, enum: ['user', 'admin'], required: true },
    text: { type: String, default: '' },
    fileName: { type: String },
    fileType: { type: String },
    fileData: { type: String },
    at: { type: Number, required: true }
}, { _id: false });
const SupportTicketSchema = new Schema({
    userId: { type: String, required: true, index: true },
    userName: { type: String, default: '' },
    username: { type: String, default: '' },
    subject: { type: String, required: true },
    status: { type: String, enum: ['open', 'answered', 'closed'], default: 'open' },
    messages: { type: [MessageSchema], default: [] },
    lastUpdate: { type: Number, default: 0 }
}, { timestamps: true });
export const SupportTicket = mongoose.model('SupportTicket', SupportTicketSchema);
