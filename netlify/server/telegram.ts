import { createHash } from "node:crypto";
import type { Order } from "../../db/schema.ts";
import { orderNumber, BOT_USERNAME, type Lang } from "./catalog.ts";

const token = () => process.env.TELEGRAM_BOT_TOKEN ?? "";
export const adminChatId = () => (process.env.TELEGRAM_ADMIN_CHAT_ID ?? "").trim();
export const telegramReady = () => Boolean(token() && adminChatId());

// Secret Telegram echoes back on every webhook call, derived from the bot token.
export const webhookSecret = () =>
  createHash("sha256").update(`webhook:${token()}`).digest("hex").slice(0, 48);

export async function tg<T = any>(method: string, payload: Record<string, unknown>): Promise<T | null> {
  if (!token()) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!data.ok) {
      console.error(`Telegram ${method} failed: ${data.description}`);
      return null;
    }
    return data.result ?? null;
  } catch (err) {
    console.error(`Telegram ${method} error`, err);
    return null;
  }
}

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const uah = (n: number) => `${n.toLocaleString("uk-UA")} ₴`;

const ADMIN_STATUS: Record<string, string> = {
  new: "🕓 Ожидает оплаты",
  paid: "💰 Оплата подтверждена",
  completed: "✅ Выполнен",
  cancelled: "❌ Отменён",
};

const SUPPLIER_STATUS: Record<string, string> = {
  preparing: "Подготовка выдачи",
  preparation_failed: "Заказ не отправлен — проверьте ошибку перед повтором",
  submission_unknown: "Результат отправки неизвестен — не создавайте дубликат",
  not_created: "Заказ у поставщика не создан",
  awaiting_fulfillment: "Ожидает зачисления UC",
  fulfilled: "Зачисление подтверждено",
  failed: "Выдача не состоялась",
};

export const canCancel = (order: Order) => (order.status === "new" || order.status === "paid") &&
  (!order.supplierSubmittedAt || order.supplierStatus === "failed" ||
    (order.supplierStatus === "not_created" && !order.supplierOrderId));

export function adminText(o: Order): string {
  const lines = [
    `🛒 <b>Заказ №${orderNumber(o.id)}</b>`,
    "",
    `📦 Пакет: <b>${o.packageUc.toLocaleString("en-US")} UC</b>`,
    `💵 Сумма: <b>${uah(o.priceUah)}</b>`,
    `🎮 PUBG ID: <code>${esc(o.playerId)}</code>`,
    `🌍 Сервер: ${esc(o.server)}`,
  ];
  if (o.contact) lines.push(`💬 Контакт: ${esc(o.contact)}`);
  lines.push(`🔔 Уведомления покупателю: ${o.buyerChatId ? "Telegram подключён" : "только на сайте"}`);
  if (o.paymentReportedAt && o.status === "new") lines.push("", "💸 <b>Покупатель сообщил, что оплатил</b>");
  lines.push("", `Статус: <b>${ADMIN_STATUS[o.status] ?? o.status}</b>`);
  if (o.supplierStatus) lines.push(`Kupikod: ${esc(SUPPLIER_STATUS[o.supplierStatus] ?? o.supplierStatus)}`);
  if (o.supplierOrderId) lines.push(`Заказ Kupikod: <code>${esc(o.supplierOrderId)}</code>`);
  else if (o.supplierQuoteId && o.supplierStatus === "submission_unknown") lines.push(`Quote: <code>${esc(o.supplierQuoteId)}</code>`);
  if (o.supplierLastError) lines.push(`Код ошибки: <code>${esc(o.supplierLastError)}</code>`);
  return lines.join("\n");
}

export function adminKeyboard(o: Order, confirmCancel = false) {
  if (confirmCancel && canCancel(o)) {
    return {
      inline_keyboard: [
        [
          { text: "Да, отменить", callback_data: `cancel_yes:${o.id}` },
          { text: "← Назад", callback_data: `back:${o.id}` },
        ],
      ],
    };
  }
  const rows: { text: string; callback_data: string }[][] = [];
  if (o.status === "new") rows.push([{ text: "✅ Подтвердить оплату", callback_data: `pay:${o.id}` }]);
  if (o.status === "paid" && o.supplierIdempotencyKey && !o.supplierSubmittedAt) {
    rows.push([{ text: "🔄 Повторить подготовку Kupikod", callback_data: `supplier_prepare:${o.id}` }]);
  }
  if (o.status === "paid" && o.supplierSubmittedAt && o.supplierStatus !== "not_created" && o.supplierStatus !== "failed") {
    rows.push([{ text: "🔎 Проверить статус Kupikod", callback_data: `supplier_check:${o.id}` }]);
  }
  if (canCancel(o)) {
    rows.push([{ text: "❌ Отменить заказ", callback_data: `cancel:${o.id}` }]);
  }
  return { inline_keyboard: rows };
}

export async function refreshAdminMessage(order: Order) {
  if (!order.adminMessageId || !adminChatId()) return;
  await tg("editMessageText", {
    chat_id: adminChatId(),
    message_id: order.adminMessageId,
    text: adminText(order),
    parse_mode: "HTML",
    reply_markup: adminKeyboard(order),
  });
}

