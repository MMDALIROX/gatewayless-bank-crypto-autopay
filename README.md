# پرداخت خودکار بانکی و کریپتویی بدون درگاه | Gatewayless Bank SMS & Crypto Auto-Verification

[نسخه کامل فارسی (Persian Step-by-Step Guide)](./README.fa.md)

A lightweight, production-ready, zero-gateway payment verification engine built on **Cloudflare Workers + Cloudflare D1 (SQLite) + TypeScript**.

Accept **Iranian bank card-to-card transfers** (via Bank Mellat & standard Iranian bank deposit SMS forwarding) and **direct non-custodial crypto transfers** (`USDT-TRC20`, `TON`, `USDT-BEP20`) without payment gateway commissions, third-party custody, or intermediary approvals.

---

## Architecture

```text
+--------------------+        POST /api/orders        +-----------------------------------+
| Customer / Bot /   | -----------------------------> | Cloudflare Worker (src/index.ts)  |
| Storefront         | <----------------------------- |  - Unique Amount Allocator        |
+--------------------+   Payable: 150,428 Toman       |  - 15-min Reservation TTL         |
         |               or 10.0428 USDT-TRC20        +-----------------------------------+
         |                                                        |            ^
         | (1) Card-to-Card Transfer                              v            |
         v                                               +-------------------+ |
+--------------------+    SMS Forwarder / MacroDroid     |  Cloudflare D1    | |
| Android Phone      | ---- POST /webhook/bank-sms ----> |  - orders         | |
| (Bank Mellat SMS)  |      Header: X-Webhook-Secret     |  - bank_sms_logs  | |
+--------------------+                                   |  - crypto_tx_logs | |
                                                         +-------------------+ |
         | (2) Direct Wallet Transfer                             ^            |
         v                                                        |            |
+--------------------+    Cron (*/2 * * * *) or POST     +--------+------------+----+
| TronGrid /         | <--- /webhook/crypto-check ------ | Verifier & Idempotent    |
| TON Center / BscScan                                   | Atomic Claimer           |
+--------------------+                                   | (WHERE status='pending') |
                                                         +--------------------------+
                                                                      |
                                                                      v
                                                         onOrderPaid(order) Hook
                                                         + ORDER_PAID_WEBHOOK_URL
```

---

## Key Features

- **Collision-Free Unique Amount Allocator:**
  - **Bank SMS:** Adds a unique `1..999` offset to `base_amount` that never collides with any active `pending` order inside its reservation window (default `15` minutes).
  - **Crypto:** Allocates a unique 4-decimal micro-offset (`+0.0100` to `+0.9999`, e.g. `10.0428 USDT`) per currency, or generates an exact order memo tag (for `TON`).
- **Iranian Bank SMS Parser (`src/bank-sms/parser-and-allocator.ts`):**
  - Normalizes Persian (`۰-۹`) and Arabic-Indic (`٠-٩`) digits, zero-width non-joiners, and Arabic letter variants (`ي`/`ك`).
  - Supports Bank Mellat and standard Iranian bank deposit formats (`واریز`, `مبلغ`, `حساب`, `مانده`).
  - Strictly ignores balance (`مانده`) and account lines, and rejects withdrawal/debit (`برداشت`, `بدهکار`, `کسر از حساب`) messages.
  - Configurable output unit (`toman` or `rial`) with automatic Rial-to-Toman conversion.
- **Gatewayless Crypto Verifier (`src/crypto/gatewayless-verifier.ts`):**
  - Verifies direct wallet deposits via **TronGrid** (`USDT-TRC20`), **TON Center** (`TON`), and **BscScan/Etherscan v2** (`USDT-BEP20`).
  - Protects against replay attacks using `tx_hash UNIQUE` in `crypto_tx_logs` and `orders.crypto_tx_hash`.
- **Strict Idempotency & Concurrency Safety:**
  - SHA-256 `sms_hash` deduplication in `bank_sms_logs`.
  - Atomic order transition: `UPDATE orders SET status = 'paid' ... WHERE id = ? AND status = 'pending'` checking `changes === 1`.
  - Automatic reservation expiry via Cron (`*/2 * * * *`) to release unused amounts.
