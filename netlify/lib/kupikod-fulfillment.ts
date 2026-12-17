import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNotNull, isNull, like, ne, notInArray, or } from "drizzle-orm";
import { db } from "../../db/index.ts";
import { kupikodWebhookEvents, orders, type Order } from "../../db/schema.ts";
import { notifyBuyer, refreshAdminMessage } from "../server/telegram.ts";
import { keyPrefix, kupikod, KupikodError, type Environment, type SupplierOrder } from "./kupikod-client.ts";

type Client = ReturnType<typeof kupikod>;
type Event = typeof kupikodWebhookEvents.$inferSelect;

const terminal = ["failed", "fulfilled", "not_created"];
const errorCode = (error: unknown) => error instanceof KupikodError ? error.code : "internal_error";

const outstanding = (environment: Environment) => and(
  eq(orders.status, "paid"), isNotNull(orders.supplierSubmittedAt),
  notInArray(orders.supplierStatus, terminal), like(orders.supplierIdempotencyKey, `${keyPrefix(environment)}%`),
);

export const safeCancellation = or(isNull(orders.supplierSubmittedAt), eq(orders.supplierStatus, "failed"),
  and(eq(orders.supplierStatus, "not_created"), isNull(orders.supplierOrderId)));

export async function confirmPayment(id: number, environment: Environment) {
  const [paid] = await db.update(orders).set({
    status: "paid",
    supplierStatus: "preparing",
    supplierIdempotencyKey: `${keyPrefix(environment)}${randomUUID()}`,
    updatedAt: new Date(),
  }).where(and(eq(orders.id, id), eq(orders.status, "new"), isNull(orders.supplierIdempotencyKey),
    isNull(orders.supplierSubmittedAt))).returning();
  return paid;
}

async function applyOrder(remote: SupplierOrder, environment: Environment, siteUrl?: string) {
  const completed = remote.status === "fulfilled";
  const now = new Date();
  const [updated] = await db.update(orders).set({
    supplierOrderId: remote.id,
    supplierStatus: remote.status,
    supplierLastError: remote.status === "failed" ? "supplier_failed" : null,
    ...(completed ? { status: "completed", supplierCompletedAt: now } : {}),
    updatedAt: now,
  }).where(and(outstanding(environment), eq(orders.supplierQuoteId, remote.quoteId), eq(orders.supplierOfferId, remote.offerId),
    or(isNull(orders.supplierOrderId), eq(orders.supplierOrderId, remote.id)),
    or(isNull(orders.supplierOrderId), ne(orders.supplierStatus, remote.status), isNotNull(orders.supplierLastError)))).returning();
  if (!updated) return;
  await Promise.all([
    refreshAdminMessage(updated),
    completed ? notifyBuyer(updated, "completed", siteUrl) : undefined,
  ]);
}

export async function submitOrder(order: Order, environment: Environment, siteUrl?: string) {
  const key = order.supplierIdempotencyKey;
  if (order.status !== "paid" || !key?.startsWith(keyPrefix(environment)) || order.supplierSubmittedAt) return;
  const readyToSubmit = and(eq(orders.id, order.id), eq(orders.status, "paid"),
    eq(orders.supplierIdempotencyKey, key), isNull(orders.supplierSubmittedAt));

  let prepared;
  try {
    const client = kupikod(environment);
    const offer = await client.offerFor(order.packageUc, order.playerId);
    const quote = await client.quoteFor(offer);
    prepared = { client, offer, quote };
  } catch (error) {
    const [updated] = await db.update(orders).set({ supplierStatus: "preparation_failed", supplierLastError: errorCode(error),
      updatedAt: new Date() }).where(readyToSubmit).returning();
    if (updated) await refreshAdminMessage(updated);
    return;
  }

  const { client, offer, quote } = prepared;
  const now = new Date();
  const [claimed] = await db.update(orders).set({
    supplierOfferId: offer.id, supplierQuoteId: quote.id, supplierSubmittedAt: now,
    supplierStatus: "submission_unknown", supplierLastError: null, updatedAt: now,
  }).where(readyToSubmit).returning();
  if (!claimed) return;

  let remote: SupplierOrder;
  try {
    remote = await client.createOrder(quote.id, order.playerId, quote.amount, key);
    if (remote.quoteId !== quote.id || remote.offerId !== offer.id) throw new KupikodError("order_mismatch");
  } catch (error) {
    const problem = error instanceof KupikodError ? error : undefined;
    const [updated] = await db.update(orders).set({
      supplierStatus: problem?.notCreated ? "not_created" : "submission_unknown",
      supplierLastError: errorCode(error),
      ...(problem?.orderId ? { supplierOrderId: problem.orderId } : {}),
      updatedAt: new Date(),
    }).where(and(outstanding(environment), eq(orders.id, order.id), eq(orders.supplierStatus, "submission_unknown"),
      isNull(orders.supplierOrderId))).returning();
    if (updated) await refreshAdminMessage(updated);
    return;
  }
  await applyOrder(remote, environment, siteUrl);
}

