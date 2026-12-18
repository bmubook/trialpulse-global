import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT_PATH = path.resolve(__dirname, '../data/bundled-snapshot.json');

export const SUPPORTED_COUNTRIES = [
  'Saudi Arabia',
  'United Arab Emirates',
  'United Kingdom',
  'Germany',
  'United States',
  'Global'
];

export const DEFAULT_PATIENT_DRUGS = [
  'metformin',
  'warfarin',
  'amiodarone',
  'clopidogrel',
  'semaglutide',
  'lisinopril',
  'atorvastatin',
  'apixaban',
  'empagliflozin',
  'spironolactone',
  'digoxin',
  'methotrexate',
  'lithium',
  'tacrolimus',
  'rivaroxaban',
  'furosemide',
  'levothyroxine',
  'carvedilol'
];

function clip(val, maxLen = 6000) {
  const s = Array.isArray(val) ? val.join('\n') : String(val || '');
  const trimmed = s.replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}...` : trimmed;
}

/**
 * Normalize a ClinicalTrials.gov v2 study record preserving full criteria, arms, outcomes, and protocol description.
 */
export function normalizeStudy(study = {}) {
  const p = study.protocolSection || {};
  const idMod = p.identificationModule || {};
  const statusMod = p.statusModule || {};
  const designMod = p.designModule || {};
  const condMod = p.conditionsModule || {};
  const armsMod = p.armsInterventionsModule || {};
  const eligMod = p.eligibilityModule || {};
  const descMod = p.descriptionModule || {};
  const outMod = p.outcomesModule || {};
  const locMod = p.contactsLocationsModule || {};

  const nctId = String(idMod.nctId || '').trim();
  const locations = (locMod.locations || []).slice(0, 12).map((loc) => ({
    facility: loc.facility || '',
    city: loc.city || '',
    country: loc.country || '',
    status: loc.status || ''
  }));

  const armGroups = (armsMod.armGroups || []).slice(0, 6).map((a) => ({
    label: a.label || '',
    type: a.type || '',
    description: clip(a.description, 450)
  }));

  const primaryOutcomes = (outMod.primaryOutcomes || []).slice(0, 4).map((o) => ({
    measure: clip(o.measure, 300),
    timeFrame: clip(o.timeFrame, 120)
  }));

  return {
    nctId,
    title: idMod.briefTitle || idMod.officialTitle || nctId,
    organization: idMod.organization?.fullName || '',
    status: statusMod.overallStatus || 'UNKNOWN',
    phases: designMod.phases || [],
    conditions: condMod.conditions || [],
    interventions: (armsMod.interventions || []).slice(0, 10).map((i) => `${i.type || 'DRUG'}: ${i.name || ''}`),
    armGroups,
    primaryOutcomes,
    briefSummary: clip(descMod.briefSummary, 2000),
    detailedDescription: clip(descMod.detailedDescription, 3500),
    eligibilityCriteria: clip(eligMod.eligibilityCriteria, 12000),
    sex: eligMod.sex || 'ALL',
    minAge: eligMod.minimumAge || 'N/A',
    maxAge: eligMod.maximumAge || 'N/A',
    locations,
    url: nctId ? `https://clinicaltrials.gov/study/${nctId}` : ''
  };
}

/**
 * Fetch live recruiting trials from ClinicalTrials.gov API v2 (public, zero API key required).
 */
