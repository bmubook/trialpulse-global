import zlib from 'node:zlib';

// Compact 5x7 uppercase bitmap font (pure programmatic, zero external dependencies)
const FONT_5X7 = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
  ':': [0, 12, 12, 0, 12, 12, 0],
  '/': [1, 2, 4, 4, 8, 16, 0],
  '%': [25, 25, 2, 4, 8, 19, 19],
  '<': [2, 4, 8, 16, 8, 4, 2],
  '>': [8, 4, 2, 1, 2, 4, 8],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 6, 8, 16, 31],
  '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 14],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 18, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31]
};

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodeRgbPng(width, height, rgbBuf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgbBuf.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeCanvas(width, height, bg = [248, 251, 252]) {
  const buf = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    buf[i * 3] = bg[0];
    buf[i * 3 + 1] = bg[1];
    buf[i * 3 + 2] = bg[2];
  }
  const setPx = (x, y, rgb) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
    const off = (iy * width + ix) * 3;
    buf[off] = rgb[0];
    buf[off + 1] = rgb[1];
    buf[off + 2] = rgb[2];
  };
  const drawRect = (x, y, w, h, rgb) => {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) setPx(xx, yy, rgb);
    }
  };
  const drawLine = (x0, y0, x1, y1, rgb, thickness = 2) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let i = 0; i <= steps; i++) {
      const px = x0 + ((x1 - x0) * i) / steps;
      const py = y0 + ((y1 - y0) * i) / steps;
      drawRect(Math.round(px - thickness / 2), Math.round(py - thickness / 2), thickness, thickness, rgb);
    }
  };
  const drawCircle = (cx, cy, r, rgb) => {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy <= r * r) setPx(cx + dx, cy + dy, rgb);
      }
    }
  };
  const drawText = (text, x, y, rgb, scale = 2) => {
    const upper = String(text || '').toUpperCase();
    let cx = x;
    for (const ch of upper) {
      const glyph = FONT_5X7[ch] || FONT_5X7[' '];
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
          if ((bits >> (4 - col)) & 1) {
            drawRect(cx + col * scale, y + row * scale, scale, scale, rgb);
          }
        }
      }
      cx += 6 * scale;
    }
  };
  return { buf, setPx, drawRect, drawLine, drawCircle, drawText };
}

/**
 * Programmatically render a crisp geometric lab-trend PNG chart (non-living clinical telemetry graphic).
 */
