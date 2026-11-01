# واجهة التكامل البرمجية (Integration API v1) — بوابة مشوَري للواتساب

واجهة REST مخصّصة لربط الأنظمة الخارجية (مثل نظام **مُداوم** للموارد البشرية) ببوابة الواتساب: ربط الأجهزة (الأرقام) من داخل نظامك، متابعة حالتها، إرسال الرسائل والملفات للموظفين، رموز التحقق (OTP)، استقبال الرسائل الواردة وحالات التسليم عبر Webhook موقّع، وإدارة المساعد الذكي وقاعدة المعرفة لكل جهاز.

> **مهم:** هذه الواجهة للاستخدام **من خادمك (Server-to-Server) فقط**. لا تضع مفتاح الـ API في المتصفح أو تطبيق الجوال أبداً.

---

## 1. الأساسيات

| البند | القيمة |
|---|---|
| العنوان الأساسي | `https://<عنوان-البوابة>/api/integration/v1` |
| المصادقة | الترويسة `X-API-Key: ak_...` (أو `Authorization: Bearer ak_...`) |
| الصيغة | JSON في الطلب والرد (`Content-Type: application/json`)، والملفات بصيغة Base64 داخل JSON |
| التوقيت | جميع الأوقات بصيغة ISO-8601 بتوقيت UTC، مثل `2026-11-01T08:15:02.010Z` |

**الحصول على المفتاح:** من لوحة التحكم ← صفحة الجهاز/الحساب ← «مفتاح API» ← إنشاء/تجديد. المفتاح يخص **حسابك**، وكل الأجهزة التي تنشئها به تتبع حسابك فقط ولا يراها أي حساب آخر (حتى مفاتيح المدير ترى أجهزتها هي فقط في هذه الواجهة). تجديد المفتاح يُبطل القديم فوراً.

> مفتاح لوحة التحكم المؤقت (JWT) **غير مقبول** هنا، كما لا يُقبل تمرير المفتاح في رابط الطلب (`?api_key=`) حتى لا يظهر في السجلات.

### شكل الرد

نجاح:
```json
{ "success": true, "data": { ... } }
```
خطأ:
```json
{ "success": false, "error_code": "DEVICE_NOT_CONNECTED", "message": "الجهاز غير متصل بواتساب" }
```
مع رمز HTTP مناسب (400/401/403/404/409/413/422/429/500/503). اعتمد على `error_code` في برمجتك، و`message` نص عربي مناسب للعرض.

### أرقام الجوال

تُرسل الأرقام بالصيغة الدولية أرقاماً فقط بدون `+` (مثل `9665XXXXXXXX`). وتقبل البوابة أيضاً وتحوّل تلقائياً:

| المُدخل | يُحوَّل إلى |
|---|---|
| `05XXXXXXXX` (سعودي محلي، 10 أرقام) | `9665XXXXXXXX` |
| `5XXXXXXXX` (9 أرقام) | `9665XXXXXXXX` |
| `+966 05X…` (صفر بعد رمز الدولة) | `9665X…` |
| `01XXXXXXXXX` (مصري محلي، 11 رقماً) | `201XXXXXXXXX` |
| `00…` | تُحذف `00` من البداية |
| مسافات، شرطات، أقواس، `+` | تُحذف |

الرقم النهائي يجب أن يكون 10–15 رقماً وإلا يُرفض بـ `INVALID_NUMBER`.

### حالات الجهاز

| الحالة | المعنى |
|---|---|
| `IDLE` | الجهاز مُنشأ ولم يبدأ الربط |
| `CONNECTING` | جارٍ الاتصال بخوادم واتساب |
| `QR` | بانتظار مسح رمز QR (الرمز متاح في `qr`) |
| `PAIRING` | بانتظار إدخال رمز الربط (متاح في `pairingCode`) |
| `CONNECTED` | متصل وجاهز للإرسال |
| `DISCONNECTED` | تم تسجيل الخروج أو فُصل الجهاز من الهاتف — يلزم ربط جديد |
| `ERROR` | خطأ (التفاصيل في `error` ضمن رد الحالة) |

---

## 2. الحساب

### `GET /ping`
فحص المفتاح وبيانات الحساب والباقة.
```json
{
  "success": true,
  "data": {
    "version": "1.0.0",
    "account": {
      "id": "6ae6f5016f961746daa60ea8",
      "name": "شركة المثال",
      "email": "hr@example.com",
      "plan": { "name": "احترافية", "maxSessions": 3, "maxConversations": 2000, "maxCampaignMessages": 10000 },
      "devicesUsed": 1,
      "deviceLimit": 3
    }
  }
}
```
`plan` تكون `null` إن لم يكن الحساب مشتركاً في باقة. `deviceLimit` هو الحد الفعلي للأجهزة (`0` = غير محدود).

