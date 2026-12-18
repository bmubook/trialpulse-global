import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { estimateTokens, redactSecrets } from './subq.js';

export const SAVANT_MAX_CONTEXT_TOKENS = 4_194_304;
export const ARCHIVE_MAX_SAFE_TOKENS = 3_400_000;
export const MAX_ARCHIVE_FILES = 2_000;
export const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_IMAGE_FILE_BYTES = 10 * 1024 * 1024;

const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.hl7', '.fhir', '.log']);
const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

/**
 * Resolve a target path safely underneath a canonical root, rejecting symlinks or traversal outside root.
 */
export function safeResolveUnderRoot(rootDir, targetPath) {
  const realRoot = fs.realpathSync(rootDir);
  const resolved = path.resolve(realRoot, targetPath);
  const realTarget = fs.realpathSync(resolved);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Security block: path escapes archive root (${targetPath})`);
  }
  return realTarget;
}

/**
 * Best-effort zero-dependency PDF text extraction supporting uncompressed and FlateDecode text streams.
 */
export function extractPdfTextBestEffort(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return '';
  const latin = buffer.toString('latin1');
  const pieces = [];

  const collectTextOperators = (streamStr) => {
    const parenMatches = streamStr.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g);
    for (const m of parenMatches) {
      const cleaned = m[1]
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '')
        .replace(/\\t/g, ' ')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\');
      if (cleaned.trim()) pieces.push(cleaned);
    }
    const tjArrayMatches = streamStr.matchAll(/\[((?:[^\[\]]|\n)*?)\]\s*TJ/g);
    for (const m of tjArrayMatches) {
      const inner = [...m[1].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)].map((x) =>
        x[1].replace(/\\([()\\])/g, '$1')
      );
      if (inner.length) pieces.push(inner.join(''));
    }
  };

  let idx = 0;
  let streamCount = 0;
  while (idx < latin.length && streamCount < 150) {
    const sPos = latin.indexOf('stream', idx);
    if (sPos === -1) break;
    const ePos = latin.indexOf('endstream', sPos + 6);
    if (ePos === -1) break;
    streamCount += 1;
    let bodyStart = sPos + 6;
    if (latin[bodyStart] === '\r' && latin[bodyStart + 1] === '\n') bodyStart += 2;
    else if (latin[bodyStart] === '\n' || latin[bodyStart] === '\r') bodyStart += 1;
    let bodyEnd = ePos;
    while (bodyEnd > bodyStart && (latin[bodyEnd - 1] === '\n' || latin[bodyEnd - 1] === '\r')) bodyEnd -= 1;

    const rawSlice = buffer.subarray(bodyStart, bodyEnd);
    let decodedText = '';
    try {
      decodedText = zlib.inflateSync(rawSlice).toString('utf8');
    } catch {
      decodedText = rawSlice.toString('latin1');
    }
    collectTextOperators(decodedText);
    idx = ePos + 9;
  }

  return pieces.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Extract clinical record date/year from filename, explicit metadata, or document header while
 * ignoring shifted birth-date lines (e.g., MIMIC-IV "Shifted BirthDate: 2086-10-08").
 */
export function extractClinicalRecordDate(filename = '', content = '', explicitDate = '') {
  const cleanExplicit = String(explicitDate || '').trim();
  const isGenericExplicit = /^(?:uploaded(?:\s+pdf|\s+document)?|unknown|n\/a)$/i.test(cleanExplicit);
  if (cleanExplicit && !isGenericExplicit) {
    const dm = cleanExplicit.match(/((?:19|20|21|22)\d{2}-\d{2}-\d{2})/);
    const ym = cleanExplicit.match(/(19\d{2}|20\d{2}|21\d{2}|22\d{2})/);
    if (dm || ym) {
      return { date: dm ? dm[1] : ym[1], year: (dm ? dm[1] : ym[1]).slice(0, 4) };
    }
  }

  const fname = String(filename || '');
  const fnFull = fname.match(/((?:19|20|21|22)\d{2}-\d{2}-\d{2})/);
  if (fnFull) return { date: fnFull[1], year: fnFull[1].slice(0, 4) };
  const fnYear = fname.match(/(19\d{2}|20\d{2}|21\d{2}|22\d{2})/);
  if (fnYear) return { date: fnYear[1], year: fnYear[1] };

  const headerSlice = String(content || '')
    .slice(0, 900)
    .replace(/(?:shifted\s+)?(?:birth\s*date|date\s+of\s+birth|dob|born)\s*[:=]?\s*\d{4}(?:-\d{2}-\d{2})?/gi, ' ');
  const contentFull = headerSlice.match(/((?:19|20|21|22)\d{2}-\d{2}-\d{2})/);
  if (contentFull) return { date: contentFull[1], year: contentFull[1].slice(0, 4) };
  const contentYear = headerSlice.match(/\b(19\d{2}|20\d{2}|21\d{2}|22\d{2})\b/);
  if (contentYear) return { date: contentYear[1], year: contentYear[1] };

  return { date: '', year: '' };
}

/**
 * Detect whether extracted PDF text is empty, too short, or garbled (e.g., CID/Arabic font streams).
 */
export function isLowQualityPdfExtract(text = '') {
  const s = String(text || '').trim();
  if (!s || s.length < 60) return true;
  const readable = s.match(/[a-zA-Z0-9\u0600-\u06FF\s.,:;!?()/%+\-]/g) || [];
  return readable.length / s.length < 0.55;
}

/**
 * Ingest uploaded base64 files (supports 60–120 files of PDFs, labs, clinical notes, and radiology PNG/JPEG/WebP scans).
 */
export function ingestUploadedFiles(rawFiles = [], { maxFiles = MAX_ARCHIVE_FILES } = {}) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new Error('No files provided for upload.');
  }
  if (rawFiles.length > maxFiles) {
    throw new Error(`Archive upload limited to ${maxFiles} files per packet.`);
  }

  const normalized = [];
  for (let i = 0; i < rawFiles.length; i++) {
    const f = rawFiles[i] || {};
    const filename = path.basename(String(f.filename || f.name || `record_${i + 1}.txt`));
    const ext = path.extname(filename).toLowerCase();
    const b64 = String(f.base64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = b64 ? Buffer.from(b64, 'base64') : Buffer.from(String(f.text || ''), 'utf8');

    const mime = IMAGE_MIME_BY_EXT[ext] || (String(f.mimeType || '').startsWith('image/') ? String(f.mimeType) : '');
    if (mime && buf.length > MAX_IMAGE_FILE_BYTES) {
      throw new Error(`Image "${filename}" exceeds SubQ ${Math.round(MAX_IMAGE_FILE_BYTES / (1024 * 1024))} MiB per-image limit.`);
    }
    if (!mime && buf.length > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`File "${filename}" exceeds SubQ ${Math.round(MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MiB per-file limit.`);
    }

    if (mime) {
      const recDate = extractClinicalRecordDate(filename, '', f.date);
      normalized.push({
        id: `up_${String(normalized.length + 1).padStart(3, '0')}`,
        filename,
        date: recDate.date || 'Uploaded',
        category: String(f.category || 'Imaging / Scan'),
        kind: 'image',
        mediaType: mime === 'image/jpg' ? 'image/jpeg' : mime,
        sizeBytes: buf.length,
        dataUri: `data:${mime === 'image/jpg' ? 'image/jpeg' : mime};base64,${buf.toString('base64')}`,
        content: `Attached clinical image/scan (${filename}, ${buf.length} bytes). Inspect visual findings carefully.`
      });
    } else if (ext === '.pdf' || String(f.mimeType || '') === 'application/pdf') {
      const extracted = extractPdfTextBestEffort(buf);
      const clean = redactSecrets(extracted).cleaned;
      const recDate = extractClinicalRecordDate(filename, clean, f.date);
      const lowQuality = isLowQualityPdfExtract(clean);
      normalized.push({
        id: `up_${String(normalized.length + 1).padStart(3, '0')}`,
        filename,
        date: recDate.date || 'Uploaded PDF',
        category: 'PDF Clinical Document',
        kind: lowQuality ? 'scanned_pdf_notice' : 'text',
        mimeType: 'application/pdf',
        sizeBytes: buf.length,
        _rawBuffer: lowQuality || clean.length < 400 ? buf : undefined,
        content:
          !lowQuality
            ? clean
            : `[IMAGE-ONLY OR LOW-TEXT PDF: ${filename} (${buf.length} bytes). Export scanned pages to PNG/JPEG if handwritten stamps or chart graphics need multimodal inspection.]`
      });
    } else if (ext === '.docx' || ext === '.doc') {
      const recDate = extractClinicalRecordDate(filename, '', f.date);
      normalized.push({
        id: `up_${String(normalized.length + 1).padStart(3, '0')}`,
        filename,
        date: recDate.date || 'Uploaded Document',
        category: 'Word Clinical Document',
        kind: 'doc_upload_notice',
        mimeType:
          ext === '.docx'
            ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : 'application/msword',
        sizeBytes: buf.length,
        _rawBuffer: buf,
        content: `[WORD DOCUMENT: ${filename} (${buf.length} bytes). Requires SubQ Files API key or plain-text export if binary.]`
      });
    } else {
      const rawTxt = buf.toString('utf8');
      const clean = redactSecrets(rawTxt).cleaned;
      const recDate = extractClinicalRecordDate(filename, clean, f.date);
      normalized.push({
        id: `up_${String(normalized.length + 1).padStart(3, '0')}`,
        filename,
        date: recDate.date || 'Uploaded',
        category: TEXT_EXTS.has(ext) ? 'Clinical Document' : 'Record',
        kind: 'text',
        sizeBytes: buf.length,
        content: clean
      });
    }
  }
  return normalized;
}

/**
 * Scan a local directory (60–120+ medical files) with strict symlink boundary enforcement.
 */
export async function scanPatientFolder(folderPath, { maxFiles = MAX_ARCHIVE_FILES } = {}) {
  if (!folderPath || !String(folderPath).trim()) {
    throw new Error('Folder path is required.');
  }
  const absRoot = path.resolve(String(folderPath).trim());
  const st = await fsp.stat(absRoot).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new Error(`Directory not found: ${absRoot}`);
  }
  const realRoot = fs.realpathSync(absRoot);
  const collected = [];

  async function walk(dir) {
    if (collected.length >= maxFiles) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (collected.length >= maxFiles) break;
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      let safePath;
      try {
        safePath = safeResolveUnderRoot(realRoot, full);
      } catch {
        continue; // skip symlinks escaping root cleanly
      }
      const fst = await fsp.stat(safePath);
      if (fst.isDirectory()) {
        await walk(safePath);
      } else if (fst.isFile() && fst.size <= MAX_SINGLE_FILE_BYTES) {
        const ext = path.extname(ent.name).toLowerCase();
        if (TEXT_EXTS.has(ext) || IMAGE_MIME_BY_EXT[ext] || ext === '.pdf' || ext === '.docx' || ext === '.doc') {
          const buf = await fsp.readFile(safePath);
          collected.push({
            filename: path.relative(realRoot, safePath).replace(/\\/g, '/'),
            mimeType:
              IMAGE_MIME_BY_EXT[ext] ||
              (ext === '.pdf'
                ? 'application/pdf'
                : ext === '.docx'
                  ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                  : ext === '.doc'
                    ? 'application/msword'
                    : 'text/plain'),
            base64: buf.toString('base64')
          });
        }
      }
    }
  }

  await walk(realRoot);
  if (collected.length === 0) return [];
  return ingestUploadedFiles(collected, { maxFiles });
}

/**
 * Estimate token footprint of one normalized archive record inside SubQ Savant 1.4.
 */
export function estimateSingleFileTokens(f = {}) {
  if (f?.kind === 'image') return 200;
  if (f?.subqFileId) {
    return Math.max(estimateTokens(f.content || ''), Math.ceil((Number(f.sizeBytes) || 0) / 180));
  }
  return estimateTokens(f?.content || '') + 24;
}

/**
 * Compute live patient-archive utilization against SubQ Savant 1.4's 4,194,304-token ceiling.
 */
export function computeArchiveTokenBudget(files = [], { scale = 'standard', includeTrials = true } = {}) {
  const list = Array.isArray(files) ? files : [];
  let textAndDocTokens = 0;
  let imageCount = 0;
  for (const f of list) {
    if (f?.kind === 'image') {
      imageCount += 1;
    } else {
      textAndDocTokens += estimateSingleFileTokens(f);
    }
  }
  const countedImages = Math.min(imageCount, 16);
  const archiveTokens = textAndDocTokens + countedImages * 200;
  const reservedKnowledgeTokens = !includeTrials
    ? 120_000
    : scale === 'ultramax'
      ? 3_200_000
      : scale === 'contextmax'
        ? 1_100_000
        : 350_000;
  const maxArchiveTokens = Math.min(ARCHIVE_MAX_SAFE_TOKENS, Math.max(200_000, SAVANT_MAX_CONTEXT_TOKENS - reservedKnowledgeTokens));
  const totalEstimatedTokens = archiveTokens + reservedKnowledgeTokens;
  const remainingPatientTokens = Math.max(0, maxArchiveTokens - archiveTokens);
  const utilizationPct = Number(Math.min(100, (totalEstimatedTokens / SAVANT_MAX_CONTEXT_TOKENS) * 100).toFixed(1));
  const archivePct = Number(Math.min(100, (archiveTokens / maxArchiveTokens) * 100).toFixed(1));

  return {
    maxContextTokens: SAVANT_MAX_CONTEXT_TOKENS,
    maxArchiveTokens,
    archiveTokens,
    reservedKnowledgeTokens,
    totalEstimatedTokens,
    remainingPatientTokens,
    utilizationPct,
    archivePct,
    withinBudget: archiveTokens <= maxArchiveTokens,
    fileCount: list.length,
    maxFiles: MAX_ARCHIVE_FILES
  };
}

/**
 * Keep the chronologically newest records that safely fit inside SubQ Savant 1.4's 4M context budget.
 */
export function enforceArchiveTokenBudget(files = [], maxArchiveTokens = ARCHIVE_MAX_SAFE_TOKENS) {
  const sorted = [...(Array.isArray(files) ? files : [])].sort((a, b) => {
    const da = String(a.date || '');
    const db = String(b.date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    return String(a.filename || '').localeCompare(String(b.filename || ''));
  });
  const totalTokens = sorted.reduce((sum, f) => sum + estimateSingleFileTokens(f), 0);
  if (totalTokens <= maxArchiveTokens || sorted.length <= 1) {
    return { files: sorted, droppedCount: 0, keptTokens: totalTokens };
  }

  const keptReversed = [];
  let runningTokens = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const f = sorted[i];
    const tok = estimateSingleFileTokens(f);
    if (runningTokens + tok <= maxArchiveTokens || keptReversed.length === 0) {
      keptReversed.push(f);
      runningTokens += tok;
    }
  }
  const kept = keptReversed.reverse();
  return {
    files: kept,
    droppedCount: Math.max(0, sorted.length - kept.length),
    keptTokens: runningTokens
  };
}

/**
 * Collect user-facing warnings for scanned/image-only PDFs, 16-image vision cap, and 4M token budget overflow.
 */
export function collectArchiveWarnings(files = []) {
  const warnings = [];
  const scannedPdfs = files
    .filter((f) => (f.kind === 'scanned_pdf_notice' || f.kind === 'doc_upload_notice') && !f.subqFileId)
    .map((f) => f.filename);
  if (scannedPdfs.length > 0) {
    const sample = scannedPdfs.slice(0, 3).join(', ');
    warnings.push({
      code: 'SCANNED_PDF_LOW_TEXT',
      count: scannedPdfs.length,
      sample,
      message: `${scannedPdfs.length} PDF file(s) had minimal extractable text (${sample}). Export image-only PDFs as PNG/JPEG for visual scan review.`
    });
  }
  const imageCount = files.filter((f) => f.kind === 'image' && f.dataUri).length;
  if (imageCount > 16) {
    warnings.push({
      code: 'IMAGE_CAP_NEWEST_16',
      count: imageCount,
      kept: 16,
      message: `${imageCount} images uploaded; automatically selected the 16 most recent scans/charts for multimodal vision inspection.`
    });
  }
  const budget = computeArchiveTokenBudget(files);
  if (!budget.withinBudget) {
    warnings.push({
      code: 'TOKEN_BUDGET_EXCEEDED',
      count: files.length,
      archiveTokens: budget.archiveTokens,
      maxArchiveTokens: budget.maxArchiveTokens,
      message: `Archive exceeds SubQ's 4,194,304-token window (${budget.archiveTokens.toLocaleString()} / ${budget.maxArchiveTokens.toLocaleString()} patient tokens); newest records within the 4M budget will be prioritized.`
    });
  }
  return warnings;
}