- **Zero Proprietary Coupling:** Clean `onOrderPaid(order, context)` hook and optional `ORDER_PAID_WEBHOOK_URL` forwarding so you can plug this into any Telegram bot, SaaS, or e-commerce backend.

---

## Project Structure

```text
gatewayless-bank-crypto-autopay/
├── schema.sql                         # D1 SQLite schema (orders, bank_sms_logs, crypto_tx_logs)
├── wrangler.toml.example              # Cloudflare Workers & D1 configuration template
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts                       # Worker fetch router, Cron handler, defaultOnOrderPaid hook
│   ├── types.ts                       # Shared TypeScript interfaces and Env bindings
│   ├── utils/
│   │   └── crypto.ts                  # Constant-time secret check, digit normalization, SHA-256
│   ├── bank-sms/
│   │   └── parser-and-allocator.ts    # Unique amount allocator, Iranian SMS parser, expiry
│   ├── crypto/
│   │   └── gatewayless-verifier.ts    # Micro-decimal allocator & TronGrid/TON/BEP20 verifier
│   └── webhook/
│       └── handler.ts                 # HTTP handlers for /api/orders, /webhook/bank-sms, /webhook/crypto-check
└── tests/
    ├── helpers/
    │   └── mock-d1.ts                 # In-memory D1 adapter powered by Node's node:sqlite
    └── autopay.test.ts                # Unit & integration tests
```

---

## Quick-Start Setup (Cloudflare Workers + D1)

### 1. Clone and Install Dependencies

```bash
git clone https://github.com/<your-username>/gatewayless-bank-crypto-autopay.git
cd gatewayless-bank-crypto-autopay
npm install
```

### 2. Create the D1 Database and Configure `wrangler.toml`

```bash
npx wrangler login
npx wrangler d1 create autopay-db
cp wrangler.toml.example wrangler.toml
```

Open `wrangler.toml` and:
1. Replace `database_id` with the UUID printed by `wrangler d1 create autopay-db`.
2. Update `[vars]` with your own placeholder/receiver values:
   - `BANK_CARD_NUMBER` (e.g. `6037-99XX-XXXX-XXXX`)
   - `BANK_CARD_HOLDER`
   - `BANK_ACCOUNT_FILTER` (optional: restrict SMS matching to a specific bank account number)
   - `CRYPTO_TRC20_ADDRESS`, `CRYPTO_TON_ADDRESS`, `CRYPTO_BEP20_ADDRESS`

### 3. Apply Database Migrations

```bash
# Local development database
npm run db:migrate:local

# Remote Cloudflare D1 database
npm run db:migrate:remote
```

### 4. Set Secrets Securely

Never commit secrets to `wrangler.toml`. Store them via Wrangler secrets:

```bash
# Required: protects /webhook/bank-sms and /webhook/crypto-check
npx wrangler secret put WEBHOOK_SECRET

# Optional: protects POST /api/orders with Authorization: Bearer <token>
npx wrangler secret put API_AUTH_TOKEN

# Optional: explorer API keys for higher rate limits (BSCSCAN_API_KEY is required for BEP20)
npx wrangler secret put TRONGRID_API_KEY
npx wrangler secret put TONCENTER_API_KEY
npx wrangler secret put BSCSCAN_API_KEY

# Optional: HTTP callback URL notified when any order becomes paid
npx wrangler secret put ORDER_PAID_WEBHOOK_URL
```

### 5. Run Tests & Deploy

```bash
npm run typecheck
npm test
npm run deploy
```

---

## Android SMS Forwarder Setup

To forward bank deposit SMS messages from your Android phone to `https://<your-worker>.workers.dev/webhook/bank-sms`:

### Option A: SMS Forwarder (Recommended)
1. Install **SMS Forwarder** (or an equivalent open-source SMS-to-HTTP forwarder) on a dedicated Android phone with your bank-linked SIM card.
2. Create a new **Webhook / HTTP POST** rule:
   - **URL:** `https://<your-worker>.workers.dev/webhook/bank-sms`
   - **Method:** `POST`
   - **Headers:**
     - `Content-Type: application/json`
     - `X-Webhook-Secret: <your-WEBHOOK_SECRET>`
   - **JSON Body:**
     ```json
     {
       "sender": "%from%",
       "text": "%msg%"
     }
     ```
