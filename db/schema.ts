
import { pgTable, serial, text, integer, bigint, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";

// Order lifecycle: new -> paid -> completed, or new/paid -> cancelled
export const orders = pgTable(
  "orders",
  {
    id: serial().primaryKey(),
    token: text().notNull().unique(),
    packageUc: integer("package_uc").notNull(),
    priceUah: integer("price_uah").notNull(),
    playerId: text("player_id").notNull(),
    server: text().notNull(),
    contact: text(),
    lang: text().notNull().default("ru"),
    status: text().notNull().default("new"),
    ipHash: text("ip_hash"),
    buyerChatId: bigint("buyer_chat_id", { mode: "number" }),
    adminMessageId: bigint("admin_message_id", { mode: "number" }),
    paymentReportedAt: timestamp("payment_reported_at", { withTimezone: true }),

    // Kupikod integration
    supplierOfferId: text("supplier_offer_id"),
    supplierQuoteId: text("supplier_quote_id"),
    supplierOrderId: text("supplier_order_id"),
    supplierStatus: text("supplier_status"),
    supplierIdempotencyKey: text("supplier_idempotency_key"),
    supplierLastError: text("supplier_last_error"),
    supplierSubmittedAt: timestamp("supplier_submitted_at", { withTimezone: true }),
    supplierCompletedAt: timestamp("supplier_completed_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("orders_ip_created_idx").on(t.ipHash, t.createdAt),
    uniqueIndex("orders_supplier_order_id_idx").on(t.supplierOrderId),
    uniqueIndex("orders_supplier_idempotency_key_idx").on(t.supplierIdempotencyKey),
  ],
);

export type Order = typeof orders.$inferSelect;

export const kupikodWebhookEvents = pgTable("kupikod_webhook_events", {
  id: text().primaryKey(),
  orderId: text("order_id").notNull(),
  environment: text().notNull(),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
});
