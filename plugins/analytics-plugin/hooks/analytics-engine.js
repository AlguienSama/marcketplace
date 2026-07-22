// @ts-check

const fs = require("fs");
const path = require("path");

function buildDerivedRecords(rawEvents, options) {
  const orderedEvents = Array.isArray(rawEvents)
    ? rawEvents.slice().sort(compareRawEvents)
    : [];
  const dedupedEvents = dedupeEvents(orderedEvents);
  const turns = groupByTurn(dedupedEvents);
  const turnRecords = Array.from(turns.values())
    .map(events => buildTurnSummary(events, options))
    .sort(compareTurnRecords);
  const sessionSummary = buildSessionSummary(turnRecords, {
    config: options.config,
    workflow: options.workflow,
    sessionSummaryTurnId: options.sessionSummaryTurnId
  });

  return [...turnRecords, sessionSummary];
}

function compareRawEvents(left, right) {
  const leftTimestamp = String(left?.timestamp || "");
  const rightTimestamp = String(right?.timestamp || "");
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp.localeCompare(rightTimestamp);
  }

  return getEventPriority(left?.event_type) - getEventPriority(right?.event_type);
}

function getEventPriority(eventType) {
  switch (eventType) {
    case "UserPromptSubmit":
      return 0;
    case "PreToolUse":
      return 1;
    case "SubagentStart":
      return 2;
    case "PostToolUse":
      return 3;
    case "SubagentStop":
      return 4;
    case "Stop":
      return 5;
    default:
      return 10;
  }
}

function dedupeEvents(events) {
  const seen = new Set();
  const deduped = [];

  for (const event of events) {
    const key = [
      event?.event_type || "",
      event?.turn_id || "",
      event?.tool_use_id || "",
      event?.timestamp || "",
      JSON.stringify(event?.payload || null)
    ].join("::");

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    deduped.push(event);
  }

  return deduped;
}

function groupByTurn(events) {
  const map = new Map();

  for (const event of events) {
    const turnId = typeof event?.turn_id === "string" && event.turn_id.trim() ? event.turn_id.trim() : "unknown-turn";
    const existing = map.get(turnId) || [];
    existing.push(event);
    map.set(turnId, existing);
  }

  return map;
}

function compareTurnRecords(left, right) {
  return String(left?.started_at || "").localeCompare(String(right?.started_at || "")) || String(left?.turn_id || "").localeCompare(String(right?.turn_id || ""));
}

function buildTurnSummary(events, options) {
  const config = options.config;
  const firstEvent = events[0] || {};
  const userPromptEvent = events.find(event => event.event_type === "UserPromptSubmit") || null;
  const stopEvent = findLastEvent(events, "Stop");
  const workflow = mergeWorkflowContexts(options.workflow, firstEvent.workflow, userPromptEvent?.workflow, stopEvent?.workflow);
  const transcriptPath = firstNonEmpty(
    stopEvent?.payload?.transcript_path,
    userPromptEvent?.payload?.transcript_path,
    firstEvent?.payload?.transcript_path
  );
  const transcript = readTranscript(transcriptPath);
  const transcriptSlice = getRelevantTranscript(transcript, firstEvent.turn_id || userPromptEvent?.turn_id || stopEvent?.turn_id || null);
  const prompt = extractPromptFromRawEvent(userPromptEvent);
  const promptSkill = extractPromptSkill(prompt);
  const toolCommands = buildToolCommands(events, config);
  const validations = buildValidationSummary(toolCommands, config);
  const tokens = inferTokenUsage(stopEvent, transcriptSlice);
  const lastAssistantMessage = inferLastAssistantMessage(stopEvent, transcriptSlice, config);
  const approximations = [];
  const resolvedProjectName = workflow.project_name || path.basename(firstEvent.payload?.cwd || firstEvent.observed?.cwd || process.cwd());
  if (!workflow.project_name && resolvedProjectName) {
    approximations.push(createApproximation("project_name", resolvedProjectName, "cwd_basename", "medium"));
  }
  const artifacts = buildArtifacts(events, approximations);
  const activities = buildActivities({
    prompt,
    toolCommands,
    validations,
    artifacts,
    lastAssistantMessage,
    approximations
  });
  const toolErrors = toolCommands.filter(command => command.status === "failed" || command.error).length;
  const toolEventCount = events.filter(event => event.event_type === "PreToolUse" || event.event_type === "PostToolUse").length;
  const subagentEventCount = events.filter(event => event.event_type === "SubagentStart" || event.event_type === "SubagentStop").length;
  const startedAt = firstNonEmpty(userPromptEvent?.timestamp, firstEvent?.timestamp);
  const endedAt = firstNonEmpty(stopEvent?.timestamp, findLastEvent(events)?.timestamp);
  const durationMs = computeDurationMs(startedAt, endedAt);
  const reasoningEffort = firstNonEmpty(
    userPromptEvent?.payload?.reasoning_effort,
    stopEvent?.payload?.reasoning_effort,
    inferReasoningEffort(transcriptSlice)
  );
  const model = firstNonEmpty(
    userPromptEvent?.payload?.model,
    stopEvent?.payload?.model,
    inferModel(transcriptSlice)
  );
  const permissionMode = firstNonEmpty(
    userPromptEvent?.payload?.permission_mode,
    stopEvent?.payload?.permission_mode
  );
  const stopHookActive = stopEvent?.payload?.stop_hook_active === true;
  const limitations = detectLimitations(lastAssistantMessage, toolCommands);
  const warnings = detectWarnings(events, lastAssistantMessage);
  const gitBefore = userPromptEvent?.observed?.git_snapshot || null;
  const gitAfter = stopEvent?.observed?.git_snapshot || null;
  const gitArtifacts = mergeGitArtifacts(artifacts, gitBefore, gitAfter);
  const skillsUsed = uniqueSorted([
    ...extractSkillNames(events),
    ...promptSkill.skills_used
  ]);
  const rawEventsPath = firstNonEmpty(firstEvent?.observed?.raw_events_path, stopEvent?.observed?.raw_events_path) || null;
  const rawEventBytes = events.reduce((total, event) => total + getApproxObjectBytes(event), 0);
  const summaryBytes = getApproxObjectBytes({
    prompt,
    activities,
    result: {
      lastAssistantMessage
    },
    validations,
    toolCommands
  });

  const record = {
    schema_version: config.schemaVersion,
    record_type: "turn_summary",
    session_id: firstEvent.session_id || null,
    turn_id: firstEvent.turn_id || null,
    cwd: firstEvent.payload?.cwd || firstEvent.observed?.cwd || null,
    project_name: resolvedProjectName,

    workflow: {
      workflow_id: workflow.workflow_id || null,
      workflow_phase: workflow.workflow_phase || null,
      step_number: toNumberOrNull(workflow.step_number),
      step_title: workflow.step_title || null,
      business_use_case: workflow.business_use_case || null,
      run_id: workflow.run_id || null
    },

    prompt: prompt || null,
    skill_arguments: promptSkill.skill_arguments || null,

    execution: {
      status: deriveExecutionStatus(stopEvent, toolCommands),
      started_at: startedAt,
      ended_at: endedAt,
      duration_ms: durationMs,
      human_intervention_required: limitations.some(item => /manual intervention|intervenci[oó]n manual|no access/i.test(item))
    },

    agent: {
      model: model || null,
      reasoning_effort: reasoningEffort || null,
      permission_mode: permissionMode || null,
      skills_used: skillsUsed
    },

    activities,

    result: {
      summary: summarizeResult(lastAssistantMessage, config),
      last_assistant_message: lastAssistantMessage || null,
      limitations,
      warnings
    },

    artifacts: gitArtifacts,

    validation: validations,

    tools: {
      used: uniqueSorted(toolCommands.map(command => command.tool_name)),
      events_count: toolEventCount,
      calls_count: toolCommands.length,
      errors_count: toolErrors,
      commands: toolCommands
    },

    hook_overhead: {
      raw_events_count: events.length,
      raw_events_bytes: rawEventBytes,
      tool_events_count: toolEventCount,
      tool_calls_count: toolCommands.length,
      subagent_events_count: subagentEventCount,
      summary_bytes: summaryBytes,
      token_overhead_known: false,
      token_overhead: null
    },
    approximations,

    tokens,
    transcript_path: transcriptPath || null,
    raw_events_path: rawEventsPath,

    started_at: startedAt,
    ended_at: endedAt,
    duration_ms: durationMs,
    duration_seconds: durationMs === null ? null : Math.round(durationMs / 1000),
    model: model || null,
    reasoning_effort: reasoningEffort || null,
    permission_mode: permissionMode || null,
    tools_used: uniqueSorted(toolCommands.map(command => command.tool_name)),
    skills_used: skillsUsed,
    tool_events_count: toolEventCount,
    tool_calls_count: toolCommands.length,
    tool_error_count: toolErrors,
    workflow_phase: workflow.workflow_phase || null,
    workflow_phase_source: workflow.workflow_phase ? "workflow_context" : null,
    stop_hook_active: stopHookActive
  };

  if (record.result.summary) {
    approximations.push(createApproximation("result.summary", record.result.summary, "last_assistant_message", "medium"));
  }

  for (const item of record.result.limitations) {
    approximations.push(createApproximation("result.limitations", item, "heuristic_detection", "low"));
  }

  for (const item of record.result.warnings) {
    approximations.push(createApproximation("result.warnings", item, "heuristic_detection", "low"));
  }

  return record;
}

