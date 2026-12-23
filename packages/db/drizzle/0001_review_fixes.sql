ALTER TABLE `seats` ADD `claim_hash` blob;--> statement-breakpoint
CREATE UNIQUE INDEX `seats_claim` ON `seats` (`claim_hash`) WHERE "seats"."claim_hash" is not null;--> statement-breakpoint
CREATE INDEX `rejected_actor` ON `rejected_cmds` (`game_id`,`actor`);