---

## 3. الأجهزة (الأرقام)

### `GET /devices`
قائمة أجهزة الحساب:
```json
{ "success": true, "data": [
  { "id": "sess_1793520898383", "name": "الموارد البشرية", "status": "CONNECTED",
    "phone": "966555555555", "pushName": "HR", "lastSeenAt": "2026-11-01T08:15:00.000Z",
    "webhookUrl": "https://hr.example.com/api/v1/whatsapp/webhook.php?d=sess_1793520898383",
    "createdAt": "2026-11-01T08:14:58.384Z" }
] }
```

### `GET /devices/:id`
بيانات جهاز واحد بنفس الشكل.

### `POST /devices`
```json
{ "name": "الموارد البشرية" }
```
يعيد كائن الجهاز (الحالة `IDLE`). عند تجاوز حد الباقة: `409 PLAN_LIMIT` (مع `limit` و`used` في الرد).

### `POST /devices/:id/connect`
يبدأ الربط من الخادم مباشرة (لا يحتاج فتح لوحة التحكم)، وينتظر حتى ~15 ثانية لأول رمز QR أو رمز ربط أو اتصال.

ربط بمسح QR:
```json
{ "method": "qr" }
```
```json
{ "success": true, "data": { "status": "QR", "qr": "data:image/png;base64,iVBORw0KGgo...", "phone": null, "pushName": null, "lastSeenAt": null } }
```
اعرض `qr` مباشرة كصورة: `<img src="...">`. يتجدد الرمز كل ~20 ثانية، فاستعلم عن الحالة كل 3–5 ثوانٍ.

ربط برمز (بدون كاميرا):
```json
{ "method": "pairing", "phone": "0501234567" }
```
```json
{ "success": true, "data": { "status": "PAIRING", "pairingCode": "AP86QLJF", "phone": null, "pushName": null, "lastSeenAt": null } }
```
على الهاتف: واتساب ← الأجهزة المرتبطة ← ربط جهاز ← «الربط باستخدام رقم الهاتف بدلاً من ذلك» ← أدخل الرمز.

- إذا كان الجهاز متصلاً أصلاً يعود `CONNECTED` فوراً.
- استدعاء `connect` مرة أخرى بنفس الطريقة لا يبدأ اتصالاً جديداً بل يعيد الحالة الحالية؛ وتغيير الطريقة (QR ↔ رمز) أو الرقم يعيد بدء الربط.
- إن لم يصل الرمز خلال المهلة قد تعود `CONNECTING` — تابع بالاستعلام عن الحالة.

### `GET /devices/:id/status`
```json
{ "success": true, "data": { "status": "QR", "qr": "data:image/png;base64,...", "phone": null, "pushName": null, "lastSeenAt": null } }
```
`qr` يظهر فقط في حالة `QR`، و`pairingCode` فقط في حالة `PAIRING`، و`error` فقط في حالة `ERROR`.

### `POST /devices/:id/logout`
تسجيل خروج الرقم وحذف مفاتيح الربط ← `{ "status": "DISCONNECTED" }`.

### `DELETE /devices/:id`
حذف الجهاز نهائياً (مع تسجيل الخروج) ← `{ "deleted": true }`.

---

## 4. Webhook (إشعارات من البوابة إلى نظامك)

### `PUT /devices/:id/webhook`
```json
{
  "url": "https://hr.example.com/api/v1/whatsapp/webhook.php?d=sess_1793520898383",
  "secret": "سلسلة-عشوائية-طويلة-لا-تقل-عن-16-حرفاً",
  "events": ["message.in", "message.status", "device.status", "message.out", "conversation.handoff"]
}
```
الرد: `{ "url": "...", "events": [...] }` — **السر لا يُعاد أبداً**.
- `events` اختياري (الافتراضي جميع الأحداث الخمسة). الحدثان `message.out` و`conversation.handoff` جديدان في الإصدار 1.1 — انظر القسم 10.
- عند تحديث الرابط يمكن حذف `secret` للإبقاء على السر المخزَّن.
- لإيقاف الـ Webhook: `{ "url": null }`.
- يجب أن يكون الرابط `http/https` وعنواناً عاماً (تُرفض العناوين الداخلية مثل `localhost` و`10.x` و`192.168.x` بـ `INVALID_URL`). يُنصح باستخدام `https`.