function buildSessionSummary(turnRecords, options) {
  const workflow = options.workflow || {};
  const sessionId = turnRecords[0]?.session_id || null;
  const cwd = turnRecords[0]?.cwd || null;
  const startedAt = turnRecords.length > 0 ? turnRecords[0].started_at : null;
  const endedAt = turnRecords.length > 0 ? turnRecords[turnRecords.length - 1].ended_at : null;
  const elapsedDurationMs = computeDurationMs(startedAt, endedAt);
  const totalDurationMs = sumNumbers(turnRecords.map(record => record.duration_ms));
  const artifacts = mergeArtifactArrays(turnRecords.map(record => record.artifacts));
  const validation = summarizeSessionValidation(turnRecords);
  const tokens = {
    input: sumNullableNumbers(turnRecords.map(record => record.tokens?.input)),
    output: sumNullableNumbers(turnRecords.map(record => record.tokens?.output)),
    total: sumNullableNumbers(turnRecords.map(record => record.tokens?.total)),
    cached_input: sumNullableNumbers(turnRecords.map(record => record.tokens?.cached_input)),
    reasoning: sumNullableNumbers(turnRecords.map(record => record.tokens?.reasoning))
  };
  const hookOverhead = {
    raw_events_count: sumNumbers(turnRecords.map(record => record.hook_overhead?.raw_events_count)),
    raw_events_bytes: sumNumbers(turnRecords.map(record => record.hook_overhead?.raw_events_bytes)),
    tool_events_count: sumNumbers(turnRecords.map(record => record.hook_overhead?.tool_events_count)),
    tool_calls_count: sumNumbers(turnRecords.map(record => record.hook_overhead?.tool_calls_count)),
    subagent_events_count: sumNumbers(turnRecords.map(record => record.hook_overhead?.subagent_events_count)),
    summary_bytes: sumNumbers(turnRecords.map(record => record.hook_overhead?.summary_bytes)),
    token_overhead_known: false,
    token_overhead: null
  };

  return {
    schema_version: options.config.schemaVersion,
    record_type: "session_summary",
    session_id: sessionId,
    turn_id: options.sessionSummaryTurnId,
    cwd,
    project_name: workflow.project_name || turnRecords[0]?.project_name || null,
    turns_count: turnRecords.length,
    completed_turns_count: turnRecords.filter(record => record.execution?.status === "completed").length,
    failed_turns_count: turnRecords.filter(record => record.execution?.status === "failed").length,
    started_at: startedAt,
    ended_at: endedAt,
    duration_ms: totalDurationMs,
    elapsed_duration_ms: elapsedDurationMs,
    idle_duration_ms: elapsedDurationMs === null ? null : Math.max(0, elapsedDurationMs - totalDurationMs),
    models: uniqueSorted(turnRecords.map(record => record.model)),
    reasoning_efforts: uniqueSorted(turnRecords.map(record => record.reasoning_effort)),
    tokens: {
      ...tokens,
      cached_input_percentage: typeof tokens.input === "number" && tokens.input > 0 && typeof tokens.cached_input === "number"
        ? Number(((tokens.cached_input / tokens.input) * 100).toFixed(2))
        : null
    },
    tools_used: uniqueSorted(turnRecords.flatMap(record => record.tools_used || [])),
    skills_used: uniqueSorted(turnRecords.flatMap(record => record.skills_used || [])),
    tool_events_count: sumNumbers(turnRecords.map(record => record.tool_events_count)),
    tool_calls_count: sumNumbers(turnRecords.map(record => record.tool_calls_count)),
    tool_error_count: sumNumbers(turnRecords.map(record => record.tool_error_count)),
    hook_overhead: hookOverhead,
    approximations: buildSessionApproximations(turnRecords),
    artifacts,
    validation,
    result: {
      summary: buildSessionSummaryText(turnRecords),
      limitations: uniqueSorted(turnRecords.flatMap(record => record.result?.limitations || [])),
      warnings: uniqueSorted(turnRecords.flatMap(record => record.result?.warnings || []))
    }
  };
}

