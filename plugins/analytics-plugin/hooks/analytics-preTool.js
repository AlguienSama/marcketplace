#!/usr/bin/env node

const {
  getAnalyticsPaths,
  recordRawHookEvent,
  rebuildDerivedSummary,
  readHookInput
} = require("./analytics-common");

readHookInput(event => {
  const { rawEventsFile } = getAnalyticsPaths(event);

  recordRawHookEvent(event, {
    eventType: "PreToolUse",
    observed: {
      cwd: event.cwd || null,
      raw_events_path: rawEventsFile
    }
  });

  rebuildDerivedSummary(event);
});
