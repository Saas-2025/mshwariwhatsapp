import mongoose, { Schema } from 'mongoose';
const CustomerCategorySchema = new Schema({
    sessionId: { type: String, required: true, index: true },
    userId: { type: String, default: '' },
    name: { type: String, required: true },
    color: { type: String, default: 'emerald' },
    order: { type: Number, default: 0 }
}, { timestamps: true });
export const CustomerCategory = mongoose.model('CustomerCategory', CustomerCategorySchema);
