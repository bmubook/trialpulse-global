import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { buildDemo12YearArchive } from './src/demo-archive.js';
import { getPublicMedicalKnowledge, SUPPORTED_COUNTRIES } from './src/public-data.js';
import {
  ingestUploadedFiles,
  scanPatientFolder,
  extractArchiveMetrics,
  collectArchiveWarnings,
  buildSmartConditionQuery,
  computeArchiveTokenBudget,
  enforceArchiveTokenBudget,
  MAX_ARCHIVE_FILES,
  ARCHIVE_MAX_SAFE_TOKENS
} from './src/archive.js';
import { uploadSubqFile, waitForSubqFileProcessed } from './src/subq.js';
import {
  runTrialPulseAgent,
  chatWithArchive,
  loadLatestPersistedReport,
  translateReportAnalysis,
  isSessionWarm,
  evictSession,
  LATEST_REPORT_PATH
} from './src/agent.js';
import {
  listCases,
  getCaseById,
  renameCaseById,
  updateCaseTranslation,
  appendCaseChat,
  deleteCaseById,
  getLatestCase,
  buildExportSlug,
  sanitizeCaseTitle
} from './src/cases-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIMIC_CASE1_DIR = path.join(__dirname, 'data', 'mimic-case-1');
const ENV_PATH = path.join(__dirname, '.env');

const MAX_JSON_BYTES = 120 * 1024 * 1024; // up to 120 MiB to support 50 MiB Files API PDF/DOCX uploads in base64

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

function loadDotEnv() {
  try {
    const raw = fs.readFileSync(ENV_PATH, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    // .env optional
  }
}
loadDotEnv();

function getApiKey() {
  return String(process.env.SUBQ_API_KEY || '').trim();
}

async function attachSubqFilesForUnsupportedDocs(apiKey, patientFiles = []) {
  try {
    if (!apiKey) return;
    for (const pf of patientFiles) {
      if ((pf.kind === 'scanned_pdf_notice' || pf.kind === 'doc_upload_notice' || (pf.mimeType === 'application/pdf' && pf._rawBuffer)) && pf._rawBuffer) {
        try {
          const buf = pf._rawBuffer;
          if (buf.length > 0 && buf.length <= 50 * 1024 * 1024) {
            const uploaded = await uploadSubqFile({
              apiKey,
              buffer: buf,
              filename: pf.filename,
              mimeType: pf.mimeType || 'application/pdf'
            });
            const processed = await waitForSubqFileProcessed({
              apiKey,
              fileId: uploaded.id,
              initialStatus: uploaded.status || ''
            });
            pf.subqFileId = processed.id || uploaded.id;
            pf.subqFileStatus = processed.status || uploaded.status || 'processed';
          }
        } catch {
          // keep local warning notice if Files API unavailable
        }
      }
    }
  } finally {
    for (const pf of patientFiles) {
      if ('_rawBuffer' in pf) delete pf._rawBuffer;
    }
  }
}

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 10) return '****';
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

// Active staging archive state starts empty (Clean-Start by default)
const demoDefault = buildDemo12YearArchive();
let mimicDefaultFiles = [];
try {
  mimicDefaultFiles = await scanPatientFolder(MIMIC_CASE1_DIR);
} catch {
  mimicDefaultFiles = [];
}

const MAX_STAGING_ARCHIVES = 6;
const stagingArchives = new Map();

function makeEmptyArchive() {
  return {
    archiveId: null,
    mode: 'empty',
    title: '',
    caseTitle: '',
    files: [],
    localProtocols: []
  };
}

let currentArchive = makeEmptyArchive();

function registerStagingArchive(archive) {
  const archiveId = `arch-${crypto.randomUUID()}`;
  const stored = { ...archive, archiveId };
  currentArchive = stored;
  if (stagingArchives.has(archiveId)) stagingArchives.delete(archiveId);
  stagingArchives.set(archiveId, stored);
  while (stagingArchives.size > MAX_STAGING_ARCHIVES) {
    const oldest = stagingArchives.keys().next().value;
    stagingArchives.delete(oldest);
  }
  return stored;
}

