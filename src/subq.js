import https from 'node:https';
import { URL } from 'node:url';

export const SUBQ_CHAT_URL = 'https://api.subq.ai/v1/chat/completions';
export const SNAP_API_URL = 'https://api.subq.ai/v1/systemone';
export const SUBQ_FILES_URL = 'https://api.subq.ai/v1/files';

export const SAVANT_MODEL = 'subq-savant-1.4';
export const SNAP_MODEL = 'subq-snap-1.3';
export const SNAP_MAX_TOKENS = 384_000;
export const SNAP_MAX_IMAGES = 16;
export const SNAP_INPUT_PRICE_PER_M = 0.04;
export const SNAP_IMAGE_PRICE_PER_M = 0.08;

const snapAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const savantAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });

/**
 * Redact credential-like tokens before transmitting text to external APIs.
 */
export function redactSecrets(input = '') {
  let cleaned = String(input || '');
  let count = 0;
  const patterns = [
    /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
    /\b(sq_[A-Za-z0-9_-]{16,})\b/g,
    /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    /(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi,
    /((?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PASSWORD)\s*[:=]\s*["']?)[^\s"'\n]{8,}/gi
  ];
  for (const rx of patterns) {
    cleaned = cleaned.replace(rx, (...args) => {
      count += 1;
      const prefix = args[1] && args[0].startsWith(args[1]) && args[0] !== args[1] ? args[1] : '';
      return `${prefix}[REDACTED_SECRET]`;
    });
  }
  return { cleaned, count };
}

/**
 * Estimate token count conservatively (~3.5 chars per token for mixed prose/clinical JSON).
 */
export function estimateTokens(text = '') {
  const s = String(text || '');
  if (!s) return 0;
  return Math.ceil(Buffer.byteLength(s, 'utf8') / 3.4);
}

/**
 * Robustly extract a JSON object from Savant model output (handles optional markdown fences).
 */
export function extractJsonObject(rawText = '') {
  const txt = String(rawText || '').trim();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    // continue
  }
  const fenceMatch = txt.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }
  const firstBrace = txt.indexOf('{');
  const lastBrace = txt.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const slice = txt.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(slice);
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * Build a SubQ Savant 1.4 payload.
 * Strictly omits `temperature` because SubQ rejects non-1 values with HTTP 400.
 */
export function buildSavantPayload({
  messages,
  sessionId = '',
  reasoningEffort = 'low',
  maxTokens = null,
  stream = true,
  responseFormat = null
}) {
  const effort = ['low', 'high', 'max'].includes(reasoningEffort) ? reasoningEffort : 'low';
  const payload = {
    model: SAVANT_MODEL,
    messages,
    reasoning_effort: effort
  };
  if (maxTokens !== null && maxTokens !== undefined && Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) {
    payload.max_tokens = Number(maxTokens);
  }
  if (sessionId) {
    payload.prompt_cache_key = sessionId;
  }
  if (stream) {
    payload.stream = true;
    payload.stream_options = { include_usage: true };
  }
  if (responseFormat && typeof responseFormat === 'object') {
    payload.response_format = responseFormat;
  }
  return payload;
}

/**
 * Compute SubQ Savant 1.4 telemetry and cost comparison vs Sonnet-tier pricing.
 * Savant: $0.10/1M uncached input, $0.01/1M cached input, $0.50/1M output.
 * Sonnet baseline: $3.00/1M input, $15.00/1M output.
 */
export function computeSavantTelemetry(usage = {}, durationMs = 0) {
  const promptTokens = Number(usage?.prompt_tokens ?? 0);
  const cachedTokens = Number(usage?.prompt_tokens_details?.cached_tokens ?? 0);
  const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens);
  const completionTokens = Number(usage?.completion_tokens ?? 0);
  const reasoningTokens = Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0);

  const costUsd =
    (uncachedPromptTokens / 1_000_000) * 0.1 +
    (cachedTokens / 1_000_000) * 0.01 +
    (completionTokens / 1_000_000) * 0.5;

  const sonnetEquivalentUsd =
    (promptTokens / 1_000_000) * 3.0 + (completionTokens / 1_000_000) * 15.0;

  const cacheHitPct = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 100) : 0;
  const savingsMultiplier = costUsd > 0 ? Number((sonnetEquivalentUsd / costUsd).toFixed(1)) : 0;

  return {
    model: SAVANT_MODEL,
    promptTokens,
    cachedTokens,
    uncachedPromptTokens,
    completionTokens,
    reasoningTokens,
    totalTokens: Number(usage?.total_tokens ?? promptTokens + completionTokens),
    cacheHitPct,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    costUsd: Number(costUsd.toFixed(6)),
    sonnetEquivalentUsd: Number(sonnetEquivalentUsd.toFixed(4)),
    savingsMultiplier
  };
}

