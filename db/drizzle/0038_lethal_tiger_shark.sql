PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_secrets` (
	`env_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`connector` text,
	`ciphertext` blob,
	`nonce` blob,
	`key_version` integer,
	PRIMARY KEY(`env_id`, `name`),
	FOREIGN KEY (`env_id`) REFERENCES `environments`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "secrets_name" CHECK("name" glob '[A-Za-z_]*' and "name" not glob '*[^A-Za-z0-9_]*'),
	CONSTRAINT "secrets_kind" CHECK("kind" in ('value', 'plain', 'connector')),
	CONSTRAINT "secrets_shape" CHECK(("kind" in ('value', 'plain') and "connector" is null
          and "ciphertext" is not null and "nonce" is not null and "key_version" is not null)
        or ("kind" = 'connector' and "connector" is not null and "connector" <> ''
          and "ciphertext" is null and "nonce" is null and "key_version" is null)),
	CONSTRAINT "secrets_key_version" CHECK("key_version" > 0)
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_secrets`("env_id", "name", "kind", "connector", "ciphertext", "nonce", "key_version") SELECT "env_id", "name", "kind", "connector", "ciphertext", "nonce", "key_version" FROM `secrets`;--> statement-breakpoint
DROP TABLE `secrets`;--> statement-breakpoint
ALTER TABLE `__new_secrets` RENAME TO `secrets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;