export async function fetchClinicalTrials({
  country = 'Saudi Arabia',
  condition = '',
  limit = 80,
  pages = 1,
  timeoutMs = 25_000
} = {}) {
  const pageSize = Math.max(1, Math.min(100, Number(limit) || 80));
  const maxPages = Math.max(1, Math.min(30, Number(pages) || 1));
  const allStudies = [];
  let totalAvailable = 0;
  let nextPageToken = '';

  for (let p = 0; p < maxPages; p++) {
    const params = new URLSearchParams();
    params.set('filter.overallStatus', 'RECRUITING');
    params.set('pageSize', String(pageSize));
    params.set('countTotal', 'true');
    if (country && country !== 'Global') {
      params.set('query.locn', country);
    }
    if (condition && condition.trim()) {
      params.set('query.cond', condition.trim());
    }
    if (nextPageToken) {
      params.set('pageToken', nextPageToken);
    }

    const url = `https://clinicaltrials.gov/api/v2/studies?${params.toString()}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', 'User-Agent': 'TrialPulseGlobal/1.0' }
    });
    if (!res.ok) {
      if (p === 0) throw new Error(`ClinicalTrials.gov API error (${res.status})`);
      break;
    }
    const data = await res.json();
    if (p === 0) totalAvailable = Number(data.totalCount ?? 0);
    const normalized = (data.studies || []).map(normalizeStudy).filter((s) => s.nctId);
    allStudies.push(...normalized);
    nextPageToken = data.nextPageToken || '';
    if (!nextPageToken) break;
  }

  const deduped = mergeUniqueStudies(allStudies, [], pageSize * maxPages);
  return {
    source: 'live-clinicaltrials.gov-v2',
    country: country || 'Global',
    condition: condition || '',
    totalAvailable: totalAvailable || deduped.length,
    fetchedCount: deduped.length,
    studies: deduped
  };
}

/**
 * Normalize an openFDA drug label retaining boxed warnings, contraindications, interactions, adverse reactions, and pharmacology.
 */
export function normalizeFdaLabel(item = {}, queryDrug = '') {
  const of = item.openfda || {};
  const brand = (of.brand_name && of.brand_name[0]) || queryDrug || 'Unknown';
  const generic = (of.generic_name && of.generic_name[0]) || queryDrug || brand;
  const setId = item.set_id || item.id || `${generic}-${brand}`;

  return {
    setId,
    brandName: String(brand),
    genericName: String(generic).toLowerCase(),
    route: (of.route || []).slice(0, 4),
    boxedWarning: clip(item.boxed_warning, 8000),
    contraindications: clip(item.contraindications, 6000),
    drugInteractions: clip(item.drug_interactions, 8000),
    warnings: clip(item.warnings_and_cautions || item.warnings, 6000),
    adverseReactions: clip(item.adverse_reactions, 8000),
    clinicalPharmacology: clip(item.clinical_pharmacology, 5500),
    dosageAndAdmin: clip(item.dosage_and_administration, 5000),
    renalHepaticUse: clip(item.use_in_specific_populations, 5000),
    url: item.set_id
      ? `https://dailymed.nlm.nih.gov/dailymed/search.cfm?query=${encodeURIComponent(generic)}`
      : 'https://open.fda.gov/apis/drug/label/'
  };
}

async function fetchSingleDrugFdaLabel(drug, timeoutMs = 12_000) {
  const safe = String(drug || '').replace(/[^a-zA-Z0-9 -]/g, '').trim();
  if (!safe) return null;
  const q = `openfda.generic_name:"${safe}"`;
  const url = `https://api.fda.gov/drug/label.json?search=${encodeURIComponent(q)}&limit=1`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = await res.json();
    const first = data.results?.[0];
    return first ? normalizeFdaLabel(first, safe) : null;
  } catch {
    return null;
  }
}

/**
 * Fetch official openFDA drug labels (CC0 Public Domain) for active patient drugs plus extra boxed-warning labels.
 */
