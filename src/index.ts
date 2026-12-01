import 'dotenv/config';
import { randomBytes } from 'crypto';
import { Agent } from 'https';
import { Context, Telegraf } from 'telegraf';
import { CapitalistClient, CapitalistError, CapitalistOrder, generateOrderNumber } from './capitalist';
import { errorFields, Fields, log, LOG_DIR } from './logger';

// Record fatal errors in the dated log before exiting; pm2 then restarts the bot.
process.on('uncaughtException', (err) => {
  log.error('process.uncaught_exception', {}, err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  log.error('process.unhandled_rejection', {}, reason);
  process.exit(1);
});

const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_ADMIN_IDS = '',
  CAPITALIST_MERCHANT_ID,
  CAPITALIST_MERCHANT_SECRET,
  CAPITALIST_CURRENCY = 'USDTt',
  CAPITALIST_CURRENCY_DISPLAY,
  CAPITALIST_DEFAULT_DESCRIPTION = 'New Invoice',
  CAPITALIST_API_URL = 'https://api.capitalist.net',
  ORDER_PREFIX,
} = process.env;

// Order numbers are PREFIX-YYMMDD-NNN. Anything else creating orders on the same Capitalist
// merchant (another bot, or a local dev copy) has its own counter, so it needs a different
// prefix or Capitalist rejects the clash ("an order with this number already exists").
// Default: INV under pm2 (ecosystem.config.js sets NODE_ENV=production), DEV everywhere else.
const orderPrefix = ORDER_PREFIX || (process.env.NODE_ENV === 'production' ? 'INV' : 'DEV');
if (!/^[A-Za-z0-9]{1,10}$/.test(orderPrefix)) {
  throw new Error('ORDER_PREFIX must be 1-10 letters or digits');
}

const adminIds = new Set(
  TELEGRAM_ADMIN_IDS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0),
);

if (!TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is required');
if (!CAPITALIST_MERCHANT_ID) throw new Error('CAPITALIST_MERCHANT_ID is required');
if (!CAPITALIST_MERCHANT_SECRET) throw new Error('CAPITALIST_MERCHANT_SECRET is required');

const merchantId = Number(CAPITALIST_MERCHANT_ID);
if (!Number.isInteger(merchantId) || merchantId <= 0) {
  throw new Error('CAPITALIST_MERCHANT_ID must be a positive integer');
}

const currencies = CAPITALIST_CURRENCY.split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (currencies.length === 0) throw new Error('CAPITALIST_CURRENCY must list at least one code');

const CURRENCY_LABELS: Record<string, string> = {
  USDT: 'USDT (ERC-20)',
  USDTt: 'USDT (TRC-20)',
  USDTb: 'USDT (BEP-20)',
  USDC: 'USDC (ERC-20)',
  USDCb: 'USDC (BEP-20)',
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  USD: 'USD',
  EUR: 'EUR',
  RUR: 'RUR',
};

function currencyLabel(code: string): string {
  if (currencies.length === 1 && CAPITALIST_CURRENCY_DISPLAY) return CAPITALIST_CURRENCY_DISPLAY;
  return CURRENCY_LABELS[code] ?? code;
}

const capitalist = new CapitalistClient(merchantId, CAPITALIST_MERCHANT_SECRET, CAPITALIST_API_URL);

// Reuse connections to the Telegram Bot API so we skip the TLS handshake on
// every getUpdates/sendMessage/editMessageText call.
const telegramAgent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 64 });
const bot = new Telegraf(TELEGRAM_BOT_TOKEN, { telegram: { agent: telegramAgent } });

// Without this, Telegraf rethrows handler errors (e.g. replying to a user who
// blocked the bot), which stops polling and crashes the process.
bot.catch((err, ctx) => {
  log.error('bot.error', { update: ctx.updateType, update_id: ctx.update.update_id, ...userFields(ctx) }, err);
});

/** Who triggered an update, as log fields. */
function userFields(ctx: Context): Fields {
  const from = ctx.from;
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ');
  return {
    user: from?.id,
    username: from?.username ? `@${from.username}` : undefined,
    name: name || undefined,
    chat: ctx.chat?.id,
  };
}