function resolveStagingArchive(archiveId) {
  if (archiveId && stagingArchives.has(archiveId)) {
    return stagingArchives.get(archiveId);
  }
  return currentArchive;
}

function buildArchivePayload(archive, extra = {}) {
  const mergedExtra = extra && extra.extra && typeof extra.extra === 'object' ? extra.extra : extra || {};
  const files = archive.files || [];
  const isEmpty = archive.mode === 'empty' || files.length === 0;
  return {
    ok: true,
    archiveId: archive.archiveId || null,
    mode: isEmpty ? 'empty' : archive.mode,
    title: isEmpty ? '' : archive.title,
    caseTitle: archive.caseTitle || '',
    metrics: isEmpty ? null : extractArchiveMetrics(files),
    tokenBudget: isEmpty ? computeArchiveTokenBudget([]) : computeArchiveTokenBudget(files),
    warnings: isEmpty ? [] : collectArchiveWarnings(files),
    filesPreview: files.map((f) => ({
      id: f.id,
      filename: f.filename,
      date: f.date,
      category: f.category,
      kind: f.kind,
      sizeBytes: f.sizeBytes,
      subqFileId: f.subqFileId || null,
      dataUri: f.kind === 'image' ? f.dataUri : undefined
    })),
    localProtocols: (archive.localProtocols || []).map((p) => ({
      id: p.id,
      filename: p.filename,
      sizeBytes: p.content?.length || 0
    })),
    ...mergedExtra
  };
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

function setSecurityHeaders(res, contentType = 'application/json; charset=utf-8') {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
  );
}