/**
 * Call SubQ Savant 1.4 over native node:https with SSE streaming so long prefill passes never hit fetch timeouts.
 */
export async function callSavant({
  apiKey,
  messages,
  sessionId = '',
  reasoningEffort = 'low',
  maxTokens = null,
  timeoutMs = 360_000,
  stream = true,
  responseFormat = null,
  onChunk = null,
  signal = null
}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('SUBQ_API_KEY is missing. Configure your SubQ API key in Settings.');
  }

  const payload = buildSavantPayload({ messages, sessionId, reasoningEffort, maxTokens, stream, responseFormat });
  const bodyStr = JSON.stringify(payload);
  const headers = {
    Authorization: `Bearer ${String(apiKey).trim()}`,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
    Accept: 'text/event-stream, application/json'
  };
  if (sessionId) {
    headers['x-session-id'] = sessionId;
  }

  const controller = new AbortController();
  let timedOut = false;
  const maxCeilingMs = timeoutMs > 0 ? Math.max(timeoutMs, 600_000) : 0;
  const stallTimeoutMs = 180_000;
  let timer = null;
  let ceilingTimer = null;

  const armIdleTimer = (ms) => {
    if (timer) clearTimeout(timer);
    if (ms > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ms);
    }
  };
  armIdleTimer(timeoutMs);
  if (maxCeilingMs > 0) {
    ceilingTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, maxCeilingMs);
  }

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      if (timer) clearTimeout(timer);
      if (ceilingTimer) clearTimeout(ceilingTimer);
      const err = new Error('Request cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const endpoint = new URL(SUBQ_CHAT_URL);
    const res = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: endpoint.hostname,
          port: endpoint.port || 443,
          path: `${endpoint.pathname}${endpoint.search}`,
          method: 'POST',
          agent: savantAgent,
          headers,
          signal: controller.signal,
          timeout: 0
        },
        resolve
      );
      req.on('socket', (sock) => {
        sock.setKeepAlive(true, 15_000);
        sock.setTimeout(0);
      });
      req.on('error', reject);
      req.write(bodyStr);
      req.end();
    });

    const statusCode = res.statusCode || 0;
    const ctype = String(res.headers['content-type'] || '').toLowerCase();

    if (statusCode < 200 || statusCode >= 300) {
      const errChunks = [];
      for await (const c of res) errChunks.push(c);
      const rawErr = Buffer.concat(errChunks).toString('utf8');
      let msg = rawErr.slice(0, 400);
      try {
        const parsed = JSON.parse(rawErr);
        msg = parsed.error?.message || parsed.message || msg;
      } catch {
        // keep raw snippet
      }
      throw new Error(`SubQ Savant API error (${statusCode}): ${msg}`);
    }

    if (ctype.includes('text/event-stream')) {
      const decoder = new TextDecoder();
      let buf = '';
      let content = '';
      let reasoningChars = 0;
      let usage = {};
      let finishReason = null;
      let ttftMs = 0;
      let lastEmit = 0;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data:')) return;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') return;
        let chunk;
        try {
          chunk = JSON.parse(dataStr);
        } catch {
          return;
        }
        if (chunk.error) {
          throw new Error(`SubQ Savant API error: ${chunk.error.message || JSON.stringify(chunk.error)}`);
        }
        if (chunk.usage) usage = chunk.usage;
        const c0 = chunk.choices?.[0];
        if (c0?.finish_reason) finishReason = c0.finish_reason;
        const delta = c0?.delta;
        if (delta) {
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (!ttftMs) ttftMs = Date.now() - startedAt;
            content += delta.content;
            armIdleTimer(stallTimeoutMs);
          }
          const rDelta = delta.reasoning_content || delta.reasoning;
          if (typeof rDelta === 'string' && rDelta.length > 0) {
            if (!ttftMs) ttftMs = Date.now() - startedAt;
            reasoningChars += rDelta.length;
            armIdleTimer(stallTimeoutMs);
          }
          if (onChunk) {
            const now = Date.now();
            if (now - lastEmit >= 120 || delta.content) {
              lastEmit = now;
              onChunk({
                delta: delta.content || '',
                contentLength: content.length,
                reasoningChars,
                ttftMs,
                elapsedMs: now - startedAt
              });
            }
          }
        }
      };

      for await (const rawChunk of res) {
        buf += decoder.decode(rawChunk, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      }
      if (buf.trim()) handleLine(buf);

      const durationMs = Date.now() - startedAt;
      return {
        content,
        finishReason,
        usage,
        telemetry: {
          ...computeSavantTelemetry(usage, durationMs),
          ttftMs: ttftMs || durationMs
        }
      };
    }

    const rawChunks = [];
    for await (const c of res) rawChunks.push(c);
    const data = JSON.parse(Buffer.concat(rawChunks).toString('utf8') || '{}');
    const durationMs = Date.now() - startedAt;
    return {
      content: data.choices?.[0]?.message?.content || '',
      finishReason: data.choices?.[0]?.finish_reason || 'stop',
      usage: data.usage || {},
      telemetry: {
        ...computeSavantTelemetry(data.usage || {}, durationMs),
        ttftMs: durationMs
      }
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      if (timedOut) {
        throw new Error(`SubQ Savant request timed out after ${Math.round((Date.now() - startedAt) / 1000)}s.`);
      }
      throw err;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (ceilingTimer) clearTimeout(ceilingTimer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Strip optional data URI header and format image objects as verified on SubQ Snap 1.3:
 * { base64: "<raw base64>", mediaType: "image/png|image/jpeg|image/webp" }.
 */
export function normalizeSnapImages(images = []) {
  const out = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (out.length >= SNAP_MAX_IMAGES) break;
    if (!img) continue;
    let base64 = '';
    let mediaType = img.mediaType || img.mimeType || 'image/png';
    if (typeof img === 'string') {
      const m = img.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        mediaType = m[1];
        base64 = m[2];
      } else {
        base64 = img;
      }
    } else if (typeof img === 'object') {
      const raw = img.base64 || img.dataUri || img.url || '';
      const m = String(raw).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        mediaType = img.mediaType || m[1];
        base64 = m[2];
      } else {
        base64 = String(raw);
      }
    }
    if (base64 && /^image\/(png|jpeg|jpg|webp)$/i.test(mediaType)) {
      out.push({
        base64: base64.replace(/\s+/g, ''),
        mediaType: mediaType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mediaType.toLowerCase()
      });
    }
  }
  return out;
}

