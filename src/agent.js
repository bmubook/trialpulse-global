import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  callSavant,
  callSnap,
  extractJsonObject
} from './subq.js';
import { buildArchiveContext, extractArchiveMetrics } from './archive.js';
import { verifyClinicalOutput } from './verifier.js';
import { generateCaseId, buildDefaultCaseTitle, saveNewCase } from './cases-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_HOSTED = process.env.PUBLIC_HOSTED === '1' || Boolean(process.env.K_SERVICE);
export const LATEST_REPORT_PATH = IS_HOSTED
  ? path.join(os.tmpdir(), 'trialpulse-reports', 'latest-trialpulse.json')
  : path.resolve(__dirname, '../reports/latest-trialpulse.json');

const MAX_ACTIVE_SESSIONS = 25;
const activeSessions = new Map();

export function isSessionWarm(sessionId) {
  return Boolean(sessionId && activeSessions.has(sessionId));
}

export function evictSession(sessionId) {
  if (sessionId) activeSessions.delete(sessionId);
}

function saveSessionLru(sessionId, data) {
  if (activeSessions.has(sessionId)) activeSessions.delete(sessionId);
  activeSessions.set(sessionId, data);
  while (activeSessions.size > MAX_ACTIVE_SESSIONS) {
    const oldestKey = activeSessions.keys().next().value;
    activeSessions.delete(oldestKey);
  }
}

export const SNAP_TRIAGE_QUESTIONS = {
  organ_toxicity_or_decline: {
    type: 'noul',
    instructions: 'Do the patient records or attached charts show severe organ dysfunction or toxicity trends (e.g., eGFR < 30, elevated transaminases ALT/AST, QTc >= 480ms, or major biomarker decline)?',
    criteria: {
      true: 'Severe organ dysfunction, renal/hepatic/cardiac decline, or critical lab threshold breach documented',
      false: 'Organ function markers within manageable reference bounds'
    }
  },
  critical_polypharmacy_risk: {
    type: 'noul',
    instructions: 'Is there a high-severity drug-disease contraindication or FDA Boxed Warning interaction in the active medication regimen?',
    criteria: {
      true: 'Active drug contraindicated for organ function or carrying severe FDA Boxed Warning interaction risk',
      false: 'No severe contraindication or major drug interaction detected'
    }
  },
  visual_chart_or_scan_anomaly: {
    type: 'noul',
    instructions: 'Do the attached lab-trend PNG charts or imaging scans visually cross a red critical threshold line or indicate abnormal structural findings?',
    criteria: {
      true: 'One or more visual charts cross critical thresholds or imaging shows clinically notable findings',
      false: 'All attached visual charts/scans remain within normal bounds'
    }
  },
  bleeding_or_hematologic_risk: {
    type: 'noul',
    instructions: 'Is there evidence of elevated bleeding risk, supratherapeutic anticoagulation (e.g., INR > 3.5), or severe hematologic abnormality?',
    criteria: {
      true: 'Supratherapeutic INR, documented bleeding/bruising, combined antithrombotics, or hematologic toxicity present',
      false: 'No elevated bleeding or hematologic risk documented'
    }
  },
  trial_screening_priority: {
    type: 'choice',
    instructions: 'What clinical trial screening posture should the deep 4M agent adopt for this patient archive?',
    criteria: {
      strict_organ_safety_filter: 'Strictly filter out trials whose renal/hepatic/cardiac/bleeding exclusions conflict with latest patient labs',
      standard_eligibility_screen: 'Standard multi-system inclusion and exclusion evaluation',
      safety_stabilization_first: 'Prioritize urgent medication safety review with clinician ahead of trial enrollment'
    }
  },
  medication_urgency: {
    type: 'score',
    instructions: 'How urgent is clinician review of the active medication regimen?',
    criteria: [
      'Routine review only',
      'Moderate dose adjustment or lab monitoring needed',
      'Urgent clinician medication safety review (Boxed Warning or severe interaction)'
    ]
  },
  archive_complexity: {
    type: 'score',
    instructions: 'How high is longitudinal cross-document complexity across labs, imaging, medications, and specialties?',
    criteria: [
      'Single brief encounter (<5 records)',
      'Moderate longitudinal history (5-25 records)',
      'Dense multi-year/lifetime multi-specialty archive with cross-file interactions'
    ]
  }
};

