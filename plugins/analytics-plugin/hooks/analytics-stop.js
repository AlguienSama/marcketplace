#!/usr/bin/env node

const {
  upsertTurnRecord,
  updateSessionSummaryRecord,
  readJsonlFile,
  readHookInput
} = require("./analytics-common");

readHookInput(event => {
  const transcript = readJsonlFile(event.transcript_path);
  const relevantTranscript = getRelevantTranscript(transcript, event.turn_id);
  const tokenUsage = inferTokenUsage(relevantTranscript);
  const reasoningEffort = inferReasoningEffort(event, relevantTranscript);
  const endedAt = new Date().toISOString();

  const patch = {
    ended_at: endedAt,
    model: event.model || tokenUsage.model || null,
    reasoning_effort: reasoningEffort,
    tokens: {
      input: tokenUsage.input_tokens,
      output: tokenUsage.output_tokens,
      total: tokenUsage.total_tokens,
      cached_input: tokenUsage.cached_input_tokens,
      reasoning: tokenUsage.reasoning_tokens
    },
    transcript_path: event.transcript_path || null
  };

  const record = upsertTurnRecord(event, patch);
  const durationMs = record.started_at
    ? Math.max(0, new Date(endedAt).getTime() - new Date(record.started_at).getTime())
    : null;

  upsertTurnRecord(event, {
    duration_ms: durationMs,
  });

  updateSessionSummaryRecord(event);
});

function getRelevantTranscript(transcript, turnId) {
  if (!Array.isArray(transcript) || transcript.length === 0 || !turnId) {
    return transcript;
  }

  let startIndex = -1;

  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i];

    if (item?.type === "turn_context" && item?.payload?.turn_id === turnId) {
      startIndex = i;
      break;
    }

    if (startIndex === -1 && item?.type === "event_msg" && item?.payload?.type === "task_started" && item?.payload?.turn_id === turnId) {
      startIndex = i;
    }
  }

  return startIndex >= 0 ? transcript.slice(startIndex) : transcript;
}

function inferTokenUsage(transcript) {
  const usage = {
    model: null,
    input_tokens: null,
    output_tokens: null,
    total_tokens: null,
    cached_input_tokens: null,
    reasoning_tokens: null
  };

  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i];
    const usageCandidates = getUsageCandidates(item);

    for (const candidate of usageCandidates) {
      usage.model =
        item.model ||
        item.response?.model ||
        item.message?.model ||
        item.item?.model ||
        item.data?.model ||
        usage.model;

      const inputTokens = firstNumber(
        candidate.input_tokens,
        candidate.prompt_tokens,
        candidate.input
      );
      if (inputTokens !== null) {
        usage.input_tokens = inputTokens;
      }

      const outputTokens = firstNumber(
        candidate.output_tokens,
        candidate.completion_tokens,
        candidate.output
      );
      if (outputTokens !== null) {
        usage.output_tokens = outputTokens;
      }

      const totalTokens = firstNumber(
        candidate.total_tokens,
        candidate.total
      );
      if (totalTokens !== null) {
        usage.total_tokens = totalTokens;
      }

      const cachedInputTokens = firstNumber(
        candidate.cached_input_tokens,
        candidate.prompt_tokens_details?.cached_tokens,
        candidate.input_token_details?.cached_tokens
      );
      if (cachedInputTokens !== null) {
        usage.cached_input_tokens = cachedInputTokens;
      }

      const reasoningTokens = firstNumber(
        candidate.reasoning_tokens,
        candidate.reasoning_output_tokens,
        candidate.completion_tokens_details?.reasoning_tokens,
        candidate.output_token_details?.reasoning_tokens
      );
      if (reasoningTokens !== null) {
        usage.reasoning_tokens = reasoningTokens;
      }

      if (usage.total_tokens === null) {
        const computedInputTokens = usage.input_tokens || 0;
        const computedOutputTokens = usage.output_tokens || 0;
        const computedTotalTokens = computedInputTokens + computedOutputTokens;

        usage.total_tokens = computedTotalTokens > 0 ? computedTotalTokens : null;
      }

      if (hasAnyTokenValue(usage)) {
        return usage;
      }
    }
  }

  return usage;
}

function getUsageCandidates(item) {
  return [
    item?.usage,
    item?.token_usage,
    item?.response?.usage,
    item?.message?.usage,
    item?.item?.usage,
    item?.data?.usage,
    item?.payload?.info?.last_token_usage,
    item?.payload?.info?.total_token_usage
  ].filter(Boolean);
}

function inferReasoningEffort(event, transcript) {
  const eventCandidates = [
    event?.reasoning_effort,
    event?.reasoningEffort,
    event?.effort,
    event?.reasoning?.effort,
    event?.settings?.reasoning_effort,
    event?.collaboration_mode?.settings?.reasoning_effort
  ];

  for (const candidate of eventCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  for (const item of transcript) {
    const transcriptCandidates = [
      item?.payload?.effort,
      item?.payload?.collaboration_mode?.settings?.reasoning_effort,
      item?.payload?.reasoning_effort
    ];

    for (const candidate of transcriptCandidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
    }
  }

  return null;
}

function hasAnyTokenValue(usage) {
  return [
    usage.input_tokens,
    usage.output_tokens,
    usage.total_tokens,
    usage.cached_input_tokens,
    usage.reasoning_tokens
  ].some(value => typeof value === "number" && Number.isFinite(value));
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }

  return null;
}
