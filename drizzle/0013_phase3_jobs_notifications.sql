CREATE TABLE `job_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`attempt` integer NOT NULL,
	`state` text NOT NULL,
	`worker_id` text,
	`error` text,
	`started_at` text NOT NULL,
	`finished_at` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "job_runs_state_chk" CHECK("job_runs"."state" in ('running','succeeded','failed','abandoned'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `job_runs_job_attempt_unique` ON `job_runs` (`job_id`,`attempt`);--> statement-breakpoint
CREATE INDEX `job_runs_job_idx` ON `job_runs` (`job_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`type` text NOT NULL,
	`state` text DEFAULT 'queued' NOT NULL,
	`payload` text DEFAULT '{}' NOT NULL,
	`dedupe_key` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 5 NOT NULL,
	`run_after` text NOT NULL,
	`lease_expires_at` text,
	`locked_by` text,
	`last_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`started_at` text,
	`finished_at` text,
	CONSTRAINT "jobs_state_chk" CHECK("jobs"."state" in ('queued','running','succeeded','failed','cancelled')),
	CONSTRAINT "jobs_type_chk" CHECK("jobs"."type" in ('reminder.deliver','reminder.plan','reminder.overdue_digest')),
	CONSTRAINT "jobs_attempts_chk" CHECK("jobs"."attempts" >= 0 AND "jobs"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE INDEX `jobs_due_idx` ON `jobs` (`state`,`run_after`);--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_dedupe_unique` ON `jobs` (`type`,`dedupe_key`) WHERE "jobs"."dedupe_key" is not null AND "jobs"."state" in ('queued','running');--> statement-breakpoint
CREATE TABLE `reminder_schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`occurrence_key` text,
	`fire_at` text NOT NULL,
	`offset_minutes` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`job_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`sent_at` text,
	`cancelled_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "reminder_subject_chk" CHECK("reminder_schedules"."subject_type" in ('event','task','project')),
	CONSTRAINT "reminder_status_chk" CHECK("reminder_schedules"."status" in ('pending','sent','cancelled','failed')),
	CONSTRAINT "reminder_offset_chk" CHECK("reminder_schedules"."offset_minutes" >= -10080 AND "reminder_schedules"."offset_minutes" <= 10080)
);
--> statement-breakpoint
CREATE INDEX `reminder_due_idx` ON `reminder_schedules` (`status`,`fire_at`);--> statement-breakpoint
CREATE INDEX `reminder_subject_idx` ON `reminder_schedules` (`user_id`,`subject_type`,`subject_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `reminder_unique_pending` ON `reminder_schedules` (`subject_type`,`subject_id`,`occurrence_key`,`offset_minutes`,`fire_at`) WHERE "reminder_schedules"."status" in ('pending','sent');--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`job_type` text NOT NULL,
	`interval_seconds` integer NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`next_run_at` text NOT NULL,
	`last_run_at` text,
	`last_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "schedules_type_chk" CHECK("schedules"."job_type" in ('reminder.plan','reminder.overdue_digest')),
	CONSTRAINT "schedules_interval_chk" CHECK("schedules"."interval_seconds" >= 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `schedules_name_unique` ON `schedules` (`name`);--> statement-breakpoint
CREATE INDEX `schedules_due_idx` ON `schedules` (`enabled`,`next_run_at`);--> statement-breakpoint
CREATE TABLE `worker_locks` (
	`id` text PRIMARY KEY NOT NULL,
	`worker_id` text NOT NULL,
	`heartbeat_at` text NOT NULL,
	`started_at` text NOT NULL,
	`pid` integer,
	CONSTRAINT "worker_locks_singleton_chk" CHECK("worker_locks"."id" = 'default')
);
--> statement-breakpoint
CREATE TABLE `email_delivery_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text,
	`reminder_schedule_id` text,
	`recipient` text NOT NULL,
	`subject` text NOT NULL,
	`state` text NOT NULL,
	`error` text,
	`message_ids` text,
	`created_at` text NOT NULL,
	CONSTRAINT "delivery_state_chk" CHECK("email_delivery_attempts"."state" in ('sent','failed','skipped'))
);
--> statement-breakpoint
CREATE INDEX `delivery_created_idx` ON `email_delivery_attempts` (`created_at`);--> statement-breakpoint
CREATE INDEX `delivery_reminder_idx` ON `email_delivery_attempts` (`reminder_schedule_id`);--> statement-breakpoint
CREATE INDEX `delivery_failure_idx` ON `email_delivery_attempts` (`state`,`created_at`);--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`title_key` text NOT NULL,
	`body_key` text,
	`params` text DEFAULT '{}' NOT NULL,
	`subject_type` text,
	`subject_id` text,
	`delivery_attempt_id` text,
	`dedupe_key` text NOT NULL,
	`read_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "notifications_kind_chk" CHECK("notifications"."kind" in ('reminder_due','overdue_digest','task_assigned')),
	CONSTRAINT "notifications_subject_chk" CHECK("notifications"."subject_type" is null OR "notifications"."subject_type" in ('event','task','project','asset'))
);
--> statement-breakpoint
CREATE INDEX `notifications_user_idx` ON `notifications` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_unread_idx` ON `notifications` (`user_id`,`read_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_dedupe_unique` ON `notifications` (`user_id`,`dedupe_key`);