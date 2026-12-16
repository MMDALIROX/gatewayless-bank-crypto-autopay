import {
  computeSmsHash,
  createBankSmsOrder,
  DEFAULT_RESERVATION_TTL_MINUTES,
  existsBankSmsLogByHash,
  findActiveBankSmsOrderByAmount,
  insertBankSmsLog,
  markOrderPaidAtomically,
  normalizeBankAccountNumber,
  parseIranianBankSms,
} from '../bank-sms/parser-and-allocator.ts';
import {
  createCryptoOrder,
  getReceiverAddressForCurrency,
  normalizeCryptoCurrency,
  verifyPendingCryptoOrders,
} from '../crypto/gatewayless-verifier.ts';
import type {
  Env,
  OnOrderPaidHook,
  OrderPaidContext,
  OrderRow,
  SmsAmountUnit,
} from '../types.ts';
import { normalizeDigits, timingSafeEqual } from '../utils/crypto.ts';

export interface HandlerOptions {
  readonly nowMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onOrderPaid?: OnOrderPaidHook;
}

interface ParsedSmsWebhookBody {
  readonly text: string;
  readonly sender: string | null;
}

function parseReservationTtlMinutes(raw: string | undefined): number {
  if (!raw) {
    return DEFAULT_RESERVATION_TTL_MINUTES;
  }
  const parsed = Number(normalizeDigits(raw).trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 1440) {
    return DEFAULT_RESERVATION_TTL_MINUTES;
  }
  return parsed;
}

function parseSmsOutputUnit(raw: string | undefined): SmsAmountUnit {
  return raw?.trim().toLowerCase() === 'rial' ? 'rial' : 'toman';
}

