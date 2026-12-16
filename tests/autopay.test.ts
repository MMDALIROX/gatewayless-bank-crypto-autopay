import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  allocateUniqueBankAmount,
  createBankSmsOrder,
  expireOverdueOrders,
  markOrderPaidAtomically,
  parseIranianBankSms,
} from '../src/bank-sms/parser-and-allocator.ts';
import {
  allocateUniqueCryptoAmount,
  createCryptoOrder,
  verifyPendingCryptoOrders,
} from '../src/crypto/gatewayless-verifier.ts';
import { handleHttpRequest, handleScheduledCron } from '../src/index.ts';
import type { Env, OrderRow } from '../src/types.ts';
import { createTestD1 } from './helpers/mock-d1.ts';

const openClosers: Array<() => void> = [];

afterEach(() => {
  while (openClosers.length > 0) {
    openClosers.pop()?.();
  }
});

function setupDb(): D1Database {
  const schemaPath = path.resolve(import.meta.dirname, '..', 'schema.sql');
  const { db, close } = createTestD1(schemaPath);
  openClosers.push(close);
  return db;
}

function makeEnv(db: D1Database, overrides?: Partial<Env>): Env {
  return {
    DB: db,
    WEBHOOK_SECRET: 'test-webhook-secret-token',
    RESERVATION_TTL_MINUTES: '15',
    SMS_AMOUNT_UNIT: 'toman',
    BANK_CARD_NUMBER: '6037-99XX-XXXX-XXXX',
    BANK_CARD_HOLDER: 'Test Receiver',
    CRYPTO_TRC20_ADDRESS: 'TYourTronWalletAddressHere',
    CRYPTO_TON_ADDRESS: 'UQYourTonWalletAddressHere',
    CRYPTO_BEP20_ADDRESS: '0xYourBscWalletAddressHere',
    ...overrides,
  };
}

describe('Bank SMS Parser & Collision-Free Unique Amount Allocator', () => {
  it('parses Bank Mellat Persian/Arabic digits and converts Rial to Toman while ignoring balance', () => {
    const sms = [
      'حساب:۱۲۳۴۵۶۷۸۹۰',
      'واريز:١,٥٠٤,٢٠٠ریال',
      'مانده:٢٥,٠٠٠,٠٠٠ریال',
      '۱۴۰۳/۰۹/۱۵-۱۴:۲۲',
    ].join('\n');

    const parsed = parseIranianBankSms(sms, { sender: 'BankMellat', outputUnit: 'toman' });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.amountRial, 1_504_200);
      assert.equal(parsed.amountToman, 150_420);
      assert.equal(parsed.amount, 150_420);
      assert.equal(parsed.accountNumber, '1234567890');
      assert.equal(parsed.txTimestamp, '1403/09/15-14:22');
    }
  });

  it('parses explicit Toman format and converts properly when outputUnit is rial', () => {
    const sms = 'واریز به حساب 998877\nمبلغ: ۲۵۰,۳۲۰ تومان\nمانده: ۱,۰۰۰,۰۰۰ تومان';
    const parsed = parseIranianBankSms(sms, { outputUnit: 'rial' });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.detectedUnit, 'toman');
      assert.equal(parsed.amountToman, 250_320);
      assert.equal(parsed.amountRial, 2_503_200);
      assert.equal(parsed.amount, 2_503_200);
    }
  });

  it('rejects withdrawal / debit SMS messages strictly', () => {
    const withdrawalSms = 'حساب:1234567890\nبرداشت:500,000ریال\nمانده:12,000,000ریال';
    const parsed = parseIranianBankSms(withdrawalSms);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.equal(parsed.reason, 'ignored_withdrawal');
    }
  });

  it('avoids amount collisions across active pending orders and falls back deterministically', async () => {
    const db = setupDb();
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    // Force randomInt to always return 42 to test collision fallback
    const first = await createBankSmsOrder(
      db,
      { baseAmount: 100_000 },
      { nowMs, minOffset: 1, maxOffset: 999, randomInt: () => 42 },
    );
    assert.equal(first.payable_amount, 100_042);

    const second = await createBankSmsOrder(
      db,
      { baseAmount: 100_000 },
      { nowMs, minOffset: 1, maxOffset: 999, randomInt: () => 42 },
    );
    assert.equal(second.payable_amount, 100_001);
    assert.notEqual(second.payable_amount, first.payable_amount);

    const third = await allocateUniqueBankAmount(db, 100_000, {
      nowMs,
      minOffset: 1,
      maxOffset: 999,
      randomInt: () => 42,
    });
    assert.equal(third.payableAmount, 100_002);
  });
});

