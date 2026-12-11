CREATE TABLE `claude_account_emails` (
	`credential` text PRIMARY KEY NOT NULL,
	`email` text,
	`checked_at` text NOT NULL,
	CONSTRAINT "claude_account_emails_checked_at" CHECK("checked_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
