import { createHash, randomBytes } from "node:crypto";
import type { Config, Context } from "@netlify/server";
import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { orders, type Order } from "../../db/schema.ts";
import { environmentFor, webhookEvent } from "../lib/kupikod-client.ts";
import {
  confirmPayment, queueWebhook, reconcileOrder, reconcileWebhook, safeCancellation, submitOrder,
} from "../lib/kupikod-fulfillment.ts";
import { BOT_USERNAME, LANGS, PACKAGES, SERVERS, orderNumber, type Lang } from "./catalog.ts";
import {
  adminChatId,
  adminKeyboard,
  adminText,
  botLink,
  canCancel,
  notifyBuyer,
  refreshAdminMessage,
  telegramReady,
  tg,
  webhookSecret,
} from "./telegram.ts";

export const config: Config = { path: "/api/*" };

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });

const httpsOrigin = (url: string) => url.replace(/^http:\/\//, "https://").replace(/\/$/, "");

// ---------------------------------------------------------------------------
// Telegram webhook registration (production only, once per server instance)
// ---------------------------------------------------------------------------
let webhookRegistered: Promise<unknown> | null = null;

function ensureWebhook(context: Context) {
  if (webhookRegistered || !process.env.TELEGRAM_BOT_TOKEN) return;
  if (context.deploy?.context !== "production" || !context.site?.url) return;
  const url = `${httpsOrigin(context.site.url)}/api/telegram/webhook`;
  webhookRegistered = tg("setWebhook", {
    url,
    secret_token: webhookSecret(),
    allowed_updates: ["message", "callback_query"],
  }).then((ok) => {
    if (!ok) webhookRegistered = null; // retry on a later request
    return ok;
  });
  context.waitUntil(webhookRegistered);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function publicOrder(o: Order) {
  return {
    number: orderNumber(o.id),
    token: o.token,
    packageUc: o.packageUc,
    priceUah: o.priceUah,
    playerId: o.playerId,
    server: o.server,
    status: o.status,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    paymentReported: Boolean(o.paymentReportedAt),
    telegramLinked: Boolean(o.buyerChatId),
    botLink: botLink(o.token),
  };
}

const paymentDetails = () => (process.env.PAYMENT_DETAILS ?? "").replace(/\\n/g, "\n").trim();

const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";

async function findByToken(token: string) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const [o] = await db.select().from(orders).where(eq(orders.token, token)).limit(1);
  return o ?? null;
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------
async function createOrder(req: Request, context: Context) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_body" }, 400);
  }

  if (clean(body.website, 100)) return json({ error: "invalid_body" }, 400); // honeypot

  const pkg = PACKAGES.find((p) => p.uc === Number(body.packageUc));
  const playerId = clean(body.playerId, 40).replace(/\s+/g, "");
  const server = clean(body.server, 40);
  const contact = clean(body.contact, 64) || null;
  const lang: Lang = LANGS.includes(body.lang as Lang) ? (body.lang as Lang) : "ru";

  if (!pkg) return json({ error: "invalid_package" }, 400);
  if (!/^\d{5,15}$/.test(playerId)) return json({ error: "invalid_player_id" }, 400);
  if (!SERVERS.includes(server)) return json({ error: "invalid_server" }, 400);

  const ipHash = createHash("sha256")
    .update(`${context.ip ?? "unknown"}:${webhookSecret()}`)
    .digest("hex")
    .slice(0, 32);
  const [{ recent }] = await db
    .select({ recent: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(eq(orders.ipHash, ipHash), gte(orders.createdAt, new Date(Date.now() - 15 * 60_000))));
  if (recent >= 5) return json({ error: "rate_limited" }, 429);

  const [order] = await db
    .insert(orders)
    .values({
      token: randomBytes(18).toString("base64url"),
      packageUc: pkg.uc,
      priceUah: pkg.priceUah,
      playerId,
      server,
      contact,
      lang,
      ipHash,
    })
    .returning();

  if (telegramReady()) {
    const sent = await tg<{ message_id: number }>("sendMessage", {
      chat_id: adminChatId(),
      text: adminText(order),
      parse_mode: "HTML",
      reply_markup: adminKeyboard(order),
    });
    if (sent?.message_id) {
      await db.update(orders).set({ adminMessageId: sent.message_id }).where(eq(orders.id, order.id));
    }
  } else {
    console.warn(`Order ${orderNumber(order.id)} saved, but Telegram is not configured`);
  }

  return json(publicOrder(order), 201);
}

async function reportPayment(token: string) {
  const order = await findByToken(token);
  if (!order) return json({ error: "not_found" }, 404);

  const [updated] = await db
    .update(orders)
    .set({ paymentReportedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.status, "new"), isNull(orders.paymentReportedAt)))
    .returning();

  if (updated) {
    await refreshAdminMessage(updated);
    if (adminChatId()) {
      await tg("sendMessage", {
        chat_id: adminChatId(),
        text: `💸 Покупатель сообщил об оплате заказа №${orderNumber(updated.id)} — ${updated.priceUah} ₴. Проверьте поступление и нажмите «Подтвердить оплату».`,
        ...(updated.adminMessageId
          ? { reply_parameters: { message_id: updated.adminMessageId, allow_sending_without_reply: true } }
          : {}),
      });
    }
  }
  return json(publicOrder(updated ?? order));
}

