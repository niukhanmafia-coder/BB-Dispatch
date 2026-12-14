CREATE INDEX "holds_order_idx" ON "holds" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "holds_obligation_idx" ON "holds" USING btree ("obligation_id");--> statement-breakpoint
CREATE INDEX "obligations_order_idx" ON "obligations" USING btree ("order_id");