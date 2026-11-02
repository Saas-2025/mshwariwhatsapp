/**
 * Phone-number normalization shared by every place a number enters the gateway
 * (REST send endpoints, campaigns, scheduler, the integration API).
 *
 * Output: digits only, international format, no "+" (e.g. 9665XXXXXXXX), or null when invalid.
 *
 * Rules (applied in order):
 *   - every non-digit is dropped ("+966 50-123 4567" → "966501234567")
 *   - a leading "00" international prefix is stripped
 *   - Saudi local mobile  05XXXXXXXX (10 digits)  → 9665XXXXXXXX
 *   - Saudi bare mobile    5XXXXXXXX  (9 digits)  → 9665XXXXXXXX
 *   - Egypt local mobile  01XXXXXXXXX (11 digits) → 201XXXXXXXXX   (pre-existing rule)
 *   - country code followed by the trunk "0": 96605XXXXXXXX → 9665XXXXXXXX, 2001XXXXXXXXX → 201XXXXXXXXX
 *   - the result must be 10–15 digits and must not start with 0 (E.164)
 */
export const normalizePhone = (input) => {
    if (input === null || input === undefined)
        return null;
    let d = String(input).replace(/\D/g, '');
    if (!d)
        return null;
    if (d.startsWith('00'))
        d = d.slice(2);
    if (/^05\d{8}$/.test(d))
        d = '966' + d.slice(1);
    else if (/^5\d{8}$/.test(d))
        d = '966' + d;
    else if (/^01\d{9}$/.test(d))
        d = '20' + d.slice(1);
    else if (/^9660\d{9}$/.test(d))
        d = '966' + d.slice(4);
    else if (/^2001\d{9}$/.test(d))
        d = '20' + d.slice(3);
    return /^[1-9]\d{9,14}$/.test(d) ? d : null;
};
/** Number → WhatsApp user JID. JIDs (anything containing "@") are passed through untouched. */
export const toUserJid = (to) => {
    if (to.includes('@'))
        return to;
    const n = normalizePhone(to) || to.replace(/\D/g, '');
    return `${n}@s.whatsapp.net`;
};