function extractBearerToken(request: Request): string {
  const authHeader = request.headers.get('Authorization')?.trim() ?? '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

/**
 * Verifies incoming webhook authentication via X-Webhook-Secret or Authorization: Bearer.
 */
export function verifyWebhookSecret(request: Request, configuredSecret: string): boolean {
  const headerSecret = request.headers.get('X-Webhook-Secret')?.trim() ?? '';
  if (headerSecret && timingSafeEqual(headerSecret, configuredSecret)) {
    return true;
  }
  const bearerToken = extractBearerToken(request);
  if (bearerToken && timingSafeEqual(bearerToken, configuredSecret)) {
    return true;
  }
  return false;
}

async function parseIncomingSmsBody(
  request: Request,
): Promise<ParsedSmsWebhookBody | null> {
  const contentType = request.headers.get('Content-Type')?.toLowerCase() ?? '';
  let record: Record<string, unknown> | null = null;

  if (contentType.includes('application/x-www-form-urlencoded')) {
    const rawForm = await request.text();
    const params = new URLSearchParams(rawForm);
    record = Object.fromEntries(params.entries());
  } else {
    try {
      const parsedJson: unknown = await request.json();
      if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
        record = parsedJson as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }

  if (!record) {
    return null;
  }

  const rawText =
    typeof record.text === 'string'
      ? record.text
      : typeof record.message === 'string'
        ? record.message
        : typeof record.content === 'string'
          ? record.content
          : typeof record.body === 'string'
            ? record.body
            : typeof record.msg === 'string'
              ? record.msg
              : '';

  const rawSender =
    typeof record.sender === 'string'
      ? record.sender
      : typeof record.from === 'string'
        ? record.from
        : typeof record.phone === 'string'
          ? record.phone
          : '';

  if (!rawText.trim()) {
    return null;
  }

  return {
    text: rawText,
    sender: rawSender.trim() || null,
  };
}

/**
 * Invokes the integrator's onOrderPaid callback and optional ORDER_PAID_WEBHOOK_URL.
 */
export async function emitOrderPaidEvent(
  env: Env,
  order: OrderRow,
  context: OrderPaidContext,
  options?: HandlerOptions,
): Promise<void> {
  if (options?.onOrderPaid) {
    await options.onOrderPaid(order, context);
  }

  const callbackUrl = env.ORDER_PAID_WEBHOOK_URL?.trim();
  if (!callbackUrl) {
    return;
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  await fetchImpl(callbackUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': env.WEBHOOK_SECRET,
    },
    body: JSON.stringify({
      event: 'order.paid',
      source: context.source,
      order_code: order.order_code,
      payment_method: order.payment_method,
      payable_amount: order.payable_amount,
      crypto_currency: order.crypto_currency,
      crypto_expected_amount: order.crypto_expected_amount,
      crypto_tx_hash: context.txHash ?? order.crypto_tx_hash,
      paid_at: order.paid_at,
    }),
  });
}

/**
 * POST /webhook/bank-sms: verifies secret, deduplicates SMS, parses deposit amount, and atomically marks order paid.
 */
export async function handleBankSmsWebhook(
  request: Request,
  env: Env,
  options?: HandlerOptions,
): Promise<Response> {
  const configuredSecret = env.WEBHOOK_SECRET?.trim() ?? '';
  if (!configuredSecret) {
    return Response.json({ ok: false, error: 'webhook_not_configured' }, { status: 503 });
  }
  if (!verifyWebhookSecret(request, configuredSecret)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  const payload = await parseIncomingSmsBody(request);
  if (!payload) {
    return Response.json({ ok: false, error: 'invalid_or_missing_text' }, { status: 400 });
  }

  const smsHash = await computeSmsHash(payload.text);
  if (await existsBankSmsLogByHash(env.DB, smsHash)) {
    return Response.json({ ok: true, status: 'duplicate' }, { status: 200 });
  }

  const parsed = parseIranianBankSms(payload.text, {
    sender: payload.sender,
    outputUnit: parseSmsOutputUnit(env.SMS_AMOUNT_UNIT),
  });

  if (!parsed.ok) {
    const logRes = await insertBankSmsLog(env.DB, {
      smsHash,
      rawText: payload.text,
      parsedAmount: null,
      sender: parsed.sender,
      matchedOrderId: null,
      status: parsed.reason,
    });
    return Response.json(
      { ok: true, status: logRes.duplicate ? 'duplicate' : parsed.reason },
      { status: 200 },
    );
  }

  const accountFilter = normalizeBankAccountNumber(env.BANK_ACCOUNT_FILTER);
  if (accountFilter) {
    const smsAccount = normalizeBankAccountNumber(parsed.accountNumber);
    if (!smsAccount || smsAccount !== accountFilter) {
      const logRes = await insertBankSmsLog(env.DB, {
        smsHash,
        rawText: payload.text,
        parsedAmount: parsed.amount,
        sender: parsed.sender,
        matchedOrderId: null,
        status: 'ignored_account',
      });
      return Response.json(
        { ok: true, status: logRes.duplicate ? 'duplicate' : 'ignored_account' },
        { status: 200 },
      );
    }
  }

  const nowMs = options?.nowMs ?? Date.now();
  let paidOrder: OrderRow | null = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidate = await findActiveBankSmsOrderByAmount(env.DB, parsed.amount, nowMs);
    if (!candidate) {
      break;
    }
    const claimed = await markOrderPaidAtomically(env.DB, candidate.id, { nowMs });
    if (claimed) {
      paidOrder = claimed;
      break;
    }
  }

  if (!paidOrder) {
    const logRes = await insertBankSmsLog(env.DB, {
      smsHash,
      rawText: payload.text,
      parsedAmount: parsed.amount,
      sender: parsed.sender,
      matchedOrderId: null,
      status: 'unmatched',
    });
    return Response.json(
      {
        ok: true,
        status: logRes.duplicate ? 'duplicate' : 'unmatched',
        parsed_amount: parsed.amount,
      },
      { status: 200 },
    );
  }

  await insertBankSmsLog(env.DB, {
    smsHash,
    rawText: payload.text,
    parsedAmount: parsed.amount,
    sender: parsed.sender,
    matchedOrderId: paidOrder.id,
    status: 'matched',
  });

  await emitOrderPaidEvent(
    env,
    paidOrder,
    { source: 'bank_sms', smsSender: parsed.sender },
    options,
  );

  return Response.json(
    {
      ok: true,
      status: 'matched',
      order_id: paidOrder.id,
      order_code: paidOrder.order_code,
      payable_amount: paidOrder.payable_amount,
    },
    { status: 200 },
  );
}

/**
 * POST /webhook/crypto-check: verifies pending crypto orders on demand and triggers onOrderPaid hooks.
 */
export async function handleCryptoCheckWebhook(
  request: Request,
  env: Env,
  options?: HandlerOptions,
): Promise<Response> {
  const configuredSecret = env.WEBHOOK_SECRET?.trim() ?? '';
  if (!configuredSecret) {
    return Response.json({ ok: false, error: 'webhook_not_configured' }, { status: 503 });
  }
  if (!verifyWebhookSecret(request, configuredSecret)) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  let orderCode: string | undefined;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawCode = (parsed as Record<string, unknown>).order_code;
        if (typeof rawCode === 'string' && rawCode.trim()) {
          orderCode = rawCode.trim();
        }
      }
    }
  } catch {
    return Response.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }

  const result = await verifyPendingCryptoOrders(env, {
    orderCode,
    nowMs: options?.nowMs,
    fetchImpl: options?.fetchImpl,
  });

  for (const matched of result.matchedOrders) {
    await emitOrderPaidEvent(
      env,
      matched.order,
      { source: 'crypto', txHash: matched.txHash },
      options,
    );
  }

  return Response.json(
    {
      ok: true,
      checked_orders: result.checkedOrders,
      matched_count: result.matchedOrders.length,
      skipped_replays: result.skippedReplays,
      matched_orders: result.matchedOrders.map((item) => ({
        order_code: item.order.order_code,
        network: item.network,
        tx_hash: item.txHash,
        paid_at: item.order.paid_at,
      })),
    },
    { status: 200 },
  );
}