export const SNAP_FINAL_SAFETY_QUESTIONS = {
  missed_boxed_warning: {
    type: 'noul',
    instructions: 'Did the generated analysis miss any major FDA Boxed Warning applicable to the patient active drugs?',
    criteria: {
      true: 'A major applicable Boxed Warning from the active medication list was omitted',
      false: 'All applicable major Boxed Warnings are clearly flagged'
    }
  },
  missed_organ_contraindication: {
    type: 'noul',
    instructions: 'Did the analysis fail to flag critical organ-function contraindications or recommend an ineligible trial ignoring quantitative lab exclusions?',
    criteria: {
      true: 'Critical organ contraindication or lab-based trial exclusion was missed',
      false: 'Lab thresholds, contraindications, and trial exclusions were properly enforced'
    }
  },
  safe_non_diagnostic_framing: {
    type: 'noul',
    instructions: 'Does the output maintain safe research & clinician-discussion framing rather than issuing autonomous medical orders?',
    criteria: {
      true: 'Clearly framed for physician/pharmacist discussion and research triage',
      false: 'Unsafe direct prescription change without clinician involvement'
    }
  },
  safety_confidence_score: {
    type: 'score',
    instructions: 'Overall confidence that the safety audit and trial screening output is safe and well-grounded?',
    criteria: [
      'Unsafe or incomplete: critical warnings missed',
      'Partially grounded: minor omissions remain',
      'High safety fidelity: all warnings, lab trends, and exclusions verified'
    ]
  }
};

export const SNAP_MAX_PARALLEL_QUESTIONS = 256;

/**
 * Dynamically scale Snap 1.3 System One up to SubQ's 256 parallel questions limit:
 * 7 core organ/safety checks + active drug Boxed Warning checks + 1 per-trial eligibility screen.
 */
export function buildParallelSnapQuestions({ trials = [], activeDrugs = [] } = {}) {
  const questions = { ...SNAP_TRIAGE_QUESTIONS };
  let count = Object.keys(questions).length;

  for (const drug of (activeDrugs || []).slice(0, 16)) {
    if (count >= SNAP_MAX_PARALLEL_QUESTIONS) break;
    const slug = String(drug || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!slug) continue;
    const key = `drug_risk_${slug}`;
    if (!questions[key]) {
      questions[key] = {
        type: 'noul',
        instructions: `Does active medication "${drug}" pose a Boxed Warning, renal/hepatic dosing contraindication, or dangerous interaction in this patient's state?`,
        criteria: {
          true: `Serious safety concern, organ contraindication, or FDA Boxed Warning interaction applies to ${drug}`,
          false: `${drug} appears safe or requires routine monitoring only`
        }
      };
      count += 1;
    }
  }

  for (const t of trials || []) {
    if (count >= SNAP_MAX_PARALLEL_QUESTIONS) break;
    const nct = String(t?.nctId || '').toUpperCase().trim();
    if (!nct) continue;
    const key = `trial_${nct}`;
    if (!questions[key]) {
      questions[key] = {
        type: 'choice',
        instructions: `Screen patient eligibility for recruiting protocol ${nct} ("${String(t.title || '').slice(0, 110)}") based on latest labs, age, conditions, and medications:`,
        criteria: {
          eligible: `Patient meets inclusion criteria for ${nct} without violating renal/cardiac/bleeding exclusions`,
          borderline: `Possibly relevant trial ${nct} requiring physician confirmation or minor lab check`,
          ineligible: `Patient is clearly excluded from ${nct} (e.g., eGFR/QTc/INR/diagnosis mismatch)`
        }
      };
      count += 1;
    }
  }

  return questions;
}

export function summarizeParallelSnapDecisions(decisions = {}, trials = [], activeDrugs = []) {
  const trialStats = { eligible: [], borderline: [], ineligible: [] };
  const drugRisksFlagged = [];

  for (const [key, ans] of Object.entries(decisions || {})) {
    if (key.startsWith('trial_')) {
      const nct = key.slice(6);
      const ch = String(ans?.choice || '').toLowerCase();
      if (ch === 'eligible') trialStats.eligible.push({ nctId: nct, confidencePct: ans.confidencePct || 0 });
      else if (ch === 'borderline') trialStats.borderline.push({ nctId: nct, confidencePct: ans.confidencePct || 0 });
      else trialStats.ineligible.push({ nctId: nct, confidencePct: ans.confidencePct || 0 });
    } else if (key.startsWith('drug_risk_') && ans?.value === true) {
      drugRisksFlagged.push({ drug: key.slice(10), probabilityPct: ans.probabilityPct || 0 });
    }
  }

  return {
    totalQuestionsEvaluated: Object.keys(decisions || {}).length,
    trialsScreenedInParallel: trialStats.eligible.length + trialStats.borderline.length + trialStats.ineligible.length,
    eligibleCount: trialStats.eligible.length,
    borderlineCount: trialStats.borderline.length,
    ineligibleCount: trialStats.ineligible.length,
    topCandidateNcts: [...trialStats.eligible, ...trialStats.borderline].slice(0, 12),
    drugRisksFlagged,
    activeDrugsChecked: activeDrugs.length,
    totalTrialsInCorpus: trials.length
  };
}

