import { expireOverdueOrders } from './bank-sms/parser-and-allocator.ts';
import { verifyPendingCryptoOrders } from './crypto/gatewayless-verifier.ts';
import type { Env, OnOrderPaidHook } from './types.ts';
import {
  emitOrderPaidEvent,
  handleBankSmsWebhook,
  handleCreateOrderApi,
  handleCryptoCheckWebhook,
  type HandlerOptions,
} from './webhook/handler.ts';

/**
 * Default integration hook invoked whenever a Bank SMS or Crypto order is atomically marked paid.
 * Replace or wrap this in your application to trigger product delivery, Telegram notifications, etc.
 */
export const defaultOnOrderPaid: OnOrderPaidHook = async (_order, _context) => {
  // Integrators can add custom fulfillment logic here or forward via ORDER_PAID_WEBHOOK_URL.
};

export async function handleHttpRequest(
  request: Request,
  env: Env,
  options?: HandlerOptions,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const effectiveOptions: HandlerOptions = {
    onOrderPaid: options?.onOrderPaid ?? defaultOnOrderPaid,
    nowMs: options?.nowMs,
    fetchImpl: options?.fetchImpl,
  };

  if (request.method === 'GET' && (path === '/' || path === '/health')) {
    return Response.json({
      ok: true,
      service: 'gatewayless-bank-crypto-autopay',
      endpoints: [
        'POST /api/orders',
        'POST /webhook/bank-sms',
        'POST /webhook/crypto-check',
      ],
    });
  }

  if (request.method === 'POST' && path === '/api/orders') {
    return handleCreateOrderApi(request, env, effectiveOptions);
  }

  if (request.method === 'POST' && path === '/webhook/bank-sms') {
    return handleBankSmsWebhook(request, env, effectiveOptions);
  }

  if (request.method === 'POST' && path === '/webhook/crypto-check') {
    return handleCryptoCheckWebhook(request, env, effectiveOptions);
  }

  return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
}

export async function handleScheduledCron(
  env: Env,
  options?: HandlerOptions,
): Promise<{
  readonly expiredCount: number;
  readonly cryptoMatchedCount: number;
}> {
  const nowMs = options?.nowMs ?? Date.now();
  const expiryResult = await expireOverdueOrders(env.DB, nowMs);

  const cryptoResult = await verifyPendingCryptoOrders(env, {
    nowMs,
    fetchImpl: options?.fetchImpl,
  });

  const effectiveHook = options?.onOrderPaid ?? defaultOnOrderPaid;
  for (const matched of cryptoResult.matchedOrders) {
    await emitOrderPaidEvent(
      env,
      matched.order,
      { source: 'crypto', txHash: matched.txHash },
      { ...options, onOrderPaid: effectiveHook },
    );
  }

  return {
    expiredCount: expiryResult.expiredCount,
    cryptoMatchedCount: cryptoResult.matchedOrders.length,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleHttpRequest(request, env);
  },

  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(handleScheduledCron(env).then(() => undefined));
  },
};
