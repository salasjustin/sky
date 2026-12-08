CREATE TABLE `claude_pool` (
	`id` integer PRIMARY KEY NOT NULL,
	`exhaust_first` integer DEFAULT false NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "claude_pool_singleton" CHECK("id" = 1),
	CONSTRAINT "claude_pool_exhaust_first" CHECK("exhaust_first" in (0, 1)),
	CONSTRAINT "claude_pool_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
