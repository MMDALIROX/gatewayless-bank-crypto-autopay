-- Gatewayless Bank SMS & Crypto Auto-Payment Verification Schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_code TEXT NOT NULL UNIQUE,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('bank_sms', 'crypto')),
  base_amount INTEGER NOT NULL CHECK (base_amount >= 0),
  payable_amount INTEGER NOT NULL CHECK (payable_amount >= 0),
  crypto_currency TEXT,
  crypto_expected_amount TEXT,
  crypto_memo TEXT,
  crypto_tx_hash TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired')),
  reserved_until TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_orders_pending_bank_sms
  ON orders (payment_method, status, payable_amount, reserved_until);

CREATE INDEX IF NOT EXISTS idx_orders_pending_crypto
  ON orders (payment_method, status, crypto_currency, reserved_until);

CREATE INDEX IF NOT EXISTS idx_orders_status_reserved
  ON orders (status, reserved_until);

CREATE TABLE IF NOT EXISTS bank_sms_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sms_hash TEXT NOT NULL UNIQUE,
  raw_text TEXT NOT NULL,
  parsed_amount INTEGER,
  sender TEXT,
  matched_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bank_sms_logs_created_at
  ON bank_sms_logs (created_at);

CREATE TABLE IF NOT EXISTS crypto_tx_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  network TEXT NOT NULL,
  tx_hash TEXT NOT NULL UNIQUE,
  from_address TEXT,
  to_address TEXT NOT NULL,
  amount TEXT NOT NULL,
  matched_order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_crypto_tx_logs_network_created
  ON crypto_tx_logs (network, created_at);