3. **Sender Filter (Recommended):** Filter incoming SMS by your bank's sender ID (e.g., `BankMellat` or your bank's SMS number) and/or keyword `واریز`.
4. **Battery Optimization:** Disable Android battery optimization / Doze restrictions for the SMS Forwarder app so it runs reliably 24/7.

### Option B: MacroDroid
1. Trigger: **SMS Received** (Select Contact/Number matching your bank sender, content contains `واریز`).
2. Action: **HTTP Request** -> Method `POST`, URL `https://<your-worker>.workers.dev/webhook/bank-sms`.
3. Add Header `X-Webhook-Secret: <your-WEBHOOK_SECRET>` and Content-Type `application/json`.
4. Body: `{"sender":"{sms_number}","text":"{sms_message}"}`.

---

## Direct Crypto Wallet Setup

1. Set your non-custodial receiving addresses in `wrangler.toml`:
   - `CRYPTO_TRC20_ADDRESS`: Tron (`T...`) address for `USDT-TRC20`.
   - `CRYPTO_TON_ADDRESS`: TON (`UQ...` or `EQ...`) address for `TON`.
   - `CRYPTO_BEP20_ADDRESS`: BSC (`0x...`) address for `USDT-BEP20`.
2. **Matching Modes:**
   - **Unique Micro-Decimal (default):** Creates an exact payable amount such as `10.0428`. Remind users to cover network withdrawal fees so the **net received amount** matches `crypto_expected_amount`.
   - **Memo Tag (`use_memo_tag: true` for TON):** Keeps a clean round amount (e.g. `5.0000 TON`) and sets `crypto_memo` to the `order_code` (e.g. `CRY-7K9M2P4X`).
3. **Automatic & On-Demand Verification:**
   - The Cloudflare Cron trigger (`*/2 * * * *`) automatically checks pending crypto orders every 2 minutes and expires overdue reservations.
   - You can also trigger immediate verification after a user clicks "I Paid" by calling `POST /webhook/crypto-check`.

---

## API & `curl` Test Examples

### 1. Create a Bank SMS Order

```bash
curl -X POST https://your-worker.workers.dev/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "payment_method": "bank_sms",
    "base_amount": 150000
  }'
```

Sample response:
```json
{
  "ok": true,
  "order": {
    "id": 1,
    "order_code": "BNK-9F2K7M4P",
    "payment_method": "bank_sms",
    "base_amount": 150000,
    "payable_amount": 150420,
    "unit": "toman",
    "status": "pending",
    "reserved_until": "2026-12-16T18:30:00.000Z"
  },
  "payment_instructions": {
    "card_number": "6037-99XX-XXXX-XXXX",
    "card_holder": "Your Full Name",
    "exact_amount": 150420
  }
}
```

### 2. Simulate Incoming Bank Mellat Deposit SMS Webhook

```bash
curl -X POST https://your-worker.workers.dev/webhook/bank-sms \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-secret-token" \
  -d '{
    "sender": "BankMellat",
    "text": "حساب:1234567890\nواریز:۱,۵۰۴,۲۰۰ریال\nمانده:۲۵,۰۰۰,۰۰۰ریال\n1403/09/15-14:22"
  }'
```

### 3. Create a Crypto Order (USDT-TRC20)

```bash
curl -X POST https://your-worker.workers.dev/api/orders \
  -H "Content-Type: application/json" \
  -d '{
    "payment_method": "crypto",
    "currency": "USDT-TRC20",
    "base_amount": 10
  }'
```

### 4. Trigger On-Demand Crypto Verification

```bash
curl -X POST https://your-worker.workers.dev/webhook/crypto-check \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-secret-token" \
  -d '{}'
```

---

## Integrating With Your Bot or Website

You have two clean integration options:
1. **In-Process Hook (`src/index.ts`):** Customize `defaultOnOrderPaid` in `src/index.ts` to deliver digital goods, credit a wallet, or call your Telegram Bot API directly.
2. **Webhook Forwarding:** Set `ORDER_PAID_WEBHOOK_URL` via `wrangler secret put ORDER_PAID_WEBHOOK_URL`. Whenever an order is atomically marked `paid`, the worker sends a `POST` JSON payload signed with `X-Webhook-Secret`.

---

## License

MIT
