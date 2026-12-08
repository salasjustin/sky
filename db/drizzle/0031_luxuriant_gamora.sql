PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_claude_weights` (
	`credential` text PRIMARY KEY NOT NULL,
	`weight` integer NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "claude_weights_weight" CHECK("weight" between 1 and 100),
	CONSTRAINT "claude_weights_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "claude_weights_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_claude_weights`("credential", "weight", "created_at", "updated_at") SELECT "credential", "weight", "created_at", "created_at" FROM `claude_weights`;--> statement-breakpoint
DROP TABLE `claude_weights`;--> statement-breakpoint
ALTER TABLE `__new_claude_weights` RENAME TO `claude_weights`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_environments` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`repo` text NOT NULL,
	`setup` text NOT NULL,
	`refresh` text DEFAULT '' NOT NULL,
	`base` text,
	`status` text NOT NULL,
	`status_changed_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`sprite_name` text NOT NULL,
	`checkpoint_id` text,
	`concurrency` integer DEFAULT 3 NOT NULL,
	`approval_policy` text DEFAULT '[]' NOT NULL,
	`auto_approve` text DEFAULT '{"defaults":true,"commands":[]}' NOT NULL,
	`claude_credential` text,
	`claude_pool` text,
	`claude_fallback` text DEFAULT 'api-key' NOT NULL,
	`runtime` text,
	`owner` text,
	`health` text,
	`health_error` text,
	`health_at` text,
	`webhook_id` text,
	`failure_step` text,
	`failure_stderr` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`webhook_id`) REFERENCES `webhooks`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "environments_status" CHECK("status" in ('provisioning', 'ready', 'failed')),
	CONSTRAINT "environments_concurrency" CHECK("concurrency" > 0),
	CONSTRAINT "environments_approval_policy" CHECK(json_type("approval_policy") = 'array'),
	CONSTRAINT "environments_auto_approve" CHECK(json_type("auto_approve") = 'object'),
	CONSTRAINT "environments_failure_step" CHECK("failure_step" in ('create', 'clone', 'setup', 'checkpoint')),
	CONSTRAINT "environments_failure_stderr" CHECK(length("failure_stderr") <= 4000),
	CONSTRAINT "environments_created_at" CHECK("created_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "environments_status_changed_at" CHECK("status_changed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_environments`("id", "name", "repo", "setup", "refresh", "base", "status", "status_changed_at", "sprite_name", "checkpoint_id", "concurrency", "approval_policy", "auto_approve", "claude_credential", "claude_pool", "claude_fallback", "runtime", "owner", "health", "health_error", "health_at", "webhook_id", "failure_step", "failure_stderr", "created_at") SELECT "id", "name", "repo", "setup", "refresh", "base", "status", "created_at", "sprite_name", "checkpoint_id", "concurrency", "approval_policy", "auto_approve", "claude_credential", "claude_pool", "claude_fallback", "runtime", "owner", "health", "health_error", "health_at", "webhook_id", "failure_step", "failure_stderr", "created_at" FROM `environments`;--> statement-breakpoint
DROP TABLE `environments`;--> statement-breakpoint
ALTER TABLE `__new_environments` RENAME TO `environments`;--> statement-breakpoint
CREATE UNIQUE INDEX `environments_name` ON `environments` (`name`);