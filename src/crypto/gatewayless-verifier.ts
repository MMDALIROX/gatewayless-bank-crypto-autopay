import {
  DEFAULT_RESERVATION_TTL_MINUTES,
  markOrderPaidAtomically,
} from '../bank-sms/parser-and-allocator.ts';
import type { CryptoCurrency, CryptoTxLogRow, Env, OrderRow } from '../types.ts';
import { generateOrderCode, secureRandomInt } from '../utils/crypto.ts';

export const CRYPTO_MICRO_SCALE = 10_000;
export const DEFAULT_CRYPTO_OFFSET_MIN = 100;
export const DEFAULT_CRYPTO_OFFSET_MAX = 9999;
const MAX_CRYPTO_RANDOM_ATTEMPTS = 40;
const USDT_TRC20_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const USDT_BEP20_CONTRACT = '0x55d398326f99059fF775485246999027B3197955';
const AMOUNT_TOLERANCE_MICRO = 1; // 0.0001 tolerance

export interface AllocateUniqueCryptoAmountOptions {
  readonly nowMs?: number;
  readonly ttlMinutes?: number;
  readonly minMicroOffset?: number;
  readonly maxMicroOffset?: number;
  readonly randomInt?: (min: number, max: number) => number;
}

export interface CryptoAmountAllocation {
  readonly baseAmount: number;
  readonly payableMicroUnits: number;
  readonly expectedAmount: string;
  readonly offsetMicroUnits: number;
  readonly reservedUntil: string;
}

export interface CreateCryptoOrderInput {
  readonly baseAmount: number;
  readonly currency: CryptoCurrency;
  readonly orderCode?: string;
  readonly useMemoTag?: boolean;
}

export interface IncomingCryptoTransfer {
  readonly network: CryptoCurrency;
  readonly txHash: string;
  readonly fromAddress: string | null;
  readonly toAddress: string;
  readonly amount: string;
  readonly memo: string | null;
  readonly timestampMs: number;
}

export interface VerifyCryptoOrdersResult {
  readonly checkedOrders: number;
  readonly matchedOrders: readonly {
    readonly order: OrderRow;
    readonly txHash: string;
    readonly network: CryptoCurrency;
  }[];
  readonly skippedReplays: number;
}

/**
 * Normalizes supported crypto currency aliases into canonical identifiers.
 */
export function normalizeCryptoCurrency(raw: string): CryptoCurrency | null {
  const key = raw.trim().toUpperCase();
  switch (key) {
    case 'USDT-TRC20':
    case 'TRC20':
    case 'USDT_TRC20':
      return 'USDT-TRC20';
    case 'TON':
      return 'TON';
    case 'USDT-BEP20':
    case 'BEP20':
    case 'USDT_BEP20':
      return 'USDT-BEP20';
    default:
      return null;
  }
}

/**
 * Formats integer 1e-4 micro-units into a fixed 4-decimal string (e.g. 100428 -> "10.0428").
 */
export function formatMicroUnitsToDecimal(microUnits: number): string {
  const whole = Math.floor(microUnits / CRYPTO_MICRO_SCALE);
  const frac = String(microUnits % CRYPTO_MICRO_SCALE).padStart(4, '0');
  return `${whole}.${frac}`;
}

/**
 * Parses a decimal token amount string into integer 1e-4 micro-units, returning null if invalid.
 */
export function parseDecimalToMicroUnits(rawAmount: string): number | null {
  const trimmed = rawAmount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }
  const [wholePart = '0', fracPart = ''] = trimmed.split('.');
  const paddedFrac = (fracPart + '0000').slice(0, 4);
  const result = Number(wholePart) * CRYPTO_MICRO_SCALE + Number(paddedFrac);
  return Number.isSafeInteger(result) ? result : null;
}

/**
 * Allocates a collision-free micro-decimal crypto amount (`base + 0.0100..0.9999`) for a currency.
 */
