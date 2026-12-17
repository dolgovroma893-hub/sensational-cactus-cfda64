
ALTER TABLE "orders"
  ADD COLUMN "supplier_offer_id" text,
  ADD COLUMN "supplier_quote_id" text,
  ADD COLUMN "supplier_order_id" text,
  ADD COLUMN "supplier_status" text,
  ADD COLUMN "supplier_idempotency_key" text,
  ADD COLUMN "supplier_last_error" text,
  ADD COLUMN "supplier_submitted_at" timestamp with time zone,
  ADD COLUMN "supplier_completed_at" timestamp with time zone;

CREATE UNIQUE INDEX "orders_supplier_order_id_idx"
  ON "orders" ("supplier_order_id");

CREATE UNIQUE INDEX "orders_supplier_idempotency_key_idx"
  ON "orders" ("supplier_idempotency_key");
