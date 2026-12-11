PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_asset_metadata_extracted` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_id` text NOT NULL,
	`format` text,
	`mime_type` text,
	`byte_size` integer,
	`width` integer,
	`height` integer,
	`orientation` integer,
	`duration_ms` integer,
	`captured_at` text,
	`extractor` text,
	`extracted_at` text,
	FOREIGN KEY (`asset_id`) REFERENCES `assets`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "asset_metadata_extracted_dimensions_chk" CHECK(("__new_asset_metadata_extracted"."width" is null or "__new_asset_metadata_extracted"."width" > 0) and ("__new_asset_metadata_extracted"."height" is null or "__new_asset_metadata_extracted"."height" > 0)),
	CONSTRAINT "asset_metadata_extracted_duration_chk" CHECK("__new_asset_metadata_extracted"."duration_ms" is null or "__new_asset_metadata_extracted"."duration_ms" >= 0),
	CONSTRAINT "asset_metadata_extracted_orientation_chk" CHECK("__new_asset_metadata_extracted"."orientation" is null or ("__new_asset_metadata_extracted"."orientation" >= 1 and "__new_asset_metadata_extracted"."orientation" <= 8))
);
--> statement-breakpoint
-- `orientation` is deliberately absent here: it does not exist on the table being
-- copied from, so it is the one column the copy leaves to its default of NULL.
INSERT INTO `__new_asset_metadata_extracted`("id", "asset_id", "format", "mime_type", "byte_size", "width", "height", "duration_ms", "captured_at", "extractor", "extracted_at") SELECT "id", "asset_id", "format", "mime_type", "byte_size", "width", "height", "duration_ms", "captured_at", "extractor", "extracted_at" FROM `asset_metadata_extracted`;--> statement-breakpoint
DROP TABLE `asset_metadata_extracted`;--> statement-breakpoint
ALTER TABLE `__new_asset_metadata_extracted` RENAME TO `asset_metadata_extracted`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `asset_metadata_extracted_asset_unique` ON `asset_metadata_extracted` (`asset_id`);