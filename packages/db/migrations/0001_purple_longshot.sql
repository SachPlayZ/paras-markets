CREATE TABLE "prediction_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"strategy_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"jupiter_order_id" text,
	"tx_signature" text,
	"shares" bigint NOT NULL,
	"avg_price_micro_usd" bigint NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "prediction_orders" ADD CONSTRAINT "prediction_orders_strategy_id_strategies_id_fk" FOREIGN KEY ("strategy_id") REFERENCES "public"."strategies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "prediction_orders_strategy_idx" ON "prediction_orders" USING btree ("strategy_id");