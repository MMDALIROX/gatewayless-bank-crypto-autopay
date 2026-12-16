# پرداخت خودکار بانکی و کریپتویی بدون درگاه (روی کلودفلر ورکرز و D1)

[English Documentation](./README.md)

این مخزن یک سیستم متن‌باز، سبک و آماده برای محیط عملیاتی است که به شما امکان می‌دهد **بدون نیاز به درگاه پرداخت، نماد اعتماد الکترونیک (اینماد) یا درگاه‌های واسط کارمزدی**، پرداخت‌های ریالی/تومانی (کارت‌به‌کارت از طریق پیامک بانک) و پرداخت‌های مستقیم کریپتو (`USDT-TRC20`، `TON` و `USDT-BEP20`) را به‌صورت کاملاً خودکار و آنی تایید کنید.

تمامی منطق سیستم روی **Cloudflare Workers** و دیتابیس **Cloudflare D1 (SQLite)** اجرا می‌شود و در پلن رایگان کلودفلر نیز قابل استفاده است.

---

## سیستم چگونه کار می‌کند؟

### ۱. پرداخت کارت‌به‌کارت با تایید پیامکی (بدون درگاه بانکی)
1. **تولید مبلغ یکتا (Collision-Free Allocator):** زمانی که کاربر سفارش `150,000` تومانی ثبت می‌کند، سیستم به‌صورت خودکار یک عدد تصادفی و یکتا بین `1` تا `999` به آن اضافه می‌کند (مثلاً `150,420` تومان) و مطمئن می‌شود این مبلغ در حال حاضر برای هیچ سفارش فعال دیگری رزرو نشده باشد.
2. **رزرو ۱۵ دقیقه‌ای:** این مبلغ یکتا به مدت `15` دقیقه (قابل تنظیم) به نام همان سفارش رزرو می‌شود. اگر کاربر در این بازه واریز نکند، Cron کلودفلر سفارش را منقضی (`expired`) کرده و مبلغ را دوباره آزاد می‌کند.
3. **ارسال پیامک به وب‌هوک:** اپلیکیشن پیامک‌خوان روی گوشی اندروید شما، پیامک واریز بانک (مثل بانک ملت و سایر بانک‌های ایرانی) را بلافاصله به آدرس `POST /webhook/bank-sms` ارسال می‌کند.
4. **پردازش و تطبیق اتمیک:**
   - هدر امنیتی `X-Webhook-Secret` به‌صورت constant-time بررسی می‌شود.
   - متن پیامک هش (`SHA-256`) شده و در جدول `bank_sms_logs` ثبت می‌شود تا پیامک‌های تکراری رد شوند.
   - پارسر پیامک، اعداد فارسی (`۰-۹`) و عربی (`٠-٩`) را به انگلیسی تبدیل کرده، پیامک‌های **برداشت** را رد می‌کند، خط **مانده** و **شماره حساب** را نادیده می‌گیرد و مبلغ واریزی را به تومان تبدیل می‌کند.
   - سفارش متناظر به‌صورت اتمیک (`WHERE id = ? AND status = 'pending'`) با بررسی `changes === 1` به حالت `paid` تغییر وضعیت می‌دهد و رویداد `onOrderPaid` اجرا می‌شود.

### ۲. پرداخت مستقیم کریپتو (بدون درگاه واسط)
1. **مبلغ اعشاری یکتا یا تگ ممو:** برای جلوگیری از تداخل بین سفارش‌های هم‌زمان روی یک ولت شخصی، سیستم یا یک خرده‌مبلغ ۴ رقمی یکتا به قیمت اضافه می‌کند (مثلاً `10.0428 USDT`) یا برای شبکه `TON` یک کد سفارش یکتا به‌عنوان `Memo / Comment` ایجاد می‌کند.
2. **استعلام مستقیم از بلاک‌چین:** Cron کلودفلر هر ۲ دقیقه یک‌بار (`*/2 * * * *`) یا درخواست دستی `POST /webhook/crypto-check` تراکنش‌های ورودی تاییدشده را از API رسمی **TronGrid** (برای TRC20)، **TON Center** (برای TON) و **BscScan/Etherscan v2** (برای BEP20) بررسی می‌کند.
3. **جلوگیری از حمله تکرار (Replay Protection):** هش تراکنش (`tx_hash`) به‌صورت `UNIQUE` در جدول `crypto_tx_logs` و ستون `orders.crypto_tx_hash` ذخیره می‌شود تا یک تراکنش هرگز برای دو سفارش استفاده نشود.

---

## آموزش گام‌به‌گام راه‌اندازی روی کلودفلر (از صفر تا دیپلوی)