/**
 * Build a secret-redacted, bounded payload for SubQ Snap 1.3 Decisions API (POST /v1/systemone).
 */
export function buildSnapPayload({
  stateText,
  images = [],
  questions,
  maxChars = 700_000
}) {
  const cleaned = redactSecrets(String(stateText || '')).cleaned;
  let bounded =
    cleaned.length > maxChars
      ? `${cleaned.slice(0, maxChars)}\n\n[TRUNCATED_FOR_SNAP_384K_WINDOW]`
      : cleaned;
  const estTok = estimateTokens(bounded);
  if (estTok > 280_000 && bounded.length > 0) {
    const safeLen = Math.max(1000, Math.floor(bounded.length * (270_000 / estTok)));
    bounded = `${bounded.slice(0, safeLen)}\n\n[TRUNCATED_FOR_SNAP_384K_WINDOW]`;
  }
  const payload = {
    model: SNAP_MODEL,
    state: bounded,
    questions
  };
  const normImages = normalizeSnapImages(images);
  if (normImages.length > 0) {
    payload.images = normImages;
  }
  return payload;
}

/**
 * Parse Snap 1.3 System One answers (noul / choice / score) with confidence percentages.
 */
export function parseSnapAnswers(answers = {}, questions = {}) {
  const out = {};
  for (const [key, qDef] of Object.entries(questions || {})) {
    const raw = answers?.[key];
    const type = raw?.type || qDef?.type;
    if (type === 'noul') {
      const prob = Math.max(0, Math.min(1, Number(raw?.noul ?? 0)));
      const conf =
        typeof raw?.confidence === 'number'
          ? Math.max(0, Math.min(1, raw.confidence))
          : Math.abs(prob - 0.5) * 2;
      out[key] = {
        type: 'noul',
        value: prob >= 0.5,
        probability: Number(prob.toFixed(4)),
        probabilityPct: Math.round(prob * 100),
        confidencePct: Math.round(conf * 100)
      };
    } else if (type === 'choice') {
      const probs = raw?.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {};
      let choice = raw?.choice || '';
      if (!choice) {
        let best = -1;
        for (const [k, v] of Object.entries(probs)) {
          if (Number(v) > best) {
            best = Number(v);
            choice = k;
          }
        }
      }
      const choiceProb = Math.max(0, Math.min(1, Number(probs[choice] ?? 0)));
      const conf = Math.max(0, Math.min(1, Number(raw?.confidence ?? choiceProb)));
      out[key] = {
        type: 'choice',
        choice,
        probabilities: probs,
        choiceProbabilityPct: Math.round(choiceProb * 100),
        confidencePct: Math.round(conf * 100)
      };
    } else if (type === 'score') {
      const len = Array.isArray(qDef?.criteria) ? qDef.criteria.length : 3;
      const maxScore = Math.max(1, len - 1);
      const score = Math.max(0, Math.min(maxScore, Number(raw?.score ?? 0)));
      const normalizedPct = Math.round((score / maxScore) * 100);
      const conf = Math.max(0, Math.min(1, Number(raw?.confidence ?? 0)));
      out[key] = {
        type: 'score',
        score: Number(score.toFixed(2)),
        maxScore,
        normalizedPct,
        probabilities: raw?.probabilities && typeof raw.probabilities === 'object' ? raw.probabilities : {},
        confidencePct: Math.round(conf * 100)
      };
    }
  }
  return out;
}

