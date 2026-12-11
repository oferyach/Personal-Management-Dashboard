CREATE TABLE `asset_project_links` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`project_id` text NOT NULL,
	`owner_user_id` text NOT NULL,
	`linked_by` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`linked_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `asset_project_links_unique` ON `asset_project_links` (`asset_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `asset_project_links_project_idx` ON `asset_project_links` (`project_id`,`asset_id`);--> statement-breakpoint
CREATE INDEX `asset_project_links_asset_idx` ON `asset_project_links` (`asset_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `asset_project_links_owner_idx` ON `asset_project_links` (`owner_user_id`,`project_id`);