export async function fetchOpenFdaLabels({
  drugs = DEFAULT_PATIENT_DRUGS,
  limit = 30,
  timeoutMs = 20_000
} = {}) {
  const targetDrugs = [...new Set((drugs || DEFAULT_PATIENT_DRUGS).map((d) => String(d).toLowerCase().trim()).filter(Boolean))].slice(0, 18);
  const perDrug = await Promise.all(targetDrugs.map((d) => fetchSingleDrugFdaLabel(d, Math.min(timeoutMs, 12_000))));
  const labels = [];
  const seen = new Set();

  for (const lbl of perDrug) {
    if (lbl && !seen.has(lbl.genericName)) {
      seen.add(lbl.genericName);
      labels.push(lbl);
    }
  }

  const targetCap = Math.max(10, Math.min(180, Number(limit) || 30));
  let remaining = Math.max(0, targetCap - labels.length);
  let skip = 0;
  while (remaining > 0 && skip < 300) {
    try {
      const pageLimit = Math.min(100, remaining + 15);
      const url = `https://api.fda.gov/drug/label.json?search=_exists_:boxed_warning&limit=${pageLimit}&skip=${skip}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) break;
      const data = await res.json();
      const items = data.results || [];
      if (items.length === 0) break;
      for (const item of items) {
        const norm = normalizeFdaLabel(item);
        if (!seen.has(norm.genericName) && labels.length < targetCap) {
          seen.add(norm.genericName);
          labels.push(norm);
        }
      }
      remaining = Math.max(0, targetCap - labels.length);
      if (items.length < pageLimit) break;
      skip += items.length;
    } catch {
      break;
    }
  }

  return {
    source: 'live-openfda-cc0',
    license: 'CC0 1.0 Universal (Public Domain)',
    fetchedCount: labels.length,
    labels
  };
}

/**
 * Load bundled public snapshot.
 */
export async function loadBundledSnapshot() {
  try {
    const raw = await fs.readFile(SNAPSHOT_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Fetch and persist full-protocol ClinicalTrials.gov (Saudi Arabia + Global) + unclipped openFDA Boxed-Warning snapshot.
 */
export async function refreshBundledSnapshot() {
  const [saTrials, saFocused, globalTrials, fdaData] = await Promise.all([
    fetchClinicalTrials({ country: 'Saudi Arabia', limit: 65 }),
    fetchClinicalTrials({ country: 'Saudi Arabia', condition: 'diabetes OR kidney OR cardiac OR oncology', limit: 35 }).catch(() => ({ studies: [], totalAvailable: 0 })),
    fetchClinicalTrials({ country: 'Global', condition: 'chronic kidney disease OR diabetes OR cardiology', limit: 60 }).catch(() => ({ studies: [], totalAvailable: 0 })),
    fetchOpenFdaLabels({ drugs: DEFAULT_PATIENT_DRUGS, limit: 30 })
  ]);

  const snapshot = {
    generatedAt: new Date().toISOString(),
    licenses: {
      clinicalTrials: 'Public Domain (NIH / U.S. National Library of Medicine)',
      openFda: 'CC0 1.0 Universal Public Domain Dedication'
    },
    counts: {
      saudiRecruitingTotal: saTrials.totalAvailable,
      globalTrialsTotal: globalTrials.totalAvailable,
      fdaLabelsLoaded: fdaData.labels.length
    },
    trialsByCountry: {
      'Saudi Arabia': mergeUniqueStudies(saFocused.studies || [], saTrials.studies || [], 80),
      Global: mergeUniqueStudies(globalTrials.studies || [], saTrials.studies || [], 80)
    },
    fdaLabels: fdaData.labels
  };

  await fs.mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
  await fs.writeFile(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2), 'utf8');
  return snapshot;
}

function mergeUniqueStudies(a = [], b = [], cap = 80) {
  const out = [];
  const seen = new Set();
  for (const s of [...a, ...b]) {
    if (s?.nctId && !seen.has(s.nctId)) {
      seen.add(s.nctId);
      out.push(s);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/**
 * Retrieve public clinical trials + FDA labels (merges active drug FDA labels + boxed warning corpus cleanly).
 */
export async function getPublicMedicalKnowledge({
  country = 'Global',
  condition = '',
  drugs = DEFAULT_PATIENT_DRUGS,
  live = true,
  scale = 'standard',
  includeTrials = true
} = {}) {
  const snapshot = await loadBundledSnapshot();
  const skipTrials = includeTrials === false || country === 'AuditOnly' || country === 'None';
  let trialsResult = skipTrials
    ? {
        source: 'skipped-audit-only',
        country: 'AuditOnly',
        condition: '',
        totalAvailable: 0,
        fetchedCount: 0,
        studies: []
      }
    : null;
  let fdaResult = null;
  let usedFallback = false;

  const isUltraMax = scale === 'ultramax';
  const isContextMax = scale === 'contextmax';
  const trialPages = isUltraMax ? 16 : isContextMax ? 6 : 1;
  const trialLimit = isUltraMax || isContextMax ? 100 : 80;
  const fdaLimit = isUltraMax ? 140 : isContextMax ? 90 : 28;

  const mergedDrugs = [...new Set([...(drugs || []), ...DEFAULT_PATIENT_DRUGS])];

  if (live) {
    try {
      const [tRes, fRes] = await Promise.all([
        skipTrials
          ? Promise.resolve(trialsResult)
          : fetchClinicalTrials({ country, condition, limit: trialLimit, pages: trialPages }),
        fetchOpenFdaLabels({ drugs: mergedDrugs, limit: fdaLimit })
      ]);
      trialsResult = tRes;
      fdaResult = fRes;

      if (!skipTrials && isUltraMax && (trialsResult?.studies?.length || 0) < 1600) {
        const queries = [
          condition ? '' : 'diabetes OR chronic kidney disease OR heart failure OR atrial fibrillation',
          'cardiology OR hypertension OR coronary artery disease OR oncology OR leukemia'
        ];
        let combined = trialsResult.studies || [];
        for (const q of queries) {
          if (combined.length >= 2200) break;
          const extra = await fetchClinicalTrials({
            country: 'Global',
            condition: q,
            limit: 100,
            pages: 12
          }).catch(() => null);
          if (extra?.studies?.length) {
            combined = mergeUniqueStudies(combined, extra.studies, 2200);
          }
        }
        trialsResult = {
          ...trialsResult,
          fetchedCount: combined.length,
          studies: combined
        };
      } else if (!skipTrials && isContextMax && (trialsResult?.studies?.length || 0) < 480) {
        const extraGlobal = await fetchClinicalTrials({
          country: 'Global',
          condition: condition ? '' : 'diabetes OR kidney OR cardiology OR oncology',
          limit: 100,
          pages: 4
        }).catch(() => null);
        if (extraGlobal?.studies?.length) {
          const combined = mergeUniqueStudies(trialsResult.studies || [], extraGlobal.studies, 560);
          trialsResult = {
            ...trialsResult,
            fetchedCount: combined.length,
            studies: combined
          };
        }
      }
    } catch {
      usedFallback = true;
    }
  } else {
    usedFallback = true;
  }

  if (!skipTrials && (!trialsResult || !trialsResult.studies?.length)) {
    usedFallback = true;
    const snapStudies =
      (country === 'Global' ? snapshot?.trialsByCountry?.Global : snapshot?.trialsByCountry?.[country]) ||
      snapshot?.trialsByCountry?.Global ||
      snapshot?.trialsByCountry?.['Saudi Arabia'] ||
      [];
    trialsResult = {
      source: 'bundled-public-snapshot',
      country,
      condition,
      totalAvailable: country === 'Saudi Arabia' ? snapshot?.counts?.saudiRecruitingTotal || snapStudies.length : snapStudies.length,
      fetchedCount: snapStudies.length,
      studies: snapStudies
    };
  }

  if (!fdaResult || !fdaResult.labels?.length) {
    usedFallback = true;
    const snapLabels = snapshot?.fdaLabels || [];
    fdaResult = {
      source: 'bundled-public-snapshot',
      license: 'CC0 1.0 Universal (Public Domain)',
      fetchedCount: snapLabels.length,
      labels: snapLabels
    };
  }

  return {
    usedFallback,
    trials: trialsResult,
    fda: fdaResult
  };
}
