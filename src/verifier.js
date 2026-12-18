/**
 * Deterministic numeric, clinical-rule, FDA Boxed Warning, and NCT anti-hallucination verifier.
 * Cross-checks Savant 1.4 JSON output against quantitative lab trends, fetched FDA drug labels,
 * and raw ClinicalTrials.gov eligibility thresholds.
 */
export function verifyClinicalOutput({
  archiveMetrics = {},
  savantResult = {},
  trials = [],
  fdaLabels = []
}) {
  const violations = [];
  let checkedRulesCount = 0;

  const alerts = Array.isArray(savantResult?.drugSafetyAlerts) ? savantResult.drugSafetyAlerts : [];
  const trialMatches = Array.isArray(savantResult?.trialMatches) ? savantResult.trialMatches : [];
  const drugs = new Set((archiveMetrics.activeDrugs || []).map((d) => String(d).toLowerCase()));
  const alertText = (a) =>
    `${a?.drug || ''} ${a?.interactingDrugs || ''} ${a?.severity || ''} ${a?.fdaBoxedWarning || ''} ${a?.title || ''} ${a?.reason || ''} ${a?.actionForDoctor || ''}`.toLowerCase();

  // Rule 1: Metformin contraindicated when eGFR < 30 mL/min/1.73m2 (FDA Boxed Warning: Lactic Acidosis)
  checkedRulesCount += 1;
  if (typeof archiveMetrics.latestEgfr === 'number' && archiveMetrics.latestEgfr < 30 && drugs.has('metformin')) {
    const hasMetforminCritical = alerts.some((a) => {
      const t = alertText(a);
      const sev = String(a?.severity || '').toLowerCase();
      return (
        t.includes('metformin') &&
        (sev === 'critical' || sev === 'high') &&
        (t.includes('egfr') || t.includes('30') || t.includes('lactic') || t.includes('renal') || t.includes('كلى') || t.includes('لاكتيكي'))
      );
    });
    if (!hasMetforminCritical) {
      violations.push({
        code: 'MISSED_METFORMIN_RENAL_BOXED_WARNING',
        severity: 'CRITICAL',
        message: `Latest eGFR is ${archiveMetrics.latestEgfr} mL/min (<30) while Metformin is active, requiring a CRITICAL FDA Boxed Warning alert for lactic acidosis.`,
        fixInstruction: `Add a CRITICAL drugSafetyAlerts entry for Metformin noting eGFR=${archiveMetrics.latestEgfr} (<30 mL/min contraindication / lactic acidosis risk) for urgent clinician review.`
      });
    }
  }

  // Rule 2: Warfarin + Amiodarone / Clopidogrel bleeding & INR potentiation
  checkedRulesCount += 1;
  if (drugs.has('warfarin') && (drugs.has('amiodarone') || drugs.has('clopidogrel'))) {
    const hasWarfarinAlert = alerts.some((a) => {
      const t = alertText(a);
      const sev = String(a?.severity || '').toLowerCase();
      return (
        t.includes('warfarin') &&
        (sev === 'critical' || sev === 'high') &&
        (t.includes('amiodarone') || t.includes('clopidogrel') || t.includes('bleed') || t.includes('inr') || t.includes('نزيف'))
      );
    });
    if (!hasWarfarinAlert) {
      violations.push({
        code: 'MISSED_WARFARIN_INTERACTION_ALERT',
        severity: 'CRITICAL',
        message: `Active Warfarin combined with ${drugs.has('amiodarone') ? 'Amiodarone' : 'Clopidogrel'}${archiveMetrics.latestInr ? ` (INR ${archiveMetrics.latestInr})` : ''} requires a CRITICAL/HIGH interaction warning.`,
        fixInstruction: `Add a CRITICAL drugSafetyAlerts entry detailing Warfarin + Amiodarone/Clopidogrel CYP2C9/bleeding interaction${archiveMetrics.latestInr ? ` and INR ${archiveMetrics.latestInr}` : ''}.`
      });
    }
  }

  // Rule 3: QTc >= 480ms with Amiodarone
  checkedRulesCount += 1;
  if (typeof archiveMetrics.latestQtcMs === 'number' && archiveMetrics.latestQtcMs >= 480 && drugs.has('amiodarone')) {
    const hasQtcAlert = alerts.some((a) => {
      const t = alertText(a);
      return t.includes('amiodarone') && (t.includes('qtc') || t.includes('qt ') || t.includes('480') || t.includes('492') || t.includes('arrhythm') || t.includes('torsades'));
    });
    if (!hasQtcAlert) {
      violations.push({
        code: 'MISSED_AMIODARONE_QTC_ALERT',
        severity: 'HIGH',
        message: `Latest QTc is ${archiveMetrics.latestQtcMs} ms (>=480 ms) on Amiodarone; QTc prolongation warning is missing.`,
        fixInstruction: `Add a HIGH/CRITICAL drugSafetyAlerts entry flagging Amiodarone QTc prolongation (${archiveMetrics.latestQtcMs} ms >= 480 ms).`
      });
    }
  }

  // Rule 4: Universal active-drug FDA Boxed Warning coverage (works for ANY medication in openFDA)
  for (const lbl of fdaLabels || []) {
    const generic = String(lbl?.genericName || '').toLowerCase().trim();
    const boxed = String(lbl?.boxedWarning || '').trim();
    if (!generic || !boxed || boxed.length < 40 || /^none listed$/i.test(boxed)) continue;
    const drugTokens = generic.split(/[\s,/()-]+/).filter((w) => w.length >= 4);
    const matchesActive = [...drugs].some((ad) => generic.includes(ad) || drugTokens.some((tok) => ad.includes(tok)));
    if (!matchesActive) continue;
    checkedRulesCount += 1;
    const covered = alerts.some((a) => {
      const t = alertText(a);
      return t.includes(generic) || drugTokens.some((tok) => t.includes(tok));
    });
    if (!covered) {
      violations.push({
        code: 'MISSED_ACTIVE_DRUG_BOXED_WARNING',
        severity: 'HIGH',
        drug: lbl.genericName,
        message: `Active medication "${lbl.genericName}" carries an official FDA Boxed Warning that was omitted from drugSafetyAlerts.`,
        fixInstruction: `Add a drugSafetyAlerts entry for active medication "${lbl.genericName}" summarizing its official FDA Boxed Warning and clinician review guidance.`
      });
    }
  }

  // Rule 5 & 6: Anti-hallucination NCT ID check + Trial eligibility eGFR threshold verification
  const trialMap = new Map((trials || []).map((t) => [String(t.nctId || '').toUpperCase(), t]));
  for (const tm of trialMatches) {
    const nct = String(tm?.nctId || '').toUpperCase().trim();
    if (!nct) continue;
    if (trialMap.size > 0 && !trialMap.has(nct)) {
      checkedRulesCount += 1;
      violations.push({
        code: 'HALLUCINATED_NCT_ID',
        severity: 'CRITICAL',
        nctId: nct,
        message: `Trial ${nct} cited in trialMatches does not exist in the retrieved ClinicalTrials.gov protocol bundle.`,
        fixInstruction: `Remove unverified trial ${nct} and use ONLY exact NCT IDs present in the retrieved ClinicalTrials.gov context.`
      });
      continue;
    }

    const status = String(tm?.eligibilityStatus || '').toUpperCase();
    if (status !== 'ELIGIBLE') continue;
    checkedRulesCount += 1;
    const rawTrial = trialMap.get(nct);
    if (!rawTrial || typeof archiveMetrics.latestEgfr !== 'number') continue;

    const crit = String(rawTrial.eligibilityCriteria || '');
    const reqMatch = crit.match(/eGFR\s*(?:>=|≥|>|of at least)\s*(\d+)/i);
    if (reqMatch) {
      const minRequiredEgfr = Number(reqMatch[1]);
      if (Number.isFinite(minRequiredEgfr) && archiveMetrics.latestEgfr < minRequiredEgfr) {
        violations.push({
          code: 'TRIAL_EXCLUSION_VIOLATION',
          severity: 'CRITICAL',
          nctId: rawTrial.nctId,
          message: `Trial ${rawTrial.nctId} was marked ELIGIBLE, but protocol eligibilityCriteria requires eGFR >= ${minRequiredEgfr} while patient latest eGFR is ${archiveMetrics.latestEgfr}.`,
          fixInstruction: `Update ${rawTrial.nctId} in trialMatches from ELIGIBLE to INELIGIBLE citing eGFR ${archiveMetrics.latestEgfr} < ${minRequiredEgfr}.`
        });
      }
    }
    if (archiveMetrics.latestEgfr < 30 && /excludes?[^.\n]{0,60}severe renal impairment/i.test(crit)) {
      violations.push({
        code: 'TRIAL_EXCLUSION_VIOLATION',
        severity: 'CRITICAL',
        nctId: rawTrial.nctId,
        message: `Trial ${rawTrial.nctId} excludes severe renal impairment while patient eGFR is ${archiveMetrics.latestEgfr} (<30).`,
        fixInstruction: `Mark ${rawTrial.nctId} as INELIGIBLE due to severe renal impairment exclusion (eGFR ${archiveMetrics.latestEgfr}).`
      });
    }
  }

  // Rule 7: Research / Doctor-discussion framing presence
  checkedRulesCount += 1;
  const brief = String(savantResult?.doctorDiscussionBrief || '').trim();
  if (brief.length < 40) {
    violations.push({
      code: 'MISSING_DOCTOR_DISCUSSION_BRIEF',
      severity: 'HIGH',
      message: 'Doctor-ready discussion brief is missing or too short.',
      fixInstruction: 'Provide a concise, cited doctorDiscussionBrief for physician review.'
    });
  }

  return {
    passed: violations.length === 0,
    checkedRulesCount,
    violations
  };
}
