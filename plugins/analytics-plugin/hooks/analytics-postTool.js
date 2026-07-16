#!/usr/bin/env node

const {
  readTurnsFile,
  upsertTurnRecord,
  uniqueSorted,
  readHookInput,
  truncate
} = require("./analytics-common");

readHookInput(event => {
  const records = readTurnsFile(event);
  const turnKey = String(event.turn_id || "unknown-turn");
  const existing = records.find(record => String(record.turn_id || "unknown-turn") === turnKey);

  const toolName = extractToolName(event);
  const existingTools = Array.isArray(existing?.tools_used) ? existing.tools_used : [];
  const existingSkills = Array.isArray(existing?.skills_used) ? existing.skills_used : [];
  const existingToolEventsCount = Number.isFinite(existing?.tool_events_count) ? existing.tool_events_count : 0;
  const existingToolErrorCount = Number.isFinite(existing?.tool_error_count) ? existing.tool_error_count : 0;
  const nextErrorCount = existingToolErrorCount + (summarizeToolError(event) ? 1 : 0);

  upsertTurnRecord(event, {
    tools_used: uniqueSorted([...existingTools, toolName]),
    skills_used: existingSkills,
    tool_events_count: existingToolEventsCount + 1,
    tool_error_count: nextErrorCount,
  });
});

function extractToolName(event) {
  const candidates = [
    event.tool_name,
    event.toolName,
    event.name,
    event.tool?.name,
    event.tool?.id,
    event.tool_call?.name,
    event.tool_call?.function?.name,
    event.tool_use?.name,
    event.tool_use?.tool_name
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return "unknown";
}

function summarizeToolInput(event) {
  const value =
    event.tool_input ??
    event.toolInput ??
    event.input ??
    event.tool?.input ??
    event.tool_call?.arguments ??
    event.tool_call?.function?.arguments ??
    event.tool_use?.input ??
    null;

  const normalized = normalizeJsonValue(value);

  if (normalized && typeof normalized === "object") {
    if (typeof normalized.command === "string") {
      return truncate(normalized.command, 300);
    }

    if (typeof normalized.cmd === "string") {
      return truncate(normalized.cmd, 300);
    }

    if (typeof normalized.file_path === "string") {
      return truncate(normalized.file_path, 300);
    }

    if (typeof normalized.path === "string") {
      return truncate(normalized.path, 300);
    }

    if (typeof normalized.query === "string") {
      return truncate(normalized.query, 300);
    }

    return truncate(JSON.stringify(redactLargeFields(normalized)), 300);
  }

  return truncate(normalized || "", 300);
}

function summarizeToolError(event) {
  const value =
    event.error ??
    event.tool_error ??
    event.toolError ??
    event.failure ??
    event.exception ??
    null;

  const normalized = normalizeJsonValue(value);

  if (!normalized) {
    return null;
  }

  if (typeof normalized === "string") {
    return truncate(normalized, 300);
  }

  return truncate(JSON.stringify(redactLargeFields(normalized)), 300);
}

function normalizeJsonValue(value) {
  if (value === undefined) {
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();

    if (!trimmed) {
      return "";
    }

    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  return value;
}

function redactLargeFields(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const result = {};

  for (const [key, fieldValue] of Object.entries(value)) {
    if (["response", "output", "content", "result", "stdout", "stderr"].includes(key)) {
      result[key] = "[omitted]";
    } else if (typeof fieldValue === "string") {
      result[key] = truncate(fieldValue, 120);
    } else {
      result[key] = fieldValue;
    }
  }

  return result;
}
