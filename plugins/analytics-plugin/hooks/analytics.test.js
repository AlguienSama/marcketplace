const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  classifyCommand,
  extractPromptSkill,
  parsePatchArtifacts,
  buildDerivedRecords
} = require("./analytics-engine");
const {
  recordRawHookEvent,
  rebuildDerivedSummary,
  readTurnsFile
} = require("./analytics-common");

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

test("extractPromptSkill keeps skill name and arguments", () => {
  assert.deepEqual(extractPromptSkill("$batch-usecases flujo de ejemplo"), {
    skills_used: ["batch-usecases"],
    skill_arguments: "flujo de ejemplo"
  });
});

test("classifyCommand detects build, lint, tests and typecheck", () => {
  assert.deepEqual(classifyCommand("npm run build"), ["build"]);
  assert.deepEqual(classifyCommand("pnpm test"), ["tests"]);
  assert.deepEqual(classifyCommand("eslint src"), ["lint"]);
  assert.deepEqual(classifyCommand("dotnet build"), ["build", "typecheck"]);
});

test("parsePatchArtifacts extracts created, updated and deleted files", () => {
  const artifacts = parsePatchArtifacts([
    "*** Begin Patch",
    "*** Add File: demo/a.txt",
    "*** Update File: demo/b.txt",
    "*** Delete File: demo/c.txt",
    "*** End Patch"
  ].join("\n"));

  assert.equal(artifacts.created[0].path, "demo/a.txt");
  assert.equal(artifacts.modified[0].path, "demo/b.txt");
  assert.equal(artifacts.deleted[0].path, "demo/c.txt");
});

