// @ts-check

const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const {
  buildDerivedRecords,
  buildExecutiveMarkdown
} = require("./analytics-engine");

const SESSION_SUMMARY_TURN_ID = "__session_summary__";
const SCHEMA_VERSION = "2.0";
const DEFAULT_REDACTION_PATTERNS = [
  "bearer\\s+[a-z0-9._-]+",
  "api[_-]?key\\s*[:=]\\s*[^\\s,]+",
  "token\\s*[:=]\\s*[^\\s,]+",
  "password\\s*[:=]\\s*[^\\s,]+",
  "sk-[a-zA-Z0-9]{16,}"
];

/**
 * @typedef {import("./analytics-types").AnalyticsConfig} AnalyticsConfig
 * @typedef {import("./analytics-types").RawHookRecord} RawHookRecord
 * @typedef {import("./analytics-types").GitSnapshot} GitSnapshot
 */

function getAnalyticsConfig() {
  const rawPatterns = process.env.CODEX_ANALYTICS_REDACTION_PATTERNS;
  /** @type {AnalyticsConfig} */
  const config = {
    schemaVersion: SCHEMA_VERSION,
    retainRawEvents: parseBooleanEnv(process.env.CODEX_ANALYTICS_RETAIN_RAW_EVENTS, true),
    rawPayloadMaxBytes: parsePositiveInt(process.env.CODEX_ANALYTICS_RAW_PAYLOAD_MAX_BYTES, 512000),
    toolResponseMaxBytes: parsePositiveInt(process.env.CODEX_ANALYTICS_TOOL_RESPONSE_MAX_BYTES, 24000),
    summaryTextMaxLength: parsePositiveInt(process.env.CODEX_ANALYTICS_SUMMARY_TEXT_MAX_LENGTH, 4000),
    resultExcerptMaxLength: parsePositiveInt(process.env.CODEX_ANALYTICS_RESULT_EXCERPT_MAX_LENGTH, 400),
    redactionPatterns: parseRegexPatterns(rawPatterns, DEFAULT_REDACTION_PATTERNS)
  };

  return config;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBooleanEnv(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }

  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  return fallback;
}