describe('Bank SMS Webhook Idempotency, Auth & Atomic Claiming', () => {
  it('rejects unauthorized requests and handles duplicate SMS payloads idempotently', async () => {
    const db = setupDb();
    const env = makeEnv(db);
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    const order = await createBankSmsOrder(
      db,
      { baseAmount: 200_000, orderCode: 'ORD-TEST-01' },
      { nowMs, randomInt: () => 315 },
    );
    assert.equal(order.payable_amount, 200_315);

    const unauthRes = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/bank-sms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'wrong-secret' },
        body: JSON.stringify({ text: 'test' }),
      }),
      env,
      { nowMs },
    );
    assert.equal(unauthRes.status, 401);

    const paidEvents: OrderRow[] = [];
    const smsPayload = {
      sender: 'BankMellat',
      text: 'حساب:987654\nواریز:۲,۰۰۳,۱۵۰ریال\nمانده:۹,۰۰۰,۰۰۰ریال',
    };

    const firstRes = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/bank-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': env.WEBHOOK_SECRET,
        },
        body: JSON.stringify(smsPayload),
      }),
      env,
      {
        nowMs: nowMs + 60_000,
        onOrderPaid: (paidOrder) => {
          paidEvents.push(paidOrder);
        },
      },
    );
    assert.equal(firstRes.status, 200);
    const firstJson = (await firstRes.json()) as Record<string, unknown>;
    assert.equal(firstJson.status, 'matched');
    assert.equal(firstJson.order_code, 'ORD-TEST-01');
    assert.equal(paidEvents.length, 1);

    // Duplicate replay with identical SMS must return duplicate and never re-fire onOrderPaid
    const dupRes = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/bank-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.WEBHOOK_SECRET}`,
        },
        body: JSON.stringify(smsPayload),
      }),
      env,
      {
        nowMs: nowMs + 120_000,
        onOrderPaid: (paidOrder) => {
          paidEvents.push(paidOrder);
        },
      },
    );
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as Record<string, unknown>;
    assert.equal(dupJson.status, 'duplicate');
    assert.equal(paidEvents.length, 1);

    // Direct atomic claim attempt on already paid order returns null (changes !== 1)
    const secondClaim = await markOrderPaidAtomically(db, order.id, { nowMs: nowMs + 120_000 });
    assert.equal(secondClaim, null);
  });
});

describe('Gatewayless Crypto Allocator, Explorer Verification & Replay Protection', () => {
  it('allocates unique micro-decimal amounts and verifies USDT-TRC20 + TON memo with replay block', async () => {
    const db = setupDb();
    const env = makeEnv(db);
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    const trcOrderA = await createCryptoOrder(
      db,
      { baseAmount: 10, currency: 'USDT-TRC20', orderCode: 'CRY-TRC-1' },
      { nowMs, randomInt: () => 428 },
    );
    assert.equal(trcOrderA.crypto_expected_amount, '10.0428');

    const trcOrderB = await allocateUniqueCryptoAmount(db, 10, 'USDT-TRC20', {
      nowMs,
      randomInt: () => 428,
    });
    assert.notEqual(trcOrderB.expectedAmount, '10.0428');

    const tonOrder = await createCryptoOrder(
      db,
      { baseAmount: 5, currency: 'TON', orderCode: 'CRY-TON-1', useMemoTag: true },
      { nowMs },
    );
    assert.equal(tonOrder.crypto_expected_amount, '5.0000');
    assert.equal(tonOrder.crypto_memo, 'CRY-TON-1');

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('trongrid.io')) {
        return Response.json({
          data: [
            {
              transaction_id: 'trc20_hash_abc123',
              from: 'TSenderWalletExample',
              to: 'TYourTronWalletAddressHere',
              value: '10042800', // 10.0428 USDT (6 decimals)
              block_timestamp: nowMs + 30_000,
              token_info: {
                address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
                symbol: 'USDT',
                decimals: 6,
              },
            },
          ],
        });
      }
      if (url.includes('toncenter.com')) {
        return Response.json({
          ok: true,
          result: [
            {
              utime: Math.floor((nowMs + 45_000) / 1000),
              transaction_id: { hash: 'ton_hash_xyz789' },
              in_msg: {
                source: 'UQSenderTonWallet',
                destination: 'UQYourTonWalletAddressHere',
                value: '5000000000', // 5 TON (9 decimals)
                message: 'CRY-TON-1',
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const verifyRes = await verifyPendingCryptoOrders(env, {
      nowMs: nowMs + 60_000,
      fetchImpl: mockFetch,
    });
    assert.equal(verifyRes.checkedOrders, 2);
    assert.equal(verifyRes.matchedOrders.length, 2);
    assert.equal(verifyRes.skippedReplays, 0);

    // Replay attack: create a new order with the exact same expected amount & attempt verification with same tx_hash
    await createCryptoOrder(
      db,
      { baseAmount: 10, currency: 'USDT-TRC20', orderCode: 'CRY-TRC-REPLAY' },
      { nowMs: nowMs + 65_000, randomInt: () => 428 },
    );

    const replayCheck = await verifyPendingCryptoOrders(env, {
      nowMs: nowMs + 90_000,
      fetchImpl: mockFetch,
    });
    assert.equal(replayCheck.matchedOrders.length, 0);
    assert.equal(replayCheck.skippedReplays, 1);
  });

  it('verifies USDT-BEP20 transfers via explorer API and handles /webhook/crypto-check', async () => {
    const db = setupDb();
    const env = makeEnv(db, { BSCSCAN_API_KEY: 'test-bsc-key' });
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    const bepOrder = await createCryptoOrder(
      db,
      { baseAmount: 25, currency: 'USDT-BEP20', orderCode: 'CRY-BEP-1' },
      { nowMs, randomInt: () => 1250 },
    );
    assert.equal(bepOrder.crypto_expected_amount, '25.1250');

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('etherscan.io/v2/api')) {
        return Response.json({
          status: '1',
          result: [
            {
              hash: '0xbep20_tx_hash_001',
              from: '0xSenderAddress',
              to: '0xyourbscwalletaddresshere',
              value: '25125000000000000000', // 25.1250 * 1e18
              tokenDecimal: '18',
              timeStamp: String(Math.floor((nowMs + 20_000) / 1000)),
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const hookCalls: string[] = [];
    const res = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/crypto-check', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': env.WEBHOOK_SECRET,
        },
        body: JSON.stringify({ order_code: 'CRY-BEP-1' }),
      }),
      env,
      {
        nowMs: nowMs + 30_000,
        fetchImpl: mockFetch,
        onOrderPaid: (order, ctx) => {
          hookCalls.push(`${order.order_code}:${ctx.txHash ?? ''}`);
        },
      },
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      readonly ok: boolean;
      readonly matched_count: number;
    };
    assert.equal(json.ok, true);
    assert.equal(json.matched_count, 1);
    assert.deepEqual(hookCalls, ['CRY-BEP-1:0xbep20_tx_hash_001']);
  });
});

describe('Order API & Reservation Expiry Lifecycle', () => {
  it('enforces optional API_AUTH_TOKEN and accepts form-urlencoded Android SMS payloads', async () => {
    const db = setupDb();
    const env = makeEnv(db, { API_AUTH_TOKEN: 'api-bearer-token' });
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    const deniedRes = await handleHttpRequest(
      new Request('https://example.workers.dev/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_method: 'bank_sms', base_amount: 50_000 }),
      }),
      env,
      { nowMs },
    );
    assert.equal(deniedRes.status, 401);

    const createdRes = await handleHttpRequest(
      new Request('https://example.workers.dev/api/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer api-bearer-token',
        },
        body: JSON.stringify({ payment_method: 'bank_sms', base_amount: 50_000 }),
      }),
      env,
      { nowMs },
    );
    assert.equal(createdRes.status, 201);
    const createdJson = (await createdRes.json()) as {
      readonly order: { readonly payable_amount: number; readonly order_code: string };
    };

    const formBody = new URLSearchParams({
      sender: 'BankMellat',
      text: `حساب:111222\nواریز:${createdJson.order.payable_amount * 10}ریال\nمانده:9000000ریال`,
    });
    const smsRes = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/bank-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Webhook-Secret': env.WEBHOOK_SECRET,
        },
        body: formBody.toString(),
      }),
      env,
      { nowMs: nowMs + 10_000 },
    );
    assert.equal(smsRes.status, 200);
    const smsJson = (await smsRes.json()) as Record<string, unknown>;
    assert.equal(smsJson.status, 'matched');
    assert.equal(smsJson.order_code, createdJson.order.order_code);
  });

  it('creates invoices via POST /api/orders and expires overdue reservations on Cron', async () => {
    const db = setupDb();
    const env = makeEnv(db);
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);

    const apiRes = await handleHttpRequest(
      new Request('https://example.workers.dev/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payment_method: 'bank_sms',
          base_amount: 75_000,
          order_code: 'API-ORDER-1',
        }),
      }),
      env,
      { nowMs },
    );
    assert.equal(apiRes.status, 201);
    const apiJson = (await apiRes.json()) as {
      readonly ok: boolean;
      readonly order: { readonly order_code: string; readonly payable_amount: number };
    };
    assert.equal(apiJson.ok, true);
    assert.equal(apiJson.order.order_code, 'API-ORDER-1');
    const allocatedAmount = apiJson.order.payable_amount;
    assert.ok(allocatedAmount > 75_000 && allocatedAmount <= 75_999);

    // Before expiry: nothing expires
    const beforeExpiry = await expireOverdueOrders(db, nowMs + 10 * 60_000);
    assert.equal(beforeExpiry.expiredCount, 0);

    // After 15-minute TTL: Cron expires the reservation
    const cronRes = await handleScheduledCron(env, { nowMs: nowMs + 16 * 60_000 });
    assert.equal(cronRes.expiredCount, 1);

    // Late SMS for expired order must NOT mark it paid
    const lateSmsRes = await handleHttpRequest(
      new Request('https://example.workers.dev/webhook/bank-sms', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Secret': env.WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          sender: 'BankMellat',
          text: `حساب:123456\nواریز:${allocatedAmount * 10}ریال\nمانده:5000000ریال`,
        }),
      }),
      env,
      { nowMs: nowMs + 17 * 60_000 },
    );
    const lateJson = (await lateSmsRes.json()) as Record<string, unknown>;
    assert.equal(lateJson.status, 'unmatched');

    // Freed amount can now be allocated again
    const reallocated = await allocateUniqueBankAmount(db, 75_000, {
      nowMs: nowMs + 17 * 60_000,
      randomInt: () => allocatedAmount - 75_000,
    });
    assert.equal(reallocated.payableAmount, allocatedAmount);
  });
});