/**
 * Deterministic extractor pulling quantitative clinical values and active medications across any lifetime archive.
 */
export function extractArchiveMetrics(files = []) {
  let latestEgfr = null;
  let latestCreatinine = null;
  let latestHba1c = null;
  let latestInr = null;
  let latestQtcMs = null;
  let latestAlt = null;
  let latestAst = null;
  let latestPotassium = null;
  let minYear = null;
  let maxYear = null;
  const egfrByYear = new Map();
  const foundDrugs = new Set();
  const specificConditions = new Set();
  let hasHypertension = false;

  const conditionRules = [
    { rx: /chronic\s+lymphocytic\s+leukemia|\bCLL\b/i, term: 'chronic lymphocytic leukemia' },
    { rx: /\bleukemia\b|\blymphoma\b|\bmyeloma\b/i, term: 'leukemia OR lymphoma', skipIf: 'chronic lymphocytic leukemia' },
    { rx: /\b(?:carcinoma|adenocarcinoma|melanoma|sarcoma|malignant\s+neoplasm|breast\s+cancer|lung\s+cancer|colon\s+cancer|prostate\s+cancer)\b/i, term: 'cancer' },
    { rx: /\b(?:heart\s+failure|congestive\s+heart\s+failure|cardiogenic\s+shock|cardiomyopathy)\b/i, term: 'heart failure' },
    { rx: /\b(?:chronic\s+kidney\s+disease|ckd\s+stage|acute\s+kidney\s+(?:failure|injury)|renal\s+failure|end-stage\s+renal)\b/i, term: 'kidney disease' },
    { rx: /\b(?:atrial\s+fibrillation|atrial\s+flutter)\b/i, term: 'atrial fibrillation' },
    { rx: /\b(?:type\s*2\s+diabetes|type\s*1\s+diabetes|diabetes\s+mellitus|diabetic\s+polyneuropathy|diabetic\s+nephropathy|T2DM|T1DM)\b/i, term: 'diabetes' },
    { rx: /\b(?:coronary\s+artery\s+disease|atherosclerotic\s+heart|myocardial\s+infarction|angina)\b/i, term: 'coronary artery disease' },
    { rx: /\b(?:chronic\s+obstructive\s+pulmonary|\bCOPD\b|emphysema)\b/i, term: 'COPD' },
    { rx: /\b(?:cerebral\s+infarction|ischemic\s+stroke|hemorrhagic\s+stroke|\bstroke\b|transient\s+ischemic\s+attack)\b/i, term: 'stroke' },
    { rx: /\b(?:cirrhosis|hepatic\s+failure|hepatocellular|fatty\s+liver|mash|nash)\b/i, term: 'liver disease' },
    { rx: /\b(?:rheumatoid\s+arthritis|lupus|crohn|ulcerative\s+colitis|multiple\s+sclerosis)\b/i, term: 'autoimmune disease' },
    { rx: /\b(?:asthma|pulmonary\s+fibrosis|pulmonary\s+hypertension)\b/i, term: 'pulmonary disease' },
    { rx: /\b(?:epilepsy|seizure\s+disorder|parkinson|alzheimer)\b/i, term: 'neurological disorder' }
  ];

  const knownDrugs = [
    'metformin', 'warfarin', 'amiodarone', 'clopidogrel', 'semaglutide',
    'lisinopril', 'atorvastatin', 'apixaban', 'rivaroxaban', 'empagliflozin',
    'dapagliflozin', 'spironolactone', 'digoxin', 'insulin', 'furosemide',
    'methotrexate', 'lithium', 'tacrolimus', 'cyclosporine', 'levothyroxine',
    'carvedilol', 'losartan', 'valsartan', 'amlodipine', 'hydrochlorothiazide',
    'ibuprofen', 'naproxen', 'prednisone', 'sertraline', 'fluoxetine',
    'valproate', 'carbamazepine', 'allopurinol', 'vancomycin', 'gentamicin'
  ];

  const drugStopwords = new Set([
    'total', 'dose', 'daily', 'twice', 'once', 'every', 'tablet', 'tablets', 'capsule',
    'oral', 'about', 'after', 'before', 'since', 'level', 'ratio', 'stage', 'grade',
    'score', 'serum', 'blood', 'urine', 'creatinine', 'potassium', 'sodium', 'glucose',
    'lactate', 'albumin', 'baseline', 'panel', 'value', 'range', 'weight', 'height',
    'years', 'months', 'weeks', 'days', 'hours', 'minutes'
  ]);

  const sorted = [...files].sort((a, b) => {
    const da = String(a.date || '');
    const db = String(b.date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    return String(a.filename || '').localeCompare(String(b.filename || ''));
  });

  for (const f of sorted) {
    const txt = String(f.content || '');
    const recDate = extractClinicalRecordDate(f.filename, f.kind !== 'image' ? txt : '', f.date);
    const year = recDate.year;
    const timelineKey = recDate.date || year;
    if (year) {
      const yNum = Number(year);
      if (minYear === null || yNum < minYear) minYear = yNum;
      if (maxYear === null || yNum > maxYear) maxYear = yNum;
    }

    if (f.kind !== 'image') {
      const lines = txt.split(/\r?\n/);
      for (const line of lines) {
        // Ignore threshold/inclusion rule sentences unless clearly a lab result line
        if (/threshold|exclusion|inclusion|target\b|requires?\s+egfr|>=|<=|<|>/i.test(line) && !/:\s*\d/.test(line)) {
          continue;
        }
        const egfrMatches = [
          ...line.matchAll(/\beGFR\b(?:\s*\([^)]*\))?(?:\s+reference\s+from\s+\d{4})?\s*[:=]?\s*(\d+(?:\.\d+)?)/gi)
        ];
        for (const m of egfrMatches) {
          const val = Number(m[1]);
          if (Number.isFinite(val) && val > 1 && val < 200) {
            latestEgfr = val;
            if (timelineKey) {
              egfrByYear.set(timelineKey, { year: timelineKey, date: recDate.date || year, value: val, file: f.filename });
            }
          }
        }
      }
    }

    for (const m of txt.matchAll(/Serum\s+Creatinine\s*[:=]\s*(\d+(?:\.\d+)?)/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0.1 && val < 30) latestCreatinine = val;
    }

    for (const m of txt.matchAll(/\b(?:HbA1c|HgbA1c|Hemoglobin\s+A1c)\b[^0-9\n]{0,16}(\d+(?:\.\d+)?)/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 3 && val <= 20) latestHba1c = val;
    }

    for (const m of txt.matchAll(/\bINR(?:\s*\(PT\))?\s*[:=]\s*(\d+(?:\.\d+)?)/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 0.5 && val <= 15) latestInr = val;
    }

    for (const m of txt.matchAll(/QTc[^0-9\n]{0,24}(\d{3})(?:\s*ms)?/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 300 && val <= 700) latestQtcMs = val;
    }

    for (const m of txt.matchAll(/Potassium\s*[:=]\s*(\d+(?:\.\d+)?)/gi)) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 1 && val <= 12) latestPotassium = val;
    }

    const altAstMatches = [...txt.matchAll(/ALT\/AST\s*[:=]\s*(\d+)\s*\/\s*(\d+)/gi)];
    if (altAstMatches.length > 0) {
      const last = altAstMatches[altAstMatches.length - 1];
      latestAlt = Number(last[1]);
      latestAst = Number(last[2]);
    } else {
      for (const m of txt.matchAll(/\bALT\)?\s*[:=]\s*(\d+(?:\.\d+)?)/gi)) {
        latestAlt = Number(m[1]);
      }
      for (const m of txt.matchAll(/\bAST\)?\s*[:=]\s*(\d+(?:\.\d+)?)/gi)) {
        latestAst = Number(m[1]);
      }
    }

    const lower = txt.toLowerCase();
    for (const d of knownDrugs) {
      if (lower.includes(d)) foundDrugs.add(d);
    }

    // Generic medication capture from "<DrugName> <dose> mg/mcg/g/IU" patterns
    const dosageMatches = txt.matchAll(/\b([A-Za-z][a-z]{3,24})(?:\s+HCl|\s+Sodium)?\s+\d+(?:\.\d+)?\s*(?:mg|mcg|g|IU|units)\b/g);
    for (const dm of dosageMatches) {
      const cand = dm[1].toLowerCase();
      if (!drugStopwords.has(cand)) foundDrugs.add(cand);
    }

    if (f.kind !== 'image') {
      for (const rule of conditionRules) {
        if (rule.skipIf && specificConditions.has(rule.skipIf)) continue;
        if (rule.rx.test(txt)) {
          specificConditions.add(rule.term);
        }
      }
      if (/\b(?:essential\s+hypertension|hypertension)\b/i.test(txt)) {
        hasHypertension = true;
      }
    }
  }

  const detectedConditions = [];
  for (const rule of conditionRules) {
    if (specificConditions.has(rule.term)) {
      if (rule.skipIf && specificConditions.has(rule.skipIf)) continue;
      detectedConditions.push(rule.term);
      if (detectedConditions.length >= 4) break;
    }
  }
  if (detectedConditions.length < 3 && hasHypertension) {
    detectedConditions.push('hypertension');
  }

  const currentYear = new Date().getFullYear();
  const dateShifted = maxYear !== null && maxYear > currentYear + 1;
  const rawTimeline = [...egfrByYear.values()].slice(-24).map((pt) => {
    const ptYear = Number(String(pt.date || pt.year || '').slice(0, 4));
    const mm = String(pt.date || '').match(/^\d{4}-(\d{2})/)?.[1] || '';
    const relY = dateShifted && minYear && Number.isFinite(ptYear) ? Math.max(1, ptYear - minYear + 1) : null;
    const relativeLabel = relY ? (mm ? `Y${relY}-${mm}` : `Y${relY}`) : '';
    return { ...pt, relativeLabel };
  });

  return {
    fileCount: files.length,
    textRecordCount: files.filter((f) => f.kind !== 'image').length,
    imageCount: files.filter((f) => f.kind === 'image').length,
    minYear,
    maxYear,
    spanYears: minYear !== null && maxYear !== null ? Math.max(1, maxYear - minYear) : null,
    dateShifted,
    shiftAnchorYear: dateShifted ? minYear : null,
    latestEgfr,
    latestCreatinine,
    latestHba1c,
    latestInr,
    latestQtcMs,
    latestPotassium,
    latestAlt,
    latestAst,
    activeDrugs: [...foundDrugs],
    detectedConditions,
    egfrTimeline: rawTimeline
  };
}

