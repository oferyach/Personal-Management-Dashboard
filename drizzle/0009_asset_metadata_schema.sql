CREATE TABLE `asset_files` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`kind` text NOT NULL,
	`storage_path` text NOT NULL,
	`mime_type` text DEFAULT '' NOT NULL,
	`byte_size` integer DEFAULT 0 NOT NULL,
	`file_created_at` text,
	`file_modified_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asset_files_kind_chk" CHECK("asset_files"."kind" in ('original', 'thumbnail', 'preview', 'video_preview')),
	CONSTRAINT "asset_files_byte_size_chk" CHECK("asset_files"."byte_size" >= 0)
);
--> statement-breakpoint
CREATE INDEX `asset_files_asset_idx` ON `asset_files` (`asset_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `asset_files_asset_kind_unique` ON `asset_files` (`asset_id`,`kind`);--> statement-breakpoint
CREATE TABLE `asset_metadata_extracted` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`format` text,
	`mime_type` text,
	`byte_size` integer,
	`width` integer,
	`height` integer,
	`duration_ms` integer,
	`captured_at` text,
	`extractor` text,
	`extracted_at` text,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asset_metadata_extracted_dimensions_chk" CHECK(("asset_metadata_extracted"."width" is null or "asset_metadata_extracted"."width" > 0) and ("asset_metadata_extracted"."height" is null or "asset_metadata_extracted"."height" > 0)),
	CONSTRAINT "asset_metadata_extracted_duration_chk" CHECK("asset_metadata_extracted"."duration_ms" is null or "asset_metadata_extracted"."duration_ms" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `asset_metadata_extracted_asset_unique` ON `asset_metadata_extracted` (`asset_id`);--> statement-breakpoint
CREATE TABLE `asset_metadata_provider` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`remote_name` text,
	`remote_size_bytes` integer,
	`remote_created_at` text,
	`remote_modified_at` text,
	`remote_etag` text,
	`category` text,
	`fetched_at` text,
	FOREIGN KEY (`source_id`) REFERENCES `asset_sources`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asset_metadata_provider_size_chk" CHECK("asset_metadata_provider"."remote_size_bytes" is null or "asset_metadata_provider"."remote_size_bytes" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `asset_metadata_provider_source_unique` ON `asset_metadata_provider` (`source_id`);--> statement-breakpoint
CREATE TABLE `asset_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`provider` text NOT NULL,
	`account_id` text,
	`remote_id` text,
	`remote_path` text DEFAULT '' NOT NULL,
	`sync_state` text DEFAULT 'pending' NOT NULL,
	`last_synced_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asset_sources_provider_chk" CHECK("asset_sources"."provider" in ('local', 'onedrive')),
	CONSTRAINT "asset_sources_sync_state_chk" CHECK("asset_sources"."sync_state" in ('pending', 'synced', 'conflict', 'removed')),
	CONSTRAINT "asset_sources_remote_requires_account_chk" CHECK("asset_sources"."remote_id" is null or "asset_sources"."account_id" is not null)
);
--> statement-breakpoint
CREATE INDEX `asset_sources_asset_idx` ON `asset_sources` (`asset_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `asset_sources_provider_remote_unique` ON `asset_sources` (`provider`,`account_id`,`remote_id`) WHERE "asset_sources"."remote_id" is not null;--> statement-breakpoint
CREATE TABLE `assets` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`kind` text DEFAULT 'other' NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`original_filename` text DEFAULT '' NOT NULL,
	`description` text,
	`notes` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assets_kind_chk" CHECK("assets"."kind" in ('image', 'video', 'other')),
	CONSTRAINT "assets_status_chk" CHECK("assets"."status" in ('pending', 'indexed', 'failed', 'unsupported')),
	CONSTRAINT "assets_name_chk" CHECK(length("assets"."name") <= 300)
);
--> statement-breakpoint
CREATE INDEX `assets_owner_created_idx` ON `assets` (`owner_user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `assets_status_idx` ON `assets` (`status`);--> statement-breakpoint
CREATE TABLE `collection_items` (
	`id` text PRIMARY KEY NOT NULL,
	`collection_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`added_at` text NOT NULL,
	FOREIGN KEY (`collection_id`) REFERENCES `collections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `collection_items_asset_idx` ON `collection_items` (`asset_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collection_items_collection_asset_unique` ON `collection_items` (`collection_id`,`asset_id`);--> statement-breakpoint
CREATE TABLE `collections` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "collections_name_chk" CHECK(length("collections"."name") between 1 and 200)
);
--> statement-breakpoint
CREATE INDEX `collections_owner_idx` ON `collections` (`owner_user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `collections_owner_name_unique` ON `collections` (`owner_user_id`,`name`);