### گام ۱: نصب پیش‌نیازها و کلون پروژه
مطمئن شوید **Node.js 20+** (پیشنهادی Node 22) روی سیستم شما نصب است.

```bash
git clone https://github.com/<your-username>/gatewayless-bank-crypto-autopay.git
cd gatewayless-bank-crypto-autopay
npm install
```

### گام ۲: ورود به اکانت کلودفلر و ساخت دیتابیس D1
```bash
npx wrangler login
npx wrangler d1 create autopay-db
```
پس از اجرای دستور بالا، یک `database_id` (به شکل UUID) در خروجی چاپ می‌شود. آن را کپی کنید.

### گام ۳: تنظیم فایل `wrangler.toml`
فایل نمونه را کپی کنید:
```bash
cp wrangler.toml.example wrangler.toml
```
سپس فایل `wrangler.toml` را باز کرده و موارد زیر را با مقادیر خود جایگزین کنید:
- `database_id`: شناسه دیتابیس D1 که در مرحله قبل ساختید.
- `BANK_CARD_NUMBER`: شماره کارت نمایش‌داده‌شده در فاکتور (مثلاً `6037-99XX-XXXX-XXXX`).
- `BANK_CARD_HOLDER`: نام صاحب کارت.
- `BANK_ACCOUNT_FILTER`: (اختیاری) اگر می‌خواهید فقط پیامک‌های یک شماره حساب خاص پردازش شوند، شماره حساب را وارد کنید.
- `CRYPTO_TRC20_ADDRESS`: آدرس ولت ترون (`T...`) برای دریافت تتر TRC20.
- `CRYPTO_TON_ADDRESS`: آدرس ولت تون (`UQ...`) برای دریافت TON.
- `CRYPTO_BEP20_ADDRESS`: آدرس ولت بایننس اسمارت چین (`0x...`) برای دریافت تتر BEP20.
- `SMS_AMOUNT_UNIT`: واحد خروجی مبالغ پیامک (`toman` یا `rial`). به‌صورت پیش‌فرض `toman` است.

### گام ۴: اجرای اسکیما (ساخت جداول دیتابیس)
```bash
# روی دیتابیس لوکال برای تست
npm run db:migrate:local

# روی دیتابیس واقعی کلودفلر D1
npm run db:migrate:remote
```

### گام ۵: ثبت کلیدهای محرمانه (Secrets)
**هرگز** توکن‌ها و کلیدهای محرمانه را داخل `wrangler.toml` ننویسید. از دستور زیر استفاده کنید:

```bash
# الزامی: کلید امنیتی برای احراز هویت وب‌هوک پیامک و چک کریپتو
npx wrangler secret put WEBHOOK_SECRET

# اختیاری: توکن محافظت از API ساخت سفارش (POST /api/orders)
npx wrangler secret put API_AUTH_TOKEN

# اختیاری: کلید API اکسپلوررها برای سقف درخواست بالاتر (برای BEP20 الزامی است)
npx wrangler secret put TRONGRID_API_KEY
npx wrangler secret put TONCENTER_API_KEY
npx wrangler secret put BSCSCAN_API_KEY

# اختیاری: آدرس وب‌هوک سایت یا ربات شما که پس از تایید هر پرداخت صدا زده شود
npx wrangler secret put ORDER_PAID_WEBHOOK_URL
```

### گام ۶: تست و دیپلوی نهایی
```bash
npm run typecheck
npm test
npm run deploy
```
پس از دیپلوی، آدرس ورکر شما (مثلاً `https://gatewayless-bank-crypto-autopay.<subdomain>.workers.dev`) آماده دریافت درخواست است.

---

## آموزش تنظیم اپلیکیشن انتقال پیامک روی گوشی اندروید

برای اتصال پیامک‌های بانکی به ورکر کلودفلر، به یک گوشی اندرویدی با سیم‌کارت متصل به حساب بانکی نیاز دارید.

### روش اول: استفاده از اپلیکیشن SMS Forwarder (پیشنهادی)
1. اپلیکیشن **SMS Forwarder** را روی گوشی اندروید نصب کنید و دسترسی خواندن پیامک (`SMS`) را بدهید.
2. در بخش **Senders / Channels** یک کانال **Webhook** جدید بسازید:
   - **URL:** `https://<your-worker>.workers.dev/webhook/bank-sms`
   - **Method:** `POST`
   - **Headers:**
     - `Content-Type: application/json`
     - `X-Webhook-Secret: <مقدار WEBHOOK_SECRET که ست کردید>`
   - **Body (JSON):**
     ```json
     {
       "sender": "%from%",
       "text": "%msg%"
     }
     ```
