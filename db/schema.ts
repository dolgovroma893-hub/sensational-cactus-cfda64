import { pgTable, serial, text, integer, bigint, timestamp, index } from "drizzle-orm/pg-core";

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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("orders_ip_created_idx").on(t.ipHash, t.createdAt)],
);

export type Order = typeof orders.$inferSelect;
