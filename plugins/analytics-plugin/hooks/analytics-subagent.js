#!/usr/bin/env node

const {
  getAnalyticsPaths,
  recordRawHookEvent,
  rebuildDerivedSummary,
  readHookInput
} = require("./analytics-common");

readHookInput(event => {
  const { rawEventsFile } = getAnalyticsPaths(event);
  const eventType = event.hook_event_name === "SubagentStop" ? "SubagentStop" : "SubagentStart";

  recordRawHookEvent(event, {
    eventType,
    observed: {
      cwd: event.cwd || null,
      raw_events_path: rawEventsFile
    }
  });

  rebuildDerivedSummary(event);
});
