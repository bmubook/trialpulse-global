import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_HOSTED = process.env.PUBLIC_HOSTED === '1' || Boolean(process.env.K_SERVICE);
export const CASES_DIR = IS_HOSTED
  ? path.join(os.tmpdir(), 'trialpulse-reports', 'cases')
  : path.resolve(__dirname, '../reports/cases');
export const MAX_SAVED_CASES = 200;

const CASE_ID_REGEX = /^case-[a-zA-Z0-9_-]{6,64}$/;
const RESERVED_WIN_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'LPT1', 'LPT2', 'LPT3']);

let indexQueue = Promise.resolve();

function withIndexLock(fn) {
  const next = indexQueue.then(fn, fn);
  indexQueue = next.catch(() => {});
  return next;
}

export function isValidCaseId(caseId) {
  const s = String(caseId || '').trim();
  if (!CASE_ID_REGEX.test(s)) return false;
  if (RESERVED_WIN_NAMES.has(s.toUpperCase())) return false;
  return true;
}

export function generateCaseId() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(4).toString('hex');
  return `case-${stamp}-${rand}`;
}

export function sanitizeCaseTitle(raw, maxLen = 120) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

export function buildDefaultCaseTitle({ caseTitle = '', archiveTitle = '', archiveMode = '', metrics = {}, completedAt = '' } = {}) {
  const explicit = sanitizeCaseTitle(caseTitle);
  if (explicit) return explicit;

  const dateStr = String(completedAt || new Date().toISOString()).slice(0, 10);
  const filesPart = metrics?.fileCount ? `${metrics.fileCount} files` : '';
  const egfrPart = metrics?.latestEgfr !== null && metrics?.latestEgfr !== undefined ? `eGFR ${metrics.latestEgfr}` : '';

  let base = 'Patient Case';
  if (archiveMode === 'demo-mimic') {
    base = 'MIT MIMIC-IV #10014354';
  } else if (archiveMode === 'demo-12yr') {
    base = 'Clinical Archive Sample';
  } else if (archiveTitle) {
    base = sanitizeCaseTitle(archiveTitle.replace(/\s*\(\d+\s*files?\)\s*$/i, ''), 64) || 'Patient Case';
  }

  const extras = [filesPart, egfrPart, dateStr].filter(Boolean).join(' • ');
  return sanitizeCaseTitle(extras ? `${base} • ${extras}` : base, 120);
}

export function buildExportSlug(title = '', caseId = '') {
  const raw = String(title || caseId || 'case')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return raw || sanitizeCaseIdOrFallback(caseId);
}

function sanitizeCaseIdOrFallback(id) {
  return isValidCaseId(id) ? id : 'case';
}

async function ensureDirReal(dir) {
  await fsp.mkdir(dir, { recursive: true });
  return fs.realpathSync(dir);
}

function resolveSafeCaseFile(realCasesDir, caseId) {
  if (!isValidCaseId(caseId)) {
    const err = new Error(`Invalid caseId: ${String(caseId || '')}`);
    err.statusCode = 400;
    throw err;
  }
  const target = path.resolve(realCasesDir, `${caseId}.json`);
  if (!target.startsWith(realCasesDir + path.sep)) {
    const err = new Error('Forbidden path traversal in caseId.');
    err.statusCode = 400;
    throw err;
  }
  return target;
}

