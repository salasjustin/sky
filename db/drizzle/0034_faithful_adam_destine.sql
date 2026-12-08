ALTER TABLE `environments` ADD `sprites` text DEFAULT 'v1' NOT NULL;--> statement-breakpoint
ALTER TABLE `environments` ADD `memory_gb` integer;--> statement-breakpoint
ALTER TABLE `environments` ADD `cpus` integer;