export async function allocateUniqueCryptoAmount(
  db: D1Database,
  baseAmount: number,
  currency: CryptoCurrency,
  options?: AllocateUniqueCryptoAmountOptions,
): Promise<CryptoAmountAllocation> {
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) {
    throw new Error(`baseAmount must be positive, received: ${String(baseAmount)}`);
  }

  const baseMicroUnits = Math.round(baseAmount * CRYPTO_MICRO_SCALE);
  const minOffset = options?.minMicroOffset ?? DEFAULT_CRYPTO_OFFSET_MIN;
  const maxOffset = options?.maxMicroOffset ?? DEFAULT_CRYPTO_OFFSET_MAX;
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMinutes = options?.ttlMinutes ?? DEFAULT_RESERVATION_TTL_MINUTES;
  const nowIso = new Date(nowMs).toISOString();
  const reservedUntil = new Date(nowMs + ttlMinutes * 60_000).toISOString();
  const randomInt = options?.randomInt ?? secureRandomInt;

  const activeRows = await db
    .prepare(
      `SELECT payable_amount
       FROM orders
       WHERE payment_method = 'crypto'
         AND crypto_currency = ?
         AND status = 'pending'
         AND julianday(reserved_until) > julianday(?)`,
    )
    .bind(currency, nowIso)
    .all<{ readonly payable_amount: number }>();

  const usedMicroUnits = new Set<number>(
    activeRows.results
      .map((row) => Number(row.payable_amount))
      .filter((value) => Number.isSafeInteger(value) && value > 0),
  );

  for (let attempt = 0; attempt < MAX_CRYPTO_RANDOM_ATTEMPTS; attempt += 1) {
    const offset = randomInt(minOffset, maxOffset);
    const candidate = baseMicroUnits + offset;
    if (!usedMicroUnits.has(candidate)) {
      return {
        baseAmount: baseMicroUnits,
        payableMicroUnits: candidate,
        expectedAmount: formatMicroUnitsToDecimal(candidate),
        offsetMicroUnits: offset,
        reservedUntil,
      };
    }
  }

  for (let offset = minOffset; offset <= maxOffset; offset += 1) {
    const candidate = baseMicroUnits + offset;
    if (!usedMicroUnits.has(candidate)) {
      return {
        baseAmount: baseMicroUnits,
        payableMicroUnits: candidate,
        expectedAmount: formatMicroUnitsToDecimal(candidate),
        offsetMicroUnits: offset,
        reservedUntil,
      };
    }
  }

  throw new Error(`No unique micro-decimal crypto offset available for ${currency}`);
}

/**
 * Creates a pending crypto order using either unique micro-decimal amount or unique memo tag.
 */
export async function createCryptoOrder(
  db: D1Database,
  input: CreateCryptoOrderInput,
  options?: AllocateUniqueCryptoAmountOptions,
): Promise<OrderRow> {
  const orderCode = input.orderCode?.trim() || generateOrderCode('CRY');
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ttlMinutes = options?.ttlMinutes ?? DEFAULT_RESERVATION_TTL_MINUTES;

  let baseMicroUnits: number;
  let payableMicroUnits: number;
  let expectedAmount: string;
  let reservedUntil: string;
  let cryptoMemo: string | null = null;

  if (input.useMemoTag) {
    baseMicroUnits = Math.round(input.baseAmount * CRYPTO_MICRO_SCALE);
    payableMicroUnits = baseMicroUnits;
    expectedAmount = formatMicroUnitsToDecimal(baseMicroUnits);
    reservedUntil = new Date(nowMs + ttlMinutes * 60_000).toISOString();
    cryptoMemo = orderCode;
  } else {
    const allocation = await allocateUniqueCryptoAmount(
      db,
      input.baseAmount,
      input.currency,
      options,
    );
    baseMicroUnits = allocation.baseAmount;
    payableMicroUnits = allocation.payableMicroUnits;
    expectedAmount = allocation.expectedAmount;
    reservedUntil = allocation.reservedUntil;
  }

  const row = await db
    .prepare(
      `INSERT INTO orders (
         order_code,
         payment_method,
         base_amount,
         payable_amount,
         crypto_currency,
         crypto_expected_amount,
         crypto_memo,
         status,
         reserved_until,
         created_at
       )
       VALUES (?, 'crypto', ?, ?, ?, ?, ?, 'pending', ?, ?)
       RETURNING *`,
    )
    .bind(
      orderCode,
      baseMicroUnits,
      payableMicroUnits,
      input.currency,
      expectedAmount,
      cryptoMemo,
      reservedUntil,
      nowIso,
    )
    .first<OrderRow>();

  if (!row) {
    throw new Error('Failed to create crypto order');
  }
  return row;
}