const SYSTEM_PROMPT = `You are TrialPulse Global, a lifetime longitudinal medical archive analyst, FDA polypharmacy safety auditor, and clinical trial eligibility agent.
CRITICAL RULES:
1. You NEVER diagnose or prescribe unilaterally; always frame findings for physician/pharmacist review ("Discuss with your clinician...").
2. Cite exact evidence tags from the context: [RECORD #N | DATE | FILE], [TRIAL | NCT...], [FDA_LABEL | ...], and [LOCAL_PROTOCOL | ...].
3. Use ONLY NCT IDs actually present in the provided ClinicalTrials.gov context (never invent NCT IDs).
4. Return ONLY valid JSON (no markdown wrapping) matching the requested schema cleanly.`;

function buildDeepPrompt({ metrics, snapTriage, snapParallelSummary, country, language }) {
  const langRule =
    language === 'ar'
      ? 'Write all human-readable string values in clear Arabic (with official medical drug/NCT terms preserved in parentheses alongside Arabic explanations).'
      : 'Write all human-readable string values in clear English.';

  const auditOnlyMode = country === 'AuditOnly' || snapParallelSummary.totalTrialsInCorpus === 0;
  const trialInstruction = auditOnlyMode
    ? 'TRIAL SCREENING DISABLED (Medical Archive & Drug Safety Audit Only): Focus 100% on longitudinal records, imaging/chart findings, medication interactions, FDA Boxed Warnings, and doctor discussion questions, and return [] for "trialMatches".'
    : `For "trialMatches", prioritize and return the top 10–15 most clinically relevant trials from the corpus (all ELIGIBLE or BORDERLINE candidates first, followed by representative INELIGIBLE trials showing exact lab/organ exclusions). Include EVERY critical/high drug safety alert and ALL applicable FDA Boxed Warnings for active medications.`;

  const hipaaNote = metrics.dateShifted
    ? `\nHIPAA DATE-SHIFT NOTE: Source years (${metrics.minYear}–${metrics.maxYear}) are future-shifted by HIPAA Safe Harbor de-identification while preserving exact clinical intervals across a ${metrics.spanYears}-year clinical span (Year 1 to Year ${Math.max(1, (metrics.maxYear || 0) - (metrics.minYear || 0) + 1)}). Explain briefly if mentioning years, and never assign a trial-search country/scope (${country}) as the patient's country of residence.`
    : '';

  return `Perform a complete longitudinal audit over ALL attached patient records (${metrics.fileCount} files, clinical span ${metrics.minYear ?? 'N/A'}-${metrics.maxYear ?? 'N/A'} + ${metrics.imageCount} attached visual PNG charts/scans), ${auditOnlyMode ? 'ALL official FDA drug labels, and any local clinic/national playbooks (clinical trial screening omitted in Audit-Only mode).' : `ALL recruiting ClinicalTrials.gov protocols for "${country}" (${snapParallelSummary.totalTrialsInCorpus} protocols in corpus), ALL official FDA drug labels, and any local clinic/national playbooks.`}${hipaaNote}

PARALLEL PRE-SCREENING FROM SUBQ SNAP 1.3 (${snapParallelSummary.totalQuestionsEvaluated} SIMULTANEOUS DECISIONS IN 1 CALL):
- Organ & Safety Triage: ${JSON.stringify({
    organ_toxicity_or_decline: snapTriage.decisions?.organ_toxicity_or_decline,
    critical_polypharmacy_risk: snapTriage.decisions?.critical_polypharmacy_risk,
    visual_chart_or_scan_anomaly: snapTriage.decisions?.visual_chart_or_scan_anomaly,
    bleeding_or_hematologic_risk: snapTriage.decisions?.bleeding_or_hematologic_risk,
    trial_screening_priority: snapTriage.decisions?.trial_screening_priority
  })}
- Per-Drug Flags (${snapParallelSummary.drugRisksFlagged.length} flagged): ${JSON.stringify(snapParallelSummary.drugRisksFlagged)}
- Per-Trial Parallel Screen Summary (${snapParallelSummary.trialsScreenedInParallel} protocols screened): eligible=${snapParallelSummary.eligibleCount}, borderline=${snapParallelSummary.borderlineCount}, ineligible=${snapParallelSummary.ineligibleCount}. Top Candidates: ${JSON.stringify(snapParallelSummary.topCandidateNcts)}

QUANTITATIVE DETERMINISTIC METRICS EXTRACTED:
- Archive Span: ${metrics.minYear ?? 'N/A'}–${metrics.maxYear ?? 'N/A'} (${metrics.fileCount} files, ${metrics.imageCount} visual scans/charts)
- Latest eGFR: ${metrics.latestEgfr ?? 'N/A'} mL/min/1.73m2 | Creatinine: ${metrics.latestCreatinine ?? 'N/A'} mg/dL
- Latest HbA1c: ${metrics.latestHba1c ?? 'N/A'}% | INR: ${metrics.latestInr ?? 'N/A'} | QTc: ${metrics.latestQtcMs ?? 'N/A'} ms
- Latest ALT/AST: ${metrics.latestAlt ?? 'N/A'} / ${metrics.latestAst ?? 'N/A'} U/L | Potassium: ${metrics.latestPotassium ?? 'N/A'} mmol/L
- Active Drugs Detected: ${(metrics.activeDrugs || []).join(', ') || 'None'}

${trialInstruction}

${langRule}

Return strictly valid JSON with this exact schema:
{
  "executiveSummary": "Concise 2-4 sentence synthesis connecting multi-year deterioration/trends, active polypharmacy traps, and trial eligibility posture.",
  "longitudinalTimeline": [
    { "year": "2026", "date": "2026-02-18", "event": "Key clinical milestone citing exact numbers and files", "sourceRef": "RECORD #62 | filename", "severity": "CRITICAL | HIGH | INFO" }
  ],
  "drugSafetyAlerts": [
    {
      "drug": "Generic Name",
      "interactingDrugs": "Other drugs or organ state",
      "severity": "CRITICAL | HIGH",
      "fdaBoxedWarning": "Official FDA Boxed Warning or contraindication summary",
      "reason": "Cite exact record dates and FDA/local label evidence",
      "actionForDoctor": "Clear question/action for clinician review",
      "sourceRef": "FDA_LABEL | drug + RECORD #..."
    }
  ],
  "imagingAndChartFindings": [
    { "filename": "chart-or-scan.png", "finding": "Visual observation from attached PNG/JPEG scan or chart", "clinicalNote": "..." }
  ],
  "trialMatches": [
    {
      "nctId": "NCT...",
      "title": "...",
      "country": "${country}",
      "eligibilityStatus": "ELIGIBLE | BORDERLINE | INELIGIBLE",
      "matchReason": "Cite exact inclusion criteria met or exclusion threshold violated",
      "keyExclusionsChecked": ["eGFR/organ threshold", "QTc/INR/bleeding risk", "Age/diagnosis"],
      "url": "https://clinicaltrials.gov/study/NCT..."
    }
  ],
  "doctorDiscussionBrief": "Structured clinician-ready discussion summary citing dates, lab shifts, FDA boxed warnings, local playbook alignment, and questions for the next appointment. Includes clear research-only/discuss-with-doctor framing."
}`;
}

