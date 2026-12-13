CREATE TABLE `credential_renewals` (
	`credential` text PRIMARY KEY NOT NULL,
	`day` integer NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	CONSTRAINT "credential_renewals_day" CHECK("day" between 1 and 31),
	CONSTRAINT "credential_renewals_updated_at" CHECK("updated_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z')
) STRICT;
