CREATE TABLE `project_members` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`user_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`added_by` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`added_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_members_unique` ON `project_members` (`project_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `project_members_project_idx` ON `project_members` (`project_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `project_members_owner_idx` ON `project_members` (`owner_user_id`,`project_id`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`name` text NOT NULL,
	`name_normalized` text NOT NULL,
	`description` text,
	`status` text DEFAULT 'active' NOT NULL,
	`start_at` text,
	`target_at` text,
	`progress_mode` text DEFAULT 'manual' NOT NULL,
	`manual_progress` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "projects_status_chk" CHECK("status" in ('active', 'paused', 'completed', 'cancelled')),
	CONSTRAINT "projects_progress_mode_chk" CHECK("progress_mode" in ('manual', 'computed')),
	CONSTRAINT "projects_manual_progress_chk" CHECK("manual_progress" between 0 and 100),
	CONSTRAINT "projects_name_chk" CHECK(length("name") between 1 and 200),
	CONSTRAINT "projects_description_chk" CHECK("description" is null or length("description") <= 5000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_owner_name_unique` ON `projects` (`owner_user_id`,`name_normalized`);--> statement-breakpoint
CREATE INDEX `projects_owner_status_idx` ON `projects` (`owner_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `projects_owner_target_idx` ON `projects` (`owner_user_id`,`target_at`);--> statement-breakpoint
ALTER TABLE `tasks` ADD `project_id` text REFERENCES projects(id);