/**
 * Fetches recent confirmed USDT-TRC20 incoming transfers from TronGrid public API.
 */
export async function fetchTronGridTrc20Transfers(
  receiverAddress: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly IncomingCryptoTransfer[]> {
  const url = `https://api.trongrid.io/v1/accounts/${encodeURIComponent(receiverAddress)}/transactions/trc20?only_confirmed=true&limit=50`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey?.trim()) {
    headers['TRON-PRO-API-KEY'] = apiKey.trim();
  }

  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(`TronGrid API error: HTTP ${response.status}`);
  }

  const payload = (await response.json()) as {
    readonly data?: ReadonlyArray<{
      readonly transaction_id?: string;
      readonly from?: string;
      readonly to?: string;
      readonly value?: string;
      readonly block_timestamp?: number;
      readonly token_info?: {
        readonly address?: string;
        readonly symbol?: string;
        readonly decimals?: number;
      };
    }>;
  };

  const transfers: IncomingCryptoTransfer[] = [];
  for (const item of payload.data ?? []) {
    if (!item.transaction_id || !item.to || !item.value) {
      continue;
    }
    const tokenAddress = item.token_info?.address ?? '';
    const symbol = item.token_info?.symbol?.toUpperCase() ?? '';
    if (tokenAddress !== USDT_TRC20_CONTRACT && symbol !== 'USDT') {
      continue;
    }
    if (item.to !== receiverAddress) {
      continue;
    }
    const decimals = item.token_info?.decimals ?? 6;
    const numericAmount = Number(item.value) / 10 ** decimals;
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      continue;
    }
    transfers.push({
      network: 'USDT-TRC20',
      txHash: item.transaction_id,
      fromAddress: item.from ?? null,
      toAddress: item.to,
      amount: numericAmount.toFixed(4),
      memo: null,
      timestampMs: Number(item.block_timestamp ?? 0),
    });
  }

  return transfers;
}

/**
 * Fetches recent incoming TON transfers from TON Center API v2.
 */
export async function fetchTonCenterTransfers(
  receiverAddress: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly IncomingCryptoTransfer[]> {
  const url = `https://toncenter.com/api/v2/getTransactions?address=${encodeURIComponent(receiverAddress)}&limit=50`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (apiKey?.trim()) {
    headers['X-API-Key'] = apiKey.trim();
  }

  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(`TON Center API error: HTTP ${response.status}`);
  }

  const payload = (await response.json()) as {
    readonly ok?: boolean;
    readonly result?: ReadonlyArray<{
      readonly utime?: number;
      readonly transaction_id?: { readonly hash?: string };
      readonly in_msg?: {
        readonly source?: string;
        readonly destination?: string;
        readonly value?: string;
        readonly message?: string;
      };
    }>;
  };

  if (payload.ok === false) {
    throw new Error('TON Center API returned ok=false');
  }

  const transfers: IncomingCryptoTransfer[] = [];
  for (const tx of payload.result ?? []) {
    const hash = tx.transaction_id?.hash;
    const inMsg = tx.in_msg;
    if (!hash || !inMsg?.destination || !inMsg.value) {
      continue;
    }
    if (inMsg.destination !== receiverAddress) {
      continue;
    }
    const numericTon = Number(inMsg.value) / 1e9;
    if (!Number.isFinite(numericTon) || numericTon <= 0) {
      continue;
    }
    transfers.push({
      network: 'TON',
      txHash: hash,
      fromAddress: inMsg.source || null,
      toAddress: inMsg.destination,
      amount: numericTon.toFixed(4),
      memo: inMsg.message?.trim() || null,
      timestampMs: Number(tx.utime ?? 0) * 1000,
    });
  }

  return transfers;
}

/**
 * Fetches recent USDT-BEP20 token transfers via BscScan/Etherscan v2 API.
 */