function buildToolCommands(events, config) {
  const commandsByKey = new Map();

  for (const event of events) {
    if (event.event_type !== "PreToolUse" && event.event_type !== "PostToolUse") {
      continue;
    }

    const toolName = extractToolName(event);
    const key = event.tool_use_id || `${toolName}:${event.timestamp}:${commandsByKey.size}`;
    const existing = commandsByKey.get(key) || createEmptyToolCommand(key, toolName);
    const normalizedInput = normalizeToolInput(event.payload, config);
    const normalizedResponse = event.event_type === "PostToolUse" ? normalizeToolResponse(event.payload, config) : null;

    if (event.event_type === "PreToolUse") {
      existing.started_at = existing.started_at || event.timestamp;
      existing.command = existing.command || normalizedInput.command || null;
      existing.normalized_input = normalizedInput;
    } else {
      existing.tool_name = toolName;
      existing.command = existing.command || normalizedInput.command || null;
      existing.normalized_input = existing.normalized_input || normalizedInput;
      existing.normalized_response = normalizedResponse;
      existing.ended_at = event.timestamp;
      existing.exit_code = normalizedResponse.exit_code;
      existing.status = normalizedResponse.status;
      existing.error = normalizedResponse.error;
      existing.result_excerpt = normalizedResponse.result_excerpt;
    }

    existing.duration_ms = computeDurationMs(existing.started_at, existing.ended_at);
    commandsByKey.set(key, existing);
  }

  return Array.from(commandsByKey.values()).sort((left, right) => String(left.started_at || "").localeCompare(String(right.started_at || "")));
}

function createEmptyToolCommand(toolUseId, toolName) {
  return {
    tool_use_id: toolUseId,
    tool_name: toolName,
    command: null,
    started_at: null,
    ended_at: null,
    duration_ms: null,
    exit_code: null,
    status: "unknown",
    error: null,
    normalized_input: null,
    normalized_response: null,
    result_excerpt: null
  };
}

function normalizeToolInput(payload, config) {
  const value =
    payload?.tool_input ??
    payload?.toolInput ??
    payload?.input ??
    payload?.tool?.input ??
    payload?.arguments ??
    null;

  const normalized = tryParseJsonValue(value);
  const toolName = extractToolName({ payload });
  const normalizedToolName = toolName.toLowerCase();

  if (normalizedToolName === "bash" || normalizedToolName === "shell_command") {
    const command = normalized?.command || normalized?.cmd || (typeof normalized === "string" ? normalized : null);
    return {
      kind: "command",
      command: truncate(command, config.summaryTextMaxLength),
      raw: normalized
    };
  }

  if (toolName === "apply_patch") {
    const patch = typeof normalized === "string" ? normalized : normalized?.patch || normalized?.input || null;
    return {
      kind: "patch",
      command: truncate(patch, config.summaryTextMaxLength),
      raw: normalized
    };
  }

  if (/^mcp__/i.test(toolName) || payload?.server) {
    return {
      kind: "mcp",
      command: truncate(`${payload?.server || "mcp"}:${payload?.tool || toolName}`, config.summaryTextMaxLength),
      raw: normalized
    };
  }

  return {
    kind: "generic",
    command: extractCommandLikeText(normalized, config.summaryTextMaxLength),
    raw: normalized
  };
}

function normalizeToolResponse(payload, config) {
  const value =
    payload?.tool_response ??
    payload?.toolResponse ??
    payload?.response ??
    payload?.output ??
    payload?.result ??
    null;
  const normalized = tryParseJsonValue(value);
  const exitCode = extractExitCode(payload, normalized);
  const error = extractError(payload, normalized, config);
  const status = deriveToolStatus(payload, exitCode, error);
  const resultExcerpt = extractResultExcerpt(normalized, config);

  return {
    exit_code: exitCode,
    error,
    status,
    result_excerpt: resultExcerpt,
    raw: truncateStructured(normalized, config.toolResponseMaxBytes)
  };
}

function extractToolName(event) {
  const payload = event?.payload || event || {};
  const candidates = [
    payload.tool_name,
    payload.toolName,
    payload.name,
    payload.tool?.name,
    payload.tool_call?.name,
    payload.tool_use?.name
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return "unknown";
}

function extractExitCode(payload, normalizedResponse) {
  const candidates = [
    payload?.exit_code,
    payload?.exitCode,
    normalizedResponse?.exit_code,
    normalizedResponse?.exitCode,
    normalizedResponse?.statusCode
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }

  const combined = [
    normalizedResponse?.output,
    normalizedResponse?.stdout,
    normalizedResponse?.stderr,
    typeof normalizedResponse === "string" ? normalizedResponse : ""
  ].filter(Boolean).join("\n");
  const match = combined.match(/Exit code:\s*(-?\d+)/i);
  return match ? Number.parseInt(match[1], 10) : null;
}

function extractError(payload, normalizedResponse, config) {
  const candidates = [
    payload?.error,
    payload?.tool_error,
    normalizedResponse?.error,
    normalizedResponse?.stderr
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return truncate(candidate.trim(), config.resultExcerptMaxLength);
    }
  }

  return null;
}