3. در بخش **Rules** یک قانون جدید بسازید:
   - فرستنده را به سرشماره بانک خود محدود کنید (مثلاً `BankMellat` یا نام فرستنده بانک).
   - فیلتر کلمه کلیدی `واریز` را اضافه کنید (تا پیامک‌های تبلیغاتی یا غیرمرتبط اصلاً ارسال نشوند).
4. **نکته مهم پایداری:** در تنظیمات گوشی اندروید، **Battery Optimization (بهینه‌سازی باتری)** را برای این برنامه غیرفعال (Unrestricted) کنید تا سیستم‌عامل برنامه را در پس‌زمینه نبندد.

### روش دوم: استفاده از MacroDroid
1. یک ماکرو جدید با تریگر **SMS Received** بسازید (شماره فرستنده = سرشماره بانک، متن شامل `واریز`).
2. در بخش Action گزینه **HTTP Request** را انتخاب کنید:
   - **Method:** `POST`
   - **URL:** `https://<your-worker>.workers.dev/webhook/bank-sms`
   - **Header:** `X-Webhook-Secret` برابر با سکرت شما
   - **Content Type:** `application/json`
   - **Content Body:**
     ```json
     {
       "sender": "{sms_number}",
       "text": "{sms_message}"
     }
     ```

---

## آموزش تنظیم واریز مستقیم کریپتو (TRC20 و TON)

1. **شبکه تتر TRC20:** آدرس ولت خود (`T...`) را در `CRYPTO_TRC20_ADDRESS` قرار دهید. سرویس TronGrid بدون نیاز به احراز هویت شرکتی تراکنش‌های TRC20 شما را چک می‌کند (در ترافیک بالا می‌توانید `TRONGRID_API_KEY` رایگان بگیرید).
2. **شبکه TON:** آدرس ولت تون (`UQ...`) را در `CRYPTO_TON_ADDRESS` قرار دهید. هم می‌توانید از حالت مبلغ اعشاری یکتا استفاده کنید و هم با ارسال `"use_memo_tag": true` در زمان ساخت سفارش، از کاربر بخواهید کد سفارش را در بخش **Comment / Memo** ولت وارد کند.
3. **نکته مهم کارمزد شبکه:** هنگام نمایش فاکتور به کاربر یادآوری کنید که مبلغ نمایش‌داده‌شده (مثلاً `10.0428 USDT`) باید **دقیقاً به همان مقدار خالص** به ولت شما واریز شود (یعنی کارمزد صرافی جداگانه حساب شود).

---

## نمونه درخواست‌های تست (`curl`)

### ۱. ساخت فاکتور پرداخت بانکی (کارت‌به‌کارت)
```bash
curl -X POST https://your-worker.workers.dev/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "payment_method": "bank_sms",
    "base_amount": 150000
  }'
```

### ۲. شبیه‌سازی وب‌هوک پیامک واریز بانک ملت
فرض کنید فاکتور بالا مبلغ `150420` تومان (`1,504,200` ریال) را تخصیص داده است:
```bash
curl -X POST https://your-worker.workers.dev/webhook/bank-sms \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-secret-token" \
  -d '{
    "sender": "BankMellat",
    "text": "حساب:1234567890\nواریز:۱,۵۰۴,۲۰۰ریال\nمانده:۲۵,۰۰۰,۰۰۰ریال\n1403/09/15-14:22"
  }'
```

### ۳. ساخت فاکتور کریپتو (تتر TRC20 و TON با تگ ممو)
```bash
# تتر TRC20 با مبلغ اعشاری یکتا
curl -X POST https://your-worker.workers.dev/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "payment_method": "crypto",
    "currency": "USDT-TRC20",
    "base_amount": 10
  }'

# شبکه TON با تگ ممو
curl -X POST https://your-worker.workers.dev/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "payment_method": "crypto",
    "currency": "TON",
    "base_amount": 5,
    "use_memo_tag": true
  }'
```

### ۴. بررسی دستی تراکنش‌های کریپتو در انتظار
```bash
curl -X POST https://your-worker.workers.dev/webhook/crypto-check \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-secret-token" \
  -d '{}'
```

---

## نکات امنیتی مهم

- همیشه یک `WEBHOOK_SECRET` تصادفی و طولانی (حداقل ۳۲ کاراکتر) انتخاب کنید.
- اگر `POST /api/orders` را به سمت اینترنت عمومی باز می‌گذارید، حتماً `API_AUTH_TOKEN` را ست کنید تا فقط بک‌اند یا ربات تلگرام شما مجاز به ساخت سفارش باشد.
- در محیط عملیاتی از `BANK_ACCOUNT_FILTER` استفاده کنید تا پیامک‌های سایر حساب‌ها یا پیامک‌های شخصی اشتباهاً بررسی نشوند.