export async function fetchBep20Transfers(
  receiverAddress: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly IncomingCryptoTransfer[]> {
  if (!apiKey?.trim()) {
    return [];
  }
  const url =
    `https://api.etherscan.io/v2/api?chainid=56&module=account&action=tokentx` +
    `&contractaddress=${USDT_BEP20_CONTRACT}&address=${encodeURIComponent(receiverAddress)}` +
    `&page=1&offset=50&sort=desc&apikey=${encodeURIComponent(apiKey.trim())}`;

  const response = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) {
    throw new Error(`BEP20 explorer API error: HTTP ${response.status}`);
  }

  const payload = (await response.json()) as {
    readonly status?: string;
    readonly result?: ReadonlyArray<{
      readonly hash?: string;
      readonly from?: string;
      readonly to?: string;
      readonly value?: string;
      readonly tokenDecimal?: string;
      readonly timeStamp?: string;
    }>;
  };

  if (!Array.isArray(payload.result)) {
    return [];
  }

  const normalizedReceiver = receiverAddress.toLowerCase();
  const transfers: IncomingCryptoTransfer[] = [];
  for (const item of payload.result) {
    if (!item.hash || !item.to || !item.value) {
      continue;
    }
    if (item.to.toLowerCase() !== normalizedReceiver) {
      continue;
    }
    const decimals = Number(item.tokenDecimal ?? 18);
    const numericAmount = Number(item.value) / 10 ** decimals;
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      continue;
    }
    transfers.push({
      network: 'USDT-BEP20',
      txHash: item.hash,
      fromAddress: item.from ?? null,
      toAddress: item.to,
      amount: numericAmount.toFixed(4),
      memo: null,
      timestampMs: Number(item.timeStamp ?? 0) * 1000,
    });
  }

  return transfers;
}

/**
 * Checks whether a transaction hash has already been claimed to block replay attacks.
 */
export async function isCryptoTxHashUsed(
  db: D1Database,
  txHash: string,
): Promise<boolean> {
  const cleanHash = txHash.trim();
  const [logRow, orderRow] = await Promise.all([
    db
      .prepare('SELECT id FROM crypto_tx_logs WHERE tx_hash = ? LIMIT 1')
      .bind(cleanHash)
      .first<{ readonly id: number }>(),
    db
      .prepare('SELECT id FROM orders WHERE crypto_tx_hash = ? LIMIT 1')
      .bind(cleanHash)
      .first<{ readonly id: number }>(),
  ]);
  return Boolean(logRow || orderRow);
}

/**
 * Inserts a verified crypto transaction into crypto_tx_logs with UNIQUE tx_hash protection.
 */
