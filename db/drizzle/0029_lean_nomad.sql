CREATE TABLE `claude_weights` (
	`credential` text PRIMARY KEY NOT NULL,
	`weight` integer NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "claude_weights_weight" CHECK("claude_weights"."weight" between 1 and 100),
	CONSTRAINT "claude_weights_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
