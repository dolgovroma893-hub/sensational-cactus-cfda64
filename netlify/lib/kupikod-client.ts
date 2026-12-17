import { createHmac, timingSafeEqual } from "node:crypto";

export type Environment = "live" | "test";
export type SupplierStatus = "accepted" | "priced" | "funds_held" | "submitting" | "submitted" |
  "awaiting_fulfillment" | "fulfilled" | "failed";
export type SupplierOrder = { id: string; quoteId: string; offerId: string; status: SupplierStatus };
type Offer = { id: string; amount: string };

const apiOrigin = "https://kupikod.business";
const statuses = new Set(["accepted", "priced", "funds_held", "submitting", "submitted", "awaiting_fulfillment", "fulfilled", "failed"]);
const problemCodes = new Set([
  "unauthorized", "scope_missing", "ip_not_allowed", "organization_suspended", "forbidden", "conflict", "offer_disabled",
  "offer_unavailable", "no_capacity", "validation_failed", "rate_limited", "insufficient_funds", "idempotency_in_progress",
  "idempotency_key_reused", "spend_cap_exceeded", "order_value_cap_exceeded", "service_unavailable", "not_found",
]);
const noOrderProblems = new Set(["409:offer_disabled", "402:insufficient_funds"]);
const orderScopes = ["catalog:read", "quotes:write", "orders:write", "orders:read"];

export class KupikodError extends Error {
  readonly code: string;
  readonly orderId?: string;
  readonly notCreated: boolean;

  constructor(code: string, orderId?: string, notCreated = false) {
    super(code);
    this.code = code;
    this.orderId = orderId;
    this.notCreated = notCreated;
  }
}

export const environmentFor = (context?: string): Environment => context === "production" ? "live" : "test";
export const keyPrefix = (environment: Environment) => `romanuc-${environment}-`;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const minorAmount = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,29}$/.test(value);

function supplierOrder(value: unknown): SupplierOrder {
  const data = record(value);
  if (!identifier(data.id) || !identifier(data.quote_id) || !identifier(data.offer_id) ||
      typeof data.state !== "string" || !statuses.has(data.state)) {
    throw new KupikodError("invalid_order_response");
  }
  return { id: data.id, quoteId: data.quote_id, offerId: data.offer_id, status: data.state as SupplierStatus };
}

