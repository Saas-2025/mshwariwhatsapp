/**
 * Shared per-session AI agent / knowledge-base / document logic.
 * Used by the dashboard routes (/api/aiagent/*) and the integration API
 * (/api/integration/v1/devices/:id/agent*) so both behave identically.
 *
 * An agent is keyed by (ownerUserId, sessionId); sessionId=null is the legacy global agent.
 */
import { v4 as uuidv4 } from 'uuid';
import { storage } from './storage.js';

export class AgentError extends Error {
    constructor(public code: string, message: string, public status = 400) {
        super(message);
    }
}

export const DOC_MAX_CHARS = 25000;

/** Replace raw Groq keys with a masked view and strip large base64 blobs before sending to a client. */
export const maskAgent = (agent: any) => {
    if (agent && Array.isArray(agent.groqKeys)) {
        agent.groqKeys = agent.groqKeys.map((k: any) => ({
            id: k.id,
            label: k.label || '',
            status: k.status || 'untested',
            lastError: k.lastError || '',
            hint: k.key ? '••••' + String(k.key).slice(-4) : '',
            isActive: !!agent.activeGroqKeyId && k.id === agent.activeGroqKeyId
        }));
    }
    // Don't ship large base64 voice notes / attachments to the client — flag them instead
    if (agent && Array.isArray(agent.knowledgeBase)) {
        agent.knowledgeBase = agent.knowledgeBase.map((e: any) => {
            const { audio, media, ...rest } = e;
            const isDataUrl = typeof media === 'string' && media.startsWith('data:');
            return {
                ...rest,
                hasAudio: !!audio,
                hasMedia: !!media,
                media: isDataUrl ? undefined : media // keep plain URLs, strip base64
            };
        });
    }
    return agent;
};

/** Extract plain text from an uploaded knowledge file (txt/md/json/csv/pdf/docx). */
export const extractDocumentText = async (name: string, mimeType: string, buffer: Buffer): Promise<string> => {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const mt = (mimeType || '').toLowerCase();

    if (ext === 'pdf' || mt.includes('pdf')) {
        const { PDFParse } = await import('pdf-parse');
        const parser = new PDFParse({ data: new Uint8Array(buffer) });
        const result = await parser.getText();
        return result.text || '';
    }
    if (ext === 'docx' || mt.includes('officedocument.wordprocessingml')) {
        const mammothMod: any = await import('mammoth');
        const mammoth = mammothMod.default || mammothMod;
        const result = await mammoth.extractRawText({ buffer });
        return result.value || '';
    }
    if (ext === 'json' || mt.includes('json')) {
        try { return JSON.stringify(JSON.parse(buffer.toString('utf8')), null, 2); }
        catch { return buffer.toString('utf8'); }
    }
    // txt, md, csv, and any other text-like file
    return buffer.toString('utf8');
};

export const getAgent = (ownerId: string, sessionId: string | null) =>
    storage.getItem('aiagent', { userId: ownerId, sessionId });

/** Existing agent or a fresh in-memory skeleton (schema defaults apply on first save). */
const loadOrInit = async (ownerId: string, sessionId: string | null) =>
    (await getAgent(ownerId, sessionId)) || { userId: ownerId, sessionId };

/** Patch top-level agent fields (isActive, fallbackToAI, systemPrompt, ...); auto-creates the agent. */
export const setAgentFields = async (ownerId: string, sessionId: string | null, patch: Record<string, any>) => {
    const existing = await loadOrInit(ownerId, sessionId);
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) existing[k] = v;
    return storage.saveItem('aiagent', existing);
};

/** Append a knowledge entry (text, voice or attachment). Auto-creates the agent. */
export const addKnowledgeEntry = async (ownerId: string, sessionId: string | null, fields: Record<string, any>) => {
    const entry = { id: uuidv4(), ...fields };
    const existing = await loadOrInit(ownerId, sessionId);
    existing.knowledgeBase = [...(existing.knowledgeBase || []), entry];
    const saved = await storage.saveItem('aiagent', existing);
    return { saved, entry };
};

/** Edit an entry's question/answer. Returns null when the agent doesn't exist; entry=null when the id is unknown. */
export const updateKnowledgeEntry = async (ownerId: string, sessionId: string | null, entryId: string, fields: { question?: string; answer?: string }) => {
    const existing = await getAgent(ownerId, sessionId);
    if (!existing) return null;
    let entry: any = null;
    existing.knowledgeBase = (existing.knowledgeBase || []).map((e: any) => {
        if (e.id !== entryId) return e;
        entry = {
            ...e,
            question: fields.question !== undefined ? String(fields.question) : e.question,
            answer: fields.answer !== undefined ? String(fields.answer) : e.answer
        };
        return entry;
    });
    const saved = await storage.saveItem('aiagent', existing);
    return { saved, entry };
};

/** Remove an entry. Returns null when the agent doesn't exist; removed=false when the id is unknown. */
export const removeKnowledgeEntry = async (ownerId: string, sessionId: string | null, entryId: string) => {
    const existing = await getAgent(ownerId, sessionId);
    if (!existing) return null;
    const before = (existing.knowledgeBase || []).length;
    existing.knowledgeBase = (existing.knowledgeBase || []).filter((k: any) => k.id !== entryId);
    const removed = existing.knowledgeBase.length !== before;
    const saved = await storage.saveItem('aiagent', existing);
    return { saved, removed };
};

/**
 * Parse an uploaded document and append its text to the agent's knowledge documents.
 * Throws AgentError DOCUMENT_UNREADABLE / DOCUMENT_EMPTY.
 */
export const addDocument = async (ownerId: string, sessionId: string | null, file: { name: string; mimeType?: string; dataBase64: string }) => {
    const raw = String(file.dataBase64);
    const base64 = raw.includes(',') ? raw.split(',')[1] : raw;
    const buffer = Buffer.from(base64, 'base64');

    let text = '';
    try {
        text = await extractDocumentText(file.name, file.mimeType || '', buffer);
    } catch (parseErr: any) {
        console.error('[Doc] parse error:', parseErr?.message);
        throw new AgentError('DOCUMENT_UNREADABLE', 'تعذّر قراءة الملف. تأكد أنه صالح وغير محمي بكلمة مرور.');
    }

    text = (text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) throw new AgentError('DOCUMENT_EMPTY', 'الملف لا يحتوي على نص قابل للقراءة (قد يكون صورة ممسوحة).');

    const truncated = text.length > DOC_MAX_CHARS;
    if (truncated) text = text.slice(0, DOC_MAX_CHARS);

    const entry = {
        id: uuidv4(),
        name: String(file.name).slice(0, 200),
        content: text,
        chars: text.length,
        size: buffer.length,
        mimeType: file.mimeType || '',
        createdAt: new Date()
    };

    const existing = await loadOrInit(ownerId, sessionId);
    existing.documents = [...(existing.documents || []), entry];
    const saved = await storage.saveItem('aiagent', existing);
    return { saved, entry, truncated };
};

/** Remove a document. Returns null when the agent doesn't exist; removed=false when the id is unknown. */
export const removeDocument = async (ownerId: string, sessionId: string | null, docId: string) => {
    const existing = await getAgent(ownerId, sessionId);
    if (!existing) return null;
    const before = (existing.documents || []).length;
    existing.documents = (existing.documents || []).filter((d: any) => d.id !== docId);
    const removed = existing.documents.length !== before;
    const saved = await storage.saveItem('aiagent', existing);
    return { saved, removed };
};