function sendJson(res, status, data) {
  setSecurityHeaders(res, 'application/json; charset=utf-8');
  res.statusCode = status;
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`Request payload exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(req)) {
      return sendJson(res, 403, { error: 'Forbidden: untrusted cross-origin request blocked.' });
    }

    try {
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          app: 'TrialPulse Global',
          hasApiKey: Boolean(getApiKey()),
          archiveFiles: currentArchive.files.length
        });
      }

      if (method === 'GET' && pathname === '/api/settings') {
        const key = getApiKey();
        return sendJson(res, 200, {
          hasApiKey: Boolean(key),
          maskedKey: maskKey(key),
          supportedCountries: SUPPORTED_COUNTRIES
        });
      }

      if (method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req, 64 * 1024);
        const newKey = String(body.apiKey || '').trim();
        if (!newKey) {
          return sendJson(res, 400, { error: 'apiKey is required.' });
        }
        process.env.SUBQ_API_KEY = newKey;
        const lines = [`SUBQ_API_KEY=${newKey}`, `PORT=${process.env.PORT || 4174}`];
        await fsp.writeFile(ENV_PATH, `${lines.join('\n')}\n`, 'utf8');
        return sendJson(res, 200, { ok: true, maskedKey: maskKey(newKey) });
      }

      if (method === 'GET' && pathname === '/api/archive/state') {
        const archiveId = reqUrl.searchParams.get('archiveId') || '';
        const archive = resolveStagingArchive(archiveId);
        return sendJson(res, 200, buildArchivePayload(archive));
      }

      if (method === 'POST' && pathname === '/api/archive/reset') {
        const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
        if (body.archiveId && stagingArchives.has(body.archiveId)) {
          stagingArchives.delete(body.archiveId);
        }
        currentArchive = makeEmptyArchive();
        return sendJson(res, 200, buildArchivePayload(currentArchive));
      }

      if (method === 'GET' && pathname === '/api/demo') {
        const demo = buildDemo12YearArchive();
        const mimicFiles = mimicDefaultFiles.length > 0 ? mimicDefaultFiles : await scanPatientFolder(MIMIC_CASE1_DIR).catch(() => []);
        const selectedFiles = mimicFiles.length > 0 ? mimicFiles : demo.files;
        const selectedMode = mimicFiles.length > 0 ? 'demo-mimic' : 'demo-12yr';
        const selectedTitle =
          mimicFiles.length > 0
            ? `Real Hospital Case — MIT MIMIC-IV Patient #10014354 (${selectedFiles.length} files)`
            : demo.title;

        const stored = registerStagingArchive({
          mode: selectedMode,
          title: selectedTitle,
          caseTitle: '',
          files: selectedFiles,
          localProtocols: demo.localProtocols
        });
        const metrics = extractArchiveMetrics(selectedFiles);
        const reqScope = reqUrl.searchParams.get('country') || 'Global';
        const includeDemoTrials = reqScope !== 'AuditOnly';
        const manualCondition = String(reqUrl.searchParams.get('condition') || '').trim();
        const effectiveCondition = includeDemoTrials
          ? manualCondition || buildSmartConditionQuery(metrics.detectedConditions || [])
          : '';
        const conditionAutoDetected = Boolean(includeDemoTrials && !manualCondition && effectiveCondition);
        const pub = await getPublicMedicalKnowledge({
          country: reqScope,
          condition: effectiveCondition,
          drugs: metrics.activeDrugs,
          live: reqUrl.searchParams.get('live') === '1',
          includeTrials: includeDemoTrials
        });
        return sendJson(res, 200, buildArchivePayload(stored, {
          publicKnowledge: {
            usedFallback: pub.usedFallback,
            trialsCount: pub.trials.fetchedCount,
            trialsTotalAvailable: pub.trials.totalAvailable,
            fdaCount: pub.fda.fetchedCount,
            country: pub.trials.country,
            effectiveCondition,
            conditionAutoDetected
          }
        }));
      }

      if (method === 'GET' && pathname === '/api/public-data') {
        const country = reqUrl.searchParams.get('country') || 'Global';
        const manualCondition = String(reqUrl.searchParams.get('condition') || '').trim();
        const live = reqUrl.searchParams.get('live') !== '0';
        const metrics = extractArchiveMetrics(currentArchive.files);
        const includeTrials = country !== 'AuditOnly';
        const effectiveCondition = includeTrials
          ? manualCondition || buildSmartConditionQuery(metrics.detectedConditions || [])
          : '';
        const conditionAutoDetected = Boolean(includeTrials && !manualCondition && effectiveCondition);
        const pub = await getPublicMedicalKnowledge({
          country,
          condition: effectiveCondition,
          drugs: metrics.activeDrugs,
          live,
          includeTrials
        });
        return sendJson(res, 200, { ...pub, effectiveCondition, conditionAutoDetected });
      }

      if (method === 'POST' && pathname === '/api/archive/upload') {
        const body = await readJsonBody(req);
        const rawIncoming = Array.isArray(body.files) ? body.files : [];
        const append = Boolean(body.append);
        const patientFiles = ingestUploadedFiles(rawIncoming);

        // Optional SubQ Files API (up to 50 MiB PDF/Word) fallback for low-text scanned PDFs or DOCX files
        await attachSubqFilesForUnsupportedDocs(getApiKey(), patientFiles);

        const prevArchive = resolveStagingArchive(body.archiveId);
        const canAppendToPrev = append && prevArchive.mode === 'user-upload' && Array.isArray(prevArchive.files);
        let mergedFiles = canAppendToPrev ? [...prevArchive.files, ...patientFiles] : patientFiles;
        if (mergedFiles.length > MAX_ARCHIVE_FILES) {
          throw new Error(`Archive file cap reached (maximum ${MAX_ARCHIVE_FILES} files per archive).`);
        }

        const budgetResult = enforceArchiveTokenBudget(mergedFiles, ARCHIVE_MAX_SAFE_TOKENS);
        mergedFiles = budgetResult.files;

        const canKeepPrevProtocols = prevArchive.mode === 'user-upload' || prevArchive.mode === 'local-folder';
        const localProtocols = Array.isArray(body.protocols) && body.protocols.length
          ? ingestUploadedFiles(body.protocols, { maxFiles: 12 }).map((p) => ({
              id: p.id,
              filename: p.filename,
              content: p.content
            }))
          : canKeepPrevProtocols
            ? prevArchive.localProtocols
            : [];

        const firstName = mergedFiles[0]?.filename || '';
        const derivedTitle =
          sanitizeCaseTitle(body.caseTitle) ||
          (canAppendToPrev ? sanitizeCaseTitle(prevArchive.caseTitle) : '') ||
          sanitizeCaseTitle(firstName) ||
          `Uploaded Patient Archive (${mergedFiles.length} files)`;
        const stored = registerStagingArchive({
          mode: 'user-upload',
          title: `Uploaded Patient Archive (${mergedFiles.length} files)`,
          caseTitle: derivedTitle,
          files: mergedFiles,
          localProtocols
        });
        return sendJson(res, 200, buildArchivePayload(stored, { droppedCount: budgetResult.droppedCount }));
      }

      if (method === 'POST' && pathname === '/api/archive/protocol') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const incoming = ingestUploadedFiles(body.protocols || [], { maxFiles: 12 }).map((p) => ({
          id: p.id,
          filename: p.filename,
          content: p.content
        }));
        if (incoming.length === 0) {
          return sendJson(res, 400, { error: 'At least one protocol/guideline file is required.' });
        }
        const targetArchive = resolveStagingArchive(body.archiveId);
        const updatedArchive = {
          ...targetArchive,
          localProtocols: [...(targetArchive.localProtocols || []), ...incoming].slice(-16)
        };
        currentArchive = updatedArchive;
        if (updatedArchive.archiveId) stagingArchives.set(updatedArchive.archiveId, updatedArchive);
        return sendJson(res, 200, buildArchivePayload(updatedArchive));
      }

      if (method === 'POST' && pathname === '/api/archive/scan-folder') {
        const body = await readJsonBody(req, 64 * 1024);
        const files = await scanPatientFolder(body.folderPath);
        if (files.length === 0) {
          return sendJson(res, 400, { error: 'No supported medical files (.pdf, .docx, .doc, .txt, .md, .csv, .json, .png, .jpg, .webp) found.' });
        }
        await attachSubqFilesForUnsupportedDocs(getApiKey(), files);
        const prevArchive = resolveStagingArchive(body.archiveId);
        const canKeepPrevProtocols = prevArchive.mode === 'user-upload' || prevArchive.mode === 'local-folder';
        const folderBase = path.basename(path.resolve(String(body.folderPath).trim())) || 'Local Folder';
        const stored = registerStagingArchive({
          mode: 'local-folder',
          title: `${folderBase} (${files.length} files)`,
          caseTitle: sanitizeCaseTitle(body.caseTitle) || sanitizeCaseTitle(folderBase),
          files,
          localProtocols: canKeepPrevProtocols ? prevArchive.localProtocols : []
        });
        return sendJson(res, 200, buildArchivePayload(stored));
      }

      if (method === 'POST' && pathname === '/api/agent/run') {
        const body = await readJsonBody(req, 2 * 1024 * 1024);
        const apiKey = getApiKey();
        if (!apiKey) {
          return sendJson(res, 400, { error: 'SUBQ_API_KEY is missing. Add your SubQ API key in Settings.' });
        }
        const activeArchive = resolveStagingArchive(body.archiveId);
        if (!activeArchive.files || activeArchive.files.length === 0) {
          return sendJson(res, 400, { error: 'No active patient archive loaded. Upload files or load the real hospital test case first.' });
        }
        const country = String(body.country || 'Global');
        const includeTrials = body.includeTrials !== false && country !== 'AuditOnly';
        const condition = String(body.condition || '');
        const caseTitle = sanitizeCaseTitle(body.caseTitle) || activeArchive.caseTitle || '';
        const language = body.language === 'ar' ? 'ar' : 'en';
        const reasoningEffort = ['low', 'high', 'max'].includes(body.reasoningEffort) ? body.reasoningEffort : 'low';
        const scale = body.scale === 'contextmax' ? 'contextmax' : 'standard';
        const livePublic = body.livePublic !== false;
        const sessionId = `tp-${crypto.randomUUID()}`;

        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const ac = new AbortController();
        req.on('close', () => ac.abort());

        const sendEvent = (evt) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(evt)}\n\n`);
          }
        };

        try {
          const metrics = extractArchiveMetrics(activeArchive.files);
          const manualCondition = String(condition || '').trim();
          const effectiveCondition = includeTrials
            ? manualCondition || buildSmartConditionQuery(metrics.detectedConditions || [])
            : '';
          const conditionAutoDetected = Boolean(includeTrials && !manualCondition && effectiveCondition);
          sendEvent({
            stage: 'public_data',
            status: 'running',
            message: includeTrials
              ? `Fetching recruiting trials (${country}, mode: ${scale}${effectiveCondition ? `, query: ${effectiveCondition}` : ''}) & openFDA Boxed Warnings...`
              : `Fetching official openFDA Boxed Warnings (Audit-Only mode, scale: ${scale})...`
          });
          const pub = await getPublicMedicalKnowledge({
            country,
            condition: effectiveCondition,
            drugs: metrics.activeDrugs,
            live: livePublic,
            scale,
            includeTrials
          });
          sendEvent({
            stage: 'public_data',
            status: 'done',
            trialsCount: pub.trials.fetchedCount,
            trialsTotalAvailable: pub.trials.totalAvailable,
            fdaCount: pub.fda.fetchedCount,
            usedFallback: pub.usedFallback,
            effectiveCondition,
            conditionAutoDetected
          });

          await runTrialPulseAgent({
            apiKey,
            sessionId,
            country,
            archiveMode: activeArchive.mode,
            archiveTitle: activeArchive.title,
            caseTitle,
            patientFiles: activeArchive.files,
            trials: pub.trials.studies,
            fdaLabels: pub.fda.labels,
            localProtocols: activeArchive.localProtocols,
            language,
            reasoningEffort,
            scale,
            effectiveCondition,
            conditionAutoDetected,
            signal: ac.signal,
            onEvent: sendEvent
          });
        } catch (err) {
          sendEvent({ stage: 'error', status: 'error', message: err.message });
        } finally {
          if (!res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/cases') {
        const limit = Number(reqUrl.searchParams.get('limit') || 30);
        const offset = Number(reqUrl.searchParams.get('offset') || 0);
        const q = reqUrl.searchParams.get('q') || '';
        const list = await listCases({ limit, offset, q });
        return sendJson(res, 200, {
          ok: true,
          total: list.total,
          cases: list.cases.map((c) => ({
            ...c,
            chatCacheWarm: isSessionWarm(c.sessionId)
          }))
        });
      }

      if (pathname.startsWith('/api/cases/')) {
        let caseId = '';
        try {
          caseId = decodeURIComponent(pathname.slice('/api/cases/'.length));
        } catch {
          return sendJson(res, 400, { error: 'Malformed caseId in URL.' });
        }
        if (method === 'GET') {
          const caseRecord = await getCaseById(caseId);
          if (!caseRecord) return sendJson(res, 404, { error: 'Saved case not found.' });
          const warm = isSessionWarm(caseRecord.sessionId);
          return sendJson(res, 200, {
            ok: true,
            caseRecord,
            chatCacheWarm: warm,
            chatMode: warm ? 'warm-archive' : 'report-only'
          });
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, 32 * 1024);
          const renamed = await renameCaseById(caseId, body.title);
          if (!renamed) return sendJson(res, 404, { error: 'Saved case not found.' });
          return sendJson(res, 200, { ok: true, summary: renamed.summary, caseTitle: renamed.summary.title });
        }
        if (method === 'DELETE') {
          const deleted = await deleteCaseById(caseId, { syncLatestPath: LATEST_REPORT_PATH });
          if (!deleted) return sendJson(res, 404, { error: 'Saved case not found.' });
          evictSession(deleted.sessionId);
          return sendJson(res, 200, { ok: true, deletedCaseId: caseId });
        }
      }

      if (method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req, 512 * 1024);
        const apiKey = getApiKey();
        if (!apiKey) {
          return sendJson(res, 400, { error: 'SUBQ_API_KEY is missing.' });
        }
        const caseId = body.caseId ? String(body.caseId) : '';
        const question = String(body.question || '').trim();
        const chatLang = body.language === 'ar' ? 'ar' : 'en';
        const fallbackReport = caseId ? await getCaseById(caseId) : null;
        try {
          const out = await chatWithArchive({
            apiKey,
            sessionId: String(body.sessionId || fallbackReport?.sessionId || ''),
            question,
            language: chatLang,
            fallbackReport
          });
          if (caseId && fallbackReport) {
            await appendCaseChat(caseId, [
              { role: 'user', text: question },
              { role: 'assistant', text: out.answer, telemetry: out.telemetry, chatMode: out.chatMode }
            ]);
          }
          return sendJson(res, 200, out);
        } catch (err) {
          if (/expired or not found/i.test(err.message || '')) {
            return sendJson(res, 409, { code: 'SESSION_EXPIRED', error: err.message });
          }
          throw err;
        }
      }

      if (method === 'GET' && pathname === '/api/latest') {
        const latest = (await getLatestCase()) || (await loadLatestPersistedReport());
        return sendJson(res, 200, { latest });
      }

      if (method === 'POST' && pathname === '/api/translate-report') {
        const body = await readJsonBody(req, 12 * 1024 * 1024);
        const reqCaseId = body.caseId || body.report?.caseId || '';
        const storedCase = reqCaseId ? await getCaseById(String(reqCaseId)).catch(() => null) : null;
        const report = storedCase || body.report || (await getLatestCase()) || (await loadLatestPersistedReport());
        if (!report?.analysis) {
          return sendJson(res, 404, { error: 'No report analysis available to translate.' });
        }
        const targetLanguage = body.targetLanguage === 'en' ? 'en' : 'ar';
        const sourceLang = report.language === 'ar' ? 'ar' : 'en';
        const cachedTranslations = {
          ...(storedCase?.translations || {}),
          ...(body.report?.translations || {}),
          ...(report.translations || {}),
          [sourceLang]: report.analysis
        };

        let translatedAnalysis = null;
        let telemetry = null;
        if (cachedTranslations[targetLanguage] && typeof cachedTranslations[targetLanguage] === 'object') {
          translatedAnalysis = cachedTranslations[targetLanguage];
          telemetry = { model: 'bilingual-cache', parallelShards: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, durationMs: 1, cachedTranslation: true };
        } else {
          const apiKey = getApiKey();
          if (!apiKey) {
            return sendJson(res, 400, { error: 'SUBQ_API_KEY is missing.' });
          }
          const out = await translateReportAnalysis({
            apiKey,
            analysis: report.analysis,
            targetLanguage
          });
          translatedAnalysis = out.analysis;
          telemetry = out.telemetry;
          cachedTranslations[targetLanguage] = translatedAnalysis;
        }

        const translatedAt = new Date().toISOString();
        let updatedReport = {
          ...report,
          language: targetLanguage,
          translatedAt,
          translationTelemetry: telemetry,
          translations: cachedTranslations,
          analysis: translatedAnalysis
        };
        if (storedCase?.caseId) {
          updatedReport =
            (await updateCaseTranslation(storedCase.caseId, {
              language: targetLanguage,
              analysis: translatedAnalysis,
              translations: cachedTranslations,
              translatedAt,
              translationTelemetry: telemetry
            })) || updatedReport;
        } else if (!body.report) {
          try {
            await fsp.mkdir(path.dirname(LATEST_REPORT_PATH), { recursive: true });
            await fsp.writeFile(LATEST_REPORT_PATH, JSON.stringify(updatedReport, null, 2), 'utf8');
          } catch {
            // non-fatal
          }
        }
        return sendJson(res, 200, { ok: true, report: updatedReport, telemetry });
      }

      if (method === 'POST' && pathname === '/api/export') {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const reqCaseId = body.caseId || body.report?.caseId || '';
        const storedCase = reqCaseId ? await getCaseById(String(reqCaseId)).catch(() => null) : null;
        const report = storedCase || body.report || (await getLatestCase()) || (await loadLatestPersistedReport());
        if (!report) return sendJson(res, 404, { error: 'No completed report to export.' });
        const reqLang = (body.language || report.language) === 'ar' ? 'ar' : 'en';
        const a = report.translations?.[reqLang] || report.analysis || {};
        const isAr = reqLang === 'ar';
        const isAuditOnly = report.country === 'AuditOnly';
        const scopeTextAr = isAuditOnly
          ? 'تدقيق طبي وسلامة أدوية فقط (بدون تجارب سريرية)'
          : report.country === 'Global' || !report.country
            ? 'عالمياً (جميع الدول)'
            : report.country;
        const scopeTextEn = isAuditOnly
          ? 'Medical Archive & Drug Safety Audit Only (No Clinical Trials)'
          : report.country === 'Global' || !report.country
            ? 'Global (Worldwide)'
            : report.country;
        const dateTag = String(report.completedAt || new Date().toISOString()).slice(0, 10);
        const slug = buildExportSlug(report.caseTitle || report.archiveTitle || '', report.caseId || '');
        const suggestedFilename = `trialpulse-${slug}-${dateTag}-${reqLang}.md`;
        const trialsSectionAr = isAuditOnly
          ? [
              `## التجارب السريرية`,
              `- تم تشغيل هذا الفحص بوضع التدقيق الطبي وسلامة الأدوية فقط (بدون بحث في التجارب السريرية).`
            ]
          : [
              `## فرز التجارب السريرية (${scopeTextAr})`,
              ...(a.trialMatches || []).map(
                (t) => `- **${t.nctId}** (${t.eligibilityStatus}): ${t.title} — ${t.matchReason} (${t.url || ''})`
              )
            ];
        const trialsSectionEn = isAuditOnly
          ? [
              `## Clinical Trial Screening`,
              `- Audit-Only mode was selected; clinical trial screening was skipped.`
            ]
          : [
              `## Clinical Trial Screening (${scopeTextEn})`,
              ...(a.trialMatches || []).map(
                (t) => `- **${t.nctId}** (${t.eligibilityStatus}): ${t.title} — ${t.matchReason} (${t.url || ''})`
              )
            ];
        const md = isAr
          ? [
              `# TrialPulse Global — موجز النقاش الطبي للطبيب`,
              ...(report.caseTitle ? [`- **الحالة:** ${report.caseTitle}`] : []),
              `- **نطاق التدقيق والتجارب السريرية:** ${scopeTextAr}`,
              `- **تاريخ الإنشاء:** ${report.completedAt || ''}`,
              `- **السجلات المحللة:** ${report.metrics?.fileCount || 0} ملف (${report.metrics?.imageCount || 0} مخطط/صورة)`,
              `- **أهم المؤشرات:** eGFR=${report.metrics?.latestEgfr ?? 'N/A'} | HbA1c=${report.metrics?.latestHba1c ?? 'N/A'}% | INR=${report.metrics?.latestInr ?? 'N/A'} | QTc=${report.metrics?.latestQtcMs ?? 'N/A'}ms`,
              `- **نطاق السياق وعمق التدقيق:** ${report.scale || 'standard'} | reasoning=${report.reasoningEffort || 'low'} | prompt_tokens=${report.savantTelemetry?.promptTokens ?? 'N/A'} | files_api=${report.subqFilesAttached || 0}`,
              `- **فحص SubQ Snap 1.3 المتوازي:** ${report.aggregateTelemetry?.snapQuestionsEvaluated ?? 0} قراراً منظماً (${report.aggregateTelemetry?.snapTotalMs ?? 0} مللي ثانية، $0 مخرجات)`,
              `- **التكلفة والكفاءة:** $${(report.aggregateTelemetry?.totalCostUsd ?? 0).toFixed(6)} (أوفر بـ ${report.aggregateTelemetry?.savingsMultiplier ?? 0}x من Sonnet)`,
              `- **تنبيه:** أداة مساعدة للبحث والتحضير قبل زيارة الطبيب فقط — وليست تشخيصاً أو وصفة علاجية.`,
              ``,
              `## الملخص التنفيذي`,
              a.executiveSummary || '',
              ``,
              `## تحذيرات FDA الصندوقية وسلامة الأدوية`,
              ...(a.drugSafetyAlerts || []).map(
                (d) => `- **[${d.severity}] ${d.drug}** (${d.interactingDrugs || ''}): ${d.fdaBoxedWarning || ''} — ${d.reason || ''} *إجراء للطبيب:* ${d.actionForDoctor || ''} [${d.sourceRef || ''}]`
              ),
              ``,
              ...trialsSectionAr,
              ``,
              `## أسئلة النقاش الجاهزة للطبيب`,
              a.doctorDiscussionBrief || ''
            ].join('\n')
          : [
              `# TrialPulse Global — Clinician Discussion Brief`,
              ...(report.caseTitle ? [`- **Case:** ${report.caseTitle}`] : []),
              `- **Audit Scope / Jurisdiction:** ${scopeTextEn}`,
              `- **Generated At:** ${report.completedAt || ''}`,
              `- **Records Analyzed:** ${report.metrics?.fileCount || 0} files (${report.metrics?.imageCount || 0} charts/scans)`,
              `- **Key Labs:** eGFR=${report.metrics?.latestEgfr ?? 'N/A'} | HbA1c=${report.metrics?.latestHba1c ?? 'N/A'}% | INR=${report.metrics?.latestInr ?? 'N/A'} | QTc=${report.metrics?.latestQtcMs ?? 'N/A'}ms`,
              `- **Context Scale & Depth:** ${report.scale || 'standard'} | reasoning=${report.reasoningEffort || 'low'} | prompt_tokens=${report.savantTelemetry?.promptTokens ?? 'N/A'} | files_api=${report.subqFilesAttached || 0}`,
              `- **Parallel SubQ Snap 1.3 Audit:** ${report.aggregateTelemetry?.snapQuestionsEvaluated ?? 0} structured decisions (${report.aggregateTelemetry?.snapTotalMs ?? 0} ms, $0 output tokens)`,
              `- **Cost & Cache Efficiency:** $${(report.aggregateTelemetry?.totalCostUsd ?? 0).toFixed(6)} (${report.aggregateTelemetry?.savingsMultiplier ?? 0}x cheaper than Sonnet)`,
              `- **Disclaimer:** Research & clinician-discussion aid only. Not a substitute for physician/pharmacist evaluation.`,
              ``,
              `## Executive Summary`,
              a.executiveSummary || '',
              ``,
              `## FDA Boxed Warnings & Drug Safety Alerts`,
              ...(a.drugSafetyAlerts || []).map(
                (d) => `- **[${d.severity}] ${d.drug}** (${d.interactingDrugs || ''}): ${d.fdaBoxedWarning || ''} — ${d.reason || ''} *Action for clinician:* ${d.actionForDoctor || ''} [${d.sourceRef || ''}]`
              ),
              ``,
              ...trialsSectionEn,
              ``,
              `## Doctor-Ready Discussion Questions`,
              a.doctorDiscussionBrief || ''
            ].join('\n');
        return sendJson(res, 200, { markdown: md, suggestedFilename });
      }

      // Static frontend serving (with path traversal guard & no-store cache control)
      if (method === 'GET') {
        const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, cleanRel);
        if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        const stat = await fsp.stat(resolved).catch(() => null);
        if (!stat || !stat.isFile()) {
          return sendJson(res, 404, { error: 'Not found' });
        }
        const ext = path.extname(resolved).toLowerCase();
        setSecurityHeaders(res, MIME_MAP[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store, must-revalidate');
        res.statusCode = 200;
        const buf = await fsp.readFile(resolved);
        res.end(buf);
        return;
      }

      return sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || 'Internal server error' });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = Number(process.env.PORT || 4174);
  const server = createServer();
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`TrialPulse Global running at http://127.0.0.1:${PORT}`);
  });
}