// ── Rate Limiting ────────────────────────────────────────────
const RATE_LIMIT_MAX = 20;            // max requests allowed
const RATE_LIMIT_WINDOW_MS = 60_000; // per 60 seconds window

interface RateEntry {
  count: number;
  windowStart: number;
}
const rateLimitMap = new Map<number, RateEntry>();

function isRateLimited(userId: number): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(userId);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    // First request or window has expired — reset
    rateLimitMap.set(userId, { count: 1, windowStart: now });
    return false;
  }

  if (entry.count >= RATE_LIMIT_MAX) return true;

  entry.count++;
  return false;
}

// Clean up old entries every 5 minutes to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of rateLimitMap) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.delete(id);
    }
  }
}, 5 * 60_000).unref();
// ── End Rate Limiting ────────────────────────────────────────

let isPaused = false;
const isAdmin = (userId?: number) => !!userId && adminIds.has(userId);

interface PendingIntent {
  userId: number;
  amount: number;
  description: string;
  displayDescription: string;
  createdAt: number;
}
const pendingIntents = new Map<string, PendingIntent>();
const INTENT_TTL_MS = 10 * 60 * 1000;

function newIntent(
  userId: number,
  amount: number,
  description: string,
  displayDescription: string,
): string {
  const id = randomBytes(6).toString('hex');
  pendingIntents.set(id, {
    userId,
    amount,
    description,
    displayDescription,
    createdAt: Date.now(),
  });
  return id;
}

function takeIntent(id: string, userId: number): PendingIntent | null {
  const intent = pendingIntents.get(id);
  if (!intent) return null;
  if (intent.userId !== userId) return null;
  if (Date.now() - intent.createdAt > INTENT_TTL_MS) {
    pendingIntents.delete(id);
    return null;
  }
  pendingIntents.delete(id);
  return intent;
}

setInterval(() => {
  const cutoff = Date.now() - INTENT_TTL_MS;
  for (const [id, intent] of pendingIntents) {
    if (intent.createdAt < cutoff) pendingIntents.delete(id);
  }
}, 60_000).unref();

const methodsList = currencies.map(currencyLabel).join(', ');
const WELCOME_MESSAGE = [
  `<b>Welcome${'${name}' /* placeholder, replaced per-user */}</b>`,
  '',
  `I generate payment links — no login required. Accepted methods: ${'${methods}'}.`,
  '',
  '<b>How to use</b>',
  '<code>/pay &lt;amount&gt; [description]</code>',
  '',
  '<b>Examples</b>',
  '<code>/pay 10</code>',
  '<code>/pay 25.5 Pro plan upgrade</code>',
  '',
  'Type /help any time to see this again.',
].join('\n');

function renderWelcome(firstName?: string): string {
  const name = firstName ? `, ${escapeHtml(firstName)}` : '';
  return WELCOME_MESSAGE
    .replace('${name}', name)
    .replace('${methods}', escapeHtml(methodsList));
}

bot.start(async (ctx) => {
  if (isPaused) {
    if (isAdmin(ctx.from?.id)) {
      isPaused = false;
      log.info('admin.resumed', userFields(ctx));
      await ctx.reply('Bot resumed. Invoices are enabled again.');
      return;
    }
    await ctx.reply('The bot is currently paused. Please try again later.');
    return;
  }
  log.info('user.start', userFields(ctx));
  await ctx.reply(renderWelcome(ctx.from?.first_name), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });
});

bot.help((ctx) =>
  ctx.reply(renderWelcome(ctx.from?.first_name), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  }),
);