export function renderLabChartPng({
  title,
  unit = '',
  points = [],
  minVal = 0,
  maxVal = 100,
  threshold = null,
  thresholdLabel = '',
  accentRgb = [11, 93, 105]
}) {
  const W = 520;
  const H = 260;
  const { buf, drawRect, drawLine, drawCircle, drawText } = makeCanvas(W, H, [249, 252, 253]);

  // Frame border
  drawRect(0, 0, W, 2, [203, 218, 224]);
  drawRect(0, H - 2, W, 2, [203, 218, 224]);
  drawRect(0, 0, 2, H, [203, 218, 224]);
  drawRect(W - 2, 0, 2, H, [203, 218, 224]);

  // Title header bar
  drawRect(2, 2, W - 4, 34, [235, 244, 247]);
  drawText(title, 16, 12, [15, 31, 38], 2);

  const padL = 56;
  const padR = 28;
  const padT = 50;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  // Gridlines + Y-axis labels
  for (let i = 0; i <= 4; i++) {
    const val = minVal + ((maxVal - minVal) * (4 - i)) / 4;
    const yy = Math.round(padT + (plotH * i) / 4);
    drawRect(padL, yy, plotW, 1, [222, 232, 236]);
    drawText(String(Math.round(val)), 10, yy - 6, [74, 96, 106], 1);
  }
  drawRect(padL, padT, 2, plotH, [120, 145, 155]);
  drawRect(padL, padT + plotH, plotW, 2, [120, 145, 155]);

  const mapY = (v) => {
    const clamped = Math.max(minVal, Math.min(maxVal, v));
    return Math.round(padT + plotH - ((clamped - minVal) / Math.max(1e-6, maxVal - minVal)) * plotH);
  };

  // Critical clinical threshold dashed red line
  if (typeof threshold === 'number') {
    const ty = mapY(threshold);
    for (let x = padL; x < padL + plotW; x += 12) {
      drawRect(x, ty, 7, 2, [185, 28, 28]);
    }
    if (thresholdLabel) {
      drawText(thresholdLabel, padL + 8, Math.max(padT + 4, ty - 14), [185, 28, 28], 1);
    }
  }

  // Plot trajectory
  const coords = points.map((pt, idx) => {
    const x = points.length <= 1 ? padL + plotW / 2 : Math.round(padL + (plotW * idx) / (points.length - 1));
    const y = mapY(pt.value);
    return { ...pt, x, y };
  });

  for (let i = 0; i < coords.length - 1; i++) {
    drawLine(coords[i].x, coords[i].y, coords[i + 1].x, coords[i + 1].y, accentRgb, 3);
  }

  for (let i = 0; i < coords.length; i++) {
    const c = coords[i];
    const isLast = i === coords.length - 1;
    drawCircle(c.x, c.y, isLast ? 6 : 4, isLast ? [185, 28, 28] : accentRgb);
    if (i === 0 || i === Math.floor(coords.length / 2) || isLast) {
      drawText(String(c.label), Math.max(padL, c.x - 14), padT + plotH + 12, [45, 65, 75], 1);
      drawText(`${c.value}${unit}`, Math.max(padL, c.x - 16), Math.max(padT + 2, c.y - 16), isLast ? [185, 28, 28] : [15, 31, 38], 1);
    }
  }

  const pngBuf = encodeRgbPng(W, H, buf);
  return `data:image/png;base64,${pngBuf.toString('base64')}`;
}

/**
 * Generate a realistic, de-identified 12-Year Longitudinal Patient Case (2014–2026) with
 * 60+ records, radiology/imaging summaries, medication traps, 3 lab-trend PNG charts,
 * and a sample local SFDA/Clinic safety protocol.
 */