const BUYER: Record<Lang, Record<string, (o: Order) => string>> = {
  ru: {
    linked: (o) => `🔔 Вы подписались на уведомления по заказу №${orderNumber(o.id)} (${o.packageUc} UC).\nТекущий статус: ${BUYER_STATUS.ru[o.status]}`,
    paid: (o) => `💰 Оплата заказа №${orderNumber(o.id)} подтверждена. Скоро зачислим ${o.packageUc} UC на ID ${o.playerId}.`,
    completed: (o) => `✅ Заказ №${orderNumber(o.id)} выполнен! ${o.packageUc} UC зачислены на ID ${o.playerId}. Спасибо за покупку в ROMAN UC SHOP!`,
    cancelled: (o) => `❌ Заказ №${orderNumber(o.id)} отменён. Если у вас есть вопросы, напишите продавцу.`,
  },
  uk: {
    linked: (o) => `🔔 Ви підписалися на сповіщення щодо замовлення №${orderNumber(o.id)} (${o.packageUc} UC).\nПоточний статус: ${BUYER_STATUS.uk[o.status]}`,
    paid: (o) => `💰 Оплату замовлення №${orderNumber(o.id)} підтверджено. Незабаром зарахуємо ${o.packageUc} UC на ID ${o.playerId}.`,
    completed: (o) => `✅ Замовлення №${orderNumber(o.id)} виконано! ${o.packageUc} UC зараховано на ID ${o.playerId}. Дякуємо за покупку в ROMAN UC SHOP!`,
    cancelled: (o) => `❌ Замовлення №${orderNumber(o.id)} скасовано. Якщо маєте запитання, напишіть продавцю.`,
  },
  en: {
    linked: (o) => `🔔 You're subscribed to updates for order #${orderNumber(o.id)} (${o.packageUc} UC).\nCurrent status: ${BUYER_STATUS.en[o.status]}`,
    paid: (o) => `💰 Payment for order #${orderNumber(o.id)} is confirmed. ${o.packageUc} UC will be sent to ID ${o.playerId} shortly.`,
    completed: (o) => `✅ Order #${orderNumber(o.id)} is complete! ${o.packageUc} UC were sent to ID ${o.playerId}. Thanks for shopping at ROMAN UC SHOP!`,
    cancelled: (o) => `❌ Order #${orderNumber(o.id)} was cancelled. If you have questions, please contact the seller.`,
  },
  de: {
    linked: (o) => `🔔 Du erhältst jetzt Updates zur Bestellung #${orderNumber(o.id)} (${o.packageUc} UC).\nAktueller Status: ${BUYER_STATUS.de[o.status]}`,
    paid: (o) => `💰 Zahlung für Bestellung #${orderNumber(o.id)} bestätigt. ${o.packageUc} UC werden in Kürze an ID ${o.playerId} gesendet.`,
    completed: (o) => `✅ Bestellung #${orderNumber(o.id)} abgeschlossen! ${o.packageUc} UC wurden an ID ${o.playerId} gesendet. Danke für deinen Einkauf bei ROMAN UC SHOP!`,
    cancelled: (o) => `❌ Bestellung #${orderNumber(o.id)} wurde storniert. Bei Fragen wende dich bitte an den Verkäufer.`,
  },
};

const BUYER_STATUS: Record<Lang, Record<string, string>> = {
  ru: { new: "ожидает оплаты", paid: "оплата подтверждена", completed: "выполнен", cancelled: "отменён" },
  uk: { new: "очікує оплати", paid: "оплату підтверджено", completed: "виконано", cancelled: "скасовано" },
  en: { new: "awaiting payment", paid: "payment confirmed", completed: "completed", cancelled: "cancelled" },
  de: { new: "wartet auf Zahlung", paid: "Zahlung bestätigt", completed: "abgeschlossen", cancelled: "storniert" },
};

export function buyerMessage(o: Order, kind: "linked" | "paid" | "completed" | "cancelled"): string {
  const lang = (o.lang in BUYER ? o.lang : "ru") as Lang;
  return BUYER[lang][kind](o);
}

export async function notifyBuyer(o: Order, kind: "linked" | "paid" | "completed" | "cancelled", siteUrl?: string) {
  if (!o.buyerChatId) return;
  const lang = (o.lang in BUYER ? o.lang : "ru") as Lang;
  const label = { ru: "Открыть заказ", uk: "Відкрити замовлення", en: "Open order", de: "Bestellung öffnen" }[lang];
  const url = siteUrl ? `${siteUrl.replace(/^http:/, "https:")}/order?t=${o.token}` : null;
  await tg("sendMessage", {
    chat_id: o.buyerChatId,
    text: buyerMessage(o, kind),
    ...(url ? { reply_markup: { inline_keyboard: [[{ text: label, url }]] } } : {}),
  });
}

export const botLink = (startParam?: string) =>
  `https://t.me/${BOT_USERNAME}${startParam ? `?start=${startParam}` : ""}`;