export function kupikod(environment: Environment) {
  const apiKey = process.env.KUPIKOD_API_KEY?.trim();
  if (!apiKey) throw new KupikodError("api_key_missing");

  async function send(path: string, body?: object, idempotencyKey?: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${apiOrigin}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new KupikodError("transport_error");
    }

    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const problem = record(data);
      const orderId = identifier(problem.order_id) ? problem.order_id : undefined;
      const code = typeof problem.code === "string" && problemCodes.has(problem.code) ? problem.code : `http_${response.status}`;
      throw new KupikodError(code, orderId, !orderId && noOrderProblems.has(`${response.status}:${code}`));
    }
    if (data === null) throw new KupikodError("invalid_response");
    return data;
  }

  let verified: Promise<unknown[]> | undefined;
  function checkKey() {
    verified ??= send("/v1/ping").then((result) => {
      const ping = record(result);
      if (ping.environment !== environment) throw new KupikodError("api_key_environment_mismatch");
      if (!Array.isArray(ping.scopes)) throw new KupikodError("invalid_ping_response");
      return ping.scopes;
    });
    return verified;
  }

  async function request(path: string, body?: object, idempotencyKey?: string) {
    await checkKey();
    return send(path, body, idempotencyKey);
  }

  return {
    async offerFor(uc: number, playerId: string): Promise<Offer> {
      const scopes = await checkKey();
      if (orderScopes.some((scope) => !scopes.includes(scope))) throw new KupikodError("scope_missing");
      const offers = new Map<unknown, Record<string, unknown>>();
      let revision: string | null = null;
      for (let page = 0; page < 5; page += 1) {
        const data = record(await request(`/v1/catalog?limit=100${revision ? `&updated_since=${revision}` : ""}`));
        if (!Array.isArray(data.data)) throw new KupikodError("invalid_catalog");
        for (const pack of data.data.map(record)) offers.set(pack.id, pack);
        if (data.next_revision === null) { revision = null; break; }
        if (typeof data.next_revision !== "string" || !/^\d+$/.test(data.next_revision) || data.next_revision === revision) {
          throw new KupikodError("invalid_catalog_revision");
        }
        revision = data.next_revision;
      }
      if (revision) throw new KupikodError("catalog_incomplete");
      const matches = [...offers.values()].filter((offer) => offer.available === true && offer.uc === uc);
      if (matches.length !== 1) throw new KupikodError(matches.length ? "offer_ambiguous" : "offer_not_found");
      const offer = matches[0];
      const price = record(offer.price);
      if (!identifier(offer.id) || price.currency !== "USDT" ||
          !minorAmount(price.amount_minor)) throw new KupikodError("invalid_offer");
      const fields = Array.isArray(offer.customer_fields) ? offer.customer_fields.map(record) : [];
      const field = fields[0];
      const length = typeof field?.pattern === "string" ? /^\^\[0-9\]\{(\d{1,2}),(\d{1,2})\}\$$/.exec(field.pattern) : null;
      if (fields.length !== 1 || field.key !== "player_id" || field.required !== true || !length) {
        throw new KupikodError("unsupported_customer_fields");
      }
      if (!/^\d+$/.test(playerId) || playerId.length < Number(length[1]) || playerId.length > Number(length[2])) {
        throw new KupikodError("invalid_player_id");
      }
      return { id: offer.id, amount: price.amount_minor };
    },
    async quoteFor(offer: Offer) {
      const data = record(await request("/v1/quotes", { offer_id: offer.id }));
      const debit = record(data.estimated_debit);
      if (!identifier(data.id) || data.offer_id !== offer.id || debit.currency !== "USDT" ||
          !minorAmount(debit.amount_minor)) throw new KupikodError("invalid_quote");
      if (BigInt(debit.amount_minor) > BigInt(offer.amount)) throw new KupikodError("quote_above_catalog_price");
      return { id: data.id, amount: debit.amount_minor };
    },
    async createOrder(quoteId: string, playerId: string, maxDebit: string, idempotencyKey: string) {
      return supplierOrder(await request("/v1/orders", {
        quote_id: quoteId,
        customer_fields: { player_id: playerId },
        max_debit_minor: maxDebit,
      }, idempotencyKey));
    },
    async getOrder(id: string) {
      if (!identifier(id)) throw new KupikodError("invalid_order_id");
      return supplierOrder(await request(`/v1/orders/${id}`));
    },
    async recentOrders() {
      const { data } = record(await request("/v1/orders?limit=100"));
      if (!Array.isArray(data)) throw new KupikodError("invalid_order_list");
      return data.flatMap((entry) => {
        try { return [supplierOrder(entry)]; } catch { return []; }
      });
    },
  };
}

export function webhookEvent(headers: Headers, body: Buffer, secret: string, environment: Environment, now = Date.now()):
  { id: string; orderId: string } | "ignored" | null {
  const parts = (headers.get("x-kkb-signature") ?? "").split(",").map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith("t=")).map((part) => part.slice(2));
  const [timestamp] = timestamps;
  if (timestamps.length !== 1 || !/^\d{1,13}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > 300_000) return null;

  const expected = createHmac("sha256", secret).update(`${timestamp}.`, "utf8").update(body).digest();
  if (!parts.some((part) => /^v1=[a-f0-9]{64}$/i.test(part) && timingSafeEqual(Buffer.from(part.slice(3), "hex"), expected))) {
    return null;
  }

  let event: Record<string, unknown>;
  try { event = record(JSON.parse(body.toString("utf8"))); } catch { return null; }
  if (!identifier(event.id) || event.id !== headers.get("x-kkb-event-id") || event.schema_version !== 1 ||
      event.environment !== environment || typeof event.type !== "string") return null;
  if (event.type !== "order.status_changed" && event.type !== "fulfillment.ready") return "ignored";
  const { order_id: orderId } = record(event.data);
  return identifier(orderId) ? { id: event.id, orderId } : null;
}