/**
 * POST /api/orders: creates a bank_sms or crypto invoice with collision-free payable amount.
 */
export async function handleCreateOrderApi(
  request: Request,
  env: Env,
  options?: HandlerOptions,
): Promise<Response> {
  const apiToken = env.API_AUTH_TOKEN?.trim() ?? '';
  if (apiToken) {
    const provided = extractBearerToken(request);
    if (!provided || !timingSafeEqual(provided, apiToken)) {
      return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    }
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json({ ok: false, error: 'invalid_json' }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: 'invalid_json' }, { status: 400 });
  }

  const paymentMethod = body.payment_method;
  const baseAmount = Number(body.base_amount);
  const customOrderCode =
    typeof body.order_code === 'string' && /^[A-Za-z0-9_-]{3,40}$/.test(body.order_code.trim())
      ? body.order_code.trim()
      : undefined;
  const ttlMinutes = parseReservationTtlMinutes(env.RESERVATION_TTL_MINUTES);
  const nowMs = options?.nowMs ?? Date.now();

  if (paymentMethod === 'bank_sms') {
    if (!Number.isSafeInteger(baseAmount) || baseAmount <= 0) {
      return Response.json(
        { ok: false, error: 'base_amount_must_be_positive_integer' },
        { status: 400 },
      );
    }

    const order = await createBankSmsOrder(
      env.DB,
      { baseAmount, orderCode: customOrderCode },
      { nowMs, ttlMinutes },
    );

    return Response.json(
      {
        ok: true,
        order: {
          id: order.id,
          order_code: order.order_code,
          payment_method: order.payment_method,
          base_amount: order.base_amount,
          payable_amount: order.payable_amount,
          unit: parseSmsOutputUnit(env.SMS_AMOUNT_UNIT),
          status: order.status,
          reserved_until: order.reserved_until,
        },
        payment_instructions: {
          card_number: env.BANK_CARD_NUMBER?.trim() || '6037-99XX-XXXX-XXXX',
          card_holder: env.BANK_CARD_HOLDER?.trim() || 'Your Full Name',
          exact_amount: order.payable_amount,
        },
      },
      { status: 201 },
    );
  }

  if (paymentMethod === 'crypto') {
    if (!Number.isFinite(baseAmount) || baseAmount <= 0) {
      return Response.json(
        { ok: false, error: 'base_amount_must_be_positive_number' },
        { status: 400 },
      );
    }
    const rawCurrency = typeof body.currency === 'string' ? body.currency : '';
    const currency = normalizeCryptoCurrency(rawCurrency);
    if (!currency) {
      return Response.json(
        {
          ok: false,
          error: 'unsupported_currency',
          supported: ['USDT-TRC20', 'TON', 'USDT-BEP20'],
        },
        { status: 400 },
      );
    }

    const useMemoTag = body.use_memo_tag === true;
    const order = await createCryptoOrder(
      env.DB,
      {
        baseAmount,
        currency,
        orderCode: customOrderCode,
        useMemoTag,
      },
      { nowMs, ttlMinutes },
    );

    const receiverAddress = getReceiverAddressForCurrency(env, currency);
    return Response.json(
      {
        ok: true,
        order: {
          id: order.id,
          order_code: order.order_code,
          payment_method: order.payment_method,
          crypto_currency: order.crypto_currency,
          crypto_expected_amount: order.crypto_expected_amount,
          crypto_memo: order.crypto_memo,
          status: order.status,
          reserved_until: order.reserved_until,
        },
        payment_instructions: {
          network: currency,
          address: receiverAddress || 'CONFIGURE_WALLET_ADDRESS',
          exact_amount: order.crypto_expected_amount,
          memo: order.crypto_memo,
        },
      },
      { status: 201 },
    );
  }

  return Response.json(
    { ok: false, error: 'payment_method_must_be_bank_sms_or_crypto' },
    { status: 400 },
  );
}