// ---------------------------------------------------------------------------
// Telegram webhook
// ---------------------------------------------------------------------------
function background(context: Context, task: Promise<unknown>) {
  context.waitUntil(task.catch(() => console.error("Kupikod background task failed")));
}

async function handleCallback(cq: any, siteUrl: string, context: Context) {
  const answer = (text: string, show_alert = false) =>
    tg("answerCallbackQuery", { callback_query_id: cq.id, text, show_alert });

  const chatId = String(cq.message?.chat?.id ?? "");
  const userId: unknown = cq.from?.id;
  if (!adminChatId() || chatId !== adminChatId() || typeof userId !== "number" || !Number.isSafeInteger(userId)) {
    return answer("Нет доступа", true);
  }
  if (cq.message.chat.type === "private") {
    if (String(userId) !== chatId) return answer("Нет доступа", true);
  } else {
    const member = await tg<{ status: string }>("getChatMember", { chat_id: chatId, user_id: userId });
    if (member?.status !== "creator" && member?.status !== "administrator") return answer("Нет доступа", true);
  }

  const [action, idStr] = String(cq.data ?? "").split(":");
  const id = Number(idStr);
  const [order] = Number.isInteger(id) ? await db.select().from(orders).where(eq(orders.id, id)).limit(1) : [];
  if (!order) return answer("Заказ не найден", true);

  const environment = environmentFor(context.deploy?.context);
  const messageId = cq.message.message_id;
  const edit = (o: Order, confirmCancel = false) =>
    tg("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: adminText(o),
      parse_mode: "HTML",
      reply_markup: adminKeyboard(o, confirmCancel),
    });

  switch (action) {
    case "pay": {
      const paid = await confirmPayment(id, environment);
      if (!paid) return answer("Оплата уже подтверждена или заказ закрыт", true);
      background(context, (async () => {
        await Promise.all([edit(paid), notifyBuyer(paid, "paid", siteUrl)]);
        await submitOrder(paid, environment, siteUrl);
      })());
      return answer("Оплата подтверждена");
    }
    case "done":
      await edit(order);
      return answer("Заказ закрывается после подтверждения Kupikod", true);
    case "supplier_prepare":
      if (order.status !== "paid" || !order.supplierIdempotencyKey || order.supplierSubmittedAt) {
        return answer("Заказ уже отправлен или закрыт", true);
      }
      if (order.supplierStatus === "preparing" && Date.now() - order.updatedAt.getTime() < 60_000) {
        return answer("Подготовка уже идёт");
      }
      background(context, submitOrder(order, environment, siteUrl));
      return answer("Проверяю каталог Kupikod");
    case "supplier_check":
      background(context, (async () => {
        try {
          if (!await reconcileOrder(order, environment, siteUrl)) {
            await tg("sendMessage", { chat_id: chatId, text: `По заказу №${orderNumber(id)} нет нового подтверждённого статуса Kupikod.` });
          }
        } catch {
          await tg("sendMessage", { chat_id: chatId, text: `Не удалось проверить статус заказа №${orderNumber(id)} в Kupikod. Повторной отправки не было.` });
        }
      })());
      return answer("Проверяю статус Kupikod");
    case "cancel":
      if (!canCancel(order)) return answer("Отмена недоступна для закрытого заказа или пока результат Kupikod неясен", true);
      await edit(order, true);
      return answer("Подтвердите отмену");
    case "cancel_yes": {
      const [cancelled] = await db.update(orders).set({ status: "cancelled", updatedAt: new Date() })
        .where(and(eq(orders.id, id), inArray(orders.status, ["new", "paid"]), safeCancellation)).returning();
      if (!cancelled) return answer("Отмена недоступна: статус заказа изменился", true);
      await Promise.all([edit(cancelled), notifyBuyer(cancelled, "cancelled", siteUrl)]);
      return answer("Заказ отменён");
    }
    case "back":
      await edit(order);
      return answer("");
    default:
      return answer("Неизвестное действие");
  }
}

