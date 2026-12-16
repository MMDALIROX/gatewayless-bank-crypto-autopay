import type { BankSmsLogRow, OrderRow, SmsAmountUnit } from '../types.ts';
import {
  computeSha256Hex,
  generateOrderCode,
  normalizeDigits,
  secureRandomInt,
} from '../utils/crypto.ts';

export const DEFAULT_RESERVATION_TTL_MINUTES = 15;
export const DEFAULT_BANK_OFFSET_MIN = 1;
export const DEFAULT_BANK_OFFSET_MAX = 999;
const MAX_RANDOM_OFFSET_ATTEMPTS = 40;

const WITHDRAWAL_KEYWORDS = [
  'برداشت',
  'بدهکار',
  'کسر از حساب',
  'کسر مبلغ',
  'پرداخت قبض',
  'خرید از پایانه',
] as const;

const DEPOSIT_CONTEXT_KEYWORDS = ['واریز', 'بستانکار', 'افزایش موجودی'] as const;

const DEPOSIT_LINE_LABELS = [
  'مبلغ واریز',
  'واریز',
  'بستانکار',
  'افزایش موجودی',
  'مبلغ',
] as const;

const IGNORED_LINE_PREFIXES = ['مانده', 'موجودی', 'حساب', 'کارت', 'شماره کارت'];

export interface ParsedBankSmsSuccess {
  readonly ok: true;
  readonly sender: string | null;
  readonly accountNumber: string | null;
  readonly amount: number;
  readonly amountRial: number;
  readonly amountToman: number;
  readonly detectedUnit: SmsAmountUnit;
  readonly txTimestamp: string | null;
}

export interface ParsedBankSmsFailure {
  readonly ok: false;
  readonly reason: 'ignored_withdrawal' | 'ignored_sender' | 'ignored_format';
  readonly sender: string | null;
  readonly accountNumber: string | null;
  readonly txTimestamp: string | null;
}

export type ParseBankSmsResult = ParsedBankSmsSuccess | ParsedBankSmsFailure;

export interface ParseBankSmsOptions {
  readonly sender?: string | null;
  readonly outputUnit?: SmsAmountUnit;
  readonly allowedSenders?: readonly string[];
}

export interface AllocateUniqueBankAmountOptions {
  readonly nowMs?: number;
  readonly ttlMinutes?: number;
  readonly minOffset?: number;
  readonly maxOffset?: number;
  readonly randomInt?: (min: number, max: number) => number;
}

export interface BankAmountAllocation {
  readonly baseAmount: number;
  readonly payableAmount: number;
  readonly offset: number;
  readonly reservedUntil: string;
}

export interface CreateBankSmsOrderInput {
  readonly baseAmount: number;
  readonly orderCode?: string;
}

export interface ExpireOrdersResult {
  readonly expiredCount: number;
  readonly expiredOrderCodes: readonly string[];
}

export interface InsertBankSmsLogInput {
  readonly smsHash: string;
  readonly rawText: string;
  readonly parsedAmount: number | null;
  readonly sender: string | null;
  readonly matchedOrderId: number | null;
  readonly status: string;
}

/**
 * Normalizes Persian/Arabic digits, zero-width characters, and Arabic letter variants in SMS text.
 */
export function normalizeIranianSmsText(rawText: string): string {
  return normalizeDigits(rawText)
    .replace(/\r\n?/g, '\n')
    .replace(/\u200c|\u200e|\u200f/g, '')
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .trim();
}

/**
 * Computes a deterministic SHA-256 hash of whitespace-normalized SMS text for deduplication.
 */
export async function computeSmsHash(rawText: string): Promise<string> {
  const normalized = normalizeIranianSmsText(rawText).replace(/\s+/g, ' ');
  return computeSha256Hex(normalized);
}

/**
 * Normalizes bank account or card identifiers for optional sender account filtering.
 */
export function normalizeBankAccountNumber(raw: string | null | undefined): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return normalizeDigits(raw).replace(/[\s-]+/g, '').trim();
}

