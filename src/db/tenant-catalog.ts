// Reviewed legacy table dispositions. NULL on an expanding row is never permission to share.
export const LEGACY_TENANT_TABLES = [
  "active_topics", "auth_credentials", "auth_pin", "auth_sessions", "chat_conversations", "chat_messages",
  "contacts", "context_builder_indexed_items", "context_builder_runs", "context_corrections", "daily_reports",
  "disabled_skills", "email_accounts", "enabled_skills", "extractions", "feedback_events", "ingest_drops",
  "newsletter_sender_rules", "note_loads", "note_revisions", "notes", "notification_reads",
  "pipeline_run_steps", "pipeline_runs", "prompt_versions", "push_subscriptions", "question_events", "questions", "raw_items",
  "report_actions", "report_audio", "rss_feeds", "run_candidates", "skill_executions", "source_daily_scores",
  "source_quality", "user_settings",
] as const;

// Created after the legacy inventory and gated from the moment of creation.
export const SCOPED_TENANT_TABLES = ["audio_generation_jobs", "audio_provider_attempts", "beta_access_grants", "imap_mailbox_checkpoints", "jobs", "model_usage", "run_provider_attempts"] as const;

export const CURRENT_PLATFORM_TABLES = ["brave_daily_usage", "launch_signups"] as const;

export const IDENTITY_TABLES = ["users"] as const;
