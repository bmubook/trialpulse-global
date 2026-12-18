import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { renderLabChartPng } from '../src/demo-archive.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function streamNdjsonGz(filePath, onItem) {
  const fileStream = fs.createReadStream(filePath);
  const input = filePath.endsWith('.gz') ? fileStream.pipe(zlib.createGunzip()) : fileStream;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const t = line.trim();
    if (!t) continue;
    onItem(JSON.parse(t));
  }
}

function refId(refObj) {
  const s = String(refObj?.reference || '');
  const idx = s.indexOf('/');
  return idx === -1 ? s : s.slice(idx + 1);
}

function cleanDate(raw) {
  return String(raw || '').slice(0, 10) || 'Unknown';
}

// CKD-EPI 2021 Creatinine Equation (race-free)
function calcEgfrCkdEpi2021(creatinineMgDl, age, gender) {
  const scr = Number(creatinineMgDl);
  const a = Math.max(18, Math.min(100, Number(age) || 65));
  if (!Number.isFinite(scr) || scr <= 0.1 || scr > 25) return null;
  const isFemale = String(gender || '').toLowerCase() === 'female';
  const kappa = isFemale ? 0.7 : 0.9;
  const alpha = isFemale ? -0.241 : -0.302;
  const sexFactor = isFemale ? 1.012 : 1.0;
  const ratio = scr / kappa;
  const egfr = 142 * Math.pow(Math.min(ratio, 1), alpha) * Math.pow(Math.max(ratio, 1), -1.2) * Math.pow(0.9938, a) * sexFactor;
  return Number(egfr.toFixed(1));
}

function getMedName(medResource) {
  const ids = medResource?.identifier || [];
  const nameId = ids.find((i) => String(i.system || '').includes('mimic-medication-name'))?.value;
  if (nameId) return String(nameId).trim();
  const disp = medResource?.code?.coding?.find((c) => c.display)?.display;
  if (disp) return String(disp).trim();
  const cd = ids.find((i) => String(i.system || '').includes('formulary-drug-cd'))?.value;
  return cd ? String(cd).trim() : 'Medication';
}

