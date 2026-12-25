CREATE TABLE `game_results` (
	`game_id` text PRIMARY KEY NOT NULL,
	`finished_at` integer NOT NULL,
	`winners_json` text NOT NULL,
	`reason` text NOT NULL,
	`net_worths_json` text NOT NULL,
	`rounds` integer NOT NULL,
	`duration_s` integer NOT NULL,
	FOREIGN KEY (`game_id`) REFERENCES `rooms`(`game_id`) ON UPDATE no action ON DELETE no action
);
