CREATE TABLE `mcp_demo_runs` (
	`preset` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`status` text NOT NULL,
	`deadline_at` integer NOT NULL,
	`result_json` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_demo_runs_run_id_unique` ON `mcp_demo_runs` (`run_id`);
--> statement-breakpoint
CREATE TABLE `mcp_bridge_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`step` integer NOT NULL,
	`op` text NOT NULL,
	`payload_json` text NOT NULL,
	`status` text NOT NULL,
	`result_json` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mcp_bridge_jobs_queue` ON `mcp_bridge_jobs` (`status`, `created_at`, `step`);
--> statement-breakpoint
CREATE INDEX `mcp_bridge_jobs_run` ON `mcp_bridge_jobs` (`run_id`);