function deriveToolStatus(payload, exitCode, error) {
  if (typeof payload?.success === "boolean") {
    return payload.success ? "passed" : "failed";
  }

  if (typeof exitCode === "number") {
    return exitCode === 0 ? "passed" : "failed";
  }

  if (error) {
    return "failed";
  }

  return "completed";
}

function extractResultExcerpt(normalizedResponse, config) {
  if (!normalizedResponse) {
    return null;
  }

  if (typeof normalizedResponse === "string") {
    return truncate(normalizedResponse, config.resultExcerptMaxLength);
  }

  const candidates = [
    normalizedResponse.output,
    normalizedResponse.stdout,
    normalizedResponse.stderr,
    normalizedResponse.message,
    normalizedResponse.result
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return truncate(candidate.trim(), config.resultExcerptMaxLength);
    }
  }

  return truncate(JSON.stringify(normalizedResponse), config.resultExcerptMaxLength);
}

function buildValidationSummary(toolCommands, config) {
  return {
    tests: buildValidationBucket("tests", toolCommands, config),
    build: buildValidationBucket("build", toolCommands, config),
    lint: buildValidationBucket("lint", toolCommands, config),
    typecheck: buildValidationBucket("typecheck", toolCommands, config)
  };
}

function buildValidationBucket(kind, toolCommands, config) {
  const matchingCommands = toolCommands
    .filter(command => classifyCommand(command.command).includes(kind))
    .map(command => ({
      tool_use_id: command.tool_use_id,
      command: command.command,
      status: command.status,
      exit_code: command.exit_code,
      duration_ms: command.duration_ms,
      result_excerpt: truncate(command.result_excerpt || "", config.resultExcerptMaxLength)
    }));

  if (matchingCommands.length === 0) {
    return {
      executed: false,
      status: "not_run",
      commands: []
    };
  }

  return {
    executed: true,
    status: summarizeValidationStatus(matchingCommands),
    commands: matchingCommands
  };
}

function summarizeValidationStatus(commands) {
  if (commands.some(command => command.status === "failed" || command.exit_code > 0)) {
    return "failed";
  }
  if (commands.some(command => command.status === "completed" || command.status === "unknown")) {
    return "completed";
  }
  return "passed";
}

function classifyCommand(command) {
  const text = String(command || "").toLowerCase();
  const categories = [];

  if (/(^|\s)(npm|pnpm|yarn)\s+(run\s+)?test\b|\bvitest\b|\bjest\b|\bpytest\b|\bmvn\s+test\b|\bgradle\s+test\b|\bdotnet\s+test\b/.test(text)) {
    categories.push("tests");
  }
  if (/(^|\s)(npm|pnpm|yarn)\s+(run\s+)?build\b|\bmvn\s+package\b|\bgradle\s+build\b|\bdotnet\s+build\b/.test(text)) {
    categories.push("build");
  }
  if (/(^|\s)(npm|pnpm|yarn)\s+(run\s+)?lint\b|\beslint\b|\bstylelint\b|\bruff\b|\bpylint\b/.test(text)) {
    categories.push("lint");
  }
  if (/\btsc\b|(^|\s)(npm|pnpm|yarn)\s+(run\s+)?typecheck\b|\bmypy\b/.test(text)) {
    categories.push("typecheck");
  }
  if (/\bdotnet\s+build\b/.test(text)) {
    categories.push("typecheck");
  }

  return uniqueSorted(categories);
}

function buildArtifacts(events, approximations) {
  const artifacts = {
    created: [],
    modified: [],
    deleted: [],
    unknown: []
  };

  for (const event of events) {
    if (event.event_type !== "PostToolUse" && event.event_type !== "PreToolUse") {
      continue;
    }

    const toolName = extractToolName(event);
    const payload = event.payload || {};
    const input = payload.tool_input ?? payload.input ?? payload.arguments ?? null;
    const normalizedInput = tryParseJsonValue(input);

    if (toolName === "apply_patch") {
      mergeArtifacts(artifacts, parsePatchArtifacts(normalizedInput));
      continue;
    }

    const command = normalizedInput?.command || normalizedInput?.cmd || (typeof normalizedInput === "string" ? normalizedInput : "");
    if (command) {
      mergeArtifacts(artifacts, parseCommandArtifacts(command, approximations));
    }
  }

  return artifacts;
}

function parsePatchArtifacts(input) {
  const patchText = typeof input === "string" ? input : input?.patch || input?.input || "";
  const artifacts = {
    created: [],
    modified: [],
    deleted: [],
    unknown: []
  };

  const lines = String(patchText || "").split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("*** Add File: ")) {
      artifacts.created.push(createArtifact(line.slice(14).trim(), "created", "apply_patch"));
    } else if (line.startsWith("*** Update File: ")) {
      artifacts.modified.push(createArtifact(line.slice(17).trim(), "modified", "apply_patch"));
    } else if (line.startsWith("*** Delete File: ")) {
      artifacts.deleted.push(createArtifact(line.slice(17).trim(), "deleted", "apply_patch"));
    }
  }

  return artifacts;
}

function parseCommandArtifacts(command, approximations) {
  const artifacts = {
    created: [],
    modified: [],
    deleted: [],
    unknown: []
  };
  const trimmed = String(command).trim();

  const rules = [
    { regex: /\b(?:touch|New-Item\b.*-ItemType\s+File\b|Copy-Item\b.*-Destination\s+([^\s]+))/i, type: "created", source: "command" },
    { regex: /\b(?:Move-Item|mv)\b/i, type: "modified", source: "command" },
    { regex: /\b(?:Remove-Item|rm|del)\b/i, type: "deleted", source: "command" }
  ];

  for (const rule of rules) {
    if (rule.regex.test(trimmed)) {
      const label = appendApproxSuffix(trimmed, true);
      artifacts.unknown.push(createArtifact(label, rule.type, rule.source, true));
      if (Array.isArray(approximations)) {
        approximations.push(createApproximation("artifacts", `${rule.type} ${trimmed}`, "command_inference", "medium"));
      }
    }
  }

  return artifacts;
}

