CREATE TABLE "telegram_links" (
	"link_token" text PRIMARY KEY NOT NULL,
	"wallet" text NOT NULL,
	"chat_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"linked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_links" ADD CONSTRAINT "telegram_links_wallet_users_wallet_fk" FOREIGN KEY ("wallet") REFERENCES "public"."users"("wallet") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "telegram_links_wallet_idx" ON "telegram_links" USING btree ("wallet");