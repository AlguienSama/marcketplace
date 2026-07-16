#!/usr/bin/env node

const {
  readTurnsFile,
  upsertTurnRecord,
  readHookInput,
  uniqueSorted
} = require("./analytics-common");

readHookInput(event => {
  const prompt = extractPrompt(event);
  const timestamp = new Date().toISOString();
  const existing = findExistingTurnRecord(event);
  const reasoningEffort = extractReasoningEffort(event);
  const hasStoredPrompt = typeof existing?.prompt === "string" && existing.prompt.trim().length > 0;
  const storedPrompt = hasStoredPrompt ? existing.prompt.trim() : prompt;
  const skills = hasStoredPrompt
    ? Array.isArray(existing?.skills_used) ? existing.skills_used : []
    : extractExplicitSkillsFromPrompt(prompt);

  upsertTurnRecord(event, {
    session_id: event.session_id || null,
    turn_id: event.turn_id || null,
    cwd: event.cwd || null,
    prompt: storedPrompt,
    workflow_phase: null,
    started_at: existing?.started_at || timestamp,
    reasoning_effort: existing?.reasoning_effort || reasoningEffort,
    skills_used: skills,
  });
});

function findExistingTurnRecord(event) {
  const records = readTurnsFile(event);
  const turnKey = event.turn_id !== undefined && event.turn_id !== null && String(event.turn_id).trim()
    ? String(event.turn_id)
    : "unknown-turn";

  return records.find(record => String(record.turn_id || "unknown-turn") === turnKey) || null;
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
    const extracted = extractText(candidate);
    if (extracted.trim()) {
      return extracted.trim();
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
    const fields = [
      value.text,
      value.content,
      value.message,
      value.input,
      value.prompt
    ];

    return fields.map(extractText).filter(Boolean).join("\n");
  }

  return String(value);
}

function extractExplicitSkillsFromPrompt(prompt) {
  const matches = String(prompt || "").matchAll(/(^|\s)\$([a-zA-Z0-9_-]+)/g);
  const skills = [];

  for (const match of matches) {
    skills.push(match[2]);
  }

  return uniqueSorted(skills);
}

function extractReasoningEffort(event) {
  const candidates = [
    event.reasoning_effort,
    event.reasoningEffort,
    event.effort,
    event.reasoning?.effort,
    event.settings?.reasoning_effort,
    event.collaboration_mode?.settings?.reasoning_effort
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}