async function handleMessage(msg: any, siteUrl: string) {
  const chatId = msg.chat?.id;
  const text: string = typeof msg.text === "string" ? msg.text.trim() : "";
  if (!chatId || !text.startsWith("/")) return;

  const [command, payload] = text.split(/\s+/, 2);
  const isAdmin = String(chatId) === adminChatId();

  if (command === "/id") {
    return tg("sendMessage", { chat_id: chatId, text: `Ваш chat ID: ${chatId}` });
  }

  if (command === "/start" || command === `/start@${BOT_USERNAME}`) {
    if (payload) {
      const order = await findByToken(payload);
      if (order) {
        const [linked] = await db
          .update(orders)
          .set({ buyerChatId: chatId, updatedAt: new Date() })
          .where(eq(orders.id, order.id))
          .returning();
        await notifyBuyer(linked, "linked", siteUrl);
        if (!order.buyerChatId) await refreshAdminMessage(linked);
        return;
      }
      return tg("sendMessage", {
        chat_id: chatId,
        text: "Заказ не найден. Откройте страницу заказа на сайте и нажмите кнопку Telegram ещё раз.",
      });
    }

    if (isAdmin) {
      return tg("sendMessage", {
        chat_id: chatId,
        text: "👑 Вы администратор ROMAN UC SHOP. Новые заказы приходят сюда с кнопками управления.",
      });
    }
    return tg("sendMessage", {
      chat_id: chatId,
      text:
        "Привет! Это бот ROMAN UC SHOP 🎮\n\nОформите заказ на сайте и нажмите «Получать уведомления в Telegram» на странице заказа — сюда будут приходить обновления статуса.\n\nМы никогда не просим пароль от игрового аккаунта.",
      ...(siteUrl ? { reply_markup: { inline_keyboard: [[{ text: "Открыть магазин", url: siteUrl }]] } } : {}),
    });
  }
}

async function telegramWebhook(req: Request, context: Context) {
  if (!process.env.TELEGRAM_BOT_TOKEN) return json({ error: "not_configured" }, 503);
  if (req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return json({ error: "forbidden" }, 403);
  }
  const update = await req.json().catch(() => null);
  const siteUrl = context.site?.url ? httpsOrigin(context.site.url) : "";
  try {
    if (update?.callback_query) await handleCallback(update.callback_query, siteUrl, context);
    else if (update?.message) await handleMessage(update.message, siteUrl);
  } catch (err) {
    console.error("Webhook handling failed", err);
  }
  return json({ ok: true }); // always 200 so Telegram doesn't retry forever
}

async function kupikodWebhook(req: Request, context: Context) {
  const secret = process.env.KUPIKOD_WEBHOOK_SECRET;
  if (!secret) return json({ error: "not_configured" }, 503);
  if (Number(req.headers.get("content-length")) > 16_384) return json({ error: "too_large" }, 413);
  const body = Buffer.from(await req.arrayBuffer());
  if (body.length > 16_384) return json({ error: "too_large" }, 413);
  const environment = environmentFor(context.deploy?.context);
  const event = webhookEvent(req.headers, body, secret, environment);
  if (!event) return json({ error: "invalid_webhook" }, 400);
  if (event !== "ignored") {
    const stored = await queueWebhook(event, environment);
    const siteUrl = context.site?.url ? httpsOrigin(context.site.url) : "";
    if (stored) background(context, reconcileWebhook(stored, environment, siteUrl));
  }
  return new Response(null, { status: 204 });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default async function handler(req: Request, context: Context) {
  const { pathname } = new URL(req.url);
  const method = req.method;

  try {
    if (pathname === "/api/telegram/webhook" && method === "POST") return await telegramWebhook(req, context);
    if (pathname === "/api/kupikod/webhook" && method === "POST") return await kupikodWebhook(req, context);

    ensureWebhook(context);

    if (pathname === "/api/config" && method === "GET") {
      return json({
        packages: PACKAGES,
        servers: SERVERS,
        currency: "UAH",
        paymentDetails: paymentDetails(),
        bot: BOT_USERNAME,
        botLink: botLink(),
      });
    }

    if (pathname === "/api/orders" && method === "POST") return await createOrder(req, context);

    const match = pathname.match(/^\/api\/orders\/([A-Za-z0-9_-]+)(\/paid)?$/);
    if (match) {
      const [, token, paid] = match;
      if (paid && method === "POST") return await reportPayment(token);
      if (!paid && method === "GET") {
        const order = await findByToken(token);
        return order
          ? json({ ...publicOrder(order), paymentDetails: paymentDetails() })
          : json({ error: "not_found" }, 404);
      }
    }

    return json({ error: "not_found" }, 404);
  } catch (err) {
    console.error("Request failed", err);
    return json({ error: "server_error" }, 500);
  }
}