### `GET /devices/:id/webhook`
`{ url, events, hasSecret, recentDeliveries: [...] }` — آخر 20 محاولة تسليم (للمتابعة واكتشاف الأعطال).

### `POST /devices/:id/webhook/test`
يرسل حدثاً تجريبياً موقّعاً `webhook.test` مرة واحدة ويعيد نتيجة التسليم (`ok`, `httpStatus`, `error`).

### شكل الإشعار
```
POST <url>
Content-Type: application/json
X-Mshwari-Event: message.in
X-Mshwari-Timestamp: 1793520935
X-Mshwari-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>

{ "event": "message.in", "deviceId": "sess_1793520898383", "timestamp": "2026-11-01T08:15:35.000Z", "data": { ... } }
```

| الحدث | `data` |
|---|---|
| `message.in` | `{ messageId, from, pushName, type, text, timestamp, aiHandled, media?, transcript?, sentiment?, handedOff? }` — `type`: text/image/video/audio/document/sticker/location/contact/reaction؛ `text` هو النص أو التعليق، وللرسائل الصوتية النص المُفرَّغ عند توفّره (التفاصيل في القسم 10) |
| `message.out` | `{ messageId, to, type, text, media?, source, timestamp }` — كل ما يرسله الجهاز من غير هذه الواجهة (رد الذكاء الاصطناعي، الرد الآلي، الكتابة من الجوال، الحملات، لوحة التحكم) |
| `conversation.handoff` | تحويل المحادثة من الذكاء الاصطناعي إلى فريقكم — انظر القسم 10 |
| `message.status` | `{ messageId, to, status, timestamp, error? }` — `status`: `delivered` / `read` / `failed`، ويصل **فقط للرسائل المرسلة عبر هذه الواجهة**؛ الحالات تتقدم ولا ترجع (لن يصلك `delivered` بعد `read`) |
| `device.status` | `{ status, phone, pushName }` — عند تغيّر حالة الجهاز (QR / PAIRING / CONNECTED / DISCONNECTED / ERROR)، دون تكرار نفس الحالة |
| `webhook.test` | `{ message, status }` — من زر الاختبار فقط |

**التسليم وإعادة المحاولة:** يُعتبر التسليم ناجحاً عند أي رد `2xx`. عند الفشل أو انقضاء 10 ثوانٍ تُعاد المحاولة بعد 10 ثوانٍ ثم بعد 60 ثانية (3 محاولات إجمالاً). قد تصل الأحداث بترتيب مختلف أو مكرَّرة، لذا:
1. تحقق من التوقيع **على الجسم الخام كما وصل** قبل فك JSON.
2. ارفض الطلبات التي يزيد عمر `X-Mshwari-Timestamp` فيها عن 5 دقائق.
3. اجعل المعالجة متكررة الأمان (Idempotent) على `messageId` + `event` + `status`.
4. أجب بـ `200` بسرعة، ونفّذ المعالجة الثقيلة لاحقاً (طابور).

### التحقق من التوقيع — PHP
```php
<?php
$secret    = getDeviceSecret($_GET['d'] ?? '');            // السر المحفوظ لهذا الجهاز
$raw       = file_get_contents('php://input');             // الجسم الخام قبل json_decode
$timestamp = $_SERVER['HTTP_X_MSHWARI_TIMESTAMP'] ?? '';
$signature = $_SERVER['HTTP_X_MSHWARI_SIGNATURE'] ?? '';

if (!ctype_digit($timestamp) || abs(time() - (int)$timestamp) > 300) {
    http_response_code(401); exit('stale');
}
$expected = 'sha256=' . hash_hmac('sha256', $timestamp . '.' . $raw, $secret);
if (!hash_equals($expected, $signature)) {
    http_response_code(401); exit('bad signature');
}

$event = json_decode($raw, true);
// التكرار: تجاهل إن سبق معالجة ($event['event'], $event['data']['messageId'] ?? '', $event['data']['status'] ?? '')
http_response_code(200);
echo 'ok';
```