/**
 * Compute Snap 1.3 telemetry ($0.04/1M text input, $0.08/1M image input estimate, $0 output).
 */
export function computeSnapTelemetry(usage = {}, durationMs = 0, imageCount = 0) {
  const inputTokens = Math.max(0, Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0));
  const outputTokens = Math.max(0, Number(usage?.output_tokens ?? 0));
  const estImageTokens = imageCount > 0 ? Math.min(inputTokens, imageCount * 200) : 0;
  const textTokens = Math.max(0, inputTokens - estImageTokens);
  const costUsd = Number(
    ((textTokens / 1_000_000) * SNAP_INPUT_PRICE_PER_M + (estImageTokens / 1_000_000) * SNAP_IMAGE_PRICE_PER_M).toFixed(7)
  );
  return {
    model: SNAP_MODEL,
    inputTokens,
    outputTokens,
    imageCount,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    costUsd
  };
}

/**
 * Call SubQ Snap 1.3 System One Decisions API (multimodal + structured calibrated probabilities).
 */
export async function callSnap({
  apiKey,
  stateText,
  images = [],
  questions,
  timeoutMs = 30_000,
  signal = null
}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('SUBQ_API_KEY is missing. Configure your SubQ API key in Settings.');
  }

  const payload = buildSnapPayload({ stateText, images, questions });
  const bodyStr = JSON.stringify(payload);
  const endpoint = new URL(SNAP_API_URL);

  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      if (timer) clearTimeout(timer);
      const err = new Error('Request cancelled.');
      err.name = 'AbortError';
      throw err;
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const startedAt = Date.now();
  try {
    const res = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: endpoint.hostname,
          port: endpoint.port || 443,
          path: `${endpoint.pathname}${endpoint.search}`,
          method: 'POST',
          agent: snapAgent,
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${String(apiKey).trim()}`,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
            Accept: 'application/json'
          }
        },
        resolve
      );
      req.on('error', reject);
      req.write(bodyStr);
      req.end();
    });

    const chunks = [];
    for await (const c of res) chunks.push(c);
    const durationMs = Date.now() - startedAt;
    const rawBody = Buffer.concat(chunks).toString('utf8');

    if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
      let msg = rawBody.slice(0, 350);
      try {
        const parsed = JSON.parse(rawBody);
        msg = parsed.detail?.message || parsed.error?.message || parsed.message || msg;
      } catch {
        // keep snippet
      }
      throw new Error(`SubQ Snap API error (${res.statusCode}): ${msg}`);
    }

    const data = JSON.parse(rawBody || '{}');
    const rawAnswers = data.answers || {};
    const decisions = parseSnapAnswers(rawAnswers, questions);
    const imageCount = Array.isArray(payload.images) ? payload.images.length : 0;
    const telemetry = computeSnapTelemetry(data.usage || {}, durationMs, imageCount);

    return {
      model: data.model || SNAP_MODEL,
      rawAnswers,
      decisions,
      usage: data.usage || {},
      telemetry
    };
  } catch (err) {
    if (err.name === 'AbortError' && timedOut) {
      throw new Error(`SubQ Snap request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Upload a file to SubQ Files API using verified purpose `assistants`.
 */
export async function uploadSubqFile({ apiKey, buffer, filename, mimeType = 'application/octet-stream' }) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('SUBQ_API_KEY is missing.');
  }
  const form = new FormData();
  form.append('purpose', 'assistants');
  form.append('file', new Blob([buffer], { type: mimeType }), filename || 'document.bin');
  const res = await fetch(SUBQ_FILES_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${String(apiKey).trim()}` },
    body: form
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`SubQ Files API error (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

/**
 * Retrieve metadata/status for a file uploaded to SubQ Files API.
 */
export async function getSubqFile({ apiKey, fileId }) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('SUBQ_API_KEY is missing.');
  }
  if (!fileId) {
    throw new Error('fileId is required.');
  }
  const res = await fetch(`${SUBQ_FILES_URL}/${encodeURIComponent(fileId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${String(apiKey).trim()}` }
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`SubQ Files API status error (${res.status}): ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

/**
 * Poll a SubQ Files API upload until its status becomes "processed" (or throw on error/timeout).
 */
export async function waitForSubqFileProcessed({
  apiKey,
  fileId,
  initialStatus = '',
  timeoutMs = 20_000,
  pollIntervalMs = 700
}) {
  if (initialStatus === 'processed') {
    return { id: fileId, status: 'processed' };
  }
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 20_000);
  while (Date.now() < deadline) {
    const info = await getSubqFile({ apiKey, fileId });
    if (info?.status === 'processed') return info;
    if (info?.status === 'error' || info?.status === 'failed' || info?.status === 'deleted') {
      throw new Error(`SubQ File ${fileId} processing failed (status: ${info.status}).`);
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for SubQ File ${fileId} to finish processing.`);
}

/**
 * Delete a file from SubQ Files API after cleanup.
 */
export async function deleteSubqFile({ apiKey, fileId }) {
  if (!apiKey || !fileId) return { deleted: false };
  const res = await fetch(`${SUBQ_FILES_URL}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${String(apiKey).trim()}` }
  });
  if (!res.ok) return { deleted: false, status: res.status };
  return res.json();
}