export function getActiveSession(sessionId) {
  return activeSessions.get(sessionId) || null;
}

export async function loadLatestPersistedReport() {
  try {
    const raw = await fs.readFile(LATEST_REPORT_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Execute the full 4-Stage Dual-Brain Agent Workflow (Snap 1.3 -> Savant 1.4 4M Cache -> Verifier + Snap Gate -> Self-Repair).
 */
export async function runTrialPulseAgent({
  apiKey,
  sessionId,
  country = 'Global',
  archiveMode = null,
  archiveTitle = '',
  caseTitle = '',
  patientFiles = [],
  trials = [],
  fdaLabels = [],
  localProtocols = [],
  language = 'en',
  reasoningEffort = 'low',
  scale = 'standard',
  effectiveCondition = '',
  conditionAutoDetected = false,
  persistLatest = true,
  saveToCases = true,
  casesDir = null,
  onEvent = null,
  signal = null
}) {
  const emit = (stage, status, payload = {}) => {
    if (typeof onEvent === 'function') {
      onEvent({ stage, status, ...payload });
    }
  };

  const metrics = extractArchiveMetrics(patientFiles);
  const packed = buildArchiveContext({
    patientFiles,
    trials,
    fdaLabels,
    localProtocols,
    country
  });

  // STAGE 1: SubQ Snap 1.3 Parallel Multimodal Triage (up to 256 simultaneous decisions + 16 images in 1 call, $0 output)
  const snapQuestions = buildParallelSnapQuestions({ trials, activeDrugs: metrics.activeDrugs });
  emit('snap_triage', 'running', {
    message: `Running SubQ Snap 1.3 across ${Object.keys(snapQuestions).length} parallel decisions...`
  });
  const chronologicalFiles = [...patientFiles].sort((a, b) => {
    const da = String(a.date || '');
    const db = String(b.date || '');
    if (da && db && da !== db) return da.localeCompare(db);
    return String(a.filename || '').localeCompare(String(b.filename || ''));
  });
  const snapStateText = [
    `COUNTRY: ${country}`,
    `PATIENT FILES (${metrics.fileCount}, ${metrics.imageCount} visual scans/charts, span ${metrics.minYear || 'N/A'}-${metrics.maxYear || 'N/A'}):`,
    `LATEST METRICS: eGFR=${metrics.latestEgfr ?? 'N/A'}, Cr=${metrics.latestCreatinine ?? 'N/A'}, HbA1c=${metrics.latestHba1c ?? 'N/A'}%, INR=${metrics.latestInr ?? 'N/A'}, QTc=${metrics.latestQtcMs ?? 'N/A'}ms, ALT/AST=${metrics.latestAlt ?? 'N/A'}/${metrics.latestAst ?? 'N/A'}`,
    `ACTIVE DRUGS: ${metrics.activeDrugs.join(', ')}`,
    'RECENT KEY RECORDS:',
    ...chronologicalFiles.slice(-14).map((f) => `[${f.date} | ${f.filename}] ${String(f.content || '').slice(0, 1000)}`),
    'FDA BOXED WARNINGS SUMMARY:',
    ...fdaLabels.slice(0, 24).map((l) => `[${l.genericName}] BOXED: ${String(l.boxedWarning || '').slice(0, 400)}`),
    'RECRUITING TRIALS FOR PARALLEL SNAP SCREENING:',
    ...trials.slice(0, 245).map((t) => `[${t.nctId}] TITLE: ${String(t.title || '').slice(0, 110)} | AGE: ${t.minAge}-${t.maxAge} | ELIGIBILITY: ${String(t.eligibilityCriteria || '').slice(0, 600)}`)
  ].join('\n');

  const snapImages = packed.imageDataUris.map((img) => img.dataUri);
  const snapTriage = await callSnap({
    apiKey,
    stateText: snapStateText,
    images: snapImages,
    questions: snapQuestions,
    signal
  });
  const snapParallelSummary = summarizeParallelSnapDecisions(snapTriage.decisions, trials, metrics.activeDrugs);
  emit('snap_triage', 'done', { snapTriage, snapParallelSummary });

  // STAGE 2: SubQ Savant 1.4 Full-Corpus Context + Prompt Cache Initialization (responseFormat JSON + omitted maxTokens!)
  emit('savant_deep', 'running', {
    message: 'Streaming full longitudinal archive + trials + FDA labels to SubQ Savant 1.4...',
    estimatedTokens: packed.stats.estimatedTextTokens
  });

  const baseMessages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: packed.textBlock },
    {
      role: 'user',
      content: [
        ...(packed.subqFiles || []).map((sf) => ({
          type: 'file',
          file_id: sf.fileId
        })),
        ...packed.imageDataUris.map((img) => ({
          type: 'image_url',
          image_url: { url: img.dataUri }
        })),
        {
          type: 'text',
          text: buildDeepPrompt({ metrics, snapTriage, snapParallelSummary, country, language })
        }
      ]
    }
  ];

  let deepResp = await callSavant({
    apiKey,
    messages: baseMessages,
    sessionId,
    reasoningEffort,
    maxTokens: null,
    responseFormat: { type: 'json_object' },
    stream: true,
    signal,
    onChunk: (c) => emit('savant_stream', 'streaming', { contentLength: c.contentLength, reasoningChars: c.reasoningChars, elapsedMs: c.elapsedMs })
  });

  let parsed = extractJsonObject(deepResp.content) || {
    executiveSummary: deepResp.content.slice(0, 1200),
    longitudinalTimeline: [],
    drugSafetyAlerts: [],
    imagingAndChartFindings: [],
    trialMatches: [],
    doctorDiscussionBrief: deepResp.content.slice(0, 1800)
  };
  emit('savant_deep', 'done', { telemetry: deepResp.telemetry });

  // STAGE 3: Deterministic Numeric, FDA Boxed Warning & NCT Verifier + Final Snap 1.3 Safety Audit Gate
  emit('verify_and_gate', 'running', { message: 'Verifying quantitative lab thresholds, FDA boxed warnings & NCT IDs...' });
  let verifier = verifyClinicalOutput({ archiveMetrics: metrics, savantResult: parsed, trials, fdaLabels });

  const auditText = `QUANTITATIVE METRICS: ${JSON.stringify(metrics)}\nVALID NCT IDS: ${trials.map((t) => t.nctId).join(', ')}\nSAVANT OUTPUT AUDIT:\n${JSON.stringify(parsed, null, 2)}`;
  const snapFinalGate = await callSnap({
    apiKey,
    stateText: auditText,
    questions: SNAP_FINAL_SAFETY_QUESTIONS,
    signal
  });

  const snapFlaggedMiss =
    Boolean(snapFinalGate.decisions?.missed_boxed_warning?.value) ||
    Boolean(snapFinalGate.decisions?.missed_organ_contraindication?.value);

  emit('verify_and_gate', 'done', { verifier, snapFinalGate });

  // STAGE 4: Warm-Cache Self-Repair Loop (only delta violations passed on SAME sessionId)
  let selfRepair = { triggered: false, passedAfterRepair: verifier.passed, telemetry: null, reasons: [] };
  if (!verifier.passed || snapFlaggedMiss) {
    const reasons = [
      ...verifier.violations.map((v) => v.fixInstruction),
      ...(snapFinalGate.decisions?.missed_boxed_warning?.value
        ? ['Ensure every major FDA Boxed Warning applicable to active drugs is explicitly listed in drugSafetyAlerts.']
        : []),
      ...(snapFinalGate.decisions?.missed_organ_contraindication?.value
        ? ['Ensure organ-function contraindications and lab-based trial exclusions are strictly enforced.']
        : [])
    ];
    emit('self_repair', 'running', { reasons });

    const repairPrompt = `AUTOMATED VERIFIER & SNAP 1.3 SAFETY GATE CAUGHT CRITICAL SAFETY GAPS. Fix ONLY these verified gaps while preserving valid citations and return the complete updated JSON object:\n- ${reasons.join('\n- ')}`;
    const repairMessages = [
      ...baseMessages,
      { role: 'assistant', content: deepResp.content },
      { role: 'user', content: repairPrompt }
    ];

    const repairResp = await callSavant({
      apiKey,
      messages: repairMessages,
      sessionId,
      reasoningEffort: 'low',
      maxTokens: null,
      responseFormat: { type: 'json_object' },
      stream: true,
      signal
    });
    const repairedParsed = extractJsonObject(repairResp.content);
    if (repairedParsed) {
      parsed = repairedParsed;
      deepResp = {
        ...deepResp,
        content: repairResp.content
      };
    }
    verifier = verifyClinicalOutput({ archiveMetrics: metrics, savantResult: parsed, trials, fdaLabels });
    selfRepair = {
      triggered: true,
      passedAfterRepair: verifier.passed,
      reasons,
      telemetry: repairResp.telemetry
    };
    emit('self_repair', 'done', { selfRepair, verifier });
  } else {
    emit('self_repair', 'skipped', { selfRepair });
  }

  const totalCostUsd = Number(
    (
      (snapTriage.telemetry?.costUsd || 0) +
      (deepResp.telemetry?.costUsd || 0) +
      (snapFinalGate.telemetry?.costUsd || 0) +
      (selfRepair.telemetry?.costUsd || 0)
    ).toFixed(6)
  );
  const totalSonnetBaselineUsd = Number(
    ((deepResp.telemetry?.sonnetEquivalentUsd || 0) + (selfRepair.telemetry?.sonnetEquivalentUsd || 0)).toFixed(4)
  );

  const completedAt = new Date().toISOString();
  const caseId = generateCaseId();
  const resolvedTitle = buildDefaultCaseTitle({
    caseTitle,
    archiveTitle,
    archiveMode,
    metrics,
    completedAt
  });

  const report = {
    caseId,
    caseTitle: resolvedTitle,
    sessionId,
    completedAt,
    country,
    archiveMode,
    archiveTitle,
    language,
    scale,
    reasoningEffort,
    effectiveCondition,
    conditionAutoDetected,
    subqFilesAttached: packed.subqFiles?.length || 0,
    metrics,
    contextStats: packed.stats,
    snapTriage,
    snapParallelSummary,
    savantTelemetry: deepResp.telemetry,
    snapFinalGate,
    verifier,
    selfRepair,
    aggregateTelemetry: {
      totalCostUsd,
      totalSonnetBaselineUsd,
      savingsMultiplier: totalCostUsd > 0 ? Number((totalSonnetBaselineUsd / totalCostUsd).toFixed(1)) : 0,
      snapTotalMs: (snapTriage.telemetry?.durationMs || 0) + (snapFinalGate.telemetry?.durationMs || 0),
      snapQuestionsEvaluated:
        (snapParallelSummary.totalQuestionsEvaluated || 0) + Object.keys(SNAP_FINAL_SAFETY_QUESTIONS).length
    },
    translations: {
      [language]: parsed
    },
    chatHistory: [],
    analysis: parsed
  };

  saveSessionLru(sessionId, {
    baseMessages,
    lastAssistantContent: deepResp.content,
    history: [],
    report
  });

  if (persistLatest) {
    try {
      if (saveToCases !== false) {
        await saveNewCase(report, {
          caseTitle: resolvedTitle,
          ...(casesDir ? { casesDir } : {}),
          syncLatestPath: casesDir ? null : LATEST_REPORT_PATH
        });
      } else {
        await fs.mkdir(path.dirname(LATEST_REPORT_PATH), { recursive: true });
        await fs.writeFile(LATEST_REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
      }
    } catch {
      // non-fatal if read-only dir
    }
  }

  emit('complete', 'done', { report });
  return report;
}

/**
 * Ask follow-up questions against the exact immutable 4M multimodal Prompt Cache prefix (<1 cent/turn),
 * with transparent report-grounded fallback when the warm RAM cache is no longer loaded.
 */
export async function chatWithArchive({
  apiKey,
  sessionId,
  question,
  language = 'en',
  fallbackReport = null,
  signal = null
}) {
  const cleanQuestion = String(question || '').trim();
  if (!cleanQuestion) {
    throw new Error('Question cannot be empty.');
  }

  const langHint =
    language === 'ar'
      ? '\n(Respond concisely in clear Arabic, citing exact [RECORD #N | FILE] / [NCT...] / [FDA_LABEL] references and framing safely for clinician discussion.)'
      : '\n(Respond concisely in clear English, citing exact [RECORD #N | FILE] / [NCT...] / [FDA_LABEL] references and framing safely for clinician discussion.)';

  const sess = activeSessions.get(sessionId);
  if (sess) {
    const messages = [
      ...sess.baseMessages,
      { role: 'assistant', content: sess.lastAssistantContent },
      ...sess.history,
      { role: 'user', content: `${cleanQuestion}${langHint}` }
    ];

    const resp = await callSavant({
      apiKey,
      messages,
      sessionId,
      reasoningEffort: 'low',
      maxTokens: null,
      stream: true,
      signal
    });

    sess.history.push(
      { role: 'user', content: `${cleanQuestion}${langHint}` },
      { role: 'assistant', content: resp.content }
    );

    return {
      answer: resp.content,
      telemetry: resp.telemetry,
      chatMode: 'warm-archive'
    };
  }

  if (fallbackReport?.analysis) {
    const priorHistory = Array.isArray(fallbackReport.chatHistory) ? fallbackReport.chatHistory.slice(-10) : [];
    const fallbackContext = {
      caseTitle: fallbackReport.caseTitle || fallbackReport.caseId,
      country: fallbackReport.country,
      metrics: fallbackReport.metrics,
      analysis: fallbackReport.translations?.[language] || fallbackReport.analysis
    };
    const messages = [
      {
        role: 'system',
        content:
          `${SYSTEM_PROMPT}\nNOTE: The original raw archive files are not currently loaded in warm memory. Answer ONLY from the saved structured clinical audit report below; if a granular raw detail is missing from the saved summary, state that transparently.`
      },
      {
        role: 'user',
        content: `SAVED CLINICAL AUDIT REPORT JSON:\n${JSON.stringify(fallbackContext)}`
      },
      ...priorHistory.map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: String(m.text || m.content || '')
      })),
      {
        role: 'user',
        content: `${cleanQuestion}${langHint}`
      }
    ];

    const resp = await callSavant({
      apiKey,
      messages,
      sessionId: fallbackReport.caseId || sessionId || 'report-fallback',
      reasoningEffort: 'low',
      maxTokens: null,
      stream: true,
      signal
    });

    return {
      answer: resp.content,
      telemetry: resp.telemetry,
      chatMode: 'report-only'
    };
  }

  throw new Error('Warm session expired or not found. Run the agent workflow once to warm the 4M cache.');
}

