export interface WorkflowContext {
  workflow_id: string | null;
  workflow_phase: string | null;
  step_number: number | null;
  step_title: string | null;
  business_use_case: string | null;
  run_id: string | null;
  project_name: string | null;
}

export interface AnalyticsConfig {
  schemaVersion: string;
  retainRawEvents: boolean;
  rawPayloadMaxBytes: number;
  toolResponseMaxBytes: number;
  summaryTextMaxLength: number;
  resultExcerptMaxLength: number;
  redactionPatterns: RegExp[];
}

export interface GitSnapshot {
  is_git_repo: boolean;
  status_ok: boolean;
  status_output?: string;
  status_porcelain?: string;
  diff_name_status?: string;
  diff_cached_name_status?: string;
  untracked_files?: string;
}

export interface RawHookRecord {
  schema_version: string;
  event_type: string;
  session_id: string | null;
  turn_id: string | null;
  tool_use_id: string | null;
  timestamp: string;
  received_at: string;
  hook_event_name: string;
  workflow: WorkflowContext;
  validation: {
    valid: boolean;
    warnings: string[];
  };
  observed: Record<string, unknown>;
  payload: unknown;
}