export async function reconcileOrder(order: Order, environment: Environment, siteUrl?: string, sharedClient?: Client) {
  if (order.status !== "paid" || !order.supplierSubmittedAt || !order.supplierQuoteId ||
      !order.supplierIdempotencyKey?.startsWith(keyPrefix(environment)) || terminal.includes(order.supplierStatus ?? "")) {
    return false;
  }
  const client = sharedClient ?? kupikod(environment);
  const id = order.supplierOrderId ?? (await client.recentOrders()).find((remote) =>
    remote.quoteId === order.supplierQuoteId && remote.offerId === order.supplierOfferId)?.id;
  if (!id) return false;
  const remote = await client.getOrder(id);
  if (remote.id !== id || remote.quoteId !== order.supplierQuoteId || remote.offerId !== order.supplierOfferId) {
    throw new KupikodError("order_mismatch");
  }
  await applyOrder(remote, environment, siteUrl);
  return true;
}

export async function queueWebhook(event: { id: string; orderId: string }, environment: Environment) {
  const [stored] = await db.insert(kupikodWebhookEvents).values({ ...event, environment }).onConflictDoNothing().returning();
  return stored;
}

export async function reconcileWebhook(event: Event, environment: Environment, siteUrl?: string, client = kupikod(environment)) {
  const where = and(eq(kupikodWebhookEvents.id, event.id), eq(kupikodWebhookEvents.environment, environment),
    isNull(kupikodWebhookEvents.processedAt));
  try {
    const remote = await client.getOrder(event.orderId);
    if (remote.id !== event.orderId) throw new KupikodError("order_mismatch");
    await applyOrder(remote, environment, siteUrl);
    await db.update(kupikodWebhookEvents).set({ processedAt: new Date() }).where(where);
  } catch (error) {
    await db.update(kupikodWebhookEvents).set({ checkedAt: new Date() }).where(where);
    throw error;
  }
}

export async function reconcilePending(environment: Environment, siteUrl?: string) {
  const client = kupikod(environment);
  const active = outstanding(environment);
  const [events, known, unknown] = await Promise.all([
    db.select().from(kupikodWebhookEvents).where(and(eq(kupikodWebhookEvents.environment, environment),
      isNull(kupikodWebhookEvents.processedAt))).orderBy(asc(kupikodWebhookEvents.checkedAt)).limit(8),
    db.select().from(orders).where(and(active, isNotNull(orders.supplierOrderId))).orderBy(asc(orders.updatedAt)).limit(10),
    db.select().from(orders).where(and(active, isNull(orders.supplierOrderId),
      gte(orders.supplierSubmittedAt, new Date(Date.now() - 24 * 60 * 60_000)))),
  ]);
  const byQuote = new Map(unknown.map((order) => [order.supplierQuoteId, order]));
  const work = [
    ...events.map((event) => reconcileWebhook(event, environment, siteUrl, client)),
    ...known.map(async (order) => {
      try {
        await reconcileOrder(order, environment, siteUrl, client);
        await db.update(orders).set({ updatedAt: new Date() }).where(and(active, eq(orders.id, order.id)));
      } catch (error) {
        await db.update(orders).set({ supplierLastError: errorCode(error), updatedAt: new Date() })
          .where(and(active, eq(orders.id, order.id)));
      }
    }),
    ...(unknown.length ? [(async () => {
      const recent = await client.recentOrders();
      await Promise.all(recent.filter((remote) => byQuote.get(remote.quoteId)?.supplierOfferId === remote.offerId)
        .map(async (match) => {
          const remote = await client.getOrder(match.id);
          if (remote.id !== match.id || remote.quoteId !== match.quoteId || remote.offerId !== match.offerId) {
            throw new KupikodError("order_mismatch");
          }
          await applyOrder(remote, environment, siteUrl);
        }));
    })()] : []),
  ];
  const results = await Promise.allSettled(work);
  if (results.some((result) => result.status === "rejected")) console.warn("Some Kupikod status checks failed");
}
