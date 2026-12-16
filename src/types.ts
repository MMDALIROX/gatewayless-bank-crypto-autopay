export type PaymentMethod = 'bank_sms' | 'crypto';

export type OrderStatus = 'pending' | 'paid' | 'expired';

export type CryptoCurrency = 'USDT-TRC20' | 'TON' | 'USDT-BEP20';

export type SmsAmountUnit = 'toman' | 'rial';

export interface OrderRow {
  readonly id: number;
  readonly order_code: string;
  readonly payment_method: PaymentMethod;
  readonly base_amount: number;
  readonly payable_amount: number;
  readonly crypto_currency: CryptoCurrency | null;
  readonly crypto_expected_amount: string | null;
  readonly crypto_memo: string | null;
  readonly crypto_tx_hash: string | null;
  readonly status: OrderStatus;
  readonly reserved_until: string;
  readonly paid_at: string | null;
  readonly created_at: string;
}

export interface BankSmsLogRow {
  readonly id: number;
  readonly sms_hash: string;
  readonly raw_text: string;
  readonly parsed_amount: number | null;
  readonly sender: string | null;
  readonly matched_order_id: number | null;
  readonly status: string;
  readonly created_at: string;
}

export interface CryptoTxLogRow {
  readonly id: number;
  readonly network: string;
  readonly tx_hash: string;
  readonly from_address: string | null;
  readonly to_address: string;
  readonly amount: string;
  readonly matched_order_id: number | null;
  readonly created_at: string;
}

export interface Env {
  readonly DB: D1Database;
  readonly WEBHOOK_SECRET: string;
  readonly API_AUTH_TOKEN?: string;
  readonly RESERVATION_TTL_MINUTES?: string;
  readonly SMS_AMOUNT_UNIT?: string;
  readonly BANK_CARD_NUMBER?: string;
  readonly BANK_CARD_HOLDER?: string;
  readonly BANK_ACCOUNT_FILTER?: string;
  readonly CRYPTO_TRC20_ADDRESS?: string;
  readonly CRYPTO_TON_ADDRESS?: string;
  readonly CRYPTO_BEP20_ADDRESS?: string;
  readonly TRONGRID_API_KEY?: string;
  readonly TONCENTER_API_KEY?: string;
  readonly BSCSCAN_API_KEY?: string;
  readonly ORDER_PAID_WEBHOOK_URL?: string;
}

export interface OrderPaidContext {
  readonly source: PaymentMethod;
  readonly txHash?: string | null;
  readonly smsSender?: string | null;
}

export type OnOrderPaidHook = (
  order: OrderRow,
  context: OrderPaidContext,
) => Promise<void> | void;
