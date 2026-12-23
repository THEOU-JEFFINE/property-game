CREATE TABLE `journal` (
	`room_code` text NOT NULL,
	`seq` integer NOT NULL,
	`cmd_id` text NOT NULL,
	`actor` text NOT NULL,
	`events_json` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`room_code`, `seq`),
	FOREIGN KEY (`room_code`) REFERENCES `rooms`(`code`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `journal_cmd` ON `journal` (`room_code`,`cmd_id`);--> statement-breakpoint
CREATE TABLE `rooms` (
	`code` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "rooms_code_len" CHECK(length("rooms"."code") = 6)
);