async function atomicWriteJson(targetPath, data) {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    await fsp.writeFile(tmpPath, payload, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fsp.rename(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if ((err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 3) {
          await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function summarizeCaseRecord(rec) {
  const a = rec.analysis || {};
  const alerts = Array.isArray(a.drugSafetyAlerts) ? a.drugSafetyAlerts : [];
  const criticalCount = alerts.filter((d) => String(d?.severity || '').toUpperCase() === 'CRITICAL').length;
  const trials = Array.isArray(a.trialMatches) ? a.trialMatches : [];
  const eligibleCount = trials.filter((t) => String(t?.eligibilityStatus || '').toUpperCase() === 'ELIGIBLE').length;
  const langs = Object.keys(rec.translations || { [rec.language || 'en']: true }).filter(Boolean);

  return {
    caseId: rec.caseId,
    title: sanitizeCaseTitle(rec.caseTitle || rec.title || rec.caseId),
    archiveMode: rec.archiveMode || null,
    country: rec.country || 'Global',
    language: rec.language || 'en',
    languagesAvailable: [...new Set(langs)],
    fileCount: rec.metrics?.fileCount ?? 0,
    imageCount: rec.metrics?.imageCount ?? 0,
    latestEgfr: rec.metrics?.latestEgfr ?? null,
    latestInr: rec.metrics?.latestInr ?? null,
    latestQtcMs: rec.metrics?.latestQtcMs ?? null,
    dateShifted: Boolean(rec.metrics?.dateShifted),
    minYear: rec.metrics?.minYear ?? null,
    maxYear: rec.metrics?.maxYear ?? null,
    alertsCount: alerts.length,
    criticalAlertsCount: criticalCount,
    trialsCount: trials.length,
    eligibleTrialsCount: eligibleCount,
    chatTurns: Array.isArray(rec.chatHistory) ? rec.chatHistory.length : 0,
    totalCostUsd: rec.aggregateTelemetry?.totalCostUsd ?? 0,
    sessionId: rec.sessionId || null,
    createdAt: rec.createdAt || rec.completedAt || new Date().toISOString(),
    updatedAt: rec.updatedAt || rec.translatedAt || rec.completedAt || new Date().toISOString()
  };
}

async function rebuildIndexUnlocked(realCasesDir) {
  const entries = await fsp.readdir(realCasesDir, { withFileTypes: true }).catch(() => []);
  const items = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name === 'index.json') continue;
    const cid = ent.name.slice(0, -5);
    if (!isValidCaseId(cid)) continue;
    try {
      const raw = await fsp.readFile(path.join(realCasesDir, ent.name), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.caseId) {
        items.push(summarizeCaseRecord(parsed));
      }
    } catch {
      // skip corrupt file cleanly
    }
  }
  items.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  await atomicWriteJson(path.join(realCasesDir, 'index.json'), { cases: items });
  return items;
}

async function readIndexUnlocked(realCasesDir) {
  const idxPath = path.join(realCasesDir, 'index.json');
  try {
    const raw = await fsp.readFile(idxPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.cases)) {
      return parsed.cases;
    }
  } catch {
    // rebuild below
  }
  return rebuildIndexUnlocked(realCasesDir);
}

async function syncLatestMirror(latestPath, recordOrNull) {
  if (!latestPath) return;
  try {
    if (!recordOrNull) {
      await fsp.unlink(latestPath).catch(() => {});
    } else {
      await atomicWriteJson(latestPath, recordOrNull);
    }
  } catch {
    // non-fatal mirror failure
  }
}

export async function saveNewCase(report, { caseTitle = '', casesDir = CASES_DIR, syncLatestPath = null } = {}) {
  const realDir = await ensureDirReal(casesDir);
  const caseId = isValidCaseId(report.caseId) ? report.caseId : generateCaseId();
  const now = new Date().toISOString();
  const resolvedTitle = buildDefaultCaseTitle({
    caseTitle: caseTitle || report.caseTitle,
    archiveTitle: report.archiveTitle,
    archiveMode: report.archiveMode,
    metrics: report.metrics,
    completedAt: report.completedAt || now
  });

  const srcLang = report.language === 'ar' ? 'ar' : 'en';
  const translations = {
    ...(report.translations || {}),
    ...(report.analysis ? { [srcLang]: report.analysis } : {})
  };

  const fullRecord = {
    ...report,
    caseId,
    caseTitle: resolvedTitle,
    translations,
    chatHistory: Array.isArray(report.chatHistory) ? report.chatHistory : [],
    createdAt: report.createdAt || report.completedAt || now,
    updatedAt: now
  };

  const targetFile = resolveSafeCaseFile(realDir, caseId);
  await atomicWriteJson(targetFile, fullRecord);

  await withIndexLock(async () => {
    const cases = await readIndexUnlocked(realDir);
    const summary = summarizeCaseRecord(fullRecord);
    const filtered = cases.filter((c) => c.caseId !== caseId);
    filtered.unshift(summary);
    while (filtered.length > MAX_SAVED_CASES) {
      const removed = filtered.pop();
      if (removed?.caseId && isValidCaseId(removed.caseId)) {
        await fsp.unlink(path.join(realDir, `${removed.caseId}.json`)).catch(() => {});
      }
    }
    await atomicWriteJson(path.join(realDir, 'index.json'), { cases: filtered });
  });

  if (syncLatestPath) {
    await syncLatestMirror(syncLatestPath, fullRecord);
  }
  return fullRecord;
}

export async function listCases({ limit = 30, offset = 0, q = '', casesDir = CASES_DIR } = {}) {
  const realDir = await ensureDirReal(casesDir);
  const cases = await withIndexLock(() => readIndexUnlocked(realDir));
  const query = String(q || '').trim().toLowerCase();
  const filtered = query
    ? cases.filter((c) =>
        `${c.title || ''} ${c.caseId || ''} ${c.country || ''} ${c.archiveMode || ''}`.toLowerCase().includes(query)
      )
    : cases;
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  return {
    total: filtered.length,
    cases: filtered.slice(safeOffset, safeOffset + safeLimit)
  };
}

export async function getCaseById(caseId, { casesDir = CASES_DIR } = {}) {
  const realDir = await ensureDirReal(casesDir);
  const target = resolveSafeCaseFile(realDir, caseId);
  try {
    const raw = await fsp.readFile(target, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function renameCaseById(caseId, newTitle, { casesDir = CASES_DIR } = {}) {
  const cleanTitle = sanitizeCaseTitle(newTitle, 120);
  if (!cleanTitle) {
    const err = new Error('Case title cannot be empty.');
    err.statusCode = 400;
    throw err;
  }
  const realDir = await ensureDirReal(casesDir);
  const target = resolveSafeCaseFile(realDir, caseId);

  return withIndexLock(async () => {
    let rec;
    try {
      rec = JSON.parse(await fsp.readFile(target, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    rec.caseTitle = cleanTitle;
    rec.updatedAt = new Date().toISOString();
    await atomicWriteJson(target, rec);

    const cases = await readIndexUnlocked(realDir);
    const summary = summarizeCaseRecord(rec);
    const nextCases = [summary, ...cases.filter((c) => c.caseId !== caseId)];
    nextCases.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    await atomicWriteJson(path.join(realDir, 'index.json'), { cases: nextCases });
    return { record: rec, summary };
  });
}

export async function updateCaseTranslation(
  caseId,
  { language, analysis, translations, translatedAt, translationTelemetry },
  { casesDir = CASES_DIR } = {}
) {
  const realDir = await ensureDirReal(casesDir);
  const target = resolveSafeCaseFile(realDir, caseId);

  return withIndexLock(async () => {
    let rec;
    try {
      rec = JSON.parse(await fsp.readFile(target, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const mergedTranslations = {
      ...(rec.translations || {}),
      ...(translations || {}),
      ...(language && analysis ? { [language]: analysis } : {})
    };
    const updated = {
      ...rec,
      language: language || rec.language,
      analysis: analysis || rec.analysis,
      translations: mergedTranslations,
      translatedAt: translatedAt || new Date().toISOString(),
      translationTelemetry: translationTelemetry || rec.translationTelemetry,
      updatedAt: new Date().toISOString()
    };
    await atomicWriteJson(target, updated);

    const cases = await readIndexUnlocked(realDir);
    const summary = summarizeCaseRecord(updated);
    const nextCases = [summary, ...cases.filter((c) => c.caseId !== caseId)];
    nextCases.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    await atomicWriteJson(path.join(realDir, 'index.json'), { cases: nextCases });
    return updated;
  });
}

export async function appendCaseChat(caseId, newMessages = [], { casesDir = CASES_DIR } = {}) {
  const realDir = await ensureDirReal(casesDir);
  const target = resolveSafeCaseFile(realDir, caseId);

  return withIndexLock(async () => {
    let rec;
    try {
      rec = JSON.parse(await fsp.readFile(target, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const prev = Array.isArray(rec.chatHistory) ? rec.chatHistory : [];
    const nextHistory = [...prev, ...newMessages].slice(-60);
    rec.chatHistory = nextHistory;
    rec.updatedAt = new Date().toISOString();
    await atomicWriteJson(target, rec);

    const cases = await readIndexUnlocked(realDir);
    const summary = summarizeCaseRecord(rec);
    const nextCases = [summary, ...cases.filter((c) => c.caseId !== caseId)];
    nextCases.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    await atomicWriteJson(path.join(realDir, 'index.json'), { cases: nextCases });
    return rec;
  });
}

export async function deleteCaseById(caseId, { casesDir = CASES_DIR, syncLatestPath = null } = {}) {
  const realDir = await ensureDirReal(casesDir);
  const target = resolveSafeCaseFile(realDir, caseId);

  return withIndexLock(async () => {
    let existing = null;
    try {
      existing = JSON.parse(await fsp.readFile(target, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    await fsp.unlink(target);

    const cases = await readIndexUnlocked(realDir);
    const remaining = cases.filter((c) => c.caseId !== caseId);
    await atomicWriteJson(path.join(realDir, 'index.json'), { cases: remaining });

    if (syncLatestPath) {
      if (remaining.length > 0) {
        const nextLatest = await getCaseById(remaining[0].caseId, { casesDir }).catch(() => null);
        await syncLatestMirror(syncLatestPath, nextLatest);
      } else {
        await syncLatestMirror(syncLatestPath, null);
      }
    }
    return existing;
  });
}

export async function getLatestCase({ casesDir = CASES_DIR } = {}) {
  const { cases } = await listCases({ limit: 1, offset: 0, casesDir });
  if (!cases.length) return null;
  return getCaseById(cases[0].caseId, { casesDir });
}
