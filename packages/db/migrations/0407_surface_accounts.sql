-- A sender on an outside chat surface may hold an active link to each of several accounts (ADR 0187 §10): the unique
-- rule on a sender becomes sender plus account, and "chosen_at" says which of them the sender talks to now. Every
-- existing link stays as it is and is its sender's current one: the default fills it.
-- deploy-safe: no query names this index; the version before reads one active link per sender and never writes a second, so until it is replaced it answers a sender who linked a second account meanwhile through one of their own links
DROP INDEX "surface_links_one_per_sender";--> statement-breakpoint
ALTER TABLE "surface_links" ADD COLUMN "chosen_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
CREATE UNIQUE INDEX "surface_links_one_per_sender_account" ON "surface_links" USING btree ("surface","external_id","user_id") WHERE "surface_links"."status" = 'active';