# رفع بوابة واتساب الأعمال (مشواري) على Hostinger

هذه النسخة تعمل **كتطبيق واحد**: نفس الخادم يقدّم لوحة التحكم والـ API و socket.io من نفس الدومين، فلا حاجة لـ Vercel أو Render بعد الآن.

## قبل البدء — مهم جداً
1. **شغّل نسخة واحدة فقط على نفس قاعدة البيانات.** جلسات واتساب تعيش في الذاكرة، ونسختان على نفس MongoDB تتصارعان على نفس الأرقام وتسجّلان الخروج. **أوقِف خدمة Render القديمة** (Suspend) قبل تشغيل Hostinger مباشرة.
2. **يُنصح بـ VPS** (KVM 1 أو أعلى). خطط الاستضافة المشتركة قد توقف التطبيق عند الخمول فتنقطع أرقام واتساب.
3. استخدم **نفس `MONGO_URI`**. الأجهزة المربوطة ومفاتيح API والحسابات كلها محفوظة فيها، فلا تحتاج لإعادة مسح الـ QR في الغالب.
4. استخدم **نفس `JWT_SECRET`** الحالي إن أردت ألا يُطلب من المستخدمين تسجيل الدخول من جديد. مفاتيح API (`ak_…`) لا تتأثر في الحالتين.

## الطريقة 0: الربط مع GitHub (فرع `deploy/hostinger`)
عند النشر من GitHub، الملفات المبنية `dist/` و `dist-server/` غير موجودة في المستودع، لذلك يجب أن يبنيها Hostinger:
- **Framework / Application type:** Express (أو Other).
- **Node version:** 22.
- **Branch:** `deploy/hostinger`.
- **Build command:** `npm run build:hostinger`
- **Entry file:** `dist-server/server.js` — وليس `src/server.js`.
- **Output directory:** اتركه فارغاً.
- متغيرات البيئة كما في الطريقة 1 أدناه.

## الطريقة 1: Hostinger Node.js Web App (لوحة hPanel)
1. من hPanel اختر: **Websites ← Add Website ← Node.js Apps**، واختر **Upload files** وارفع الملف `mshwari-whatsapp-hostinger.zip`.
2. الإعدادات:
   - **Node version:** 20 أو 22.
   - **Install command:** `npm install --omit=dev`
   - **Build command:** اتركه فارغاً، فالملفات مبنية مسبقاً داخل `dist/` و `dist-server/`.
   - **Entry file / Start command:** `dist-server/server.js` (أو `npm run start:hostinger`).
3. **متغيرات البيئة (Environment variables):**
   - `MONGO_URI`: رابط MongoDB Atlas الحالي.
   - `JWT_SECRET`: نفس القيمة الحالية.
   - `GROQ_API_KEY` و/أو `GEMINI_API_KEY`: للوكيل الذكي وتحليل المشاعر والتحويل.
   - `PORT`: لا تضعه. Hostinger يحدده تلقائياً.
   - `SERVE_FRONTEND=true`: وهو الافتراضي.
   - `INTEGRATION_ALLOW_PRIVATE_URLS=false`: إلزامي في الإنتاج.
   - **اختياري:**
     - `INTEGRATION_RATE_PER_MIN=20`
     - `INTEGRATION_MEDIA_RETENTION_DAYS=7`
     - `INTEGRATION_MEDIA_MAX_MB=16`
4. اربط دومين فرعياً، مثل `wa.yourdomain.com`، وفعّل **SSL**.
5. افتح الدومين. يجب أن تظهر لوحة التحكم، ويجب أن يُرجع `https://wa.yourdomain.com/api/health-check` القيمة `OK`.

## الطريقة 2: Hostinger VPS (الأفضل لاستقرار واتساب)
```bash
# Ubuntu 22.04/24.04
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs unzip
sudo npm i -g pm2
mkdir -p /opt/mshwari && cd /opt/mshwari && unzip ~/mshwari-whatsapp-hostinger.zip
cp .env.example .env && nano .env        # MONGO_URI / JWT_SECRET / GROQ_API_KEY / PORT=3050
npm install --omit=dev
pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
```
بعدها ضع Nginx أمام المنفذ 3050 مع SSL (Certbot). يجب تمرير WebSocket لـ socket.io:
```nginx
location / {
    proxy_pass http://127.0.0.1:3050;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 60m;
}
```

## بعد التشغيل
1. ادخل اللوحة وتأكد أن الأجهزة تظهر متصلة. لو جهاز ظهر غير متصل، أعد مسح الـ QR.
2. **في مداوم:** واتساب الأعمال ← الإعدادات:
   - ضع **رابط البوابة** = `https://wa.yourdomain.com`.
   - ضع **مفتاح API** من صفحة الحساب في البوابة.
   - اضغط **اختبار الاتصال**.
   - ضع **الرابط العام لمداوم** (لاستقبال الإشعارات)، ثم من الأجهزة اضغط **اختبار الإشعارات**.
3. **إن كنت ستبقي واجهة Vercel القديمة:** غيّر `VITE_API_URL` في Vercel إلى الدومين الجديد وأعد النشر. أو احذفها واكتفِ بالدومين الجديد.
4. **جرّب برقم حقيقي:**
   - أرسل لنفسك من مداوم، وتأكد من «وصلت» و«قُرئت».
   - ردّ برسالة وفويس وصورة، وتأكد أنها تظهر في شاشة المحادثات.
   - اسأل سؤالاً خارج قاعدة المعرفة وتأكد أن الطلب تحوّل لتذكرة دعم.

## ملاحظات تشغيل
- **حدود الإرسال:** 10–20 رسالة/دقيقة لكل جهاز، ورقم منفصل للـ OTP، وتسخين الأرقام الجديدة. هذا يحمي من الحظر.
- **الوسائط:** تُحفظ في MongoDB (GridFS) لمدة 7 أيام ويحذفها النظام تلقائياً، ومداوم ينسخها لديه فور وصولها. راقب مساحة Atlas، فالمجانية 512MB.
- **الملفات السرية:** لا ترفع مجلدات `auth_master-*` ولا `sessions.json` ولا أي ملف `.env` حقيقي إلى أي مكان عام. هذه المجلدات غير موجودة داخل حزمة الرفع.