function cleanSender(sender: string | null | undefined): string | null {
  if (typeof sender !== 'string') {
    return null;
  }
  const trimmed = sender.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isSenderAllowed(
  sender: string | null,
  allowedSenders: readonly string[] | undefined,
): boolean {
  if (!allowedSenders || allowedSenders.length === 0) {
    return true;
  }
  if (!sender) {
    return false;
  }
  const normalizedSender = normalizeDigits(sender).toLowerCase();
  return allowedSenders.some((entry) =>
    normalizedSender.includes(normalizeDigits(entry).trim().toLowerCase()),
  );
}

function extractAccountNumber(normalized: string): string | null {
  const match = /حساب\s*[:：]?\s*([0-9][0-9\-*.]{2,})/.exec(normalized);
  return match?.[1]?.trim() ?? null;
}

function extractTimestamp(normalized: string): string | null {
  const match = /(\d{2,4}\/\d{2}\/\d{2}(?:[-\s]+\d{2}:\d{2}(?::\d{2})?)?)/.exec(
    normalized,
  );
  return match?.[1]?.trim() ?? null;
}

function extractDepositCandidates(
  normalized: string,
): Array<{ readonly digits: string; readonly unitHint: SmsAmountUnit | null }> {
  const candidates: Array<{ readonly digits: string; readonly unitHint: SmsAmountUnit | null }> = [];
  const labelAlt = DEPOSIT_LINE_LABELS.join('|');
  const pattern = new RegExp(
    `(?:^|[\\s\\n])(?:${labelAlt})\\s*[:：]?\\s*(?:مبلغ\\s*[:：]?\\s*)?([0-9][0-9,،٬]*)(?:\\s*(ریال|تومان|تومن))?`,
    'g',
  );

  for (const line of normalized.split('\n')) {
    const trimmedLine = line.trim();
    if (!trimmedLine) {
      continue;
    }
    const startsWithIgnored = IGNORED_LINE_PREFIXES.some(
      (prefix) => trimmedLine.startsWith(prefix) && !trimmedLine.includes('واریز'),
    );
    if (startsWithIgnored) {
      continue;
    }

    const lineWithoutBalanceOrAccount = trimmedLine
      .replace(/مانده\s*[:：]?.*$/u, '')
      .replace(/(?:به\s+)?حساب\s*[:：]?\s*[0-9][0-9\-*.]*/gu, '')
      .replace(/(?:به\s+)?کارت\s*[:：]?\s*[0-9][0-9\-*.]*/gu, '');
    for (const match of lineWithoutBalanceOrAccount.matchAll(pattern)) {
      const rawNumber = match[1]?.replace(/[,،٬]/g, '') ?? '';
      if (!/^\d+$/.test(rawNumber)) {
        continue;
      }
      const rawUnit = match[2];
      const unitHint: SmsAmountUnit | null =
        rawUnit === 'تومان' || rawUnit === 'تومن'
          ? 'toman'
          : rawUnit === 'ریال'
            ? 'rial'
            : null;
      candidates.push({ digits: rawNumber, unitHint });
    }
  }

  return candidates;
}

/**
 * Parses Bank Mellat & standard Iranian bank deposit SMS messages into normalized Rial/Toman amounts,
 * rejecting withdrawals/debits and ignoring account/balance lines.
 */
export function parseIranianBankSms(
  rawText: string,
  options?: ParseBankSmsOptions,
): ParseBankSmsResult {
  const sender = cleanSender(options?.sender);
  const outputUnit: SmsAmountUnit = options?.outputUnit ?? 'toman';
  const normalized = normalizeIranianSmsText(rawText);
  const accountNumber = extractAccountNumber(normalized);
  const txTimestamp = extractTimestamp(normalized);

  if (!isSenderAllowed(sender, options?.allowedSenders)) {
    return {
      ok: false,
      reason: 'ignored_sender',
      sender,
      accountNumber,
      txTimestamp,
    };
  }

  if (WITHDRAWAL_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return {
      ok: false,
      reason: 'ignored_withdrawal',
      sender,
      accountNumber,
      txTimestamp,
    };
  }

  if (!DEPOSIT_CONTEXT_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return {
      ok: false,
      reason: 'ignored_format',
      sender,
      accountNumber,
      txTimestamp,
    };
  }

  const candidates = extractDepositCandidates(normalized);
  if (candidates.length !== 1) {
    return {
      ok: false,
      reason: 'ignored_format',
      sender,
      accountNumber,
      txTimestamp,
    };
  }

  const candidate = candidates[0]!;
  const rawValue = Number(candidate.digits);
  if (!Number.isSafeInteger(rawValue) || rawValue <= 0) {
    return {
      ok: false,
      reason: 'ignored_format',
      sender,
      accountNumber,
      txTimestamp,
    };
  }

  // Iranian banks report amounts in Rial unless explicitly tagged as Toman.
  const detectedUnit: SmsAmountUnit = candidate.unitHint ?? 'rial';
  let amountRial: number;
  let amountToman: number;

  if (detectedUnit === 'rial') {
    if (rawValue < 10 || (outputUnit === 'toman' && rawValue % 10 !== 0)) {
      return {
        ok: false,
        reason: 'ignored_format',
        sender,
        accountNumber,
        txTimestamp,
      };
    }
    amountRial = rawValue;
    amountToman = Math.floor(rawValue / 10);
  } else {
    amountToman = rawValue;
    amountRial = rawValue * 10;
  }

  const amount = outputUnit === 'rial' ? amountRial : amountToman;

  return {
    ok: true,
    sender,
    accountNumber,
    amount,
    amountRial,
    amountToman,
    detectedUnit,
    txTimestamp,
  };
}

/**
 * Allocates a collision-free payable amount (`baseAmount + offset`) among active pending bank_sms orders.
 */
export async function allocateUniqueBankAmount(
  db: D1Database,
  baseAmount: number,
  options?: AllocateUniqueBankAmountOptions,
): Promise<BankAmountAllocation> {
  if (!Number.isSafeInteger(baseAmount) || baseAmount <= 0) {
    throw new Error(`baseAmount must be a positive integer, received: ${String(baseAmount)}`);
  }

  const minOffset = options?.minOffset ?? DEFAULT_BANK_OFFSET_MIN;
  const maxOffset = options?.maxOffset ?? DEFAULT_BANK_OFFSET_MAX;
  if (!Number.isSafeInteger(minOffset) || !Number.isSafeInteger(maxOffset) || minOffset < 1 || maxOffset < minOffset) {
    throw new Error(`Invalid offset bounds: ${minOffset}..${maxOffset}`);
  }

  const nowMs = options?.nowMs ?? Date.now();
  const ttlMinutes = options?.ttlMinutes ?? DEFAULT_RESERVATION_TTL_MINUTES;
  const nowIso = new Date(nowMs).toISOString();
  const reservedUntil = new Date(nowMs + ttlMinutes * 60_000).toISOString();
  const randomInt = options?.randomInt ?? secureRandomInt;

  const activeRows = await db
    .prepare(
      `SELECT payable_amount
       FROM orders
       WHERE payment_method = 'bank_sms'
         AND status = 'pending'
         AND julianday(reserved_until) > julianday(?)`,
    )
    .bind(nowIso)
    .all<{ readonly payable_amount: number }>();

  const usedAmounts = new Set<number>(
    activeRows.results
      .map((row) => Number(row.payable_amount))
      .filter((amount) => Number.isSafeInteger(amount) && amount > 0),
  );

  for (let attempt = 0; attempt < MAX_RANDOM_OFFSET_ATTEMPTS; attempt += 1) {
    const offset = randomInt(minOffset, maxOffset);
    const candidate = baseAmount + offset;
    if (!usedAmounts.has(candidate)) {
      return {
        baseAmount,
        payableAmount: candidate,
        offset,
        reservedUntil,
      };
    }
  }

  for (let offset = minOffset; offset <= maxOffset; offset += 1) {
    const candidate = baseAmount + offset;
    if (!usedAmounts.has(candidate)) {
      return {
        baseAmount,
        payableAmount: candidate,
        offset,
        reservedUntil,
      };
    }
  }

  throw new Error(`No unique bank payment offset available in ${minOffset}..${maxOffset}`);
}

/**
 * Creates a pending bank_sms order with a collision-free payable amount and reservation TTL.
 */
export async function createBankSmsOrder(
  db: D1Database,
  input: CreateBankSmsOrderInput,
  options?: AllocateUniqueBankAmountOptions,
): Promise<OrderRow> {
  const allocation = await allocateUniqueBankAmount(db, input.baseAmount, options);
  const orderCode = input.orderCode?.trim() || generateOrderCode('BNK');
  const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();

  const row = await db
    .prepare(
      `INSERT INTO orders (
         order_code,
         payment_method,
         base_amount,
         payable_amount,
         status,
         reserved_until,
         created_at
       )
       VALUES (?, 'bank_sms', ?, ?, 'pending', ?, ?)
       RETURNING *`,
    )
    .bind(
      orderCode,
      allocation.baseAmount,
      allocation.payableAmount,
      allocation.reservedUntil,
      nowIso,
    )
    .first<OrderRow>();

  if (!row) {
    throw new Error('Failed to create bank_sms order');
  }
  return row;
}

/**
 * Finds the oldest active unexpired bank_sms order matching an exact deposited amount.
 */
export async function findActiveBankSmsOrderByAmount(
  db: D1Database,
  payableAmount: number,
  nowMs = Date.now(),
): Promise<OrderRow | null> {
  if (!Number.isSafeInteger(payableAmount) || payableAmount <= 0) {
    return null;
  }

  const nowIso = new Date(nowMs).toISOString();
  return db
    .prepare(
      `SELECT *
       FROM orders
       WHERE payment_method = 'bank_sms'
         AND status = 'pending'
         AND payable_amount = ?
         AND julianday(reserved_until) > julianday(?)
       ORDER BY id ASC
       LIMIT 1`,
    )
    .bind(payableAmount, nowIso)
    .first<OrderRow>();
}

/**
 * Atomically marks a pending order as paid (`WHERE id = ? AND status = 'pending'`, verifying `changes === 1`).
 */
export async function markOrderPaidAtomically(
  db: D1Database,
  orderId: number,
  options?: {
    readonly nowMs?: number;
    readonly cryptoTxHash?: string | null;
  },
): Promise<OrderRow | null> {
  const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
  const txHash = options?.cryptoTxHash ?? null;

  const updateResult = await db
    .prepare(
      `UPDATE orders
       SET status = 'paid',
           paid_at = ?,
           crypto_tx_hash = COALESCE(?, crypto_tx_hash)
       WHERE id = ?
         AND status = 'pending'
         AND julianday(reserved_until) > julianday(?)`,
    )
    .bind(nowIso, txHash, orderId, nowIso)
    .run();

  if (updateResult.meta.changes !== 1) {
    return null;
  }

  return db
    .prepare('SELECT * FROM orders WHERE id = ? LIMIT 1')
    .bind(orderId)
    .first<OrderRow>();
}

/**
 * Expires all pending orders whose reservation window has elapsed, freeing their unique amounts.
 */
export async function expireOverdueOrders(
  db: D1Database,
  nowMs = Date.now(),
): Promise<ExpireOrdersResult> {
  const nowIso = new Date(nowMs).toISOString();
  const updated = await db
    .prepare(
      `UPDATE orders
       SET status = 'expired'
       WHERE status = 'pending'
         AND julianday(reserved_until) <= julianday(?)
       RETURNING order_code`,
    )
    .bind(nowIso)
    .all<{ readonly order_code: string }>();

  return {
    expiredCount: updated.results.length,
    expiredOrderCodes: updated.results.map((row) => row.order_code),
  };
}

/**
 * Checks whether an SMS SHA-256 hash has already been logged.
 */
export async function existsBankSmsLogByHash(
  db: D1Database,
  smsHash: string,
): Promise<boolean> {
  const row = await db
    .prepare('SELECT id FROM bank_sms_logs WHERE sms_hash = ? LIMIT 1')
    .bind(smsHash.trim())
    .first<{ readonly id: number }>();
  return Boolean(row);
}

/**
 * Inserts a bank SMS audit log row, returning duplicate=true on hash collision.
 */
export async function insertBankSmsLog(
  db: D1Database,
  input: InsertBankSmsLogInput,
): Promise<{ readonly inserted: boolean; readonly duplicate: boolean; readonly row: BankSmsLogRow | null }> {
  try {
    const row = await db
      .prepare(
        `INSERT INTO bank_sms_logs (
           sms_hash,
           raw_text,
           parsed_amount,
           sender,
           matched_order_id,
           status
         )
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .bind(
        input.smsHash,
        input.rawText,
        input.parsedAmount,
        input.sender,
        input.matchedOrderId,
        input.status,
      )
      .first<BankSmsLogRow>();

    return { inserted: Boolean(row), duplicate: false, row: row ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    if (message.includes('unique') && message.includes('sms_hash')) {
      return { inserted: false, duplicate: true, row: null };
    }
    throw error;
  }
}
