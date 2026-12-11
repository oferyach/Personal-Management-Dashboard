ALTER TABLE `events` ADD `reminder_disabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `reminder_disabled` integer DEFAULT false NOT NULL;