function buildCaseFiles({
  patient,
  encounters,
  conditions,
  procedures,
  medRequests,
  medMap,
  labs,
  microOrgs,
  extraImages,
  caseLabel
}) {
  const files = [];
  const patientCode = patient.name?.[0]?.family || patient.id;
  const birthYear = Number(String(patient.birthDate || '').slice(0, 4)) || 2050;
  const firstEncYear = Number(String(encounters[0]?.period?.start || '').slice(0, 4)) || birthYear + 65;
  const ageApprox = Math.max(18, Math.min(95, firstEncYear - birthYear));
  const gender = String(patient.gender || 'unknown');

  const highRiskDrugs = [
    'warfarin', 'metformin', 'amiodarone', 'clopidogrel', 'furosemide', 'lisinopril',
    'atorvastatin', 'insulin', 'prednisone', 'digoxin', 'spironolactone', 'heparin',
    'vancomycin', 'apixaban', 'rivaroxaban', 'carvedilol', 'losartan', 'aspirin'
  ];

  const egfrPoints = [];
  const inrPoints = [];

  files.push({
    filename: '00-SOURCE-AND-LICENSE.txt',
    content: [
      `CASE DESIGNATION: ${caseLabel}`,
      `SOURCE DATABASE: MIT PhysioNet MIMIC-IV Clinical Database Demo on FHIR R4 v2.1.0`,
      `SOURCE URL: https://physionet.org/content/mimic-iv-fhir-demo/2.1.0/`,
      `REAL DE-IDENTIFIED SUBJECT: ${patientCode} (FHIR Patient/${patient.id})`,
      `DATA NOTE: Dates follow PhysioNet MIMIC-IV anchor year shifting while preserving authentic clinical intervals, lab values, ICD diagnoses, procedures, and medication administrations.`,
      `ATTACHED REAL MEDICAL IMAGING (CC0 / PUBLIC DOMAIN):`,
      `- Chest X-rays PA & Lateral: Wikimedia Commons CC0 1.0 Public Domain Dedication`,
      `- 12-Lead ECG Tracing: Wikimedia Commons Public Domain`,
      `- Biomarker PNG Charts: Rendered directly from this patient's real MIMIC-IV serial laboratory measurements.`
    ].join('\n')
  });

  files.push({
    filename: '01-patient-demographics-and-encounters.txt',
    content: [
      `REAL MIMIC-IV PATIENT RECORD | SUBJECT: ${patientCode}`,
      `Sex: ${gender} | Approximate Age at First Encounter: ${ageApprox} years (Shifted BirthDate: ${patient.birthDate || 'N/A'})`,
      `Total Hospital/ED/ICU Encounters: ${encounters.length}`,
      `Total Diagnoses: ${conditions.length} | Procedures: ${procedures.length} | Medication Orders: ${medRequests.length} | Lab Results: ${labs.length} | Microbiology Results: ${microOrgs.length}`,
      '',
      'CHRONOLOGICAL CLINICAL ENCOUNTERS:',
      ...encounters.map(
        (enc, idx) =>
          `${idx + 1}. [Encounter/${enc.id}] ${cleanDate(enc.period?.start)} to ${cleanDate(enc.period?.end)} | Class: ${enc.class?.display || enc.class?.code || 'N/A'} | Type: ${enc.type?.[0]?.coding?.[0]?.display || 'Hospital'}`
      )
    ].join('\n')
  });

  // One file per hospital admission / encounter (up to 10 most substantive encounters)
  const condByEnc = new Map();
  for (const c of conditions) {
    const eid = refId(c.encounter);
    if (!condByEnc.has(eid)) condByEnc.set(eid, []);
    condByEnc.get(eid).push(c);
  }
  const procByEnc = new Map();
  for (const p of procedures) {
    const eid = refId(p.encounter);
    if (!procByEnc.has(eid)) procByEnc.set(eid, []);
    procByEnc.get(eid).push(p);
  }

  const substantiveEncounters = encounters
    .filter((e) => (condByEnc.get(e.id)?.length || 0) > 0 || (procByEnc.get(e.id)?.length || 0) > 0)
    .slice(0, 10);

  substantiveEncounters.forEach((enc, idx) => {
    const eConds = condByEnc.get(enc.id) || [];
    const eProcs = procByEnc.get(enc.id) || [];
    files.push({
      filename: `02-encounter-${String(idx + 1).padStart(2, '0')}-${cleanDate(enc.period?.start)}.txt`,
      content: [
        `ENCOUNTER SUMMARY | ${patientCode} | Encounter/${enc.id}`,
        `Period: ${enc.period?.start || 'N/A'} to ${enc.period?.end || 'N/A'} | Class: ${enc.class?.display || enc.class?.code || 'Hospital'}`,
        '',
        'DOCUMENTED DIAGNOSES:',
        ...(eConds.length
          ? eConds.map((c) => {
              const codeObj = c.code?.coding?.[0] || {};
              return `- [${codeObj.code || 'ICD'}] ${codeObj.display || 'Diagnosis'}`;
            })
          : ['- None']),
        '',
        'DOCUMENTED PROCEDURES:',
        ...(eProcs.length
          ? eProcs.map((p) => {
              const codeObj = p.code?.coding?.[0] || {};
              return `- (${cleanDate(p.performedDateTime)}) [${codeObj.code || 'PROC'}] ${codeObj.display || 'Procedure'}`;
            })
          : ['- None'])
      ].join('\n')
    });
  });

  // Group labs cleanly by date, selecting up to 22 chronological lab panels including start, middle, and final
  const labsByDate = new Map();
  for (const l of labs) {
    const dt = cleanDate(l.effectiveDateTime || l.issued);
    if (dt === 'Unknown') continue;
    if (!labsByDate.has(dt)) labsByDate.set(dt, []);
    labsByDate.get(dt).push(l);
  }
  const sortedDates = [...labsByDate.keys()].sort();
  const pickedDates =
    sortedDates.length <= 22
      ? sortedDates
      : Array.from(
          new Set([
            ...Array.from({ length: 18 }, (_, i) => sortedDates[Math.floor((i * (sortedDates.length - 1)) / 17)]),
            ...sortedDates.slice(-4)
          ])
        ).sort();

  pickedDates.forEach((dt, idx) => {
    const dayLabs = labsByDate.get(dt) || [];
    const lines = [`CLINICAL LABORATORY PANEL | ${patientCode} | DATE=${dt}`];
    const seen = new Set();
    const encYear = Number(dt.slice(0, 4)) || firstEncYear;
    const ageAtLab = Math.max(18, Math.min(95, encYear - birthYear));

    for (const l of dayLabs) {
      const label = l.code?.coding?.[0]?.display || `Lab ${l.code?.coding?.[0]?.code || ''}`;
      const valNum = l.valueQuantity?.value;
      const unit = l.valueQuantity?.unit || '';
      const valStr = valNum !== undefined && valNum !== null ? `${valNum} ${unit}`.trim() : String(l.valueString || '').trim();
      if (!valStr) continue;
      const dedup = `${label}|${valStr}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);

      const refLow = l.referenceRange?.[0]?.low?.value;
      const refHigh = l.referenceRange?.[0]?.high?.value;
      const refStr = refLow !== undefined || refHigh !== undefined ? ` (Ref: ${refLow ?? '?'}–${refHigh ?? '?'})` : '';

      if (label.toLowerCase() === 'creatinine' && typeof valNum === 'number') {
        const egfr = calcEgfrCkdEpi2021(valNum, ageAtLab, gender);
        lines.push(`- Serum Creatinine: ${valStr}${refStr}`);
        if (egfr !== null) {
          lines.push(`- eGFR (CKD-EPI 2021 calculated): ${egfr} mL/min/1.73m2`);
          egfrPoints.push({ date: dt, year: dt.slice(0, 4), value: egfr });
        }
      } else {
        lines.push(`- ${label}: ${valStr}${refStr}`);
        if (/\binr\(pt\)\b|^inr$/i.test(label) && typeof valNum === 'number' && valNum >= 0.5 && valNum <= 15) {
          inrPoints.push({ date: dt, year: dt.slice(0, 4), value: valNum });
        }
      }
    }
    files.push({
      filename: `03-lab-panel-${String(idx + 1).padStart(2, '0')}-${dt}.txt`,
      content: lines.join('\n')
    });
  });

  // Group medication requests cleanly in batches of 15 orders
  const sortedRx = [...medRequests].sort((a, b) => String(a.authoredOn || '').localeCompare(String(b.authoredOn || '')));
  const uniqueDrugs = new Set();
  const rxDedupLines = [];
  const seenRxKey = new Set();
  for (const rx of sortedRx) {
    const mid = refId(rx.medicationReference);
    const medRes = medMap.get(mid);
    const medName = medRes ? getMedName(medRes) : rx.medicationCodeableConcept?.coding?.[0]?.display || 'Medication';
    if (!medName || medName === 'Medication') continue;
    uniqueDrugs.add(medName);
    const dose = rx.dosageInstruction?.[0]?.doseAndRate?.[0]?.doseQuantity;
    const doseStr = dose ? `${dose.value || ''} ${dose.unit || ''}`.trim() : rx.dosageInstruction?.[0]?.text || '';
    const route = rx.dosageInstruction?.[0]?.route?.coding?.[0]?.code || 'N/A';
    const dt = cleanDate(rx.authoredOn);
    const key = `${dt}|${medName}|${doseStr}|${route}`;
    if (seenRxKey.has(key)) continue;
    seenRxKey.add(key);
    rxDedupLines.push({
      dt,
      line: `- [${dt}] ${medName} | Dose: ${doseStr || 'As ordered'} | Route: ${route} | Status: ${rx.status || 'completed'}`
    });
  }

  for (let i = 0; i < rxDedupLines.length && files.length < 44; i += 16) {
    const slice = rxDedupLines.slice(i, i + 16);
    const dt = slice[0]?.dt || 'Unknown';
    files.push({
      filename: `04-medications-${String(Math.floor(i / 16) + 1).padStart(2, '0')}-${dt}.txt`,
      content: [`MEDICATION ORDERS | ${patientCode} | DATE=${dt}`, ...slice.map((s) => s.line)].join('\n')
    });
  }

  if (microOrgs.length > 0) {
    files.push({
      filename: '05-microbiology-organisms.txt',
      content: [
        `MICROBIOLOGY CULTURE ORGANISMS | ${patientCode}`,
        ...microOrgs.slice(0, 30).map((m) => `- [${cleanDate(m.effectiveDateTime)}] ${m.code?.coding?.[0]?.display || 'Organism'}`)
      ].join('\n')
    });
  }

  // Render biomarker PNG charts from REAL MIMIC-IV patient values
  const dedupEgfr = [...new Map(egfrPoints.map((p) => [p.date, p])).values()].slice(-14);
  if (dedupEgfr.length >= 2) {
    const dataUri = renderLabChartPng({
      title: `${patientCode.toUpperCase()} EGFR TRAJECTORY (CKD-EPI)`,
      unit: '',
      points: dedupEgfr.map((p) => ({ label: p.date.slice(2, 7), value: Math.round(p.value) })),
      minVal: 0,
      maxVal: Math.max(100, Math.ceil(Math.max(...dedupEgfr.map((p) => p.value)) / 10) * 10),
      threshold: 30,
      thresholdLabel: 'EGFR 30 SAFETY THRESHOLD',
      accentRgb: [31, 122, 90]
    });
    const pngBuf = Buffer.from(String(dataUri).split(',')[1] || '', 'base64');
    files.push({ filename: '06-chart-egfr-trajectory.png', buffer: pngBuf });
  }

  const dedupInr = [...new Map(inrPoints.map((p) => [p.date, p])).values()].slice(-14);
  if (dedupInr.length >= 2) {
    const dataUri = renderLabChartPng({
      title: `${patientCode.toUpperCase()} INR ANTICOAGULATION TREND`,
      unit: '',
      points: dedupInr.map((p) => ({ label: p.date.slice(2, 7), value: p.value })),
      minVal: 0,
      maxVal: Math.max(6, Math.ceil(Math.max(...dedupInr.map((p) => p.value)) + 0.5)),
      threshold: 3.5,
      thresholdLabel: 'SUPRATHERAPEUTIC INR > 3.5',
      accentRgb: [180, 35, 24]
    });
    const pngBuf = Buffer.from(String(dataUri).split(',')[1] || '', 'base64');
    files.push({ filename: '06-chart-inr-trend.png', buffer: pngBuf });
  }

  for (const img of extraImages) {
    files.push({ filename: img.filename, buffer: img.buffer });
  }

  const matchedRiskDrugs = [...uniqueDrugs].filter((d) => highRiskDrugs.some((k) => d.toLowerCase().includes(k)));
  return {
    patientCode,
    patientId: patient.id,
    ageApprox,
    gender,
    fileCount: files.length,
    latestEgfr: egfrPoints.length ? egfrPoints[egfrPoints.length - 1].value : null,
    latestInr: inrPoints.length ? inrPoints[inrPoints.length - 1].value : null,
    egfrPointsCount: dedupEgfr.length,
    inrPointsCount: dedupInr.length,
    matchedRiskDrugs: [...new Set(matchedRiskDrugs)],
    files
  };
}

async function writePacketToDir(packet, targetDir) {
  await fsp.rm(targetDir, { recursive: true, force: true });
  await fsp.mkdir(targetDir, { recursive: true });
  for (const f of packet.files) {
    const outPath = path.join(targetDir, f.filename);
    if (f.buffer) await fsp.writeFile(outPath, f.buffer);
    else await fsp.writeFile(outPath, f.content, 'utf8');
  }
}

async function main() {
  const args = process.argv.slice(2);
  const fhirArg = args.find((a) => a.startsWith('--fhir-dir='));
  const cacheArg = args.find((a) => a.startsWith('--cache='));
  const case1Arg = args.find((a) => a.startsWith('--case1='));
  const case2Arg = args.find((a) => a.startsWith('--case2='));
  if (!fhirArg) throw new Error('--fhir-dir=<path> is required');

  const fhirDir = path.resolve(fhirArg.slice(11));
  const imgCacheDir = cacheArg ? path.resolve(cacheArg.slice(8)) : fhirDir;
  const case1Dir = case1Arg ? path.resolve(case1Arg.slice(8)) : path.join(ROOT, 'data', 'mimic-case-1');
  const case2Dir = case2Arg ? path.resolve(case2Arg.slice(8)) : path.resolve(ROOT, '..', 'mimic-case-2');

  const patients = [];
  const medMap = new Map();
  const encBySubj = new Map();
  const condBySubj = new Map();
  const procBySubj = new Map();
  const rxBySubj = new Map();

  console.log('Streaming FHIR patients, encounters, conditions, procedures, medications...');
  await streamNdjsonGz(path.join(fhirDir, 'MimicPatient.ndjson.gz'), (r) => patients.push(r));
  await streamNdjsonGz(path.join(fhirDir, 'MimicMedication.ndjson.gz'), (r) => medMap.set(r.id, r));
  for (const f of ['MimicEncounter.ndjson.gz', 'MimicEncounterED.ndjson.gz', 'MimicEncounterICU.ndjson.gz']) {
    await streamNdjsonGz(path.join(fhirDir, f), (r) => {
      const pid = refId(r.subject);
      if (!encBySubj.has(pid)) encBySubj.set(pid, []);
      encBySubj.get(pid).push(r);
    });
  }
  await streamNdjsonGz(path.join(fhirDir, 'MimicCondition.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (!condBySubj.has(pid)) condBySubj.set(pid, []);
    condBySubj.get(pid).push(r);
  });
  await streamNdjsonGz(path.join(fhirDir, 'MimicProcedure.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (!procBySubj.has(pid)) procBySubj.set(pid, []);
    procBySubj.get(pid).push(r);
  });
  await streamNdjsonGz(path.join(fhirDir, 'MimicMedicationRequest.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (!rxBySubj.has(pid)) rxBySubj.set(pid, []);
    rxBySubj.get(pid).push(r);
  });

  // Also scan labs once quickly to measure Creatinine/INR richness per patient so top 2 picks definitely have rich eGFR + INR charts!
  const labStats = new Map();
  await streamNdjsonGz(path.join(fhirDir, 'MimicObservationLabevents.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (!labStats.has(pid)) labStats.set(pid, { total: 0, crDates: new Set(), inrDates: new Set(), maxCr: 0, maxInr: 0 });
    const st = labStats.get(pid);
    st.total += 1;
    const disp = String(r.code?.coding?.[0]?.display || '').toLowerCase();
    const val = Number(r.valueQuantity?.value);
    const dt = cleanDate(r.effectiveDateTime || r.issued);
    if (disp === 'creatinine' && Number.isFinite(val)) {
      st.crDates.add(dt);
      if (val > st.maxCr) st.maxCr = val;
    } else if (/\binr\(pt\)\b|^inr$/.test(disp) && Number.isFinite(val)) {
      st.inrDates.add(dt);
      if (val > st.maxInr) st.maxInr = val;
    }
  });

  const scored = patients.map((p) => {
    const pid = p.id;
    const encs = encBySubj.get(pid) || [];
    const conds = condBySubj.get(pid) || [];
    const rxs = rxBySubj.get(pid) || [];
    const ls = labStats.get(pid) || { total: 0, crDates: new Set(), inrDates: new Set(), maxCr: 0, maxInr: 0 };
    const medNames = new Set(rxs.map((r) => getMedName(medMap.get(refId(r.medicationReference))).toLowerCase()));
    const highRiskCount = ['warfarin', 'amiodarone', 'metformin', 'digoxin', 'heparin', 'insulin', 'vancomycin', 'furosemide', 'lisinopril', 'atorvastatin']
      .filter((k) => [...medNames].some((m) => m.includes(k))).length;

    const score =
      encs.length * 10 +
      highRiskCount * 35 +
      Math.min(12, ls.crDates.size) * 15 +
      Math.min(10, ls.inrDates.size) * 12 +
      (ls.maxCr >= 1.5 ? 40 : 0) +
      (ls.maxInr >= 2.0 ? 35 : 0) +
      conds.length * 2 +
      Math.min(80, Math.round(ls.total / 25));

    return { p, pid, score, encCount: encs.length, crDays: ls.crDates.size, inrDays: ls.inrDates.size, highRiskCount };
  });

  scored.sort((a, b) => b.score - a.score);
  const pick1 = scored[0];
  const pick2 = scored.find((x, idx) => idx > 0 && x.crDays >= 3 && x.highRiskCount >= 2 && x.encCount >= 3) || scored[1];
  const targetIds = new Set([pick1.pid, pick2.pid]);

  console.log(`Selected MIMIC-IV Case 1: ${pick1.p.name?.[0]?.family} (score=${pick1.score}, crDays=${pick1.crDays}, inrDays=${pick1.inrDays})`);
  console.log(`Selected MIMIC-IV Case 2: ${pick2.p.name?.[0]?.family} (score=${pick2.score}, crDays=${pick2.crDays}, inrDays=${pick2.inrDays})`);

  const labsByTarget = new Map([[pick1.pid, []], [pick2.pid, []]]);
  await streamNdjsonGz(path.join(fhirDir, 'MimicObservationLabevents.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (targetIds.has(pid)) labsByTarget.get(pid).push(r);
  });

  const microByTarget = new Map([[pick1.pid, []], [pick2.pid, []]]);
  await streamNdjsonGz(path.join(fhirDir, 'MimicObservationMicroOrg.ndjson.gz'), (r) => {
    const pid = refId(r.subject);
    if (targetIds.has(pid)) microByTarget.get(pid).push(r);
  });

  const chestPaBuf = await fsp.readFile(path.join(imgCacheDir, 'Chest_Xray_PA_3-8-2010.png'));
  const chestLatBuf = await fsp.readFile(path.join(imgCacheDir, 'Chest_Xray_Lateral_3-8-2010.png'));
  const ecgBuf = await fsp.readFile(path.join(imgCacheDir, '12_Lead_EKG_ST_Elevation_tracing_color_coded.jpg'));

  const buildOne = (pick, label, imgs) =>
    buildCaseFiles({
      patient: pick.p,
      encounters: (encBySubj.get(pick.pid) || []).sort((a, b) => String(a.period?.start || '').localeCompare(String(b.period?.start || ''))),
      conditions: condBySubj.get(pick.pid) || [],
      procedures: procBySubj.get(pick.pid) || [],
      medRequests: rxBySubj.get(pick.pid) || [],
      medMap,
      labs: labsByTarget.get(pick.pid) || [],
      microOrgs: microByTarget.get(pick.pid) || [],
      extraImages: imgs,
      caseLabel: label
    });

  const p1 = buildOne(pick1, 'MIMIC-IV Real Hospital Case 1 (Built-In Archive)', [
    { filename: '07-chest-xray-pa-cc0.png', buffer: chestPaBuf },
    { filename: '07-chest-xray-lateral-cc0.png', buffer: chestLatBuf }
  ]);
  const p2 = buildOne(pick2, 'MIMIC-IV Real Hospital Case 2 (Independent User Archive)', [
    { filename: '07-12lead-ecg-public-domain.jpg', buffer: ecgBuf },
    { filename: '07-chest-xray-pa-cc0.png', buffer: chestPaBuf }
  ]);

  await writePacketToDir(p1, case1Dir);
  await writePacketToDir(p2, case2Dir);

  console.log('CASE_1_BUILT=', JSON.stringify({ ...p1, files: undefined }));
  console.log('CASE_2_BUILT=', JSON.stringify({ ...p2, files: undefined }));
}

main().catch((err) => {
  console.error('BUILD_MIMIC_ERROR:', err);
  process.exit(1);
});
