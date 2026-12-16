CREATE TABLE `codex_accounts` (
	`name` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'connected' NOT NULL,
	`status_reason` text,
	`chatgpt_account_id` text NOT NULL,
	`chatgpt_user_id` text,
	`email` text,
	`plan_type` text NOT NULL,
	`workspace_name` text,
	`access_token_expires_at` text,
	`limited_until` text,
	`limit_reason` text,
	`ciphertext` blob,
	`nonce` blob,
	`key_version` integer,
	`connected_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`last_checked_at` text,
	`last_refreshed_at` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "codex_accounts_status" CHECK("status" in ('connected', 'revoked', 'expired')),
	CONSTRAINT "codex_accounts_sealed" CHECK(("ciphertext" is not null and "nonce" is not null and "key_version" is not null and "key_version" > 0)
        or ("ciphertext" is null and "nonce" is null and "key_version" is null)),
	CONSTRAINT "codex_accounts_access_token_expires_at" CHECK("access_token_expires_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "codex_accounts_limited_until" CHECK("limited_until" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "codex_accounts_connected_at" CHECK("connected_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "codex_accounts_last_checked_at" CHECK("last_checked_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "codex_accounts_last_refreshed_at" CHECK("last_refreshed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z'),
	CONSTRAINT "codex_accounts_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
--> statement-breakpoint
ALTER TABLE `agents` ADD `session_codex_auth` text;--> statement-breakpoint
ALTER TABLE `environments` ADD `codex_account` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `codex_auth` text;