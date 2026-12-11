ALTER TABLE `asset_files` ADD `content_hash` text;--> statement-breakpoint
CREATE INDEX `asset_files_content_hash_idx` ON `asset_files` (`content_hash`);