CREATE TABLE `event_occurrence_exceptions` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`wall` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "exception_wall_shape_chk" CHECK("wall" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]')
);
--> statement-breakpoint
CREATE INDEX `event_occurrence_exceptions_event_idx` ON `event_occurrence_exceptions` (`event_id`,`wall`);--> statement-breakpoint
CREATE UNIQUE INDEX `event_occurrence_exceptions_event_wall_unq` ON `event_occurrence_exceptions` (`event_id`,`wall`);--> statement-breakpoint
CREATE TABLE `event_recurrence_rules` (
	`event_id` text PRIMARY KEY NOT NULL,
	`rule` text NOT NULL,
	`timezone` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "recurrence_rule_shape_chk" CHECK("rule" glob 'FREQ=*' and length("rule") between 1 and 500),
	CONSTRAINT "recurrence_timezone_chk" CHECK(length("timezone") between 1 and 64)
);