### التحقق من التوقيع — Node.js (Express)
```js
import express from 'express';
import crypto from 'node:crypto';

const app = express();
// مهم: احتفظ بالجسم الخام للتحقق
app.post('/api/v1/whatsapp/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const secret = getDeviceSecret(req.query.d);
  const ts = req.get('X-Mshwari-Timestamp') || '';
  const sig = req.get('X-Mshwari-Signature') || '';
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return res.status(401).send('stale');

  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${req.body.toString('utf8')}`).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).send('bad signature');

  const event = JSON.parse(req.body.toString('utf8'));
  res.status(200).send('ok');       // أجب سريعاً
  queue.push(event);                // ثم عالِج
});
```

---

## 5. الرسائل

### `POST /devices/:id/messages`
| الحقل | الوصف |
|---|---|
| `to` | رقم المستلم (انظر قواعد الأرقام) — **مطلوب** |
| `type` | `text` (افتراضي) / `image` / `document` / `audio` / `video` |
| `text` | نص الرسالة (مطلوب للنص، حتى 4096 حرفاً)؛ لرسائل الوسائط يُستخدم تعليقاً إن لم يُرسل `caption` |
| `mediaUrl` | رابط مباشر عام للملف (http/https) |
| `mediaBase64` | محتوى الملف Base64 (أو Data URL) — حتى 16 ميجابايت |
| `mimeType` | نوع الملف (يُستنتج من الاسم إن لم يُرسل) |
| `fileName` | اسم الملف الظاهر للمستلم (للمستندات) |
| `caption` | تعليق الصورة/الفيديو/المستند |
| `clientRef` | معرّف من نظامك (حتى 120 حرفاً) — يمنع الإرسال المكرر: إعادة نفس الطلب بنفس `clientRef` تعيد النتيجة الأصلية مع `duplicate: true` دون إرسال جديد |
| `validate` | `true` افتراضياً: يتحقق أن الرقم مسجّل في واتساب قبل الإرسال؛ `false` لتخطي التحقق |

أمثلة:
```json
{ "to": "0501234567", "type": "text", "text": "رمز التحقق: 482913 — صالح لمدة 5 دقائق", "clientRef": "otp-77812" }
```
```json
{ "to": "966501234567", "type": "document", "mediaUrl": "https://hr.example.com/files/payslip-10.pdf",
  "fileName": "مسير-أكتوبر.pdf", "caption": "مسير راتب شهر أكتوبر", "clientRef": "payslip-10-4471" }