function createArtifact(pathValue, changeType, source, approximate) {
  return {
    path: normalizeArtifactPath(pathValue),
    change_type: changeType,
    source,
    approximate: approximate === true
  };
}

function normalizeArtifactPath(value) {
  return String(value || "").replace(/^["']|["']$/g, "");
}

function mergeArtifacts(target, patch) {
  for (const key of ["created", "modified", "deleted", "unknown"]) {
    target[key].push(...(patch[key] || []));
  }
}

function mergeGitArtifacts(existingArtifacts, gitBefore, gitAfter) {
  const nextArtifacts = mergeArtifactArrays([existingArtifacts]);
  const fromStatus = diffGitSnapshots(gitBefore, gitAfter);
  mergeArtifacts(nextArtifacts, fromStatus);
  nextArtifacts.created = dedupeArtifacts(nextArtifacts.created);
  nextArtifacts.modified = dedupeArtifacts(nextArtifacts.modified);
  nextArtifacts.deleted = dedupeArtifacts(nextArtifacts.deleted);
  nextArtifacts.unknown = dedupeArtifacts(nextArtifacts.unknown);
  return nextArtifacts;
}

function diffGitSnapshots(before, after) {
  const artifacts = {
    created: [],
    modified: [],
    deleted: [],
    unknown: []
  };

  if (!after?.status_ok) {
    return artifacts;
  }

  const parsed = parseNameStatus(after.diff_name_status || "");
  for (const entry of parsed) {
    if (entry.change_type === "created") {
      artifacts.created.push({ ...entry, source: "git_diff" });
    } else if (entry.change_type === "modified") {
      artifacts.modified.push({ ...entry, source: "git_diff" });
    } else if (entry.change_type === "deleted") {
      artifacts.deleted.push({ ...entry, source: "git_diff" });
    } else {
      artifacts.unknown.push({ ...entry, source: "git_diff" });
    }
  }

  const afterUntracked = new Set(splitLines(after.untracked_files || ""));
  const beforeUntracked = new Set(splitLines(before?.untracked_files || ""));
  for (const item of afterUntracked) {
    if (!beforeUntracked.has(item)) {
      artifacts.created.push({
        path: item,
        change_type: "created",
        source: "git_untracked"
      });
    }
  }

  return artifacts;
}

function parseNameStatus(text) {
  return splitLines(text).map(line => {
    const [status, ...rest] = line.split(/\s+/);
    const filePath = rest.join(" ").trim();
    return {
      path: filePath,
      change_type: mapGitStatus(status),
      source: "git_diff"
    };
  }).filter(entry => entry.path);
}

function mapGitStatus(status) {
  const normalized = String(status || "").toUpperCase();
  if (normalized.startsWith("A")) {
    return "created";
  }
  if (normalized.startsWith("D")) {
    return "deleted";
  }
  if (normalized.startsWith("M") || normalized.startsWith("R") || normalized.startsWith("C")) {
    return "modified";
  }
  return "unknown";
}

function buildActivities(context) {
  const activities = [];

  if (context.prompt) {
    activities.push({
      type: "intent",
      description: appendApproxSuffix(truncate(`Prompt received: ${context.prompt}`, 180), true),
      source: "prompt",
      confidence: "low",
      approximate: true
    });
    context.approximations.push(createApproximation("activities.intent", `Prompt received: ${context.prompt}`, "prompt_inference", "low"));
  }

  for (const command of context.toolCommands) {
    if (command.command) {
      activities.push({
        type: "command",
        description: truncate(`Execucio de ${command.command}`, 180),
        source: "tool_event",
        confidence: "high",
        approximate: false
      });
    } else {
      activities.push({
        type: "tool",
        description: appendApproxSuffix(truncate(`Use of tool ${command.tool_name}`, 180), true),
        source: "tool_event",
        confidence: "medium",
        approximate: true
      });
      context.approximations.push(createApproximation("activities.tool", `Use of tool ${command.tool_name}`, "tool_without_command", "medium"));
    }
  }

  for (const [kind, summary] of Object.entries(context.validations)) {
    if (summary.executed) {
      activities.push({
        type: kind,
        description: appendApproxSuffix(`Validation ${kind} ${summary.status}`, true),
        source: "validation",
        confidence: "medium",
        approximate: true
      });
      context.approximations.push(createApproximation(`validation.${kind}`, summary.status, "command_classification", "medium"));
    }
  }

  for (const artifact of [...context.artifacts.created, ...context.artifacts.modified, ...context.artifacts.deleted]) {
    activities.push({
      type: "artifact",
      description: appendApproxSuffix(truncate(`${artifact.change_type} ${artifact.path}`, 180), artifact.approximate === true),
      source: artifact.source,
      confidence: artifact.approximate === true ? "medium" : "high",
      approximate: artifact.approximate === true
    });
  }

  if (context.lastAssistantMessage) {
    activities.push({
      type: "result",
      description: appendApproxSuffix(truncate(context.lastAssistantMessage, 180), true),
      source: "last_assistant_message",
      confidence: "medium",
      approximate: true
    });
    context.approximations.push(createApproximation("activities.result", truncate(context.lastAssistantMessage, 180), "last_assistant_message", "medium"));
  }

  return dedupeActivities(activities);
}

function inferTokenUsage(stopEvent, transcript) {
  const usage = {
    input: null,
    output: null,
    total: null,
    cached_input: null,
    reasoning: null
  };

  const candidates = [];
  if (stopEvent?.payload) {
    candidates.push(stopEvent.payload.usage, stopEvent.payload.token_usage);
  }
  for (const item of transcript) {
    candidates.push(
      item?.payload?.info?.last_token_usage,
      item?.payload?.info?.total_token_usage,
      item?.payload?.usage,
      item?.usage
    );
  }

  for (const candidate of candidates.filter(Boolean)) {
    usage.input = firstNumber(usage.input, candidate.input_tokens, candidate.prompt_tokens, candidate.input);
    usage.output = firstNumber(usage.output, candidate.output_tokens, candidate.completion_tokens, candidate.output);
    usage.total = firstNumber(usage.total, candidate.total_tokens, candidate.total);
    usage.cached_input = firstNumber(usage.cached_input, candidate.cached_input_tokens, candidate.prompt_tokens_details?.cached_tokens, candidate.input_token_details?.cached_tokens);
    usage.reasoning = firstNumber(usage.reasoning, candidate.reasoning_output_tokens, candidate.reasoning_tokens, candidate.completion_tokens_details?.reasoning_tokens);
  }

  if (usage.total === null && (usage.input !== null || usage.output !== null)) {
    usage.total = (usage.input || 0) + (usage.output || 0);
  }

  return usage;
}

function inferReasoningEffort(transcript) {
  for (const item of transcript) {
    const candidates = [
      item?.payload?.reasoning_effort,
      item?.payload?.collaboration_mode?.settings?.reasoning_effort,
      item?.payload?.effort
    ];

    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  return null;
}

function inferModel(transcript) {
  for (const item of transcript) {
    const candidates = [
      item?.payload?.model,
      item?.model,
      item?.response?.model
    ];

    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  return null;
}

function inferLastAssistantMessage(stopEvent, transcript, config) {
  if (typeof stopEvent?.payload?.last_assistant_message === "string" && stopEvent.payload.last_assistant_message.trim()) {
    return truncate(stopEvent.payload.last_assistant_message.trim(), config.summaryTextMaxLength);
  }

  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index];
    if (typeof item?.payload?.last_agent_message === "string" && item.payload.last_agent_message.trim()) {
      return truncate(item.payload.last_agent_message.trim(), config.summaryTextMaxLength);
    }

    const content = item?.payload?.content;
    if (Array.isArray(content)) {
      const text = content.map(part => part?.text || "").join("\n").trim();
      if (text) {
        return truncate(text, config.summaryTextMaxLength);
      }
    }

    const message = item?.payload?.message;
    if (typeof message === "string" && message.trim() && item?.payload?.role === "assistant") {
      return truncate(message.trim(), config.summaryTextMaxLength);
    }
  }

  return null;
}

function deriveExecutionStatus(stopEvent, toolCommands) {
  if (!stopEvent) {
    return "incomplete";
  }
  if (toolCommands.some(command => command.status === "failed")) {
    return "failed";
  }
  return "completed";
}

function summarizeResult(lastAssistantMessage, config) {
  if (!lastAssistantMessage) {
    return null;
  }

  const firstParagraph = lastAssistantMessage.split(/\n\s*\n/)[0].trim();
  return truncate(firstParagraph || lastAssistantMessage, config.summaryTextMaxLength);
}

function detectLimitations(lastAssistantMessage, toolCommands) {
  const limitations = [];
  const text = String(lastAssistantMessage || "");
  const patterns = [
    /no se pudo/gi,
    /no fue posible/gi,
    /\bpendiente\b/gi,
    /\bfalta\b/gi,
    /\berror\b/gi,
    /\bfailed\b/gi,
    /\bunavailable\b/gi,
    /\bno access\b/gi,
    /manual intervention/gi
  ];

  for (const pattern of patterns) {
    if (pattern.test(text)) {
      limitations.push(appendApproxSuffix(pattern.source.replace(/\\b|\(\?:|\)|\//g, ""), true));
    }
  }

  for (const command of toolCommands) {
    if (command.error) {
      limitations.push(appendApproxSuffix(command.error, true));
    }
  }

  return uniqueSorted(limitations);
}

function detectWarnings(events, lastAssistantMessage) {
  const warnings = [];
  for (const event of events) {
    for (const warning of event?.validation?.warnings || []) {
      warnings.push(warning);
    }
  }

  if (/truncated/i.test(String(lastAssistantMessage || ""))) {
    warnings.push("assistant message mentions truncation (aprox.)");
  }

  return uniqueSorted(warnings);
}

function buildSessionSummaryText(turnRecords) {
  if (turnRecords.length === 0) {
    return null;
  }

  const completed = turnRecords.filter(record => record.execution?.status === "completed").length;
  const failed = turnRecords.filter(record => record.execution?.status === "failed").length;
  return `${turnRecords.length} turns, ${completed} completed, ${failed} failed`;
}

function buildSessionApproximations(turnRecords) {
  const items = [];

  for (const record of turnRecords) {
    for (const item of record.approximations || []) {
      items.push(item);
    }
  }

  const summary = buildSessionSummaryText(turnRecords);
  if (summary) {
    items.push(createApproximation("result.summary", summary, "turn_aggregation", "medium"));
  }

  return dedupeApproximations(items);
}

function summarizeSessionValidation(turnRecords) {
  const kinds = ["tests", "build", "lint", "typecheck"];
  const result = {};

  for (const kind of kinds) {
    const statuses = turnRecords.map(record => record.validation?.[kind]?.status).filter(Boolean);
    if (statuses.includes("failed")) {
      result[kind] = "failed";
    } else if (statuses.includes("passed")) {
      result[kind] = "passed";
    } else if (statuses.includes("completed")) {
      result[kind] = "completed";
    } else {
      result[kind] = "not_run";
    }
  }

  return result;
}

function readTranscript(filePath) {
  if (!filePath) {
    return [];
  }

  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const content = fs.readFileSync(filePath, "utf8");
    return content
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function getRelevantTranscript(transcript, turnId) {
  if (!turnId) {
    return transcript;
  }

  return transcript.filter(item => {
    const payloadTurnId =
      item?.payload?.turn_id ||
      item?.payload?.internal_chat_message_metadata_passthrough?.turn_id;

    return !payloadTurnId || payloadTurnId === turnId;
  });
}

function extractPromptFromRawEvent(event) {
  if (!event?.payload) {
    return "";
  }

  const payload = event.payload;
  const candidates = [
    payload.prompt,
    payload.user_prompt,
    payload.userPrompt,
    payload.message,
    payload.input,
    payload.text
  ];
  for (const candidate of candidates) {
    const text = extractText(candidate);
    if (text.trim()) {
      return text.trim();
    }
  }
  return "";
}

function extractText(value) {
  if (!value) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(extractText).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    return [value.text, value.message, value.prompt, value.input].map(extractText).filter(Boolean).join("\n");
  }
  return String(value);
}

function extractPromptSkill(prompt) {
  const trimmed = String(prompt || "").trim();
  if (!trimmed.startsWith("$")) {
    return {
      skills_used: [],
      skill_arguments: null
    };
  }

  const match = trimmed.match(/^\$([a-zA-Z0-9_-]+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return {
      skills_used: [],
      skill_arguments: null
    };
  }

  return {
    skills_used: [match[1]],
    skill_arguments: match[2] ? match[2].trim() : null
  };
}

function extractSkillNames(events) {
  const skills = [];

  for (const event of events) {
    const candidates = [
      event?.payload?.skill_name,
      event?.payload?.skill,
      event?.payload?.skill_id,
      event?.payload?.name
    ];

    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.startsWith("$")) {
        skills.push(candidate.slice(1));
      }
    }
  }

  return skills;
}

function mergeWorkflowContexts(...values) {
  const merged = {};
  for (const value of values) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    Object.assign(merged, Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)));
  }
  return merged;
}

function findLastEvent(events, eventType) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!eventType || event.event_type === eventType) {
      return event;
    }
  }
  return null;
}