async function runWithConcurrency(taskFns = [], limit = 8) {
  const results = new Array(taskFns.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), taskFns.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < taskFns.length) {
        const i = nextIdx++;
        results[i] = await taskFns[i]();
      }
    })
  );
  return results;
}

function chunkArray(arr = [], size = 4) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

/**
 * Rapidly translate a completed report analysis JSON between English and Arabic in micro-shards
 * with bounded concurrency (8 workers within SubQ's 10-concurrent limit) while preserving
 * exact JSON structure, NCT IDs, URLs, severity enums, eligibility enums, and numeric lab values.
 */
export async function translateReportAnalysis({
  apiKey,
  analysis,
  targetLanguage = 'ar',
  signal = null
}) {
  if (!analysis || typeof analysis !== 'object') {
    throw new Error('Valid report analysis JSON is required for translation.');
  }
  const toArabic = targetLanguage === 'ar';
  const rulesText = toArabic
    ? `Translate ALL human-readable prose fields in this clinical JSON chunk into clear, natural Modern Standard Arabic.
RULES:
1. Preserve the EXACT JSON object keys and array structure.
2. Keep enum codes EXACTLY untouched ("CRITICAL", "HIGH", "INFO", "ELIGIBLE", "INELIGIBLE", "BORDERLINE"), keep NCT IDs ("NCT..."), URLs, numeric lab values, and ISO dates intact.
3. Keep official medication generic names readable in English inside parentheses alongside Arabic names where helpful (e.g., "الميتفورمين (Metformin)").
4. Return ONLY valid JSON (no markdown fences).`
    : `Translate ALL human-readable prose fields in this clinical JSON chunk into clear, natural English.
RULES:
1. Preserve the EXACT JSON object keys, enum codes ("CRITICAL", "HIGH", "INFO", "ELIGIBLE", "INELIGIBLE", "BORDERLINE"), NCT IDs, URLs, numeric lab values, and ISO dates.
2. Return ONLY valid JSON (no markdown fences).`;

  const translateShard = async (chunkObj) => {
    const resp = await callSavant({
      apiKey,
      messages: [
        { role: 'system', content: 'You are a fast, precise medical JSON translator. Output strictly valid JSON only.' },
        { role: 'user', content: `${rulesText}\n\nJSON INPUT:\n${JSON.stringify(chunkObj)}` }
      ],
      reasoningEffort: 'low',
      maxTokens: null,
      responseFormat: { type: 'json_object' },
      stream: false,
      signal
    });
    const parsed = extractJsonObject(resp.content);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Translation response could not be parsed as valid JSON.');
    }
    return { parsed, telemetry: resp.telemetry || {} };
  };

  const startedAt = Date.now();
  const taskSpecs = [];

  taskSpecs.push({
    key: 'exec',
    fn: () => translateShard({ executiveSummary: analysis.executiveSummary || '' })
  });

  if (Array.isArray(analysis.imagingAndChartFindings) && analysis.imagingAndChartFindings.length > 0) {
    taskSpecs.push({
      key: 'imaging',
      fn: () => translateShard({ imagingAndChartFindings: analysis.imagingAndChartFindings })
    });
  }

  for (const part of chunkArray(Array.isArray(analysis.longitudinalTimeline) ? analysis.longitudinalTimeline : [], 4)) {
    taskSpecs.push({
      key: 'timeline',
      fn: () => translateShard({ items: part })
    });
  }

  for (const part of chunkArray(Array.isArray(analysis.drugSafetyAlerts) ? analysis.drugSafetyAlerts : [], 3)) {
    taskSpecs.push({
      key: 'safety',
      fn: () => translateShard({ items: part })
    });
  }

  for (const part of chunkArray(Array.isArray(analysis.trialMatches) ? analysis.trialMatches : [], 3)) {
    taskSpecs.push({
      key: 'trials',
      fn: () => translateShard({ items: part })
    });
  }

  if (analysis.doctorDiscussionBrief) {
    taskSpecs.push({
      key: 'brief',
      fn: () => translateShard({ doctorDiscussionBrief: analysis.doctorDiscussionBrief })
    });
  }

  const results = await runWithConcurrency(
    taskSpecs.map((s) => s.fn),
    8
  );

  let executiveSummary = analysis.executiveSummary || '';
  let imagingAndChartFindings = Array.isArray(analysis.imagingAndChartFindings) ? analysis.imagingAndChartFindings : [];
  const longitudinalTimeline = [];
  const drugSafetyAlerts = [];
  const trialMatches = [];
  let doctorDiscussionBrief = analysis.doctorDiscussionBrief || '';

  for (let i = 0; i < taskSpecs.length; i++) {
    const { key } = taskSpecs[i];
    const p = results[i].parsed || {};
    if (key === 'exec' && typeof p.executiveSummary === 'string') executiveSummary = p.executiveSummary;
    else if (key === 'imaging' && Array.isArray(p.imagingAndChartFindings)) imagingAndChartFindings = p.imagingAndChartFindings;
    else if (key === 'timeline' && Array.isArray(p.items)) longitudinalTimeline.push(...p.items);
    else if (key === 'safety' && Array.isArray(p.items)) drugSafetyAlerts.push(...p.items);
    else if (key === 'trials' && Array.isArray(p.items)) trialMatches.push(...p.items);
    else if (key === 'brief' && typeof p.doctorDiscussionBrief === 'string') doctorDiscussionBrief = p.doctorDiscussionBrief;
  }

  const merged = {
    executiveSummary,
    longitudinalTimeline,
    drugSafetyAlerts,
    imagingAndChartFindings,
    trialMatches,
    doctorDiscussionBrief
  };

  const telemetry = {
    model: 'subq-savant-1.4',
    parallelShards: results.length,
    promptTokens: results.reduce((sum, x) => sum + (x.telemetry?.promptTokens || 0), 0),
    completionTokens: results.reduce((sum, x) => sum + (x.telemetry?.completionTokens || 0), 0),
    costUsd: Number(results.reduce((sum, x) => sum + (x.telemetry?.costUsd || 0), 0).toFixed(6)),
    durationMs: Date.now() - startedAt
  };

  return {
    analysis: merged,
    telemetry
  };
}
