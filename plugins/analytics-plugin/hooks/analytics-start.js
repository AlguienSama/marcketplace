#!/usr/bin/env node

const {
  getAnalyticsPaths,
  captureGitSnapshot,
  recordRawHookEvent,
  rebuildDerivedSummary,
  readHookInput
} = require("./analytics-common");

readHookInput(event => {
  const { rawEventsFile } = getAnalyticsPaths(event);

  recordRawHookEvent(event, {
    eventType: "UserPromptSubmit",
    observed: {
      cwd: event.cwd || null,
      git_snapshot: captureGitSnapshot(event.cwd),
      raw_events_path: rawEventsFile
    }
  });

  rebuildDerivedSummary(event);
});