/**
 * Build a ClinicalTrials.gov `query.cond` OR-query from auto-detected primary archive conditions.
 */
export function buildSmartConditionQuery(detectedConditions = []) {
  const clean = (Array.isArray(detectedConditions) ? detectedConditions : [])
    .map((c) => String(c || '').trim())
    .filter(Boolean);
  if (clean.length === 0) return '';
  return clean.slice(0, 4).join(' OR ');
}

/**
 * Build an immutable canonical multi-million-token prompt prefix so Savant Prompt Cache
 * stays byte-identical across deep pass, self-repair delta, and follow-up user chats.
 */
export function buildArchiveContext({
  patientFiles = [],
  trials = [],
  fdaLabels = [],
  localProtocols = [],
  country = 'Saudi Arabia'
}) {
  const knowledgeSections = [];
  knowledgeSections.push(`\n=== RECRUITING CLINICAL TRIALS FROM CLINICALTRIALS.GOV (${trials.length} FULL PROTOCOLS) ===`);
  for (const t of trials) {
    const locs = (t.locations || [])
      .slice(0, 8)
      .map((l) => `${l.facility}${l.city ? `, ${l.city}` : ''} (${l.country})`)
      .join(' | ');
    const arms = (t.armGroups || [])
      .map((a) => `${a.label} [${a.type}]: ${a.description}`)
      .join(' || ');
    const outcomes = (t.primaryOutcomes || [])
      .map((o) => `${o.measure} (${o.timeFrame})`)
      .join('; ');
    knowledgeSections.push(
      `[TRIAL | ${t.nctId} | STATUS: ${t.status} | PHASES: ${(t.phases || []).join(',') || 'N/A'} | URL: ${t.url}]\n` +
        `TITLE: ${t.title}\n` +
        `CONDITIONS: ${(t.conditions || []).join(', ')}\n` +
        `INTERVENTIONS: ${(t.interventions || []).join('; ')}\n` +
        (arms ? `ARMS: ${arms}\n` : '') +
        (outcomes ? `PRIMARY_OUTCOMES: ${outcomes}\n` : '') +
        `AGE: ${t.minAge} to ${t.maxAge} | SEX: ${t.sex}\n` +
        `LOCATIONS: ${locs || country}\n` +
        `SUMMARY: ${t.briefSummary}\n` +
        (t.detailedDescription ? `DETAILED_DESCRIPTION:\n${t.detailedDescription}\n` : '') +
        `ELIGIBILITY_CRITERIA:\n${t.eligibilityCriteria}`
    );
  }

  knowledgeSections.push(`\n=== OFFICIAL FDA DRUG LABELS & BOXED WARNINGS (${fdaLabels.length} FULL LABELS) ===`);
  for (const lbl of fdaLabels) {
    knowledgeSections.push(
      `[FDA_LABEL | GENERIC: ${lbl.genericName} | BRAND: ${lbl.brandName}]\n` +
        `BOXED_WARNING: ${lbl.boxedWarning || 'None listed'}\n` +
        `CONTRAINDICATIONS: ${lbl.contraindications || 'None listed'}\n` +
        `DRUG_INTERACTIONS: ${lbl.drugInteractions || 'None listed'}\n` +
        `WARNINGS: ${lbl.warnings || 'None listed'}\n` +
        `ADVERSE_REACTIONS: ${lbl.adverseReactions || 'None listed'}\n` +
        `CLINICAL_PHARMACOLOGY: ${lbl.clinicalPharmacology || 'None listed'}\n` +
        `RENAL_HEPATIC_USE: ${lbl.renalHepaticUse || 'None listed'}\n` +
        `DOSAGE: ${lbl.dosageAndAdmin || 'None listed'}`
    );
  }

  if (localProtocols.length > 0) {
    knowledgeSections.push(`\n=== LOCAL / NATIONAL / CLINIC GUIDELINES (${localProtocols.length} PLAYBOOKS) ===`);
    for (const p of localProtocols) {
      knowledgeSections.push(`[LOCAL_PROTOCOL | ${p.filename}]\n${p.content}`);
    }
  }

  const knowledgeTokens = estimateTokens(knowledgeSections.join('\n\n'));
  const dynamicPatientBudget = Math.min(
    ARCHIVE_MAX_SAFE_TOKENS,
    Math.max(200_000, SAVANT_MAX_CONTEXT_TOKENS - knowledgeTokens - 120_000)
  );
  const { files: sortedFiles, droppedCount, keptTokens } = enforceArchiveTokenBudget(patientFiles, dynamicPatientBudget);

  const sections = [];
  sections.push(`=== TARGET COUNTRY / CLINICAL JURISDICTION: ${country} ===`);
  sections.push(`=== PATIENT LONGITUDINAL ARCHIVE (${sortedFiles.length} FILES) ===`);

  for (let i = 0; i < sortedFiles.length; i++) {
    const f = sortedFiles[i];
    const bodyText = f.subqFileId
      ? `[ATTACHED VIA SUBQ FILES API: ${f.filename} | file_id=${f.subqFileId} | status=${f.subqFileStatus || 'processed'}]`
      : f.content || '';
    sections.push(
      `[RECORD #${i + 1} | DATE: ${f.date || 'N/A'} | CATEGORY: ${f.category || 'Record'} | FILE: ${f.filename}]\n${bodyText}`
    );
  }

  const textBlock = [...sections, ...knowledgeSections].join('\n\n');
  const allImages = sortedFiles.filter((f) => f.kind === 'image' && f.dataUri);
  // Select the 16 most recent images chronologically when archive exceeds SubQ's 16-image vision cap
  const imageDataUris = allImages.slice(-16).map((f) => ({ filename: f.filename, dataUri: f.dataUri }));
  const subqFiles = sortedFiles
    .filter((f) => f.subqFileId)
    .map((f) => ({
      filename: f.filename,
      fileId: f.subqFileId,
      status: f.subqFileStatus || 'processed'
    }));
  const warnings = collectArchiveWarnings(sortedFiles);
  if (droppedCount > 0) {
    warnings.push({
      code: 'TOKEN_BUDGET_CAPPED',
      count: droppedCount,
      keptTokens,
      maxContextTokens: SAVANT_MAX_CONTEXT_TOKENS,
      message: `Kept newest ${sortedFiles.length} records (${keptTokens.toLocaleString()} tokens) and omitted ${droppedCount} oldest record(s) to stay strictly under SubQ Savant 1.4's 4,194,304-token ceiling.`
    });
  }

  return {
    textBlock,
    imageDataUris,
    subqFiles,
    warnings,
    stats: {
      estimatedTextTokens: estimateTokens(textBlock),
      fileCount: sortedFiles.length,
      droppedForTokenBudget: droppedCount,
      totalImageCount: allImages.length,
      imageCount: imageDataUris.length,
      subqFilesCount: subqFiles.length,
      trialCount: trials.length,
      fdaLabelCount: fdaLabels.length,
      protocolCount: localProtocols.length
    }
  };
}
