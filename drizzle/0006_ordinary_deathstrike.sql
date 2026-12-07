CREATE TABLE `task_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`author_user_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`author_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "task_notes_content_chk" CHECK(length("content") between 1 and 10000)
);
--> statement-breakpoint
CREATE INDEX `task_notes_task_idx` ON `task_notes` (`task_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `task_notes_author_idx` ON `task_notes` (`author_user_id`,`task_id`);--> statement-breakpoint
CREATE TABLE `tasks` (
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
	FOREIGN KEY (`parent_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`assignee_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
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
CREATE INDEX `tasks_owner_due_priority_idx` ON `tasks` (`owner_user_id`,`due_at`,`priority`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_owner_status_idx` ON `tasks` (`owner_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `tasks_assignee_idx` ON `tasks` (`assignee_id`,`status`);--> statement-breakpoint
CREATE INDEX `tasks_parent_idx` ON `tasks` (`parent_id`,`status`);