export async function insertCryptoTxLog(
  db: D1Database,
  transfer: IncomingCryptoTransfer,
  matchedOrderId: number | null,
): Promise<{ readonly inserted: boolean; readonly duplicate: boolean; readonly row: CryptoTxLogRow | null }> {
  try {
    const row = await db
      .prepare(
        `INSERT INTO crypto_tx_logs (
           network,
           tx_hash,
           from_address,
           to_address,
           amount,
           matched_order_id
         )
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .bind(
        transfer.network,
        transfer.txHash,
        transfer.fromAddress,
        transfer.toAddress,
        transfer.amount,
        matchedOrderId,
      )
      .first<CryptoTxLogRow>();

    return { inserted: Boolean(row), duplicate: false, row: row ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : '';
    if (message.includes('unique') && message.includes('tx_hash')) {
      return { inserted: false, duplicate: true, row: null };
    }
    throw error;
  }
}

export function getReceiverAddressForCurrency(
  env: Env,
  currency: CryptoCurrency,
): string {
  switch (currency) {
    case 'USDT-TRC20':
      return env.CRYPTO_TRC20_ADDRESS?.trim() ?? '';
    case 'TON':
      return env.CRYPTO_TON_ADDRESS?.trim() ?? '';
    case 'USDT-BEP20':
      return env.CRYPTO_BEP20_ADDRESS?.trim() ?? '';
  }
}

function transferMatchesOrder(
  order: OrderRow,
  transfer: IncomingCryptoTransfer,
): boolean {
  if (order.crypto_currency !== transfer.network) {
    return false;
  }

  const orderCreatedMs = Date.parse(order.created_at);
  if (Number.isFinite(orderCreatedMs) && transfer.timestampMs > 0) {
    if (transfer.timestampMs < orderCreatedMs - 60_000) {
      return false;
    }
  }

  if (order.crypto_memo) {
    if (!transfer.memo || transfer.memo.trim() !== order.crypto_memo.trim()) {
      return false;
    }
  }

  const expectedMicro = parseDecimalToMicroUnits(order.crypto_expected_amount ?? '');
  const transferMicro = parseDecimalToMicroUnits(transfer.amount);
  if (expectedMicro === null || transferMicro === null) {
    return false;
  }

  return Math.abs(transferMicro - expectedMicro) <= AMOUNT_TOLERANCE_MICRO;
}

/**
 * Verifies all active pending crypto orders against public blockchain explorers with replay protection.
 */
export async function verifyPendingCryptoOrders(
  env: Env,
  options?: {
    readonly orderCode?: string;
    readonly nowMs?: number;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<VerifyCryptoOrdersResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const fetchImpl = options?.fetchImpl ?? fetch;

  const query = options?.orderCode
    ? env.DB.prepare(
        `SELECT *
         FROM orders
         WHERE payment_method = 'crypto'
           AND status = 'pending'
           AND order_code = ?
           AND julianday(reserved_until) > julianday(?)
         ORDER BY id ASC`,
      ).bind(options.orderCode.trim(), nowIso)
    : env.DB.prepare(
        `SELECT *
         FROM orders
         WHERE payment_method = 'crypto'
           AND status = 'pending'
           AND julianday(reserved_until) > julianday(?)
         ORDER BY id ASC`,
      ).bind(nowIso);

  const pendingResult = await query.all<OrderRow>();
  const pendingOrders = pendingResult.results;
  if (pendingOrders.length === 0) {
    return { checkedOrders: 0, matchedOrders: [], skippedReplays: 0 };
  }

  const currencies = new Set<CryptoCurrency>(
    pendingOrders
      .map((order) => order.crypto_currency)
      .filter((currency): currency is CryptoCurrency => currency !== null),
  );

  const transfersByCurrency = new Map<CryptoCurrency, readonly IncomingCryptoTransfer[]>();
  for (const currency of currencies) {
    const address = getReceiverAddressForCurrency(env, currency);
    if (!address) {
      continue;
    }
    if (currency === 'USDT-TRC20') {
      transfersByCurrency.set(
        currency,
        await fetchTronGridTrc20Transfers(address, env.TRONGRID_API_KEY, fetchImpl),
      );
    } else if (currency === 'TON') {
      transfersByCurrency.set(
        currency,
        await fetchTonCenterTransfers(address, env.TONCENTER_API_KEY, fetchImpl),
      );
    } else if (currency === 'USDT-BEP20') {
      transfersByCurrency.set(
        currency,
        await fetchBep20Transfers(address, env.BSCSCAN_API_KEY, fetchImpl),
      );
    }
  }

  const matchedOrders: Array<{
    readonly order: OrderRow;
    readonly txHash: string;
    readonly network: CryptoCurrency;
  }> = [];
  let skippedReplays = 0;

  for (const order of pendingOrders) {
    if (!order.crypto_currency) {
      continue;
    }
    const candidates = transfersByCurrency.get(order.crypto_currency) ?? [];
    for (const transfer of candidates) {
      if (!transferMatchesOrder(order, transfer)) {
        continue;
      }
      if (await isCryptoTxHashUsed(env.DB, transfer.txHash)) {
        skippedReplays += 1;
        continue;
      }

      const paidOrder = await markOrderPaidAtomically(env.DB, order.id, {
        nowMs,
        cryptoTxHash: transfer.txHash,
      });
      if (!paidOrder) {
        continue;
      }

      const logRes = await insertCryptoTxLog(env.DB, transfer, paidOrder.id);
      if (logRes.duplicate) {
        skippedReplays += 1;
        continue;
      }

      matchedOrders.push({
        order: paidOrder,
        txHash: transfer.txHash,
        network: order.crypto_currency,
      });
      break;
    }
  }

  return {
    checkedOrders: pendingOrders.length,
    matchedOrders,
    skippedReplays,
  };
}