bot.command('pay', async (ctx) => {
  const input = ctx.message.text;
  const rejected = (reason: string) => log.info('pay.rejected', { reason, input, ...userFields(ctx) });

  if (isPaused) {
    rejected('paused');
    await ctx.reply('The bot is currently paused. Please try again later.');
    return;
  }

  const userId = ctx.from?.id;
  if (!userId) return;

  // ── Rate limit check ─────────────────────────────────────
  if (isRateLimited(userId)) {
    log.warn('pay.rate_limited', { input, ...userFields(ctx) });
    await ctx.reply(
      '⚠️ You are sending too many requests.\nPlease wait a moment before trying again.',
    );
    return;
  }
  // ─────────────────────────────────────────────────────────

  const raw = input.replace(/^\/pay(@\w+)?\s*/i, '').trim();
  if (!raw) {
    rejected('no_amount');
    await ctx.reply('Usage: /pay <amount> [description]\nExample: /pay 10');
    return;
  }

  const [amountStr, ...descParts] = raw.split(/\s+/);
  const amount = Number(amountStr.replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) {
    rejected('invalid_amount');
    await ctx.reply(`"${amountStr}" is not a valid amount. Example: /pay 10`);
    return;
  }

  const userDescription = descParts.join(' ').slice(0, 150);
  const apiDescription = userDescription || CAPITALIST_DEFAULT_DESCRIPTION;

  if (currencies.length === 1) {
    await createAndReply(ctx, currencies[0], amount, apiDescription, userDescription);
    return;
  }

  const intentId = newIntent(userId, amount, apiDescription, userDescription);
  log.info('pay.choose_method', {
    intent: intentId,
    amount: formatAmountDisplay(amount),
    options: currencies.join(','),
    description: apiDescription,
    ...userFields(ctx),
  });
  await ctx.reply(
    `Choose a payment method for <b>${formatAmountDisplay(amount)}</b>:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: currencies.map((code) => [
          { text: currencyLabel(code), callback_data: `p:${intentId}:${code}` },
        ]),
      },
    },
  );
});

bot.on('callback_query', async (ctx) => {
  const data = (ctx.callbackQuery as { data?: string }).data;
  if (!data || !data.startsWith('p:')) {
    await ctx.answerCbQuery();
    return;
  }

  // Dismiss the loading spinner without blocking — this round-trip runs
  // concurrently with the order creation below instead of in front of it.
  const ack = ctx.answerCbQuery().catch(() => {});

  const [, intentId, currency] = data.split(':');
  const rejected = (reason: string) =>
    log.info('pay.rejected', { reason, intent: intentId, currency, ...userFields(ctx) });

  if (isPaused) {
    rejected('paused');
    await ctx.editMessageText('The bot is currently paused. Please try again later.');
    return;
  }

  const userId = ctx.from?.id;
  if (!userId) return;

  if (!currencies.includes(currency)) {
    rejected('method_unavailable');
    await ctx.editMessageText('That payment method is no longer available. Send /pay again.');
    return;
  }

  const intent = takeIntent(intentId, userId);
  if (!intent) {
    // Expired, already used, or the button belongs to another user.
    rejected('intent_unavailable');
    await ctx.editMessageText('This payment request has expired. Send /pay again.');
    return;
  }

  let order: CapitalistOrder;
  try {
    order = await createInvoice(ctx, currency, intent.amount, intent.description, { intent: intentId });
  } catch (err) {
    await ctx.editMessageText(invoiceErrorMessage(err));
    return;
  }
  await deliverInvoice(ctx, order, () =>
    ctx.editMessageText(buildInvoiceMessage(order, currency, intent.displayDescription), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    }),
  );
  await ack;
});

async function createAndReply(
  ctx: Context,
  currency: string,
  amount: number,
  description: string,
  displayDescription: string,
): Promise<void> {
  let order: CapitalistOrder;
  try {
    order = await createInvoice(ctx, currency, amount, description);
  } catch (err) {
    await ctx.reply(invoiceErrorMessage(err));
    return;
  }
  await deliverInvoice(ctx, order, () =>
    ctx.reply(buildInvoiceMessage(order, currency, displayDescription), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    }),
  );
}

/**
 * Creates the order at Capitalist and logs the outcome. The order number is
 * generated up front so it is in the log even if the request times out — in that
 * case the order may still exist on Capitalist's side.
 */
async function createInvoice(
  ctx: Context,
  currency: string,
  amount: number,
  description: string,
  extra: Fields = {},
): Promise<CapitalistOrder> {
  const orderNumber = generateOrderNumber(orderPrefix);
  const fields: Fields = {
    order: orderNumber,
    amount: formatAmountDisplay(amount),
    currency,
    description,
    ...extra,
  };
  // User fields go last so the money fields lead every invoice line.
  const who = userFields(ctx);
  log.info('invoice.requested', { ...fields, ...who });

  const startedAt = Date.now();
  try {
    const order = await capitalist.createOrder({
      number: orderNumber,
      amount,
      currency,
      description,
      optClientId: String(ctx.from?.id ?? ''),
    });
    log.info('invoice.created', {
      ...fields,
      amount: formatAmountDisplay(order.amount),
      currency: order.currency,
      status: order.status,
      url: order.paymentUrl,
      ms: Date.now() - startedAt,
      ...who,
    });
    return order;
  } catch (err) {
    const ms = Date.now() - startedAt;
    if (err instanceof CapitalistError) {
      log.warn('invoice.rejected', { ...fields, reason: err.message, http_status: err.httpStatus, ms, ...who });
    } else {
      log.error('invoice.failed', {
        ...fields,
        ...errorFields(err),
        ms,
        note: 'request may have reached Capitalist - check this order number in the dashboard',
        ...who,
      });
    }
    throw err;
  }
}

/** Sends the invoice to the user; the order already exists, so a failure here is logged, not retried. */
async function deliverInvoice(ctx: Context, order: CapitalistOrder, send: () => Promise<unknown>): Promise<void> {
  try {
    await send();
  } catch (err) {
    log.error('invoice.delivery_failed', {
      order: order.number,
      url: order.paymentUrl,
      ...errorFields(err),
      note: 'invoice exists but the user did not receive the link',
      ...userFields(ctx),
    });
  }
}

function invoiceErrorMessage(err: unknown): string {
  return err instanceof CapitalistError
    ? `The payment provider rejected the invoice:\n${err.message}`
    : 'Could not create the invoice. Please try again later.';
}

function buildInvoiceMessage(
  order: CapitalistOrder,
  currency: string,
  displayDescription: string,
): string {
  const status = order.statusLocalized || order.status;
  return [
    '<b>New invoice!</b>',
    '',
    `<b>UUID:</b> ${escapeHtml(order.number)}`,
    `<b>Status:</b> ${escapeHtml(status)}`,
    `<b>Amount:</b> ${formatAmountDisplay(order.amount)} ${escapeHtml(currencyLabel(currency))}`,
    `<b>Description:</b> ${escapeHtml(displayDescription)}`,
    `<b>Payment Link:</b> <a href="${escapeHtml(order.paymentUrl)}">${escapeHtml(order.paymentUrl)}</a>`,
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAmountDisplay(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : amount.toString();
}

bot.command('stop', async (ctx) => {
  const userId = ctx.from?.id;
  if (!isAdmin(userId)) {
    log.warn('admin.denied', { command: 'stop', ...userFields(ctx) });
    await ctx.reply('This command is restricted to bot admins.');
    return;
  }
  if (isPaused) {
    await ctx.reply('The bot is already paused. Send /start to resume.');
    return;
  }
  isPaused = true;
  log.info('admin.paused', userFields(ctx));
  await ctx.reply('Bot paused. Send /start to resume.');
});

log.info('bot.starting', {
  pid: process.pid,
  node: process.version,
  merchant: merchantId,
  currencies: currencies.join(','),
  order_prefix: orderPrefix,
  admins: adminIds.size,
  logs: LOG_DIR,
});

// launch() resolves only when the bot stops; the callback fires once polling begins.
bot
  .launch({ allowedUpdates: ['message', 'callback_query'] }, () =>
    log.info('bot.started', { bot: bot.botInfo?.username ? `@${bot.botInfo.username}` : undefined }),
  )
  .catch((err) => {
    // e.g. 401 (bad token) or 409 (another instance is polling this token).
    log.error('bot.launch_failed', {}, err);
    process.exit(1);
  });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log.info('bot.stopping', { signal });
    bot.stop(signal);
  });
}