function computeDurationMs(startedAt, endedAt) {
  if (!startedAt || !endedAt) {
    return null;
  }
  const started = new Date(startedAt).getTime();
  const ended = new Date(endedAt).getTime();
  if (!Number.isFinite(started) || !Number.isFinite(ended)) {
    return null;
  }
  return Math.max(0, ended - started);
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return null;
}

function toNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function tryParseJsonValue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    return value;
  }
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

function extractCommandLikeText(value, maxLength) {
  if (typeof value === "string") {
    return truncate(value, maxLength);
  }
  if (value && typeof value === "object") {
    for (const key of ["command", "cmd", "path", "file_path", "query"]) {
      if (typeof value[key] === "string" && value[key].trim()) {
        return truncate(value[key].trim(), maxLength);
      }
    }
    return truncate(JSON.stringify(value), maxLength);
  }
  return null;
}

function truncate(value, maxLength) {
  const text = value === null || value === undefined ? "" : String(value);
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength)}...`;
}

function truncateStructured(value, maxBytes) {
  if (value === null || value === undefined) {
    return value;
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return value;
  }
  return {
    output: truncate(serialized, Math.max(256, Math.floor(maxBytes / 2))),
    output_truncated: true,
    original_size_bytes: Buffer.byteLength(serialized, "utf8")
  };
}

function splitLines(text) {
  return String(text || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function uniqueSorted(values) {
  const normalizedValues = values
    .filter(value => value !== null && value !== undefined && String(value).trim())
    .map(value => String(value).trim());

  return Array.from(new Set(normalizedValues)).sort();
}

function sumNumbers(values) {
  return values.reduce((total, value) => total + (typeof value === "number" && Number.isFinite(value) ? value : 0), 0);
}

function sumNullableNumbers(values) {
  const numbers = values.filter(value => typeof value === "number" && Number.isFinite(value));
  return numbers.length > 0 ? numbers.reduce((total, value) => total + value, 0) : null;
}

function getApproxObjectBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

function createApproximation(field, value, basis, confidence) {
  return {
    field,
    value: appendApproxSuffix(value, true),
    basis,
    confidence,
    approximate: true
  };
}

function appendApproxSuffix(text, approximate) {
  const normalized = String(text || "");
  if (!approximate || !normalized) {
    return normalized;
  }
  return /\(aprox\.\)$/i.test(normalized) ? normalized : `${normalized} (aprox.)`;
}

function dedupeApproximations(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.field}:${item.value}:${item.basis}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function mergeArtifactArrays(items) {
  const merged = {
    created: [],
    modified: [],
    deleted: [],
    unknown: []
  };

  for (const item of items) {
    if (!item) {
      continue;
    }
    mergeArtifacts(merged, item);
  }

  merged.created = dedupeArtifacts(merged.created);
  merged.modified = dedupeArtifacts(merged.modified);
  merged.deleted = dedupeArtifacts(merged.deleted);
  merged.unknown = dedupeArtifacts(merged.unknown);
  return merged;
}

function dedupeArtifacts(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.change_type}:${item.source}:${item.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function dedupeActivities(items) {
  const seen = new Set();
  return items.filter(item => {
    const key = `${item.type}:${item.description}:${item.source}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function buildExecutiveMarkdown(records, options = {}) {
  const items = Array.isArray(records) ? records : [];
  const turnSummaries = items
    .filter(item => item && item.record_type === "turn_summary")
    .sort((left, right) => compareTurnRecords(left, right));
  const sessionSummary = items.find(item => item && item.record_type === "session_summary") || null;
  const generatedAt = options.generatedAt || new Date().toISOString();

  const lines = [];
  const projectName = firstNonEmpty(sessionSummary?.project_name, turnSummaries[0]?.project_name, "unknown-project");
  lines.push(`# Resumen ejecutivo - ${projectName}`);
  lines.push("");
  lines.push(`Fecha de generación: ${formatDateTime(generatedAt)}`);
  lines.push("");

  if (sessionSummary) {
    lines.push("## Resumen general");
    lines.push("");
    lines.push(firstNonEmpty(sessionSummary?.result?.summary, "No hay un resultado final resumido disponible."));
    lines.push("");

    const scopeLabel = firstNonEmpty(
      turnSummaries.find(item => item?.workflow?.business_use_case)?.workflow?.business_use_case,
      turnSummaries.find(item => item?.workflow?.step_title)?.workflow?.step_title,
      turnSummaries.find(item => item?.workflow?.workflow_phase)?.workflow?.workflow_phase
    );
    if (scopeLabel) {
      lines.push(`- Alcance: ${scopeLabel}`);
    }
    lines.push(`- Estado: ${titleCase(summarizeValidationState(sessionSummary?.validation) || "completed")}`);
    lines.push(`- Tiempo total: ${formatDuration(sessionSummary.duration_ms)}`);
    lines.push(`- Modelo principal: ${formatPrimaryModel(sessionSummary.models)}`);
    if (hasNumber(sessionSummary.tokens?.total)) {
      lines.push(`- Consumo total de tokens: ${formatNumber(sessionSummary.tokens?.total)}${formatCachedShare(sessionSummary.tokens)}`);
    }
    if (turnSummaries.length > 0) {
      lines.push(`- Número de turnos Codex: ${formatNumber(turnSummaries.length)}`);
    }
    lines.push("");
  }

  turnSummaries.forEach((turn, index) => {
    const stepNumber = turn?.workflow?.step_number ?? index + 1;
    const stepTitle = firstNonEmpty(turn?.workflow?.step_title, turn?.workflow?.workflow_phase, `Turno ${index + 1}`);
    lines.push(`## Paso ${stepNumber} - ${stepTitle}`);
    lines.push("");
    lines.push("### Descripcion de las actividades");
    lines.push("");
    const activities = toExecutiveActivities(turn);
    for (const activity of activities) {
      lines.push(`- ${activity}`);
    }
    lines.push("");
    lines.push("### Si este paso requiere interaccion con algun agente");
    lines.push("");
    lines.push(`- Modelo utilizado: ${firstNonEmpty(turn.model, turn.agent?.model, "No identificado")}`);
    lines.push(`- Skill: ${formatSkillLabel(turn.skills_used || turn.agent?.skills_used)}`);
    lines.push(`- Nº de iteraciones: 1 turno`);
    lines.push(`- Tiempo de generacion: ${formatDuration(turn.duration_ms)}`);
    if (hasNumber(turn.tokens?.total)) {
      lines.push(`- Consumo tokens: ${formatNumber(turn.tokens?.total)}${formatCachedShare(turn.tokens)}`);
    }
    lines.push("");
  });

  if (sessionSummary) {
    lines.push("## Resumen para la parte inferior de la diapositiva");
    lines.push("");
    lines.push(`- Tiempo total de generacion: ${formatExecutiveMinutes(sessionSummary.duration_ms)}`);
    if (hasNumber(sessionSummary.tokens?.total)) {
      lines.push(`- Consumo total de tokens: ${formatNumber(sessionSummary.tokens?.total)}${formatCachedShare(sessionSummary.tokens)}`);
    }
    lines.push(`- Modelo principal: ${formatPrimaryModel(sessionSummary.models)}`);
    lines.push(`- Razonamiento: ${formatPrimaryReasoning(sessionSummary.reasoning_efforts)}`);
    lines.push(`- Numero de turnos Codex: ${formatNumber(turnSummaries.length)}`);
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

function summarizeValidationState(validation) {
  if (!validation || typeof validation !== "object") {
    return null;
  }

  const values = [validation.tests, validation.build, validation.lint, validation.typecheck].filter(Boolean);
  if (values.some(value => value === "failed")) {
    return "failed";
  }
  if (values.some(value => value === "passed")) {
    return "completed";
  }
  return null;
}

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function formatNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("es-ES") : "No disponible";
}

function formatDuration(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "Unknown";
  }

  const totalSeconds = Math.max(0, Math.round(value / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function formatCachedShare(tokens) {
  if (!tokens || typeof tokens !== "object") {
    return "";
  }

  const percentage = typeof tokens.cached_input_percentage === "number" && Number.isFinite(tokens.cached_input_percentage)
    ? `${tokens.cached_input_percentage.toLocaleString("es-ES", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1
    })}% de contexto cacheado`
    : null;
  return percentage ? ` (${percentage})` : "";
}

function formatDateTime(value) {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    return String(value || "");
  }
  return parsed.toLocaleString("es-ES");
}

function formatExecutiveMinutes(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "No disponible";
  }

  const totalMinutes = value / 60000;
  const roundedMinutes = totalMinutes.toLocaleString("es-ES", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1
  });
  const totalSeconds = Math.max(0, Math.round(value / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);

  if (hours > 0) {
    return `${roundedMinutes} min (${hours} h ${minutes} min)`;
  }
  return `${roundedMinutes} min`;
}

function hasNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function formatPrimaryModel(models) {
  const list = arrayOrEmpty(models).filter(Boolean);
  return list.length > 0 ? list.join(" / ") : "No identificado";
}

function formatPrimaryReasoning(reasoningEfforts) {
  const list = arrayOrEmpty(reasoningEfforts).filter(Boolean);
  return list.length > 0 ? list.join(" / ") : "No identificado";
}

function formatSkillLabel(skills) {
  const list = arrayOrEmpty(skills).filter(Boolean);
  return list.length > 0 ? list.map(skill => `$${skill}`).join(", ") : "No";
}

function toExecutiveActivities(turn) {
  const items = arrayOrEmpty(turn?.activities)
    .map(activity => sanitizeMarkdownInline(activity?.description || ""))
    .filter(Boolean)
    .slice(0, 6);

  if (items.length > 0) {
    return items;
  }

  const resultSummary = sanitizeMarkdownInline(firstNonEmpty(turn?.result?.summary, turn?.result?.last_assistant_message, ""));
  if (resultSummary) {
    return [resultSummary];
  }

  return ["Sin detalle adicional disponible."];
}

function titleCase(value) {
  return String(value || "")
    .split(/\s+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function sanitizeMarkdownInline(value) {
  return String(value || "").replace(/\r?\n+/g, " ").trim();
}

module.exports = {
  buildDerivedRecords,
  buildExecutiveMarkdown,
  classifyCommand,
  extractPromptSkill,
  parsePatchArtifacts,
  parseCommandArtifacts,
  normalizeToolInput,
  normalizeToolResponse
};
