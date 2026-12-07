PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`status` text DEFAULT 'backlog' NOT NULL,
	`priority` text DEFAULT 'medium' NOT NULL,
	`parent_id` text,
	`assignee_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`due_at` text,
	`reminder_minutes` integer,
	`progress` integer DEFAULT 0 NOT NULL,
	`completed_at` text,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assignee_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`parent_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tasks_status_chk" CHECK("status" in ('backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled')),
	CONSTRAINT "tasks_priority_chk" CHECK("priority" in ('low', 'medium', 'high', 'urgent')),
	CONSTRAINT "tasks_progress_chk" CHECK("progress" between 0 and 100),
	CONSTRAINT "tasks_progress_done_chk" CHECK("status" != 'done' OR "progress" = 100),
	CONSTRAINT "tasks_title_chk" CHECK(length("title") between 1 and 300),
	CONSTRAINT "tasks_description_chk" CHECK("description" is null or length("description") <= 5000),
	CONSTRAINT "tasks_reminder_chk" CHECK("reminder_minutes" is null OR ("reminder_minutes" >= 0 AND "reminder_minutes" <= 10080)),
	CONSTRAINT "tasks_due_at_utc_chk" CHECK("due_at" is null OR ("due_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z' AND length("due_at") between 21 and 32)),
	CONSTRAINT "tasks_completed_at_utc_chk" CHECK("completed_at" is null OR ("completed_at" glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*Z' AND length("completed_at") between 21 and 32))
);
--> statement-breakpoint
INSERT INTO `__new_tasks`("id", "owner_user_id", "title", "description", "status", "priority", "parent_id", "assignee_id", "created_at", "updated_at", "due_at", "reminder_minutes", "progress", "completed_at") SELECT "id", "owner_user_id", "title", "description", "status", "priority", "parent_id", "assignee_id", "created_at", "updated_at", "due_at", "reminder_minutes", "progress", "completed_at" FROM `tasks`;--> statement-breakpoint
DROP TABLE `tasks`;--> statement-breakpoint
ALTER TABLE `__new_tasks` RENAME TO `tasks`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `tasks_owner_due_priority_idx` ON `tasks` (`owner_user_id`,`due_at`,`priority`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_owner_status_idx` ON `tasks` (`owner_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `tasks_assignee_idx` ON `tasks` (`assignee_id`,`status`);--> statement-breakpoint
CREATE INDEX `tasks_parent_idx` ON `tasks` (`parent_id`,`status`);