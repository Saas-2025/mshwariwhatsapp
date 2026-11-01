/**
 * Pure helpers for the AI → human hand-off (integration `conversation.handoff`, legacy [HUMAN_TAKEOVER]).
 */

/** muted_chats.mutedUntil value meaning "paused until resumed" (by the customer system / #bot). */
export const UNTIL_RESUMED = new Date('9999-12-31T00:00:00.000Z');
export const isUntilResumed = (d: any) => !!d && new Date(d).getTime() >= new Date('9000-01-01T00:00:00Z').getTime();

export const HANDOFF_CATEGORIES = ['support', 'change_request', 'complaint', 'inquiry'] as const;
export type HandoffCategory = typeof HANDOFF_CATEGORIES[number];

/** [HUMAN_TAKEOVER] (legacy) or [HANDOFF], [HANDOFF:support|change_request|complaint|inquiry]. */
export const HANDOFF_TAG_RE = /\[\s*(?:HUMAN[_\s-]?TAKEOVER|HANDOFF(?:\s*[:：]\s*[A-Za-z_\-]+)?)\s*\]/i;
const HANDOFF_TAG_RE_G = /\[\s*(?:HUMAN[_\s-]?TAKEOVER|HANDOFF(?:\s*[:：]\s*[A-Za-z_\-]+)?)\s*\]/ig;

export const parseHandoffCategory = (text: string): HandoffCategory => {
    const m = String(text || '').match(/\[\s*HANDOFF\s*[:：]\s*([A-Za-z_\-]+)\s*\]/i);
    const c = (m?.[1] || '').toLowerCase().replace(/-/g, '_') as HandoffCategory;
    return (HANDOFF_CATEGORIES as readonly string[]).includes(c) ? c : 'support';
};

export const stripHandoffTags = (text: string): string => String(text || '').replace(HANDOFF_TAG_RE_G, '').replace(/[ \t]+\n/g, '\n').trim();

/** The customer explicitly asks for a person. */
export const HUMAN_REQUEST_RE = /(موظف|إنسان|انسان|بشري|شخص حقيقي|خدمة العملاء|الدعم الفني|مسؤول|المدير|اكلم احد|أكلم أحد|human|agent|representative|real person|customer service)/i;

export const DEFAULT_HANDOFF_MESSAGE = 'سيتم تحويلك لفريق الدعم المختص، وسيتواصل معك أحد الموظفين قريباً. شكراً لتفهمك 🙏';
export const holdingText = (agent: any): string => String(agent?.handoffMessage || '').trim() || DEFAULT_HANDOFF_MESSAGE;

/** Injected into the AI system prompt when the device's integration webhook subscribes to conversation.handoff. */
export const HANDOFF_INSTRUCTION =
    '[تعليمات التحويل لفريق الدعم] حوّل المحادثة إلى فريق الدعم البشري بإضافة وسم في نهاية ردّك في الحالات التالية:'
    + '\n1) طلب العميل التحدث مع موظف أو إنسان.'
    + '\n2) سؤاله غير مغطى في قاعدة المعرفة أو المستندات ولا تستطيع الإجابة عنه بدقة (لا تخمّن ولا تختلق إجابة).'
    + '\n3) لدى العميل مشكلة تحتاج تدخلاً بشرياً، أو هو غاضب أو منزعج.'
    + '\n4) يطلب تعديلاً أو تغييراً على خدمة أو نظام أو بيانات.'
    + '\nالوسوم: [HANDOFF:support] لمشكلة أو طلب دعم، [HANDOFF:change_request] لطلب تغيير أو تعديل، [HANDOFF:complaint] للشكوى، [HANDOFF:inquiry] لاستفسار لا تعرف إجابته.'
    + '\nعند استخدام الوسم اكتب جملة قصيرة فقط تخبر العميل أنه سيتم تحويله لفريق الدعم. سيُحذف الوسم تلقائياً قبل الإرسال.';
