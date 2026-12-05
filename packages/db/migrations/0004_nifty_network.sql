CREATE TABLE "phoenix_accounts" (
	"strategy_id" uuid PRIMARY KEY NOT NULL,
	"wallet" text NOT NULL,
	"trader_pda_index" integer DEFAULT 0 NOT NULL,
	"symbol" text NOT NULL,
	"subaccount_index" integer NOT NULL,
	"delegated_to" text,
	"delegated_at" timestamp with time zone,
	"swept_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "phoenix_accounts_wallet_subaccount_uq" UNIQUE("wallet","trader_pda_index","subaccount_index"),
	CONSTRAINT "phoenix_accounts_subaccount_index_positive" CHECK ("phoenix_accounts"."subaccount_index" > 0)
);
--> statement-breakpoint
ALTER TABLE "phoenix_accounts" ADD CONSTRAINT "phoenix_accounts_strategy_id_strategies_id_fk" FOREIGN KEY ("strategy_id") REFERENCES "public"."strategies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phoenix_accounts" ADD CONSTRAINT "phoenix_accounts_wallet_users_wallet_fk" FOREIGN KEY ("wallet") REFERENCES "public"."users"("wallet") ON DELETE no action ON UPDATE no action;