```
الرد:
```json
{ "success": true, "data": { "messageId": "3EB0A1B2C3D4E5F6A7B8", "to": "966501234567", "status": "sent", "timestamp": "2026-11-01T08:20:11.402Z" } }
```
`messageId` هو معرّف الرسالة الحقيقي في واتساب، ويُستخدم لمطابقة إشعارات `message.status`.

الأخطاء الشائعة: `409 DEVICE_NOT_CONNECTED`، `422 INVALID_NUMBER`، `422 NUMBER_NOT_REGISTERED`، `422 MEDIA_TOO_LARGE`، `422 INVALID_URL`، `429 RATE_LIMITED` (مع ترويسة `Retry-After` بالثواني وحقل `retryAfter`).

**حد الإرسال:** 30 رسالة في الدقيقة لكل جهاز (افتراضياً). انظر «توصيات الإرسال الآمن» أدناه.

### `POST /devices/:id/check-numbers`
```json
{ "numbers": ["0501234567", "966501234560", "رقم خاطئ"] }
```
```json
{ "success": true, "data": [
  { "input": "0501234567", "number": "966501234567", "exists": true },
  { "input": "966501234560", "number": "966501234560", "exists": false },
  { "input": "رقم خاطئ", "number": null, "exists": false }
] }
```
حتى 50 رقماً في الطلب، و10 طلبات في الدقيقة لكل جهاز. يتطلب جهازاً متصلاً.

---

## 6. المحادثات والتحليلات

### `GET /devices/:id/conversations?limit=50&before=`
```json
{ "success": true, "data": [
  { "number": "966501234567", "name": "أحمد", "lastMessage": "كم رصيد إجازاتي؟", "lastDirection": "in",
    "lastAt": "2026-11-01T08:10:00.000Z", "unread": 2 }
] }
```
- `limit` حتى 100. `before` (ISO أو Unix) لجلب الصفحة التالية: مرّر `lastAt` لآخر عنصر.
- `unread` = عدد الرسائل الواردة بعد آخر رد منكم.
- تُحفظ المحادثات 30 يوماً، ولا تُحفظ إطلاقاً إن كان «حفظ المحادثات» معطلاً للجهاز.

### `GET /devices/:id/conversations/:number/messages?limit=50&before=`
```json
{ "success": true, "data": [
  { "messageId": "3EB0...", "direction": "in", "type": "text", "text": "السلام عليكم", "status": "received", "source": "customer", "sentiment": { "label": "neutral", "score": 0, "emotion": "neutral" }, "timestamp": "..." },
  { "messageId": "3EB2...", "direction": "in", "type": "audio", "text": "أريد رصيد إجازاتي", "transcript": "أريد رصيد إجازاتي", "media": { "mediaId": "med_…", "mimeType": "audio/ogg; codecs=opus", "size": 9397, "durationSec": 4, "ptt": true }, "status": "received", "source": "customer", "timestamp": "..." },
  { "messageId": "3EB1...", "direction": "out", "type": "text", "text": "وعليكم السلام", "status": "read", "source": "api", "timestamp": "..." }
] }
```
الرسائل مرتبة من الأقدم للأحدث داخل الصفحة. للصفحة الأقدم مرّر `before` = `timestamp` أول رسالة. `status` للرسائل الصادرة عبر هذه الواجهة يعكس آخر حالة تسليم. `source`: `customer` (وارد) / `ai` / `autoreply` / `phone` (كُتب من الجوال) / `campaign` / `dashboard` / `api`. وتظهر `media` و`transcript` و`sentiment` عند توفرها (لعرض الصور وتشغيل الرسائل الصوتية استخدم `GET /devices/:id/media/:mediaId`).

### `GET /devices/:id/analytics?days=14`
```json
{ "success": true, "data": {
  "totals": { "in": 120, "out": 340, "conversations": 57 },
  "daily": [ { "date": "2026-10-19", "in": 8, "out": 21 }, "..." ],
  "apiDelivery": { "sent": 3, "delivered": 280, "read": 51, "failed": 1 }
} }
```
`days` من 1 إلى 90. `daily` تشمل كل الأيام (بأصفار عند عدم وجود نشاط). `apiDelivery` توزيع حالات الرسائل المرسلة عبر هذه الواجهة خلال الفترة.

---

## 7. المساعد الذكي وقاعدة المعرفة (لكل جهاز)

### `GET /devices/:id/agent`
```json
{ "success": true, "data": {
  "enabled": true,
  "systemPrompt": "أنت مساعد الموارد البشرية في الشركة...",
  "knowledge": [ { "id": "c1f...", "title": "كم رصيد الإجازة السنوية؟", "content": "21 يوماً...", "type": "text" } ],
  "documents": [ { "id": "9a2...", "fileName": "سياسة-الحضور.pdf", "size": 182233, "chars": 5120, "createdAt": "..." } ]
} }
```
`type` للمعرفة: `text`، أو `audio`/`image`/`video`/`document` للعناصر المضافة من لوحة التحكم (صوت/مرفق).

### `PUT /devices/:id/agent`
```json
{ "enabled": true, "systemPrompt": "أنت مساعد الموارد البشرية...", "handoffEnabled": true, "handoffMessage": "", "negativeHandoffAfter": 0 }
```
كل الحقول اختيارية. يعيد كائن المساعد كاملاً (ويتضمن حقول التحويل الثلاثة — انظر القسم 10).

### `POST /devices/:id/agent/knowledge` — `{ "title": "...", "content": "..." }`
### `PUT /devices/:id/agent/knowledge/:entryId` — `{ "title"?: "...", "content"?: "..." }`
### `DELETE /devices/:id/agent/knowledge/:entryId` — `{ "deleted": true }`
`title` هو السؤال/الكلمات المفتاحية (حتى 500 حرف)، و`content` هو الإجابة (حتى 20000 حرف).

### `POST /devices/:id/agent/documents`
```json
{ "fileName": "سياسة-الحضور.pdf", "base64": "JVBERi0xLjcK...", "mimeType": "application/pdf" }
```
الأنواع: pdf / docx / txt (وأيضاً md / csv / json)، حتى 10 ميجابايت. يُستخرج النص (حتى 25,000 حرف؛ `truncated: true` إن قُصّ). الأخطاء: `UNSUPPORTED_FILE_TYPE`، `FILE_TOO_LARGE`، `DOCUMENT_UNREADABLE` (ملف تالف أو محمي)، `DOCUMENT_EMPTY` (صورة ممسوحة بلا نص).

### `DELETE /devices/:id/agent/documents/:docId` — `{ "deleted": true }`

أي تعديل هنا يظهر فوراً في لوحة التحكم والعكس (نفس البيانات).

---

## 8. رموز الأخطاء

| HTTP | `error_code` | المعنى |
|---|---|---|
| 400 | `INVALID_JSON` | جسم الطلب ليس JSON صالحاً |
| 401 | `UNAUTHORIZED` | لم يُرسل مفتاح API |
| 401 | `INVALID_API_KEY` | المفتاح غير صحيح أو تم تجديده |
| 403 | `ACCOUNT_SUSPENDED` | الحساب موقوف |
| 404 | `DEVICE_NOT_FOUND` | الجهاز غير موجود أو لا يتبع حسابك |
| 404 | `ENTRY_NOT_FOUND` / `DOCUMENT_NOT_FOUND` | عنصر المعرفة/المستند غير موجود |
| 404 | `WEBHOOK_NOT_CONFIGURED` | لا يوجد Webhook لاختباره |
| 404 | `NOT_FOUND` | مسار غير موجود |
| 404 | `MEDIA_NOT_FOUND` | الملف غير موجود |
| 410 | `MEDIA_EXPIRED` | انتهت مدة الاحتفاظ بالملف |
| 409 | `PLAN_LIMIT` | وصلت للحد الأقصى من الأجهزة في الباقة |
| 409 | `DEVICE_NOT_CONNECTED` | الجهاز غير متصل بواتساب |
| 413 | `PAYLOAD_TOO_LARGE` | حجم الطلب أكبر من 50 ميجابايت |
| 422 | `VALIDATION_ERROR` | حقل مفقود أو غير صالح (التفاصيل في `message`) |
| 422 | `INVALID_NUMBER` | رقم غير صالح |
| 422 | `NUMBER_NOT_REGISTERED` | الرقم غير مسجل في واتساب |
| 422 | `INVALID_URL` | رابط Webhook/وسائط غير صالح أو داخلي |
| 422 | `MEDIA_TOO_LARGE` / `FILE_TOO_LARGE` | الملف أكبر من المسموح |
| 422 | `UNSUPPORTED_FILE_TYPE` / `DOCUMENT_UNREADABLE` / `DOCUMENT_EMPTY` | مشكلة في المستند المرفوع |
| 422 | `AUDIO_CONVERSION_FAILED` | تعذّر تحويل الملف الصوتي إلى رسالة صوتية |
| 422 | `MEDIA_FETCH_FAILED` | تعذّر تحميل الملف الصوتي من الرابط |
| 429 | `RATE_LIMITED` | تجاوز حد الإرسال — انتظر `Retry-After` ثانية |
| 500 | `SEND_FAILED` / `CONNECT_FAILED` / `CHECK_FAILED` / `INTERNAL_ERROR` | خطأ أثناء التنفيذ — أعد المحاولة لاحقاً |
| 503 | `SERVICE_UNAVAILABLE` | البوابة قيد الإقلاع/إعادة التشغيل — أعد المحاولة بعد ثوانٍ |
| 503 | `AI_UNAVAILABLE` | لا يوجد مفتاح ذكاء اصطناعي للجهاز أو الخدمة غير متاحة (تحليل المشاعر) |

---

## 9. توصيات الإرسال الآمن (لتجنّب حظر الرقم)

البوابة تعمل كجهاز مرتبط بواتساب (وليست واجهة واتساب الرسمية للأعمال)، لذلك يراقب واتساب نمط الإرسال:
- أرسل للموظفين والعملاء الذين يتوقعون رسائلكم، ويُفضّل أن يحفظوا رقمكم.
- لا تتجاوز **10–20 رسالة في الدقيقة** للرسائل الجماعية، مع فاصل عشوائي 3–8 ثوانٍ بين الرسائل (الحد التقني 30/دقيقة هو سقف وليس هدفاً).
- رقم جديد؟ ابدأ بأعداد صغيرة (≈50–100 رسالة يومياً في الأسبوع الأول) ثم زِد تدريجياً.
- نوّع نص الرسائل (اسم الموظف، رقم الطلب…) وتجنّب الروابط المختصرة.
- خصّص رقماً مستقلاً لرموز التحقق (OTP) عن رقم الإعلانات/التعاميم.
- استخدم `check-numbers` أو `validate: true` لتجنّب الإرسال لأرقام غير موجودة (كثرتها مؤشر سلبي).
- استخدم `clientRef` دائماً حتى لا تؤدي إعادة المحاولة من نظامك إلى رسائل مكررة.

---

## 10. الإصدار 1.1 — تحويل المحادثات للدعم، المحادثات الكاملة، الوسائط، تحليل المشاعر

كل ما سبق باقٍ كما هو ومتوافق مع الإصدار السابق. الإضافات أدناه تعمل فقط للأجهزة التي لها Webhook تكامل (القسم 4).

### 10.1 الوسائط (صور، رسائل صوتية، ملفات)
عند وصول صورة أو فيديو أو رسالة صوتية أو مستند أو ملصق، تحفظ البوابة الملف وتضيف إلى `message.in` الحقل:
```json
"media": { "mediaId": "med_554bf26b59914a059c10a1af09340a6b", "mimeType": "audio/ogg; codecs=opus", "fileName": null, "size": 9397, "durationSec": 4, "ptt": true, "caption": "…" }
```
- `ptt: true` = رسالة صوتية (Voice note). `durationSec` للصوت والفيديو. `caption` للتعليق.
- الحد الأقصى 16 ميجابايت للملف؛ الأكبر يصل بوصفه فقط مع `mediaId: null` و`tooLarge: true`.
- تُحفظ الملفات **7 أيام على الأقل** (قابلة للزيادة من إعدادات البوابة) ثم تُحذف: انقلها إلى نظامك بعد استلام الحدث (في مهمة لاحقة وليس داخل طلب الـ Webhook).
- الملفات المرسلة من الجهاز (رد الذكاء الاصطناعي الصوتي، ما يُرسل من الجوال، ورسائل الواجهة بصيغة Base64) تُحفظ بنفس الطريقة. ما يُرسل برابط يظهر بالشكل `{ mediaId: null, url }`.

#### `GET /devices/:id/media/:mediaId`
يعيد الملف نفسه (وليس JSON) مع `Content-Type` و`Content-Disposition` (اسم الملف). الصور والصوت والفيديو `inline`، والملفات `attachment`.
الأخطاء: `404 MEDIA_NOT_FOUND`، `410 MEDIA_EXPIRED` (انتهت مدة الاحتفاظ).

### 10.2 إضافات `message.in`
| الحقل | المعنى |
|---|---|
| `media` | انظر 10.1 |
| `transcript` | النص المُفرَّغ من الرسالة الصوتية (عند توفر مفتاح الذكاء الاصطناعي) |
| `sentiment` | `{ "label": "positive"\|"neutral"\|"negative", "score": -1..1, "emotion": "angry"\|"frustrated"\|"sad"\|"happy"\|"satisfied"\|"neutral"\|"confused" }` — يُحذف عند عدم توفر مفتاح ذكاء اصطناعي (اعتمد على تحليلك البديل) |
| `aiHandled` | `true` إذا ردّ المساعد الذكي (أو الرد الآلي) على هذه الرسالة |
| `handedOff` | `true` إذا تسببت هذه الرسالة في تحويل المحادثة لفريقكم |

ملاحظة: يصل `message.in` بعد إرسال رد المساعد (بضع ثوانٍ) حتى تكون `aiHandled` دقيقة.

### 10.3 الحدث `message.out`
كل رسالة يرسلها الجهاز **من غير** `POST /devices/:id/messages` (رسائل الواجهة لا تُكرَّر هنا لأنكم أرسلتموها بأنفسكم):
```json
{ "messageId": "3EB0…", "to": "966501234567", "type": "text", "text": "يبدأ الدوام 7:30", "source": "ai", "timestamp": "…" }
```
`source`: `ai` (رد المساعد الذكي) / `autoreply` (قاعدة رد آلي) / `phone` (كتبها موظف من الجوال) / `campaign` (حملة أو رسالة مجدولة) / `dashboard` (لوحة تحكم البوابة أو واجهة الإرسال القديمة). وقد يتضمن `media`.

### 10.4 الحدث `conversation.handoff` (تحويل المحادثة لفريق الدعم)
```json
{
  "number": "966501230002",
  "pushName": "منى",
  "reason": "complaint",
  "category": "complaint",
  "summary": "العميلة تشتكي من تأخر الرد على طلبها وتطلب متابعة موظف.",
  "lastMessage": "عندي شكوى على التأخير",
  "sentiment": { "label": "negative", "score": -0.8, "emotion": "angry" },
  "timestamp": "…"
}
```
- `reason`: `customer_request` (طلب موظفاً أو طلب تغيير) / `ai_cannot_answer` (السؤال خارج قاعدة المعرفة) / `negative_sentiment` (مشاعر سلبية متكررة) / `complaint`.
- `category`: `support` / `change_request` / `complaint` / `inquiry`.
- `summary`: ملخص المشكلة من الذكاء الاصطناعي (1–3 جمل). عند تعذّر ذلك يكون آخر رسالة.

**كيف يعمل:** عند اشتراككم في هذا الحدث (وتفعيل `handoffEnabled` — الافتراضي)، يُوجَّه المساعد الذكي لتحويل المحادثة عندما يطلب العميل موظفاً، أو لا تغطي قاعدة المعرفة سؤاله، أو لديه مشكلة أو شكوى، أو يطلب تعديلاً/تغييراً. عند التحويل:
1. يُرسل للعميل رد قصير (`handoffMessage` أو النص الافتراضي «سيتم تحويلك لفريق الدعم المختص…») — **أرسلوا رقم التذكرة بأنفسكم** عبر `POST /devices/:id/messages`.
2. يتوقف البوت (الذكاء الاصطناعي والرد الآلي) لهذه المحادثة **حتى تستأنفوه** (10.5). رسائل العميل تستمر بالوصول عبر `message.in` (مع `aiHandled: false`).
3. يُرسل الحدث مرة واحدة فقط لكل فترة توقف.
4. اختيارياً: تحويل تلقائي عند تكرار المشاعر السلبية `negativeHandoffAfter` مرات متتالية (0 = معطّل).

الكتابة من الجوال أثناء التحويل لا تُنهي الإيقاف، وتصل لكم كـ `message.out` بمصدر `phone`.

### 10.5 إيقاف/استئناف البوت لمحادثة
`GET /devices/:id/chats/:number/bot` ← `{ "number": "966501230002", "paused": true, "until": null }`

`PUT /devices/:id/chats/:number/bot`
```json
{ "paused": true, "minutes": 60 }
```
- `minutes` اختياري؛ بدونه يكون الإيقاف **حتى الاستئناف** (`until: null`).
- `{ "paused": false }` يستأنف البوت (ويسمح بتحويل جديد لاحقاً).

### 10.6 تحليل المشاعر
`POST /devices/:id/sentiment`
```json
{ "texts": ["شكراً لكم", "خدمة سيئة"] }
```
← `[{ "label": "positive", "score": 0.8, "emotion": "satisfied" }, { "label": "negative", "score": -0.8, "emotion": "angry" }]`

حتى 20 نصاً في طلب واحد (استدعاء واحد للذكاء الاصطناعي)، 20 طلباً في الدقيقة لكل جهاز. يستخدم مفاتيح Groq الخاصة بالجهاز (مع التبديل التلقائي عند نفاد الحد) أو مفتاح البوابة، و Gemini كبديل إن توفر. بدون مفتاح: `503 AI_UNAVAILABLE`.

### 10.7 إعدادات التحويل في المساعد
`PUT /devices/:id/agent` يقبل أيضاً:
| الحقل | المعنى |
|---|---|
| `handoffEnabled` | تفعيل التحويل لفريقكم (الافتراضي `true`) |
| `handoffMessage` | الرد القصير عند التحويل (حتى 500 حرف؛ فارغ = النص الافتراضي) |
| `negativeHandoffAfter` | تحويل تلقائي بعد N رسائل سلبية متتالية (0–20، و0 = معطّل) |

### 10.8 إرسال رسائل صوتية من المتصفح
`POST /devices/:id/messages` مع `type: "audio"`:
```json
{ "to": "0501234567", "type": "audio", "ptt": true, "mediaBase64": "data:audio/webm;base64,GkXfo…", "mimeType": "audio/webm" }
```
- يقبل أي صوت من المتصفح (`audio/webm`، `audio/ogg`، `audio/mpeg`، `audio/mp4`، `wav`) ويحوّله إلى OGG/Opus ليظهر كرسالة صوتية.
- `ptt: false` يرسله كملف صوتي عادي بدون تحويل.
- يعمل أيضاً مع `mediaUrl` (يُحمَّل الملف ثم يُحوَّل، حتى 16 ميجابايت).
- الأخطاء: `422 AUDIO_CONVERSION_FAILED`، `422 MEDIA_FETCH_FAILED`.
- المستندات تحتفظ باسم الملف (`fileName`) كما في الإصدار 1.

### 10.9 مثال: تذكرة دعم كاملة في نظامكم
1. يصلكم `conversation.handoff` ← أنشئوا تذكرة بالملخص والتصنيف.
2. أرسلوا للعميل: `POST /messages { "to": number, "text": "تم فتح تذكرة رقم 1234" }`.
3. تابعوا المحادثة: `message.in` (مع الصور والصوت) و`message.out` (ردود موظفيكم من الجوال).
4. عند إغلاق التذكرة: `PUT /chats/:number/bot { "paused": false }` ليعود المساعد الذكي.
