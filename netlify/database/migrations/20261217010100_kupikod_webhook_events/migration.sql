CREATE TABLE "kupikod_webhook_events" (
	"id" text PRIMARY KEY,
	"order_id" text NOT NULL,
	"environment" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
