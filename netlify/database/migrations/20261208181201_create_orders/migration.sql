CREATE TABLE "orders" (
	"id" serial PRIMARY KEY,
	"token" text NOT NULL UNIQUE,
	"package_uc" integer NOT NULL,
	"price_uah" integer NOT NULL,
	"player_id" text NOT NULL,
	"server" text NOT NULL,
	"contact" text,
	"lang" text DEFAULT 'ru' NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"ip_hash" text,
	"buyer_chat_id" bigint,
	"admin_message_id" bigint,
	"payment_reported_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "orders_ip_created_idx" ON "orders" ("ip_hash","created_at");