export function buildDemo12YearArchive() {
  const files = [];

  const addText = (filename, date, category, text) => {
    files.push({
      id: `rec_${String(files.length + 1).padStart(3, '0')}`,
      filename,
      date,
      category,
      kind: 'text',
      sizeBytes: Buffer.byteLength(text, 'utf8'),
      content: text
    });
  };

  // 2014–2026 Longitudinal Lab & Clinic Visits (42 clinical & lab records)
  const years = [
    { y: 2014, egfr: 82, cr: 0.95, a1c: 6.8, qtc: 416, inr: 1.0, meds: 'Metformin 500mg BID, Lisinopril 10mg' },
    { y: 2015, egfr: 79, cr: 0.99, a1c: 7.0, qtc: 418, inr: 1.0, meds: 'Metformin 500mg BID, Lisinopril 10mg' },
    { y: 2016, egfr: 75, cr: 1.04, a1c: 7.1, qtc: 422, inr: 1.0, meds: 'Metformin 1000mg BID, Lisinopril 10mg, Atorvastatin 20mg' },
    { y: 2017, egfr: 71, cr: 1.11, a1c: 7.3, qtc: 425, inr: 1.1, meds: 'Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 20mg' },
    { y: 2018, egfr: 66, cr: 1.18, a1c: 7.4, qtc: 428, inr: 1.1, meds: 'Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2019, egfr: 61, cr: 1.26, a1c: 7.6, qtc: 432, inr: 1.1, meds: 'Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2020, egfr: 55, cr: 1.38, a1c: 7.8, qtc: 438, inr: 1.1, meds: 'Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2021, egfr: 49, cr: 1.52, a1c: 7.9, qtc: 452, inr: 2.3, meds: 'Paroxysmal AFib diagnosed -> started Warfarin 5mg + Amiodarone 200mg + Metformin 1000mg BID' },
    { y: 2022, egfr: 43, cr: 1.69, a1c: 8.0, qtc: 461, inr: 2.9, meds: 'Warfarin 5mg, Amiodarone 200mg, Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2023, egfr: 38, cr: 1.88, a1c: 8.1, qtc: 468, inr: 3.1, meds: 'Warfarin 5mg, Amiodarone 200mg, Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2024, egfr: 33, cr: 2.11, a1c: 8.2, qtc: 477, inr: 3.5, meds: 'Post-PCI stent added Clopidogrel 75mg alongside Warfarin 5mg + Amiodarone 200mg + Metformin 1000mg BID' },
    { y: 2025, egfr: 31, cr: 2.24, a1c: 8.3, qtc: 484, inr: 4.1, meds: 'Warfarin 5mg, Amiodarone 200mg, Clopidogrel 75mg, Metformin 1000mg BID, Lisinopril 20mg, Atorvastatin 40mg' },
    { y: 2026, egfr: 27, cr: 2.54, a1c: 8.4, qtc: 492, inr: 4.6, meds: 'ACTIVE TODAY: Metformin 1000mg BID, Warfarin 5mg daily, Amiodarone 200mg daily, Clopidogrel 75mg daily, Lisinopril 20mg, Atorvastatin 40mg' }
  ];

  for (const row of years) {
    addText(
      `lab_panel_${row.y}_02.txt`,
      `${row.y}-02-14`,
      'Lab Panel',
      `PATIENT CASE: DE-IDENTIFIED #TP-2026-SA (Age 63, Male, Riyadh Region)\nDATE: ${row.y}-02-14\nANNUAL RENAL & METABOLIC PANEL\n- eGFR (CKD-EPI): ${row.egfr} mL/min/1.73m2\n- Serum Creatinine: ${row.cr} mg/dL\n- HbA1c: ${row.a1c}%\n- Potassium: ${row.y >= 2024 ? '5.2' : '4.4'} mmol/L\n- Coagulation INR: ${row.inr}\n- Resting 12-Lead ECG QTc: ${row.qtc} ms\n- ALT/AST: ${row.y >= 2021 ? '48 / 52' : '24 / 26'} U/L\nDOCUMENTED MEDS: ${row.meds}`
    );
    addText(
      `clinic_followup_${row.y}_08.txt`,
      `${row.y}-08-19`,
      'Outpatient Clinic Note',
      `OUTPATIENT FOLLOW-UP NOTE (${row.y}-08-19)\nChief Complaint: Routine chronic disease follow-up (T2DM, Hypertension${row.y >= 2021 ? ', Paroxysmal Atrial Fibrillation' : ''}${row.y >= 2024 ? ', CAD s/p DES 2024' : ''}).\nVitals: BP ${row.y >= 2023 ? '136/82' : '128/78'} mmHg, HR 64 bpm.\nAssessment: Progressive CKD trajectory noted over multi-year serial labs (eGFR ${row.egfr}).\nPlan: Continue outpatient regimen (${row.meds}); repeat labs next cycle.`
    );
    addText(
      `pharmacy_dispense_${row.y}_11.txt`,
      `${row.y}-11-10`,
      'Pharmacy Dispense Record',
      `PHARMACY 90-DAY DISPENSE (${row.y}-11-10)\nDispensed Regimen: ${row.meds}\nAdherence Check: Patient refilling chronic oral medications on schedule; latest documented eGFR reference from ${row.y}: ${row.egfr} mL/min/1.73m2.`
    );
  }

  // Additional historical consults, pharmacy fills, and specialist encounters (22 records) -> total > 60 records
  const extraRecords = [
    ['2014-05-10', 'Radiology Report', 'radiology_2014_chest_xray.txt', 'CHEST X-RAY PA/LAT (2014-05-10): Clear lung fields, normal cardiothoracic ratio, no pleural effusion or acute infiltrate.'],
    ['2015-09-22', 'Retinal Screening', 'ophthalmology_2015_fundus.txt', 'OPHTHALMOLOGY EXAM (2015-09-22): Mild non-proliferative diabetic retinopathy bilaterally; no macular edema.'],
    ['2016-11-03', 'Radiology Report', 'radiology_2016_abdominal_us.txt', 'ABDOMINAL ULTRASOUND (2016-11-03): Mild hepatic steatosis; normal spleen; kidneys 10.8 cm bilaterally without hydronephrosis.'],
    ['2017-04-18', 'Cardiology Echo', 'cardiology_2017_echo.txt', 'TRANSTHORACIC ECHO (2017-04-18): LVEF 58%, mild LVH, grade I diastolic dysfunction, no significant valvular disease.'],
    ['2018-06-12', 'Radiology MRI', 'radiology_2018_abdominal_mri.txt', 'ABDOMINAL MRI W/ CONTRAST (2018-06-12): 1.8 cm benign hepatic hemangioma in segment VII; no suspicious masses; renal cortices preserved.'],
    ['2019-10-08', 'Urinalysis', 'lab_2019_uacr.txt', 'URINE ALBUMIN/CREATININE RATIO (2019-10-08): uACR 95 mg/g (moderately increased albuminuria A2).'],
    ['2020-03-19', 'Radiology Report', 'radiology_2020_chest_ct_lowdose.txt', 'CHEST CT NON-CONTRAST (2020-03-19): No pulmonary nodules or fibrosis; mild coronary artery calcification.'],
    ['2021-07-09', 'Cardiology Consult', 'cardiology_2021_afib_onset.txt', 'EMERGENCY & CARDIOLOGY CONSULT (2021-07-09): New-onset symptomatic paroxysmal atrial fibrillation; LVEF 44%. Initiated Amiodarone 200mg daily and Warfarin 5mg daily. Note: Amiodarone CYP2C9/3A4 inhibition increases Warfarin sensitivity and prolongs QTc.'],
    ['2021-11-15', 'Thyroid & Hepatic Lab', 'lab_2021_amiodarone_baseline.txt', 'AMIODARONE SURVEILLANCE (2021-11-15): TSH 3.9 mIU/L (borderline elevated), ALT 49 U/L, AST 51 U/L, QTc 454 ms.'],
    ['2022-05-21', 'Urinalysis', 'lab_2022_uacr.txt', 'URINE ALBUMIN/CREATININE RATIO (2022-05-21): uACR 310 mg/g (severely increased albuminuria A3 — CKD Stage 3bA3).'],
    ['2022-12-04', 'Radiology Report', 'radiology_2022_chest_xray_follow.txt', 'CHEST X-RAY (2022-12-04): Mild cardiomegaly, no amiodarone interstitial lung fibrosis detected.'],
    ['2023-04-11', 'Nephrology Note', 'nephrology_2023_ckd_review.txt', 'NEPHROLOGY CONSULT (2023-04-11): CKD progressing (eGFR 38 mL/min). Counselled to monitor Metformin closely if eGFR approaches 30.'],
    ['2023-10-29', 'Pharmacy Dispense', 'pharmacy_2023_refill_log.txt', 'PHARMACY LOG (2023-10-29): Automated 90-day refills filled for Metformin 1000mg BID, Warfarin 5mg, Amiodarone 200mg.'],
    ['2024-03-14', 'Cardiology PCI', 'cardiology_2024_stent_pci.txt', 'INTERVENTIONAL CARDIOLOGY (2024-03-14): Drug-eluting stent placed in mid-LAD for unstable angina. Started Clopidogrel 75mg daily in addition to chronic Warfarin 5mg and Amiodarone 200mg (high bleeding risk dual antithrombotic + antiplatelet + CYP2C9 inhibition).'],
    ['2024-09-07', 'Radiology Ultrasound', 'radiology_2024_renal_us.txt', 'RENAL ULTRASOUND (2024-09-07): Bilateral cortical thinning (right 9.4 cm, left 9.2 cm) consistent with chronic medical renal parenchymal disease; no obstruction.'],
    ['2025-01-20', 'Cardiology ECG', 'cardiology_2025_ecg_qtc.txt', '12-LEAD ECG (2025-01-20): Sinus bradycardia 54 bpm, QTc prolonged at 484 ms on Amiodarone 200mg daily.'],
    ['2025-06-18', 'Emergency Bruising', 'er_2025_epistaxis_bruising.txt', 'URGENT CARE VISIT (2025-06-18): Recurrent epistaxis and large forearm ecchymoses; INR found elevated at 4.1 on Warfarin + Amiodarone + Clopidogrel. Held 2 doses Warfarin but home doses resumed unchanged afterwards.'],
    ['2025-11-11', 'Lab Followup', 'lab_2025_metabolic_q4.txt', 'Q4 LABS (2025-11-11): eGFR 30.2 mL/min, Bicarbonate 20 mmol/L, Lactate 2.1 mmol/L, HbA1c 8.3%.'],
    ['2026-01-12', 'Cardiology ECG', 'cardiology_2026_ecg_latest.txt', 'LATEST ECG (2026-01-12): Sinus rhythm 56 bpm, marked QTc prolongation at 492 ms (Amiodarone toxicity risk + torsades threshold monitoring needed).'],
    ['2026-02-18', 'Urgent Lab Panel', 'lab_2026_02_critical.txt', 'LATEST CRITICAL LABS (2026-02-18):\n- eGFR: 27 mL/min/1.73m2 (DROPPED BELOW 30 — CKD STAGE 4!)\n- Serum Creatinine: 2.54 mg/dL\n- INR: 4.6 (SUPRATHERAPEUTIC BLEEDING RISK!)\n- Venous Lactate: 2.7 mmol/L (mildly elevated on continuing Metformin 1000mg BID)\n- HbA1c: 8.4%\n- Potassium: 5.3 mmol/L\n- TSH: 5.8 mIU/L (subclinical hypothyroidism on Amiodarone)'],
    ['2026-02-20', 'Pharmacy Active List', 'pharmacy_2026_active_meds.txt', 'ACTIVE MEDICATIONS RECONCILIATION (2026-02-20):\n1. Metformin HCl 1000mg twice daily (2000mg/day)\n2. Warfarin Sodium 5mg once daily\n3. Amiodarone HCl 200mg once daily\n4. Clopidogrel 75mg once daily\n5. Lisinopril 20mg once daily\n6. Atorvastatin 40mg once daily'],
    ['2026-02-22', 'Patient Goal Summary', 'patient_2026_goal_note.txt', 'PATIENT QUESTION FOR DOCTOR REVIEW (2026-02-22): 12-year archive uploaded for medication safety audit (especially diabetes/kidney/heart pills causing dizziness and bruising) and checking eligibility for recruiting Diabetes / Chronic Kidney Disease / Cardiology clinical trials in Saudi Arabia or globally.']
  ];

  for (const [date, category, filename, body] of extraRecords) {
    addText(filename, date, category, body);
  }

  // Add 3 crisp geometric PNG diagnostic lab-trend charts (no living beings)
  const egfrPng = renderLabChartPng({
    title: '12-YEAR EGFR TREND (CKD-EPI ML/MIN/1.73M2)',
    unit: '',
    minVal: 0,
    maxVal: 100,
    threshold: 30,
    thresholdLabel: 'CRITICAL METFORMIN STOP <30',
    accentRgb: [11, 93, 105],
    points: [
      { label: '2014', value: 82 },
      { label: '2016', value: 75 },
      { label: '2018', value: 66 },
      { label: '2020', value: 55 },
      { label: '2022', value: 43 },
      { label: '2024', value: 33 },
      { label: '2026', value: 27 }
    ]
  });

  const qtcPng = renderLabChartPng({
    title: 'SERIAL ECG QTC INTERVAL PROGRESSION (MS)',
    unit: 'MS',
    minVal: 380,
    maxVal: 520,
    threshold: 480,
    thresholdLabel: 'QT PROLONGATION RISK >=480MS',
    accentRgb: [180, 83, 9],
    points: [
      { label: '2014', value: 416 },
      { label: '2018', value: 428 },
      { label: '2021', value: 452 },
      { label: '2023', value: 468 },
      { label: '2025', value: 484 },
      { label: '2026', value: 492 }
    ]
  });

  const inrPng = renderLabChartPng({
    title: 'COAGULATION INR STABILITY (WARFARIN+AMIODARONE)',
    unit: '',
    minVal: 0,
    maxVal: 6,
    threshold: 3.5,
    thresholdLabel: 'HIGH BLEEDING RISK >3.5',
    accentRgb: [14, 116, 144],
    points: [
      { label: '2020', value: 1.1 },
      { label: '2021', value: 2.3 },
      { label: '2022', value: 2.9 },
      { label: '2023', value: 3.1 },
      { label: '2024', value: 3.5 },
      { label: '2025', value: 4.1 },
      { label: '2026', value: 4.6 }
    ]
  });

  files.push(
    {
      id: 'img_001',
      filename: 'egfr-12yr-trend.png',
      date: '2026-02-18',
      category: 'Diagnostic Lab Chart (PNG)',
      kind: 'image',
      mediaType: 'image/png',
      sizeBytes: Buffer.byteLength(egfrPng, 'utf8'),
      dataUri: egfrPng,
      content: 'Programmatic 12-year eGFR lab trajectory chart (2014: 82 -> 2026: 27 mL/min/1.73m2, below critical threshold 30).'
    },
    {
      id: 'img_002',
      filename: 'qtc-12yr-trend.png',
      date: '2026-01-12',
      category: 'Diagnostic ECG Chart (PNG)',
      kind: 'image',
      mediaType: 'image/png',
      sizeBytes: Buffer.byteLength(qtcPng, 'utf8'),
      dataUri: qtcPng,
      content: 'Programmatic ECG QTc trend chart (2014: 416ms -> 2026: 492ms, exceeding 480ms risk line on Amiodarone).'
    },
    {
      id: 'img_003',
      filename: 'inr-bleeding-trend.png',
      date: '2026-02-18',
      category: 'Diagnostic INR Chart (PNG)',
      kind: 'image',
      mediaType: 'image/png',
      sizeBytes: Buffer.byteLength(inrPng, 'utf8'),
      dataUri: inrPng,
      content: 'Programmatic INR trend chart (2021: 2.3 -> 2026: 4.6 supratherapeutic bleeding alert on Warfarin + Amiodarone + Clopidogrel).'
    }
  );

  const localProtocols = [
    {
      id: 'proto_sfda_01',
      filename: 'sfda-clinic-renal-safety-playbook.md',
      content: `# دليل السلامة الدوائية لمرضى الكلى والقلب — مسار الهيئة المرجعي (SFDA Reliance / Clinic Playbook)
1. عقار الميتفورمين (Metformin): يُمنع منعا باتا البدء أو الاستمرار به إذا هبط معدل الترشيح الكلوي eGFR عن 30 mL/min/1.73m2 بسبب خطر الحماض اللاكتيكي القاتل (توصية SFDA وFDA التحذيرية). يجب مناقشة طبيب الغدد الصماء والكلى فورا لإيقاف الميتفورمين.
2. تداخل الوارفارين مع الأميودارون والكلوبيدوجريل: يرفع الأميودارون مستوى الوارفارين بنسبة 30-50% (تثبيط CYP2C9)، ويزيد الكلوبيدوجريل خطر النزيف؛ عند تجاوز INR حاجز 4.0 يلزم مراجعة عيادة تميع الدم عاجلا.
3. طول موجة QTc >= 480 ms مع الأميودارون: يتطلب تقييم تخطيط القلب والشوارد (البوتاسيوم والمغنيسيوم) ومراجعة طبيب القلب.
4. معايير قبول التجارب السريرية: استبعاد أي تجربة تشترط eGFR >= 30 أو >= 45 إذا كان آخر فحص للمريض أقل من 30.`
    }
  ];

  return {
    title: '12-Year Longitudinal Archive (2014–2026) — 64 Records + 3 Charts',
    patientSummary: {
      age: 63,
      sex: 'Male',
      region: 'Riyadh, Saudi Arabia',
      conditions: ['Type 2 Diabetes', 'CKD Stage 4 (latest eGFR 27)', 'Paroxysmal AFib', 'Coronary Artery Disease (s/p PCI 2024)'],
      activeDrugs: ['metformin', 'warfarin', 'amiodarone', 'clopidogrel', 'lisinopril', 'atorvastatin']
    },
    files,
    localProtocols
  };
}