function parseRegexPatterns(value, fallbackPatterns) {
  if (!value || !String(value).trim()) {
    return fallbackPatterns.map(pattern => new RegExp(pattern, "gi"));
  }

  return String(value)
    .split(/\r?\n|,/)
    .map(pattern => pattern.trim())
    .filter(Boolean)
    .map(pattern => {
      try {
        return new RegExp(pattern, "gi");
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function getAnalyticsPaths(event) {
  const projectDir = event.cwd || process.cwd();
  const analyticsDir = path.join(projectDir, ".analytics");
  const rawDir = path.join(analyticsDir, "raw");

  fs.mkdirSync(rawDir, { recursive: true });

  const sessionId = sanitizeFileName(event.session_id || "unknown-session");
  const existingTurnsFile = findExistingTurnsFile(analyticsDir, sessionId);
  const turnsFile = existingTurnsFile || path.join(analyticsDir, `${formatFileTimestamp(new Date())}.${sessionId}.json`);
  const rawEventsFile = path.join(rawDir, `${sessionId}.events.jsonl`);

  return {
    projectDir,
    analyticsDir,
    rawDir,
    sessionId,
    turnsFile,
    rawEventsFile
  };
}

function sanitizeFileName(value) {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
}

function findExistingTurnsFile(analyticsDir, sessionId) {
  const newFormatPattern = new RegExp(`^\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}\\.${escapeRegExp(sessionId)}\\.json$`);
  const matches = fs
    .readdirSync(analyticsDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && newFormatPattern.test(entry.name))
    .map(entry => entry.name)
    .sort();

  if (matches.length > 0) {
    return path.join(analyticsDir, matches[matches.length - 1]);
  }

  return null;
}

function formatFileTimestamp(date) {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}_${hours}-${minutes}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readJsonlFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }

  const content = fs.readFileSync(filePath, "utf8").trim();
  if (!content) {
    return [];
  }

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
}

function readTurnsFile(event) {
  const { turnsFile } = getAnalyticsPaths(event);
  if (!fs.existsSync(turnsFile)) {
    return [];
  }

  try {
    const content = fs.readFileSync(turnsFile, "utf8").trim();
    if (!content) {
      return [];
    }
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeTurnsFile(event, records) {
  const { turnsFile } = getAnalyticsPaths(event);
  writeJsonFileAtomic(turnsFile, Array.isArray(records) ? records : []);
  writeMarkdownSummaryFile(turnsFile, records);
}

function writeMarkdownSummaryFile(turnsFile, records) {
  const markdownPath = turnsFile.replace(/\.json$/i, ".md");
  const markdown = buildExecutiveMarkdown(records, {
    generatedAt: new Date().toISOString()
  });
  writeTextFileAtomic(markdownPath, markdown);
}

function writeJsonFileAtomic(filePath, value) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, filePath);
}

function writeTextFileAtomic(filePath, value) {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, String(value), "utf8");
  fs.renameSync(tempPath, filePath);
}

function appendJsonlLine(filePath, record) {
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function rebuildDerivedSummary(event) {
  const config = getAnalyticsConfig();
  const workflow = loadWorkflowContext(event);
  const { rawEventsFile } = getAnalyticsPaths(event);
  const rawEvents = readJsonlFile(rawEventsFile);
  const records = buildDerivedRecords(rawEvents, {
    config,
    workflow,
    sessionSummaryTurnId: SESSION_SUMMARY_TURN_ID
  });

  writeTurnsFile(event, records);
  cleanupRawEventsIfNeeded(event, config);
  return records;
}

function recordRawHookEvent(event, options) {
  const config = getAnalyticsConfig();
  const workflow = loadWorkflowContext(event);
  const validation = validateHookPayload(event, options.eventType);
  const { rawEventsFile } = getAnalyticsPaths(event);
  const timestamp = options.timestamp || new Date().toISOString();
  const payload = sanitizeForStorage(event, config.rawPayloadMaxBytes, config);
  const observed = sanitizeForStorage(options.observed || {}, config.rawPayloadMaxBytes, config);

  /** @type {RawHookRecord} */
  const rawRecord = {
    schema_version: config.schemaVersion,
    event_type: options.eventType,
    session_id: event.session_id || null,
    turn_id: event.turn_id || null,
    tool_use_id: extractToolUseId(event),
    timestamp,
    received_at: timestamp,
    hook_event_name: event.hook_event_name || options.eventType,
    workflow,
    validation,
    observed,
    payload
  };

  appendJsonlLine(rawEventsFile, rawRecord);
  return rawRecord;
}

function cleanupRawEventsIfNeeded(event, config) {
  if (config.retainRawEvents !== false) {
    return;
  }

  const isTerminalEvent = String(event?.hook_event_name || "").trim() === "Stop";
  if (!isTerminalEvent) {
    return;
  }

  const { rawEventsFile, rawDir } = getAnalyticsPaths(event);
  if (fs.existsSync(rawEventsFile)) {
    fs.unlinkSync(rawEventsFile);
  }

  if (fs.existsSync(rawDir) && fs.readdirSync(rawDir).length === 0) {
    fs.rmdirSync(rawDir);
  }
}

function extractToolUseId(event) {
  const candidates = [
    event.tool_use_id,
    event.toolUseId,
    event.tool_use?.id,
    event.tool_use?.tool_use_id,
    event.tool_call?.id,
    event.tool_call?.call_id,
    event.call_id,
    event.id
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

function loadWorkflowContext(event) {
  const fromJson = readWorkflowJsonEnv();
  const fromFile = readWorkflowFileEnv(event);
  const fromDir = readWorkflowDirectoryEnv(event);
  const fromDiscreteEnv = readWorkflowDiscreteEnv();
  const merged = mergeNonNullObjects(
    {
      workflow_id: null,
      workflow_phase: null,
      step_number: null,
      step_title: null,
      business_use_case: null,
      run_id: null,
      project_name: path.basename(event.cwd || process.cwd())
    },
    fromJson,
    fromFile,
    fromDir,
    fromDiscreteEnv
  );

  return merged;
}

function readWorkflowJsonEnv() {
  const raw = process.env.CODEX_ANALYTICS_WORKFLOW_CONTEXT_JSON;
  if (!raw || !raw.trim()) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readWorkflowFileEnv(event) {
  const filePath = process.env.CODEX_ANALYTICS_WORKFLOW_CONTEXT_FILE;
  if (!filePath || !fs.existsSync(filePath)) {
    return {};
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (isPlainObject(parsed)) {
      if (isPlainObject(parsed.sessions) && event.session_id && isPlainObject(parsed.sessions[event.session_id])) {
        return parsed.sessions[event.session_id];
      }
      return parsed;
    }
  } catch {
    return {};
  }

  return {};
}

function readWorkflowDirectoryEnv(event) {
  const dirPath = process.env.CODEX_ANALYTICS_WORKFLOW_CONTEXT_DIR;
  if (!dirPath || !fs.existsSync(dirPath)) {
    return {};
  }

  const candidates = [
    event.session_id ? path.join(dirPath, `${event.session_id}.json`) : null,
    process.env.CODEX_ANALYTICS_RUN_ID ? path.join(dirPath, `${process.env.CODEX_ANALYTICS_RUN_ID}.json`) : null,
    path.join(dirPath, "default.json")
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (isPlainObject(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }

  return {};
}

function readWorkflowDiscreteEnv() {
  return {
    workflow_id: readNonEmpty(process.env.CODEX_ANALYTICS_WORKFLOW_ID),
    workflow_phase: readNonEmpty(process.env.CODEX_ANALYTICS_WORKFLOW_PHASE),
    step_number: readInteger(process.env.CODEX_ANALYTICS_STEP_NUMBER),
    step_title: readNonEmpty(process.env.CODEX_ANALYTICS_STEP_TITLE),
    business_use_case: readNonEmpty(process.env.CODEX_ANALYTICS_BUSINESS_USE_CASE),
    run_id: readNonEmpty(process.env.CODEX_ANALYTICS_RUN_ID),
    project_name: readNonEmpty(process.env.CODEX_ANALYTICS_PROJECT_NAME)
  };
}

function readNonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readInteger(value) {
  const parsed = Number.parseInt(String(value || ""), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function captureGitSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return null;
  }

  if (!fs.existsSync(path.join(cwd, ".git"))) {
    return null;
  }

  const status = execGit(["status", "--porcelain"], cwd);
  if (status.exit_code !== 0) {
    return {
      is_git_repo: true,
      status_ok: false,
      status_output: truncate(status.stderr || status.stdout || "", 2000)
    };
  }

  const diff = execGit(["diff", "--name-status"], cwd);
  const cachedDiff = execGit(["diff", "--cached", "--name-status"], cwd);
  const untracked = execGit(["ls-files", "--others", "--exclude-standard"], cwd);

  /** @type {GitSnapshot} */
  return {
    is_git_repo: true,
    status_ok: true,
    status_porcelain: status.stdout || "",
    diff_name_status: diff.exit_code === 0 ? diff.stdout || "" : "",
    diff_cached_name_status: cachedDiff.exit_code === 0 ? cachedDiff.stdout || "" : "",
    untracked_files: untracked.exit_code === 0 ? untracked.stdout || "" : ""
  };
}

function execGit(args, cwd) {
  try {
    const result = cp.spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true
    });

    return {
      exit_code: typeof result.status === "number" ? result.status : 1,
      stdout: result.stdout || "",
      stderr: result.stderr || ""
    };
  } catch (error) {
    return {
      exit_code: 1,
      stdout: "",
      stderr: error && error.message ? String(error.message) : "git execution failed"
    };
  }
}

function validateHookPayload(event, eventType) {
  const warnings = [];

  if (!isPlainObject(event)) {
    warnings.push("payload is not an object");
  }

  if (!readNonEmpty(event.session_id)) {
    warnings.push("missing session_id");
  }

  if (!readNonEmpty(event.turn_id) && eventType !== "SessionStart") {
    warnings.push("missing turn_id");
  }

  if (eventType === "UserPromptSubmit" && !extractPrompt(event)) {
    warnings.push("missing prompt");
  }

  return {
    valid: warnings.length === 0,
    warnings
  };
}

function extractPrompt(event) {
  const candidates = [
    event.prompt,
    event.user_prompt,
    event.userPrompt,
    event.message,
    event.input,
    event.text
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
    return [
      value.text,
      value.content,
      value.message,
      value.input,
      value.prompt
    ].map(extractText).filter(Boolean).join("\n");
  }

  return String(value);
}

function sanitizeForStorage(value, maxBytes, config) {
  const redacted = redactSensitiveValue(value, config);
  return truncateSerializedValue(redacted, maxBytes);
}

function redactSensitiveValue(value, config) {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return redactSensitiveText(value, config);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(entry => redactSensitiveValue(entry, config));
  }

  if (typeof value === "object") {
    const result = {};
    for (const [key, fieldValue] of Object.entries(value)) {
      if (/(token|secret|password|authorization|api[_-]?key)/i.test(key)) {
        result[key] = "[REDACTED]";
      } else if (/^env(ironment)?$/i.test(key)) {
        result[key] = "[OMITTED]";
      } else {
        result[key] = redactSensitiveValue(fieldValue, config);
      }
    }
    return result;
  }

  return String(value);
}

function redactSensitiveText(value, config) {
  let nextValue = String(value);

  for (const pattern of config.redactionPatterns) {
    nextValue = nextValue.replace(pattern, "[REDACTED]");
  }

  return nextValue;
}

function truncateSerializedValue(value, maxBytes) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return value;
  }

  const truncatedText = truncate(serialized, Math.max(128, maxBytes / 2));
  return {
    _truncated: true,
    original_size_bytes: Buffer.byteLength(serialized, "utf8"),
    preview: truncatedText
  };
}

function readHookInput(callback) {
  let input = "";
  process.stdin.setEncoding("utf8");

  process.stdin.on("data", chunk => {
    input += chunk;
  });

  process.stdin.on("end", () => {
    try {
      const event = input.trim() ? JSON.parse(input) : {};
      callback(event);
      process.stdout.write(JSON.stringify({ continue: true }));
      process.exit(0);
    } catch (error) {
      console.error("[analytics-hook] Error:", error && (error.stack || error.message) ? error.stack || error.message : error);
      process.stdout.write(JSON.stringify({
        continue: true,
        systemMessage: "Analytics hook failed, but Codex will continue."
      }));
      process.exit(0);
    }
  });
}

function deepMerge(target, patch) {
  if (!isPlainObject(target)) {
    return isPlainObject(patch) ? { ...patch } : patch;
  }

  if (!isPlainObject(patch)) {
    return { ...target };
  }

  const result = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (Array.isArray(value)) {
      result[key] = value.slice();
    } else if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function mergeNonNullObjects(...values) {
  const result = {};

  for (const value of values) {
    if (!isPlainObject(value)) {
      continue;
    }

    for (const [key, item] of Object.entries(value)) {
      if (item !== null && item !== undefined) {
        result[key] = item;
      }
    }
  }

  return result;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function uniqueSorted(values) {
  const normalizedValues = values
    .filter(value => value !== null && value !== undefined && String(value).trim())
    .map(value => String(value).trim());

  return Array.from(new Set(normalizedValues)).sort();
}

function truncate(value, maxLength) {
  const text = value === null || value === undefined ? "" : String(value);
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength)}...`;
}

module.exports = {
  SESSION_SUMMARY_TURN_ID,
  SCHEMA_VERSION,
  getAnalyticsConfig,
  getAnalyticsPaths,
  readJsonlFile,
  readTurnsFile,
  writeTurnsFile,
  writeJsonFileAtomic,
  appendJsonlLine,
  rebuildDerivedSummary,
  recordRawHookEvent,
  loadWorkflowContext,
  captureGitSnapshot,
  validateHookPayload,
  sanitizeForStorage,
  redactSensitiveText,
  uniqueSorted,
  deepMerge,
  mergeNonNullObjects,
  readHookInput,
  truncate,
  extractPrompt
};
