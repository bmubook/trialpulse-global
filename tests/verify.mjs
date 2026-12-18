import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildSavantPayload,
  buildSnapPayload,
  extractJsonObject,
  uploadSubqFile,
  waitForSubqFileProcessed,
  deleteSubqFile,
  callSavant
} from '../src/subq.js';
import { buildDemo12YearArchive } from '../src/demo-archive.js';
import {
  extractArchiveMetrics,
  ingestUploadedFiles,
  scanPatientFolder,
  safeResolveUnderRoot,
  extractPdfTextBestEffort,
  isLowQualityPdfExtract,
  buildSmartConditionQuery,
  computeArchiveTokenBudget,
  enforceArchiveTokenBudget,
  MAX_ARCHIVE_FILES,
  SAVANT_MAX_CONTEXT_TOKENS,
  buildArchiveContext
} from '../src/archive.js';
import { verifyClinicalOutput } from '../src/verifier.js';
import { getPublicMedicalKnowledge } from '../src/public-data.js';
import { runTrialPulseAgent, chatWithArchive, translateReportAnalysis, buildParallelSnapQuestions } from '../src/agent.js';
import {
  saveNewCase,
  listCases,
  getCaseById,
  renameCaseById,
  updateCaseTranslation,
  appendCaseChat,
  deleteCaseById
} from '../src/cases-store.js';
import { createServer } from '../server.js';
import { I18N } from '../public/i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadEnvKey() {
  if (process.env.SUBQ_API_KEY) return process.env.SUBQ_API_KEY.trim();
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = raw.match(/^\s*SUBQ_API_KEY\s*=\s*(.+)$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
  } catch {
    return '';
  }
}

