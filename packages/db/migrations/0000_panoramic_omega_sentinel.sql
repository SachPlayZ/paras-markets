CREATE TABLE "activity" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"strategy_id" uuid,
	"wallet" text NOT NULL,
	"mode" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ts" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "executions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"strategy_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"tx_signature" text,
	"filled_base_lots" bigint,
	"fill_price_micro_usd" bigint,
	"fee_micro_usd" bigint,
	"executed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "executions_strategy_id_unique" UNIQUE("strategy_id")
);
--> statement-breakpoint
CREATE TABLE "odds_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"market_id" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"prob_ppm" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paper_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"strategy_id" uuid NOT NULL,
	"mode" text DEFAULT 'paper' NOT NULL,
	"kind" text NOT NULL,
	"side" text,
	"size" bigint NOT NULL,
	"entry_price_micro_usd" bigint NOT NULL,
	"status" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "paper_positions_strategy_kind_uq" UNIQUE("strategy_id","kind")
);
--> statement-breakpoint
CREATE TABLE "strategies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet" text NOT NULL,
	"mode" text NOT NULL,
	"thesis" text,
	"event_id" text NOT NULL,
	"market_id" text NOT NULL,
	"trigger_type" text NOT NULL,
	"threshold_ppm" integer NOT NULL,
	"confirmations_seen" integer DEFAULT 0 NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"margin_micro_usd" bigint NOT NULL,
	"leverage" integer NOT NULL,
	"slippage_bps" integer NOT NULL,
	"base_lots" bigint NOT NULL,
	"base_lots_decimals" integer NOT NULL,
	"taker_fee_ppm" integer NOT NULL,
	"auto_close" boolean DEFAULT true NOT NULL,
	"close_reason" text,
	"yes_micro_usd" bigint,
	"odds_source" text NOT NULL,
	"replay_file" text,
	"status" text NOT NULL,
	"armed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"wallet" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_strategy_id_strategies_id_fk" FOREIGN KEY ("strategy_id") REFERENCES "public"."strategies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "executions" ADD CONSTRAINT "executions_strategy_id_strategies_id_fk" FOREIGN KEY ("strategy_id") REFERENCES "public"."strategies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_positions" ADD CONSTRAINT "paper_positions_strategy_id_strategies_id_fk" FOREIGN KEY ("strategy_id") REFERENCES "public"."strategies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "strategies" ADD CONSTRAINT "strategies_wallet_users_wallet_fk" FOREIGN KEY ("wallet") REFERENCES "public"."users"("wallet") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_wallet_mode_ts_idx" ON "activity" USING btree ("wallet","mode","ts");--> statement-breakpoint
CREATE INDEX "odds_snapshots_market_ts_idx" ON "odds_snapshots" USING btree ("market_id","ts");--> statement-breakpoint
CREATE INDEX "strategies_mode_status_idx" ON "strategies" USING btree ("mode","status");--> statement-breakpoint
CREATE INDEX "strategies_wallet_idx" ON "strategies" USING btree ("wallet");