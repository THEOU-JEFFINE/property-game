CREATE TABLE `journal` (
	`game_id` text NOT NULL,
	`seq` integer NOT NULL,
	`cmd_id` text,
	`actor` text NOT NULL,
	`cmd_json` text NOT NULL,
	`events_json` text NOT NULL,
	`secret_delta_enc` blob,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`game_id`, `seq`),
	FOREIGN KEY (`game_id`) REFERENCES `rooms`(`game_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "journal_seq_pos" CHECK("journal"."seq" >= 1),
	CONSTRAINT "journal_actor_cmd" CHECK(("journal"."actor" = 'system') = ("journal"."cmd_id" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `journal_cmd` ON `journal` (`game_id`,`cmd_id`) WHERE "journal"."cmd_id" is not null;--> statement-breakpoint
CREATE TABLE `rejected_cmds` (
	`game_id` text NOT NULL,
	`cmd_id` text NOT NULL,
	`actor` text NOT NULL,
	`error_json` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`game_id`, `cmd_id`),
	FOREIGN KEY (`game_id`) REFERENCES `rooms`(`game_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `rooms` (
	`game_id` text PRIMARY KEY NOT NULL,
	`code` text NOT NULL,
	`status` text NOT NULL,
	`host_seat` integer DEFAULT 0 NOT NULL,
	`engine_version` integer NOT NULL,
	`protocol_version` integer NOT NULL,
	`config_json` text NOT NULL,
	`seed_commitment` text,
	`seed_reveal` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "rooms_code_len" CHECK(length("rooms"."code") = 6),
	CONSTRAINT "rooms_status" CHECK("rooms"."status" in ('lobby', 'active', 'suspended', 'finished', 'archived'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rooms_code_live` ON `rooms` (`code`) WHERE "rooms"."status" != 'archived';--> statement-breakpoint
CREATE TABLE `seats` (
	`game_id` text NOT NULL,
	`seat` integer NOT NULL,
	`player_id` text NOT NULL,
	`display_name` text NOT NULL,
	`token_hash` blob NOT NULL,
	`kind` text DEFAULT 'human' NOT NULL,
	`created_at` integer NOT NULL,
	`rotated_at` integer,
	PRIMARY KEY(`game_id`, `seat`),
	FOREIGN KEY (`game_id`) REFERENCES `rooms`(`game_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "seats_seat_range" CHECK("seats"."seat" between 0 and 11),
	CONSTRAINT "seats_token_hash_len" CHECK(length("seats"."token_hash") = 32)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `seats_player` ON `seats` (`game_id`,`player_id`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`game_id` text NOT NULL,
	`seq` integer NOT NULL,
	`state_json` text NOT NULL,
	`secret_enc` blob NOT NULL,
	`public_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`game_id`, `seq`),
	FOREIGN KEY (`game_id`) REFERENCES `rooms`(`game_id`) ON UPDATE no action ON DELETE no action
);