async function runTests() {
  console.log('1) Testing SubQ payload builders & JSON extractor...');
  const savPayload = buildSavantPayload({
    messages: [{ role: 'user', content: 'hi' }],
    sessionId: 'sess-1',
    reasoningEffort: 'low'
  });
  assert.equal('temperature' in savPayload, false, 'Savant payload MUST omit temperature');
  assert.equal('max_tokens' in savPayload, false, 'Savant payload MUST omit max_tokens when maxTokens is null');
  assert.equal(savPayload.prompt_cache_key, 'sess-1');

  const maxPayload = buildSavantPayload({
    messages: [{ role: 'user', content: 'audit' }],
    sessionId: 'sess-max',
    reasoningEffort: 'max',
    responseFormat: { type: 'json_object' }
  });
  assert.equal(maxPayload.reasoning_effort, 'max');
  assert.deepEqual(maxPayload.response_format, { type: 'json_object' });
  assert.equal('max_tokens' in maxPayload, false);

  const manyTrials = Array.from({ length: 300 }, (_, i) => ({
    nctId: `NCT${String(i).padStart(8, '0')}`,
    title: `Trial ${i}`,
    briefTitle: `Trial ${i}`
  }));
  const parallelQs = buildParallelSnapQuestions({
    trials: manyTrials,
    activeDrugs: ['Metformin', 'Warfarin', 'Amiodarone', 'Clopidogrel', 'Atorvastatin', 'Lisinopril', 'Furosemide', 'Apixaban']
  });
  assert.ok(Object.keys(parallelQs).length <= 256 && Object.keys(parallelQs).length >= 200, 'Parallel Snap questions must pack densely up to the 256 cap');

  const samplePngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const snapPayload = buildSnapPayload({
    stateText: 'PATIENT KEY sk-secret-1234567890abcdefghij',
    images: [`data:image/png;base64,${samplePngB64}`],
    questions: { q1: { type: 'noul', instructions: 'ok?', criteria: { true: 'yes', false: 'no' } } }
  });
  assert.equal(snapPayload.state.includes('sk-secret-'), false, 'Secrets must be redacted before Snap');
  assert.equal(snapPayload.images.length, 1);
  assert.equal(snapPayload.images[0].mediaType, 'image/png');
  assert.equal(snapPayload.images[0].base64.startsWith('data:'), false, 'Snap base64 must be raw without data URI header');
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });

  console.log('2) Testing 12-Year Demo Archive & Pure-Node PNG Charts...');
  const demo = buildDemo12YearArchive();
  assert.ok(demo.files.length >= 60, `Expected >=60 longitudinal records, got ${demo.files.length}`);
  const imgFiles = demo.files.filter((f) => f.kind === 'image');
  assert.equal(imgFiles.length, 3);
  for (const img of imgFiles) {
    const raw = Buffer.from(img.dataUri.split(',')[1], 'base64');
    assert.deepEqual(raw.subarray(0, 4), Buffer.from([137, 80, 78, 71]), `${img.filename} must be valid PNG`);
  }
  const metrics = extractArchiveMetrics(demo.files);
  assert.equal(metrics.latestEgfr, 27);
  assert.equal(metrics.latestInr, 4.6);
  assert.equal(metrics.latestQtcMs, 492);
  assert.ok(metrics.activeDrugs.includes('metformin'));
  assert.ok(metrics.activeDrugs.includes('warfarin'));
  assert.ok(metrics.detectedConditions.includes('kidney disease'), 'Demo archive must auto-detect kidney disease');
  assert.ok(metrics.detectedConditions.includes('diabetes'), 'Demo archive must auto-detect diabetes');

  const mimicFiles = await scanPatientFolder(path.join(ROOT, 'data/mimic-case-1'));
  const mimicMetrics = extractArchiveMetrics(mimicFiles);
  assert.ok(
    mimicMetrics.detectedConditions.includes('chronic lymphocytic leukemia'),
    'MIMIC-IV #10014354 must auto-detect chronic lymphocytic leukemia'
  );
  assert.ok(
    mimicMetrics.detectedConditions.includes('heart failure'),
    'MIMIC-IV #10014354 must auto-detect heart failure'
  );
  const smartCondQuery = buildSmartConditionQuery(mimicMetrics.detectedConditions);
  assert.ok(smartCondQuery.includes(' OR '), `Expected OR-joined smart condition query, got: ${smartCondQuery}`);

  console.log('3) Testing Archive Security (traversal block) & PDF extraction...');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-sec-'));
  try {
    await fsp.writeFile(path.join(tmpDir, 'ok.txt'), 'hello');
    assert.ok(safeResolveUnderRoot(tmpDir, 'ok.txt').endsWith('ok.txt'));
    assert.throws(() => safeResolveUnderRoot(tmpDir, '../outside.txt'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // Minimal synthetic FlateDecode PDF check
  const pdfTextStream = zlib.deflateSync(Buffer.from('BT (eGFR 29 Metformin Review) Tj ET', 'utf8'));
  const fakePdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 30 >>\nstream\n'), pdfTextStream, Buffer.from('\nendstream\n%%EOF')]);
  assert.ok(extractPdfTextBestEffort(fakePdf).includes('eGFR 29 Metformin Review'));

  const up = ingestUploadedFiles([
    { filename: 'scan.png', mimeType: 'image/png', base64: samplePngB64 },
    { filename: 'note.txt', text: 'eGFR 27 on Warfarin and Amiodarone' },
    { filename: 'scanned_only.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64') }
  ]);
  assert.equal(up.length, 3);
  assert.equal(up[2].kind, 'scanned_pdf_notice');
  assert.equal(isLowQualityPdfExtract(''), true);
  assert.equal(isLowQualityPdfExtract('Normal clinical eGFR 52 mg/dL hemoglobin A1c 7.4% diabetes kidney follow-up note.'), false);
  const garbledPdfStream = zlib.deflateSync(Buffer.from('BT (\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0b\x0c\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f\x7f\x80\x81\x82\x83\x84\x85\x86\x87\x88\x89\x8a\x8b\x8c\x8d\x8e\x8f\x90\x91\x92\x93\x94\x95\x96\x97\x98\x99\x9a\x9b\x9c\x9d\x9e\x9f) Tj ET', 'latin1'));
  const garbledPdf = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length 70 >>\nstream\n'), garbledPdfStream, Buffer.from('\nendstream\n%%EOF')]);
  const garbledUp = ingestUploadedFiles([{ filename: 'cid_garbled.pdf', mimeType: 'application/pdf', base64: garbledPdf.toString('base64') }]);
  assert.equal(garbledUp[0].kind, 'scanned_pdf_notice');
  assert.ok(Buffer.isBuffer(garbledUp[0]._rawBuffer), 'Garbled PDF must retain raw buffer for SubQ Files API fallback');

  assert.equal(MAX_ARCHIVE_FILES, 2000);
  assert.equal(SAVANT_MAX_CONTEXT_TOKENS, 4_194_304);
  const bigBudgetFiles = [
    { id: '1', filename: '2018-old.txt', date: '2018-01-01', kind: 'text', content: 'A'.repeat(400) },
    { id: '2', filename: '2022-mid.txt', date: '2022-01-01', kind: 'text', content: 'B'.repeat(400) },
    { id: '3', filename: '2026-new.txt', date: '2026-01-01', kind: 'text', content: 'C'.repeat(400) }
  ];
  const tb = computeArchiveTokenBudget(bigBudgetFiles);
  assert.equal(tb.maxContextTokens, 4_194_304);
  assert.equal(tb.withinBudget, true);
  const capped = enforceArchiveTokenBudget(bigBudgetFiles, 180);
  assert.equal(capped.droppedCount, 2, 'Enforcer must trim oldest files when exceeding tight budget');
  assert.equal(capped.files.length, 1);
  assert.equal(capped.files[0].filename, '2026-new.txt', 'Enforcer must prioritize newest record');

  const customMetrics = extractArchiveMetrics([
    { filename: '2026.txt', date: '2026-01-01', kind: 'text', content: 'eGFR: 54 mL/min\nThreshold check: requires eGFR >= 30\nMeds: Azathioprine 100 mg, Apixaban 5mg, Everolimus 1.5 mg' }
  ]);
  assert.equal(customMetrics.latestEgfr, 54, 'Threshold sentence must not override real eGFR lab');
  assert.ok(customMetrics.activeDrugs.includes('azathioprine'));
  assert.ok(customMetrics.activeDrugs.includes('everolimus'));

  // Test newest-16 image cap + warnings
  const manyImgs = Array.from({ length: 20 }, (_, i) => ({
    id: `i${i}`,
    filename: `img_${String(i + 1).padStart(2, '0')}.png`,
    date: `2020-01-${String(i + 1).padStart(2, '0')}`,
    kind: 'image',
    dataUri: `data:image/png;base64,${samplePngB64}`,
    content: 'scan'
  }));
  const ctxMany = buildArchiveContext({ patientFiles: [...manyImgs, up[2]], trials: [], fdaLabels: [] });
  assert.equal(ctxMany.imageDataUris.length, 16);
  assert.equal(ctxMany.imageDataUris[15].filename, 'img_20.png', 'Must keep the 16 newest images');
  assert.ok(ctxMany.warnings.some((w) => w.code === 'IMAGE_CAP_NEWEST_16'));
  assert.ok(ctxMany.warnings.some((w) => w.code === 'SCANNED_PDF_LOW_TEXT'));

  const ctxWithSubqFile = buildArchiveContext({
    patientFiles: [{ ...up[2], subqFileId: 'file_mock_123', subqFileStatus: 'processed' }],
    trials: [],
    fdaLabels: []
  });
  assert.equal(ctxWithSubqFile.subqFiles.length, 1);
  assert.equal(ctxWithSubqFile.stats.subqFilesCount, 1);
  assert.equal(ctxWithSubqFile.warnings.some((w) => w.code === 'SCANNED_PDF_LOW_TEXT'), false);

  console.log('4) Testing Deterministic Safety, NCT Anti-Hallucination & Trial Exclusion Verifier...');
  const badCheck = verifyClinicalOutput({
    archiveMetrics: metrics,
    trials: [{ nctId: 'NCT99999999', eligibilityCriteria: 'Inclusion: Adults with eGFR >= 45 mL/min/1.73m2' }],
    fdaLabels: [{ genericName: 'methotrexate', boxedWarning: 'Severe hepatotoxicity and bone marrow suppression boxed warning monitoring required.' }],
    savantResult: {
      drugSafetyAlerts: [],
      trialMatches: [
        { nctId: 'NCT99999999', eligibilityStatus: 'ELIGIBLE' },
        { nctId: 'NCT00000000', eligibilityStatus: 'ELIGIBLE' }
      ],
      doctorDiscussionBrief: 'Too short'
    }
  });
  assert.equal(badCheck.passed, false);
  assert.ok(badCheck.violations.some((v) => v.code === 'MISSED_METFORMIN_RENAL_BOXED_WARNING'));
  assert.ok(badCheck.violations.some((v) => v.code === 'MISSED_WARFARIN_INTERACTION_ALERT'));
  assert.ok(badCheck.violations.some((v) => v.code === 'MISSED_AMIODARONE_QTC_ALERT'));
  assert.ok(badCheck.violations.some((v) => v.code === 'TRIAL_EXCLUSION_VIOLATION'));
  assert.ok(badCheck.violations.some((v) => v.code === 'HALLUCINATED_NCT_ID'));

  const customLabelCheck = verifyClinicalOutput({
    archiveMetrics: { activeDrugs: ['methotrexate'] },
    trials: [],
    fdaLabels: [{ genericName: 'methotrexate', boxedWarning: 'Official FDA Boxed Warning: serious hepatotoxicity and fetal toxicity risk.' }],
    savantResult: { drugSafetyAlerts: [], trialMatches: [], doctorDiscussionBrief: 'Adequate clinician summary explaining risks for physician review.' }
  });
  assert.ok(customLabelCheck.violations.some((v) => v.code === 'MISSED_ACTIVE_DRUG_BOXED_WARNING'));

  const goodCheck = verifyClinicalOutput({
    archiveMetrics: metrics,
    trials: [{ nctId: 'NCT99999999', eligibilityCriteria: 'Inclusion: eGFR >= 45' }],
    savantResult: {
      drugSafetyAlerts: [
        { drug: 'Metformin', severity: 'CRITICAL', reason: 'eGFR is 27 (<30) lactic acidosis contraindication' },
        { drug: 'Warfarin', interactingDrugs: 'Amiodarone + Clopidogrel', severity: 'CRITICAL', reason: 'INR 4.6 bleeding risk' },
        { drug: 'Amiodarone', severity: 'HIGH', reason: 'QTc 492 ms exceeds 480 ms threshold' }
      ],
      trialMatches: [{ nctId: 'NCT99999999', eligibilityStatus: 'INELIGIBLE' }],
      doctorDiscussionBrief: 'Structured physician discussion summary citing 12-year lab dates and FDA boxed warnings for clinical review.'
    }
  });
  assert.equal(goodCheck.passed, true, `Expected goodCheck to pass, got: ${JSON.stringify(goodCheck.violations)}`);

  console.log('5) Testing EN/AR i18n Parity, CSS Variables, and DOM ID Integrity...');
  const enKeys = Object.keys(I18N.en).sort();
  const arKeys = Object.keys(I18N.ar).sort();
  assert.deepEqual(arKeys, enKeys, 'EN and AR i18n keys must match 100%');

  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');

  const definedVars = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const usedVars = [...css.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((m) => m[1]);
  for (const v of usedVars) {
    assert.ok(definedVars.has(v), `Undefined CSS custom property: ${v}`);
  }

  const domIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const staticLookups = [...appJs.matchAll(/\$\('([a-zA-Z0-9_-]+)'\)/g)].map((m) => m[1]);
  for (const id of staticLookups) {
    assert.ok(domIds.has(id), `app.js references missing HTML element id="${id}"`);
  }
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'public/app.js')]);
  execFileSync(process.execPath, ['--check', path.join(ROOT, 'public/i18n.js')]);

  console.log('6) Testing Bundled Public Snapshot (>200K tokens) & HTTP Server Integration + Protocol Preservation + CSRF...');
  const pubSnap = await getPublicMedicalKnowledge({ country: 'Saudi Arabia', drugs: metrics.activeDrugs, live: false });
  assert.ok(pubSnap.trials.studies.length >= 60, `Expected >=60 bundled trials, got ${pubSnap.trials.studies.length}`);
  assert.ok(pubSnap.fda.labels.length >= 20, `Expected >=20 bundled FDA labels, got ${pubSnap.fda.labels.length}`);
  const fullCtxCheck = buildArchiveContext({
    patientFiles: demo.files,
    trials: pubSnap.trials.studies,
    fdaLabels: pubSnap.fda.labels,
    localProtocols: demo.localProtocols
  });
  assert.ok(fullCtxCheck.stats.estimatedTextTokens >= 200_000, `Expected >=200K tokens in full corpus, got ${fullCtxCheck.stats.estimatedTextTokens}`);

  assert.equal(typeof translateReportAnalysis, 'function');

  const srv = createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // Clean-Start verification: server staging archive starts empty
    const initStateRes = await fetch(`${baseUrl}/api/archive/state`);
    assert.equal(initStateRes.status, 200);
    const initStateJson = await initStateRes.json();
    assert.equal(initStateJson.mode, 'empty');
    assert.equal(initStateJson.filesPreview.length, 0);

    // Multi-Case Store isolated temp-dir verification (zero pollution to user reports/cases/)
    const tmpCasesDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tp-cases-'));
    try {
      const rec1 = await saveNewCase(
        {
          sessionId: 'sess-case-1',
          country: 'Global',
          archiveMode: 'user-upload',
          language: 'en',
          metrics: { fileCount: 5, imageCount: 1, latestEgfr: 44 },
          analysis: { executiveSummary: 'EN summary', drugSafetyAlerts: [], trialMatches: [], doctorDiscussionBrief: 'EN brief' }
        },
        { caseTitle: 'Patient Alpha', casesDir: tmpCasesDir }
      );
      const rec2 = await saveNewCase(
        {
          sessionId: 'sess-case-2',
          country: 'AuditOnly',
          archiveMode: 'user-upload',
          language: 'ar',
          metrics: { fileCount: 3, imageCount: 0, latestEgfr: 71 },
          analysis: { executiveSummary: 'AR summary', drugSafetyAlerts: [], trialMatches: [], doctorDiscussionBrief: 'AR brief' }
        },
        { caseTitle: 'Patient Beta', casesDir: tmpCasesDir }
      );
      const listed = await listCases({ casesDir: tmpCasesDir });
      assert.equal(listed.total, 2);
      await renameCaseById(rec1.caseId, 'Patient Alpha Renamed', { casesDir: tmpCasesDir });
      await updateCaseTranslation(
        rec1.caseId,
        {
          language: 'ar',
          analysis: { executiveSummary: 'AR translated summary', drugSafetyAlerts: [], trialMatches: [], doctorDiscussionBrief: 'AR translated brief' }
        },
        { casesDir: tmpCasesDir }
      );
      const loaded1 = await getCaseById(rec1.caseId, { casesDir: tmpCasesDir });
      assert.equal(loaded1.caseTitle, 'Patient Alpha Renamed');
      assert.equal(loaded1.translations.en.executiveSummary, 'EN summary');
      assert.equal(loaded1.translations.ar.executiveSummary, 'AR translated summary');
      const loaded2 = await getCaseById(rec2.caseId, { casesDir: tmpCasesDir });
      assert.equal(loaded2.analysis.executiveSummary, 'AR summary', 'Translating Case 1 MUST never affect Case 2');
      await appendCaseChat(rec1.caseId, [{ role: 'user', text: 'Q1' }, { role: 'assistant', text: 'A1' }], { casesDir: tmpCasesDir });
      const loaded1AfterChat = await getCaseById(rec1.caseId, { casesDir: tmpCasesDir });
      assert.equal(loaded1AfterChat.chatHistory.length, 2);
      await assert.rejects(() => getCaseById('../evil', { casesDir: tmpCasesDir }), /Invalid caseId/);
      await deleteCaseById(rec1.caseId, { casesDir: tmpCasesDir });
      const listedAfterDel = await listCases({ casesDir: tmpCasesDir });
      assert.equal(listedAfterDel.total, 1);
    } finally {
      await fsp.rm(tmpCasesDir, { recursive: true, force: true });
    }

    const h = await fetch(`${baseUrl}/api/health`);
    assert.equal(h.status, 200);
    const hJson = await h.json();
    assert.equal(hJson.ok, true);

    const casesRes = await fetch(`${baseUrl}/api/cases`);
    assert.equal(casesRes.status, 200);
    const casesJson = await casesRes.json();
    assert.equal(casesJson.ok, true);
    assert.ok(Array.isArray(casesJson.cases));

    const badCaseRes = await fetch(`${baseUrl}/api/cases/${encodeURIComponent('../evil')}`);
    assert.equal(badCaseRes.status, 400, 'Invalid caseId path traversal must return 400');

    const csrfDelete = await fetch(`${baseUrl}/api/cases/case-20261218-abcdef12`, {
      method: 'DELETE',
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(csrfDelete.status, 403, 'Foreign Origin DELETE /api/cases must be blocked with 403');

    const csrfRes = await fetch(`${baseUrl}/api/demo`, { method: 'GET' });
    assert.equal(csrfRes.status, 200);
    const demoJson = await csrfRes.json();
    assert.ok(demoJson.localProtocols.length >= 1, 'Demo archive has demo guideline');
    assert.ok(demoJson.publicKnowledge && demoJson.publicKnowledge.trialsCount > 0, 'Demo must include publicKnowledge summary');
    assert.equal(demoJson.publicKnowledge.conditionAutoDetected, true, 'Demo must report conditionAutoDetected=true');
    assert.ok(String(demoJson.publicKnowledge.effectiveCondition || '').includes('chronic lymphocytic leukemia'));

    const evilPost = await fetch(`${baseUrl}/api/archive/upload`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [] })
    });
    assert.equal(evilPost.status, 403, 'Foreign Origin POST must be blocked with 403');

    const evilTrans = await fetch(`${baseUrl}/api/translate-report`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(evilTrans.status, 403, 'Foreign Origin POST /api/translate-report must be blocked with 403');

    const upRes = await fetch(`${baseUrl}/api/archive/upload`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ filename: 'lab.txt', text: 'eGFR 27 Metformin Warfarin' }]
      })
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.metrics.latestEgfr, 27);
    assert.equal(upJson.localProtocols.length, 0, 'User upload MUST NOT inherit demo localProtocols');
    assert.equal(upJson.tokenBudget?.maxContextTokens, 4_194_304, 'Upload payload must include 4M tokenBudget');

    const appendRes = await fetch(`${baseUrl}/api/archive/upload`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        archiveId: upJson.archiveId,
        append: true,
        files: [{ filename: 'lab2.txt', text: 'HbA1c: 7.4% Amiodarone 200 mg' }]
      })
    });
    assert.equal(appendRes.status, 200);
    const appendJson = await appendRes.json();
    assert.equal(appendJson.metrics.fileCount, 2, 'Append upload must merge batch into existing user archive');

    // Reset back to single uploaded file so following test assertion expects fileCount=1 cleanly
    const resetSingleRes = await fetch(`${baseUrl}/api/archive/upload`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ filename: 'lab.txt', text: 'eGFR 27 Metformin Warfarin' }]
      })
    });
    assert.equal(resetSingleRes.status, 200);

    // Ensure attaching a local protocol preserves uploaded patient files!
    const protoRes = await fetch(`${baseUrl}/api/archive/protocol`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocols: [{ filename: 'local_clinic_rule.md', text: 'Avoid Metformin if eGFR < 30.' }]
      })
    });
    assert.equal(protoRes.status, 200);
    const protoJson = await protoRes.json();
    assert.equal(protoJson.metrics.fileCount, 1, 'Attaching local protocol MUST preserve existing patient files');
    assert.ok(protoJson.localProtocols.some((p) => p.filename === 'local_clinic_rule.md'));

    const expRes = await fetch(`${baseUrl}/api/export`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        report: {
          country: 'Saudi Arabia',
          scale: 'contextmax',
          reasoningEffort: 'max',
          subqFilesAttached: 1,
          metrics: { fileCount: 64, imageCount: 3, latestEgfr: 27, latestHba1c: 7.4, latestInr: 4.6, latestQtcMs: 492 },
          savantTelemetry: { promptTokens: 410000 },
          aggregateTelemetry: { snapQuestionsEvaluated: 256, snapTotalMs: 1400, totalCostUsd: 0.041, savingsMultiplier: 29.5 },
          analysis: { executiveSummary: 'Test', drugSafetyAlerts: [], trialMatches: [], doctorDiscussionBrief: 'Brief' }
        }
      })
    });
    assert.equal(expRes.status, 200);
    const expJson = await expRes.json();
    assert.ok(expJson.markdown.includes('Context Scale & Depth:'), 'Export must include Context Scale & Depth telemetry');
    assert.ok(expJson.markdown.includes('Parallel SubQ Snap 1.3 Audit:'), 'Export must include Parallel Snap audit telemetry');

    const mimicRes = await fetch(`${baseUrl}/api/demo?case=mimic-1&live=0`);
    assert.equal(mimicRes.status, 200);
    const mimicJson = await mimicRes.json();
    assert.equal(mimicJson.mode, 'demo-mimic');
    assert.ok(mimicJson.metrics.fileCount >= 25, `Expected >=25 MIMIC-IV files, got ${mimicJson.metrics.fileCount}`);
    assert.ok(mimicJson.metrics.imageCount >= 2, 'MIMIC Case 1 must include chest X-ray & chart images');
    assert.ok(mimicJson.metrics.activeDrugs.length >= 4, 'MIMIC Case 1 must detect multiple active drugs');

    const resetRes = await fetch(`${baseUrl}/api/archive/reset`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.mode, 'empty');
    assert.equal(resetJson.metrics, null);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  const apiKey = loadEnvKey();
  if (process.env.SKIP_LIVE_SUBQ === '1' || !apiKey) {
    console.log('7) Skipping LIVE SubQ end-to-end test (SKIP_LIVE_SUBQ=1 or no SUBQ_API_KEY).');
    console.log('ALL OFFLINE & HTTP TESTS PASSED.');
    return;
  }

  console.log('7) Running LIVE SubQ Max Capabilities Test (Files API + Savant max + ContextMax + 200+ Snap Decisions + Chat Cache Hit)...');
  // 7a) Files API upload -> waitForSubqFileProcessed -> Savant file_id read -> cleanup delete
  const probeFile = await uploadSubqFile({
    apiKey,
    buffer: Buffer.from('Patient record probe: TRIALPULSE_FILES_API_VERIFIED_EGFR_27\n', 'utf8'),
    filename: 'files-api-probe.txt',
    mimeType: 'text/plain'
  });
  let fileReadOk = false;
  try {
    const procFile = await waitForSubqFileProcessed({ apiKey, fileId: probeFile.id, initialStatus: probeFile.status || '' });
    assert.equal(procFile.status, 'processed');
    const fileChat = await callSavant({
      apiKey,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Return the exact token containing EGFR_27 from the attached file.' },
            { type: 'file', file_id: probeFile.id }
          ]
        }
      ],
      reasoningEffort: 'low',
      maxTokens: null,
      stream: false
    });
    fileReadOk = String(fileChat.content || '').includes('TRIALPULSE_FILES_API_VERIFIED_EGFR_27');
    assert.ok(fileReadOk, `Expected Savant to read uploaded file_id content, got: ${fileChat.content}`);
  } finally {
    await deleteSubqFile({ apiKey, fileId: probeFile.id }).catch(() => {});
  }

  // 7b) Verify reasoning_effort: 'max' + response_format JSON live
  const maxCheck = await callSavant({
    apiKey,
    messages: [{ role: 'user', content: 'Return JSON {"status":"ok","effort":"max"} and nothing else.' }],
    reasoningEffort: 'max',
    maxTokens: null,
    responseFormat: { type: 'json_object' },
    stream: false
  });
  const maxParsed = extractJsonObject(maxCheck.content);
  assert.equal(maxParsed?.status, 'ok', 'Savant reasoning_effort=max live JSON call must succeed');

  // 7c) Full ContextMax dual-brain run + persistLatest: true
  const livePub = await getPublicMedicalKnowledge({ country: 'Saudi Arabia', drugs: metrics.activeDrugs, live: true, scale: 'contextmax' });
  const liveSessionId = `tp-verify-${Date.now()}`;
  const report = await runTrialPulseAgent({
    apiKey,
    sessionId: liveSessionId,
    country: 'Saudi Arabia',
    patientFiles: demo.files,
    trials: livePub.trials.studies,
    fdaLabels: livePub.fda.labels,
    localProtocols: demo.localProtocols,
    language: 'en',
    reasoningEffort: 'low',
    scale: 'contextmax',
    persistLatest: true,
    saveToCases: false
  });

  assert.equal(report.snapTriage.telemetry.outputTokens, 0, 'Snap 1.3 must have 0 output tokens');
  assert.ok(report.snapParallelSummary?.totalQuestionsEvaluated >= 240, `Expected >=240 parallel Snap decisions in ContextMax, got ${report.snapParallelSummary?.totalQuestionsEvaluated}`);
  assert.ok(report.snapTriage.telemetry.durationMs > 0);
  assert.ok(report.savantTelemetry.promptTokens >= 850_000, `Expected ContextMax >=850K (~1M) real prompt tokens, got ${report.savantTelemetry.promptTokens}`);
  assert.ok(Array.isArray(report.analysis?.drugSafetyAlerts) && report.analysis.drugSafetyAlerts.length >= 2);
  assert.ok(report.verifier.passed === true || report.selfRepair.passedAfterRepair === true, 'Verifier must pass either initially or after warm self-repair');

  const chatRes = await chatWithArchive({
    apiKey,
    sessionId: liveSessionId,
    question: 'In 2 sentences, why must Metformin be reviewed urgently according to the 2026 lab chart and SFDA/FDA warnings?',
    language: 'en'
  });
  console.log('LIVE_CHAT_TURN1_TELEMETRY:', JSON.stringify(chatRes.telemetry));
  assert.ok(chatRes.answer && chatRes.answer.length > 20);
  assert.ok(chatRes.telemetry.cachedTokens >= 600_000, `Expected >=600K cached_tokens on warm ContextMax follow-up chat, got ${chatRes.telemetry.cachedTokens}`);
  assert.ok(chatRes.telemetry.cacheHitPct >= 90, `Expected >=90% cacheHitPct on warm follow-up chat, got ${chatRes.telemetry.cacheHitPct}%`);

  console.log('LIVE_VERIFICATION_METRICS=' + JSON.stringify({
    fileApiVerified: fileReadOk,
    reasoningMaxVerified: true,
    scale: report.scale,
    trialsSource: livePub.trials.source,
    trialsFetchedCount: livePub.trials.fetchedCount,
    saudiRecruitingTotal: livePub.trials.totalAvailable,
    fdaLabelsLoaded: livePub.fda.fetchedCount,
    snapTriageMs: report.snapTriage.telemetry.durationMs,
    snapQuestionsEvaluated: report.aggregateTelemetry.snapQuestionsEvaluated,
    snapGateMs: report.snapFinalGate.telemetry.durationMs,
    snapTotalMs: report.aggregateTelemetry.snapTotalMs,
    snapOutputTokens: report.snapTriage.telemetry.outputTokens,
    savantPromptTokens: report.savantTelemetry.promptTokens,
    savantCachedTokens: report.savantTelemetry.cachedTokens,
    savantCompletionTokens: report.savantTelemetry.completionTokens,
    savantCostUsd: report.savantTelemetry.costUsd,
    verifierPassed: report.verifier.passed,
    selfRepairTriggered: report.selfRepair.triggered,
    chatPromptTokens: chatRes.telemetry.promptTokens,
    chatCachedTokens: chatRes.telemetry.cachedTokens,
    chatCacheHitPct: chatRes.telemetry.cacheHitPct,
    chatCostUsd: chatRes.telemetry.costUsd,
    totalRunCostUsd: report.aggregateTelemetry.totalCostUsd,
    savingsMultiplierVsSonnet: report.aggregateTelemetry.savingsMultiplier
  }, null, 2));

  console.log('ALL UNIT, HTTP, AND LIVE SUBQ MAX-CAPABILITIES TESTS PASSED.');
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