test("end-to-end raw events produce normalized turn and session summary", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-analytics-"));
  const sessionId = "session-1";
  const turnId = "turn-1";

  process.env.CODEX_ANALYTICS_WORKFLOW_CONTEXT_JSON = JSON.stringify({
    workflow_id: "generacion-vista-componente",
    workflow_phase: "use-case-generation",
    step_number: 2,
    step_title: "Generacion de casos de uso",
    business_use_case: "flujo de ejemplo",
    run_id: "run-123",
    project_name: "demo-project"
  });

  recordRawHookEvent({
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "UserPromptSubmit",
    model: "gpt-5.4",
    permission_mode: "default",
    prompt: "$batch-usecases flujo de ejemplo"
  }, {
    eventType: "UserPromptSubmit",
    observed: {
      cwd,
      raw_events_path: path.join(cwd, ".analytics", "raw", `${sessionId}.events.jsonl`)
    }
  });

  recordRawHookEvent({
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "PreToolUse",
    tool_use_id: "tool-1",
    tool_name: "Bash",
    tool_input: {
      command: "npm run build"
    }
  }, {
    eventType: "PreToolUse",
    observed: { cwd }
  });

  recordRawHookEvent({
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "PostToolUse",
    tool_use_id: "tool-1",
    tool_name: "Bash",
    tool_input: {
      command: "npm run build"
    },
    tool_response: {
      exit_code: 0,
      stdout: "Build finished"
    }
  }, {
    eventType: "PostToolUse",
    observed: { cwd }
  });

  const stopEvent = {
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: "He ejecutado el build y he dejado listo el resumen."
  };
  recordRawHookEvent(stopEvent, {
    eventType: "Stop",
    observed: {
      cwd,
      raw_events_path: path.join(cwd, ".analytics", "raw", `${sessionId}.events.jsonl`)
    }
  });

  rebuildDerivedSummary(stopEvent);
  const records = readTurnsFile(stopEvent);
  const markdownFiles = fs.readdirSync(path.join(cwd, ".analytics")).filter(name => name.endsWith(".md"));
  const turnSummary = records.find(item => item.record_type === "turn_summary");
  const sessionSummary = records.find(item => item.record_type === "session_summary");

  assert.equal(turnSummary.project_name, "demo-project");
  assert.equal(turnSummary.agent.skills_used[0], "batch-usecases");
  assert.equal(turnSummary.validation.build.executed, true);
  assert.equal(turnSummary.tools.commands[0].command, "npm run build");
  assert.equal(turnSummary.tools.commands[0].status, "passed");
  assert.equal(turnSummary.tools.events_count, 2);
  assert.equal(turnSummary.tools.calls_count, 1);
  assert.equal(turnSummary.tool_events_count, 2);
  assert.equal(turnSummary.tool_calls_count, 1);
  assert.equal(turnSummary.hook_overhead.tool_events_count, 2);
  assert.equal(turnSummary.hook_overhead.tool_calls_count, 1);
  assert.equal(turnSummary.result.last_assistant_message, "He ejecutado el build y he dejado listo el resumen.");
  assert.equal(sessionSummary.turns_count, 1);
  assert.equal(sessionSummary.validation.build, "passed");
  assert.equal(sessionSummary.tool_events_count, 2);
  assert.equal(sessionSummary.tool_calls_count, 1);
  assert.equal(sessionSummary.tokens.input, null);
  assert.equal(sessionSummary.tokens.total, null);
  assert.equal(markdownFiles.length, 1);
  const markdownContent = fs.readFileSync(path.join(cwd, ".analytics", markdownFiles[0]), "utf8");
  assert.match(markdownContent, /# Resumen ejecutivo - demo-project/);
  assert.match(markdownContent, /## Resumen general/);
  assert.match(markdownContent, /## Paso 2 - Generacion de casos de uso/);

  delete process.env.CODEX_ANALYTICS_WORKFLOW_CONTEXT_JSON;
});

test("raw events can be purged after stop while keeping json and markdown summaries", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codex-analytics-no-raw-"));
  const sessionId = "session-no-raw";
  const turnId = "turn-1";
  process.env.CODEX_ANALYTICS_RETAIN_RAW_EVENTS = "false";

  const stopEvent = {
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "Stop",
    last_assistant_message: "Resumen listo."
  };

  recordRawHookEvent({
    session_id: sessionId,
    turn_id: turnId,
    cwd,
    hook_event_name: "UserPromptSubmit",
    prompt: "resumen ejecutivo"
  }, {
    eventType: "UserPromptSubmit",
    observed: {
      cwd,
      raw_events_path: path.join(cwd, ".analytics", "raw", `${sessionId}.events.jsonl`)
    }
  });

  recordRawHookEvent(stopEvent, {
    eventType: "Stop",
    observed: {
      cwd,
      raw_events_path: path.join(cwd, ".analytics", "raw", `${sessionId}.events.jsonl`)
    }
  });

  rebuildDerivedSummary(stopEvent);

  const analyticsDir = path.join(cwd, ".analytics");
  const files = fs.readdirSync(analyticsDir);
  assert.ok(files.some(name => name.endsWith(".json")));
  assert.ok(files.some(name => name.endsWith(".md")));
  assert.equal(fs.existsSync(path.join(analyticsDir, "raw", `${sessionId}.events.jsonl`)), false);

  delete process.env.CODEX_ANALYTICS_RETAIN_RAW_EVENTS;
});

test("buildDerivedRecords supports observed raw example payloads", () => {
  const records = buildDerivedRecords([
    {
      schema_version: "2.0",
      event_type: "UserPromptSubmit",
      session_id: "019f608f-fb25-7712-9d4d-3104a4659067",
      turn_id: "019f6093-2394-7042-9af9-52da501c85f3",
      tool_use_id: null,
      timestamp: "2026-07-14T14:17:56.000Z",
      received_at: "2026-07-14T14:17:56.000Z",
      hook_event_name: "UserPromptSubmit",
      workflow: {
        workflow_id: null,
        workflow_phase: null,
        step_number: null,
        step_title: null,
        business_use_case: null,
        run_id: null,
        project_name: "analytics-hook"
      },
      validation: {
        valid: true,
        warnings: []
      },
      observed: {
        cwd: "C:\\Users\\mfontpui\\projects\\analytics-hook"
      },
      payload: {
        session_id: "019f608f-fb25-7712-9d4d-3104a4659067",
        turn_id: "019f6093-2394-7042-9af9-52da501c85f3",
        transcript_path: "C:\\Users\\mfontpui\\.codex\\sessions\\2026\\07\\14\\rollout-example.jsonl",
        cwd: "C:\\Users\\mfontpui\\projects\\analytics-hook",
        hook_event_name: "UserPromptSubmit",
        model: "gpt-5.4",
        permission_mode: "default",
        prompt: "responde solo con un hola"
      }
    },
    {
      schema_version: "2.0",
      event_type: "Stop",
      session_id: "019f608f-fb25-7712-9d4d-3104a4659067",
      turn_id: "019f6093-2394-7042-9af9-52da501c85f3",
      tool_use_id: null,
      timestamp: "2026-07-14T14:18:01.000Z",
      received_at: "2026-07-14T14:18:01.000Z",
      hook_event_name: "Stop",
      workflow: {
        workflow_id: null,
        workflow_phase: null,
        step_number: null,
        step_title: null,
        business_use_case: null,
        run_id: null,
        project_name: "analytics-hook"
      },
      validation: {
        valid: true,
        warnings: []
      },
      observed: {
        cwd: "C:\\Users\\mfontpui\\projects\\analytics-hook"
      },
      payload: {
        session_id: "019f608f-fb25-7712-9d4d-3104a4659067",
        turn_id: "019f6093-2394-7042-9af9-52da501c85f3",
        hook_event_name: "Stop",
        stop_hook_active: false,
        last_assistant_message: "hola"
      }
    }
  ], {
    config: {
      schemaVersion: "2.0",
      rawPayloadMaxBytes: 512000,
      toolResponseMaxBytes: 24000,
      summaryTextMaxLength: 4000,
      resultExcerptMaxLength: 400,
      redactionPatterns: []
    },
    workflow: {
      workflow_id: null,
      workflow_phase: null,
      step_number: null,
      step_title: null,
      business_use_case: null,
      run_id: null,
      project_name: "analytics-hook"
    },
    sessionSummaryTurnId: "__session_summary__"
  });

  const turnSummary = records.find(item => item.record_type === "turn_summary");
  assert.equal(turnSummary.prompt, "responde solo con un hola");
  assert.equal(turnSummary.result.last_assistant_message, "hola");
});

test("session token aggregation keeps null when token usage is unknown", () => {
  const records = buildDerivedRecords([
    {
      schema_version: "2.0",
      event_type: "UserPromptSubmit",
      session_id: "s1",
      turn_id: "t1",
      tool_use_id: null,
      timestamp: "2026-07-21T10:00:00.000Z",
      received_at: "2026-07-21T10:00:00.000Z",
      hook_event_name: "UserPromptSubmit",
      workflow: { project_name: "demo" },
      validation: { valid: true, warnings: [] },
      observed: {},
      payload: { session_id: "s1", turn_id: "t1", prompt: "hola", cwd: "C:\\demo" }
    },
    {
      schema_version: "2.0",
      event_type: "Stop",
      session_id: "s1",
      turn_id: "t1",
      tool_use_id: null,
      timestamp: "2026-07-21T10:00:01.000Z",
      received_at: "2026-07-21T10:00:01.000Z",
      hook_event_name: "Stop",
      workflow: { project_name: "demo" },
      validation: { valid: true, warnings: [] },
      observed: {},
      payload: { session_id: "s1", turn_id: "t1", last_assistant_message: "ok" }
    }
  ], {
    config: {
      schemaVersion: "2.0",
      rawPayloadMaxBytes: 512000,
      toolResponseMaxBytes: 24000,
      summaryTextMaxLength: 4000,
      resultExcerptMaxLength: 400,
      redactionPatterns: []
    },
    workflow: { project_name: "demo" },
    sessionSummaryTurnId: "__session_summary__"
  });

  const sessionSummary = records.find(item => item.record_type === "session_summary");
  assert.equal(sessionSummary.tokens.input, null);
  assert.equal(sessionSummary.tokens.output, null);
  assert.equal(sessionSummary.tokens.total, null);
  assert.equal(sessionSummary.tokens.cached_input_percentage, null);
});

let failures = 0;

for (const { name, fn } of tests) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}`);
    console.error(error && error.stack ? error.stack : error);
  }
}

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log(`1..${tests.length}`);
}
