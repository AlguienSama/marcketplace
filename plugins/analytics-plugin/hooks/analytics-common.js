const fs = require("fs");
const path = require("path");
const SESSION_SUMMARY_TURN_ID = "__session_summary__";

function getAnalyticsPaths(event) {
  const projectDir = event.cwd || process.cwd();
  const analyticsDir = path.join(projectDir, ".analytics");

  fs.mkdirSync(analyticsDir, { recursive: true });

  const sessionId = sanitizeFileName(event.session_id || "unknown-session");
  const existingTurnsFile = findExistingTurnsFile(analyticsDir, sessionId);
  const turnsFile = existingTurnsFile || path.join(analyticsDir, `${formatFileTimestamp(new Date())}.${sessionId}.json`);

  return {
    projectDir,
    analyticsDir,
    sessionId,
    turnsFile
  };
}

function sanitizeFileName(value) {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1F]/g, "_");
}

function findExistingTurnsFile(analyticsDir, sessionId) {
  const newFormatPattern = new RegExp(
    `^\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}\\.${escapeRegExp(sessionId)}\\.json$`
  );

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

  if (fs.existsSync(turnsFile)) {
    const content = fs.readFileSync(turnsFile, "utf8").trim();

    if (!content) {
      return [];
    }

    try {
      const parsed = JSON.parse(content);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return [];
}

function writeTurnsFile(event, records) {
  const { turnsFile } = getAnalyticsPaths(event);
  const normalizedRecords = Array.isArray(records) ? records : [];
  fs.writeFileSync(turnsFile, `${JSON.stringify(normalizedRecords, null, 2)}\n`, "utf8");
}

function getTurnKey(event) {
  if (event.turn_id !== undefined && event.turn_id !== null && String(event.turn_id).trim()) {
    return String(event.turn_id);
  }

  return "unknown-turn";
}

function upsertTurnRecord(event, patch) {
  const records = readTurnsFile(event);
  const turnKey = getTurnKey(event);

  let index = records.findIndex(record => String(record.turn_id || "unknown-turn") === turnKey);

  if (index === -1) {
    records.push(createBaseRecord(event));
    index = records.length - 1;
  }

  records[index] = deepMerge(records[index], patch);
  writeTurnsFile(event, records);

  return records[index];
}

function updateSessionSummaryRecord(event) {
  const records = readTurnsFile(event);
  const turnRecords = records.filter(record => !isSessionSummaryRecord(record));
  const summaryRecord = createSessionSummaryRecord(event, turnRecords);
  const nextRecords = [...turnRecords, summaryRecord];

  writeTurnsFile(event, nextRecords);
  return summaryRecord;
}

function createBaseRecord(event) {
  return {
    session_id: event.session_id || null,
    turn_id: event.turn_id || null,
    cwd: event.cwd || null,
    prompt: null,
    workflow_phase: null,
    started_at: null,
    ended_at: null,
    duration_ms: null,
    model: null,
    reasoning_effort: null,
    tokens: {
      input: null,
      output: null,
      total: null,
      cached_input: null,
      reasoning: null
    },
    tools_used: [],
    skills_used: [],
    tool_events_count: 0,
    tool_error_count: 0,
    transcript_path: null
  };
}

function createSessionSummaryRecord(event, records) {
  const sessionId = event.session_id || records.find(record => record.session_id)?.session_id || null;
  const cwd = event.cwd || records.find(record => record.cwd)?.cwd || null;

  return {
    record_type: "session_summary",
    session_id: sessionId,
    turn_id: SESSION_SUMMARY_TURN_ID,
    cwd,
    updated_at: new Date().toISOString(),
    turns_count: records.length,
    completed_turns_count: records.filter(record => typeof record.ended_at === "string" && record.ended_at.trim()).length,
    started_at: aggregateIsoDate(records.map(record => record.started_at), "min"),
    ended_at: aggregateIsoDate(records.map(record => record.ended_at), "max"),
    duration_ms: sumNumbers(records.map(record => record.duration_ms)),
    models: uniqueSorted(records.map(record => record.model)),
    reasoning_efforts: uniqueSorted(records.map(record => record.reasoning_effort)),
    tokens: {
      input: sumNumbers(records.map(record => record.tokens?.input)),
      output: sumNumbers(records.map(record => record.tokens?.output)),
      total: sumNumbers(records.map(record => record.tokens?.total)),
      cached_input: sumNumbers(records.map(record => record.tokens?.cached_input)),
      reasoning: sumNumbers(records.map(record => record.tokens?.reasoning))
    },
    tools_used: uniqueSorted(records.flatMap(record => Array.isArray(record.tools_used) ? record.tools_used : [])),
    skills_used: uniqueSorted(records.flatMap(record => Array.isArray(record.skills_used) ? record.skills_used : [])),
    tool_events_count: sumNumbers(records.map(record => record.tool_events_count)),
    tool_error_count: sumNumbers(records.map(record => record.tool_error_count))
  };
}

function isSessionSummaryRecord(record) {
  return Boolean(record) && String(record.turn_id || "") === SESSION_SUMMARY_TURN_ID;
}

function deepMerge(target, patch) {
  if (!isPlainObject(target) || !isPlainObject(patch)) {
    return patch;
  }

  const result = { ...target };

  for (const [key, value] of Object.entries(patch)) {
    if (Array.isArray(value)) {
      result[key] = value;
    } else if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }

  return result;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sumNumbers(values) {
  return values.reduce((total, value) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return total + value;
    }

    return total;
  }, 0);
}

function aggregateIsoDate(values, mode) {
  const normalized = values
    .filter(value => typeof value === "string" && value.trim())
    .sort();

  if (normalized.length === 0) {
    return null;
  }

  return mode === "max" ? normalized[normalized.length - 1] : normalized[0];
}

function uniqueSorted(values) {
  return Array.from(
    new Set(
      values
        .filter(value => value !== null && value !== undefined && String(value).trim())
        .map(value => String(value).trim())
    )
  ).sort();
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

function truncate(value, maxLength) {
  const text = value === null || value === undefined ? "" : String(value);

  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength)}...`;
}

module.exports = {
  SESSION_SUMMARY_TURN_ID,
  getAnalyticsPaths,
  readJsonlFile,
  readTurnsFile,
  writeTurnsFile,
  upsertTurnRecord,
  updateSessionSummaryRecord,
  uniqueSorted,
  readHookInput,
  truncate
};
