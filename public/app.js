import { I18N } from './i18n.js';

const STORAGE_KEYS = {
  lang: 'tp_lang',
  tourSeen: 'tp_tour_seen_v1',
  byokKey: 'tp_byok_key'
};

let hostedMode = false;
let sampleReportsCount = 0;

function getByokKey() {
  try {
    return String(sessionStorage.getItem(STORAGE_KEYS.byokKey) || '').trim();
  } catch {
    return '';
  }
}

function setByokKey(key) {
  try {
    const clean = String(key || '').trim();
    if (clean) sessionStorage.setItem(STORAGE_KEYS.byokKey, clean);
    else sessionStorage.removeItem(STORAGE_KEYS.byokKey);
  } catch {
    // ignore storage errors
  }
}

function apiHeaders(extra = {}) {
  const headers = { ...extra };
  const key = getByokKey();
  if (key) headers['X-SubQ-Api-Key'] = key;
  return headers;
}

let lang = localStorage.getItem(STORAGE_KEYS.lang) === 'ar' ? 'ar' : 'en';
let tourActive = false;
let tourIndex = 0;
let isRunning = false;
let currentReport = null;
let currentArchiveInfo = null;
let viewedCaseMode = 'new'; // 'new' | 'live' | 'saved'
let viewedChatMode = null; // 'warm-archive' | 'report-only' | null
let savedCasesIndex = [];
let chatHistory = [];
let activeTranslationController = null;
let translationSeq = 0;
let viewSeq = 0;
let lastStreamState = null;
let feedbackState = null;
let translateStatusState = null;

function $(id) {
  return document.getElementById(id);
}

function t(key) {
  return I18N[lang]?.[key] ?? I18N.en[key] ?? key;
}

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRichBidi(val) {
  const safe = escapeHtml(val);
  if (lang !== 'ar') return safe;
  // Single-pass alternation so inserted <bdi> tags can never be re-matched by subsequent rules
  const bidiTokenRegex =
    /(&(?:amp|lt|gt|quot|#39);|\([^()]{1,40}\)|\$\s?\d+(?:\.\d+)?|\b\d{4}[-–]\d{2}(?:[-–]\d{2})?\b|\b\d{4}[–-]\d{4}\b|\b\d+(?:\.\d+)?\s?(?:ms|%|mL\/min\/1\.73m2|mL\/min|mg\/dL|¢|x)\b|\b[A-Za-z][A-Za-z0-9./+%:-]{1,}(?:\s+[A-Za-z0-9./+%:-]+){0,4}\b)/g;
  return safe.replace(bidiTokenRegex, (m) => {
    if (m.startsWith('&')) return m;
    if (m.startsWith('(') && !/[A-Za-z0-9~<>%$]/.test(m)) return m;
    return `<bdi dir="ltr">${m}</bdi>`;
  });
}

function openDrawer() {
  closeCasesDrawer();
  $('archive-drawer')?.classList.add('open');
  $('drawer-backdrop')?.classList.add('open');
  $('archive-drawer')?.setAttribute('aria-hidden', 'false');
}

function closeDrawer() {
  $('archive-drawer')?.classList.remove('open');
  $('drawer-backdrop')?.classList.remove('open');
  $('archive-drawer')?.setAttribute('aria-hidden', 'true');
}

function openCasesDrawer() {
  closeDrawer();
  loadCasesList($('inp-cases-search')?.value || '');
  $('cases-drawer')?.classList.add('open');
  $('cases-backdrop')?.classList.add('open');
  $('cases-drawer')?.setAttribute('aria-hidden', 'false');
}

function closeCasesDrawer() {
  $('cases-drawer')?.classList.remove('open');
  $('cases-backdrop')?.classList.remove('open');
  $('cases-drawer')?.setAttribute('aria-hidden', 'true');
}

function setSourceFeedback(target, kind, keyOrText, extra = '') {
  if (!keyOrText) {
    feedbackState = null;
    for (const el of [$('drawer-upload-feedback'), $('main-upload-feedback'), $('demo-load-feedback')]) {
      if (!el) continue;
      el.style.display = 'none';
      el.textContent = '';
    }
    return;
  }
  feedbackState = { target, kind, key: keyOrText, extra };
  renderFeedbackBanner();
}

function renderFeedbackBanner() {
  const uploadEl = $('main-upload-feedback');
  const demoEl = $('demo-load-feedback');
  const drawerEl = $('drawer-upload-feedback');

  if (!feedbackState) {
    for (const el of [uploadEl, demoEl, drawerEl]) {
      if (el) {
        el.style.display = 'none';
        el.textContent = '';
      }
    }
    return;
  }

  const baseMsg = I18N[lang]?.[feedbackState.key] ? t(feedbackState.key) : feedbackState.key;
  const msg = feedbackState.extra ? `${baseMsg} ${feedbackState.extra}` : baseMsg;
  const cls = `upload-feedback ${feedbackState.kind || 'info'}`;

  if (drawerEl) {
    drawerEl.style.display = 'block';
    drawerEl.className = cls;
    drawerEl.textContent = msg;
  }
  if (feedbackState.target === 'demo') {
    if (demoEl) {
      demoEl.style.display = 'block';
      demoEl.className = cls;
      demoEl.textContent = msg;
    }
    if (uploadEl) {
      uploadEl.style.display = 'none';
      uploadEl.textContent = '';
    }
  } else {
    if (uploadEl) {
      uploadEl.style.display = 'block';
      uploadEl.className = cls;
      uploadEl.textContent = msg;
    }
    if (demoEl) {
      demoEl.style.display = 'none';
      demoEl.textContent = '';
    }
  }
}

async function safeReadJsonResponse(res) {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    return { error: raw ? raw.slice(0, 300) : `HTTP ${res.status}` };
  }
}

function renderChatStarters() {
  const activeMode = currentReport?.archiveMode || currentArchiveInfo?.mode || 'empty';
  const keys =
    activeMode === 'demo-mimic'
      ? ['chatStarter1', 'chatStarter2', 'chatStarter3', 'chatStarter4']
      : ['chatGenericStarter1', 'chatGenericStarter2', 'chatGenericStarter3', 'chatGenericStarter4'];
  const ids = ['chip-starter-1', 'chip-starter-2', 'chip-starter-3', 'chip-starter-4'];
  for (let i = 0; i < 4; i++) {
    const el = $(ids[i]);
    if (el) el.textContent = t(keys[i]);
  }
}

function isHipaaDateShifted(metrics, mode) {
  if (!metrics) return mode === 'demo-mimic';
  if (metrics.dateShifted) return true;
  if (mode === 'demo-mimic') return true;
  const maxY = Number(metrics.maxYear || 0);
  return maxY > new Date().getFullYear() + 1;
}

function formatSpanDisplay(metrics, mode) {
  if (!metrics) return '-';
  const shifted = isHipaaDateShifted(metrics, mode);
  const minY = Number(metrics.minYear || 0);
  const maxY = Number(metrics.maxYear || 0);
  if (minY && maxY) {
    const spanY = Math.max(1, maxY - minY);
    if (shifted) {
      const totalY = Math.max(1, maxY - minY + 1);
      return t('hipaaSpanTemplate')
        .replace('{years}', String(spanY))
        .replace('{totalYears}', String(totalY));
    }
    return `${minY}–${maxY} (${spanY} ${t('yearsUnitShort')})`;
  }
  return metrics.fileCount ? `${metrics.fileCount} ${t('filesUnit')}` : '-';
}

function updateReceiptMetrics(metrics = null, report = null) {
  // Strict patient-data isolation: when a report is viewed, read EXCLUSIVELY from report.metrics!
  const m = report ? report.metrics || {} : metrics || {};
  const mode = report ? report.archiveMode : currentArchiveInfo?.mode;
  const egfrEl = $('rcpt-egfr');
  const inrEl = $('rcpt-inr');
  const qtcEl = $('rcpt-qtc');
  const spanEl = $('rcpt-span');
  const hipaaNoteEl = $('rcpt-span-hipaa-note');
  const snapCountEl = $('rcpt-snap-decisions');

  const hasEgfr = m.latestEgfr !== null && m.latestEgfr !== undefined && Number.isFinite(Number(m.latestEgfr));
  if (egfrEl) {
    egfrEl.textContent = hasEgfr ? `${m.latestEgfr} mL/min` : '-';
    egfrEl.className = hasEgfr
      ? `receipt-val ${Number(m.latestEgfr) < 30 ? 'crit' : Number(m.latestEgfr) >= 60 ? 'ok' : ''}`
      : 'receipt-val';
  }

  const hasInr = m.latestInr !== null && m.latestInr !== undefined && Number.isFinite(Number(m.latestInr));
  if (inrEl) {
    inrEl.textContent = hasInr ? String(m.latestInr) : '-';
    inrEl.className = hasInr ? `receipt-val ${Number(m.latestInr) >= 4.0 ? 'crit' : ''}` : 'receipt-val';
  }

  const qtcVal = m.latestQtcMs ?? m.latestQtc;
  const hasQtc = qtcVal !== null && qtcVal !== undefined && Number.isFinite(Number(qtcVal));
  if (qtcEl) {
    qtcEl.textContent = hasQtc ? `${qtcVal} ms` : '-';
    qtcEl.className = hasQtc ? `receipt-val ${Number(qtcVal) >= 480 ? 'crit' : ''}` : 'receipt-val';
  }

  const shifted = Boolean(report || (mode && mode !== 'empty')) && isHipaaDateShifted(m, mode);
  if (spanEl) {
    spanEl.dir = lang === 'ar' && shifted ? 'rtl' : 'ltr';
    spanEl.textContent = formatSpanDisplay(Object.keys(m).length ? m : null, mode);
  }
  if (hipaaNoteEl) {
    if (shifted) {
      hipaaNoteEl.style.display = 'block';
      hipaaNoteEl.textContent = t('hipaaBadgeShort');
    } else {
      hipaaNoteEl.style.display = 'none';
    }
  }

  const snapCount = report?.aggregateTelemetry?.snapQuestionsEvaluated || report?.snapParallelSummary?.totalQuestionsEvaluated || 0;
  if (snapCountEl) {
    snapCountEl.textContent = snapCount > 0 ? `${snapCount} ${t('decisionsUnit')}` : `${t('receiptSnapDecisions')}: —`;
  }
  if (!report) {
    for (const id of ['val-prompt-tokens', 'val-cached-pct', 'val-snap-ms', 'val-total-cost', 'val-savings']) {
      if ($(id)) $(id).textContent = '-';
    }
  }
}

function updateViewedCaseBanner() {
  const banner = $('viewed-case-banner');
  const badge = $('viewed-case-mode-badge');
  const titleEl = $('viewed-case-title');
  const metaEl = $('viewed-case-meta');
  if (!banner) return;

  if (!currentReport?.analysis) {
    banner.style.display = 'none';
    return;
  }
  banner.style.display = 'flex';
  if (badge) {
    badge.textContent = currentReport.isBundledSample
      ? t('verifiedSampleBadge')
      : viewedCaseMode === 'saved'
        ? t('viewedSavedCasePrefix')
        : t('viewedLiveCasePrefix');
  }
  const renameBtn = $('btn-viewed-rename');
  if (renameBtn) {
    renameBtn.style.display = currentReport.isBundledSample ? 'none' : '';
  }
  if (titleEl) {
    titleEl.textContent = currentReport.caseTitle || localizedArchiveTitle({ mode: currentReport.archiveMode, title: currentReport.archiveTitle });
  }
  if (metaEl) {
    const dt = String(currentReport.completedAt || '').slice(0, 10);
    metaEl.textContent = dt ? `• ${dt}` : '';
  }
}

function updateChatModeBanner() {
  const el = $('chat-mode-banner');
  if (!el) return;
  if (!currentReport?.analysis) {
    el.style.display = 'none';
    el.textContent = '';
    return;
  }
  el.style.display = 'block';
  const warm = viewedChatMode === 'warm-archive';
  el.className = `chat-mode-banner ${warm ? 'warm' : 'report-only'}`;
  el.textContent = warm ? t('chatModeWarmNotice') : t('chatModeReportOnlyNotice');
}

function updateTranslateBar() {
  const bar = $('report-action-bar');
  const btn = $('btn-translate-report');
  const noticeEl = $('report-lang-notice');
  const noticeTxt = $('report-lang-notice-text');
  const statusEl = $('translate-status-msg');

  if (!currentReport?.analysis) {
    if (bar) bar.style.display = 'none';
    if (noticeEl) noticeEl.style.display = 'none';
    if (statusEl) statusEl.textContent = '';
    return;
  }
  if (bar) bar.style.display = 'flex';
  if (btn && !btn.disabled) {
    const repLang = currentReport.language || 'en';
    if (lang === 'ar') {
      btn.textContent = repLang === 'ar' ? t('translateToEnBtn') : t('translateToArBtn');
    } else {
      btn.textContent = repLang === 'en' ? t('translateToArBtn') : t('translateToEnBtn');
    }
  }
  if (noticeEl && noticeTxt) {
    if (currentReport.language && currentReport.language !== lang) {
      noticeEl.style.display = 'flex';
      noticeTxt.textContent = currentReport.language === 'ar' ? t('reportLangNoticeFromEn') : t('reportLangNoticeFromAr');
    } else {
      noticeEl.style.display = 'none';
    }
  }
  if (statusEl && translateStatusState) {
    if (translateStatusState.kind === 'done') {
      statusEl.textContent = `${t('translatedDoneNotice')} ${translateStatusState.sec}${t('secUnit')}`;
    } else if (translateStatusState.kind === 'cached') {
      statusEl.textContent = t('cachedLangSwitchedNotice');
    } else if (translateStatusState.kind === 'error') {
      statusEl.textContent = `${t('streamErrorPrefix')} ${translateStatusState.detail}`;
    }
  }
}

function renderStreamBanner() {
  const el = $('live-stream-banner');
  if (!el) return;
  if (!lastStreamState) {
    el.style.display = 'none';
    el.textContent = '';
    return;
  }
  el.style.display = 'block';
  if (lastStreamState.kind === 'starting') {
    el.textContent = t('streamStarting');
  } else if (lastStreamState.kind === 'public_data_done') {
    el.textContent = `${t('streamLoadedData')} (${t('trialsLabel')}: ${lastStreamState.trialsCount}/${lastStreamState.trialsTotalAvailable}, ${t('fdaLabelsLabel')}: ${lastStreamState.fdaCount})`;
  } else if (lastStreamState.kind === 'streaming') {
    el.textContent = `${t('streamStreaming')} (${lastStreamState.contentLength} / ${lastStreamState.reasoningChars} • ${lastStreamState.elapsedSec}${t('secUnit')})`;
  } else if (lastStreamState.kind === 'completed') {
    el.textContent = t('streamCompleted');
  } else if (lastStreamState.kind === 'error') {
    el.textContent = `${t('streamErrorPrefix')} ${lastStreamState.message}`;
  }
}

function updateEngineChips() {
  const scale = $('sel-scale')?.value || 'standard';
  const reason = $('sel-reasoning')?.value || 'low';
  const dataMode = $('sel-data-mode')?.value || 'live';

  if ($('chip-engine-scale')) $('chip-engine-scale').textContent = scale === 'contextmax' ? t('chipScaleMax') : t('chipScaleStandard');
  if ($('chip-engine-snap')) $('chip-engine-snap').textContent = t('chipSnapLabel');
  if ($('chip-engine-reasoning')) {
    $('chip-engine-reasoning').textContent =
      reason === 'max' ? t('chipReasonMax') : reason === 'high' ? t('chipReasonHigh') : t('chipReasonLow');
  }
  if ($('chip-engine-source')) $('chip-engine-source').textContent = dataMode === 'live' ? t('chipSourceLive') : t('chipSourceSnap');
}

function updatePrimaryCtaLabel() {
  const btn = $('btn-run-agent');
  const noteEl = $('launch-context-note');
  const scopeVal = $('sel-country')?.value || 'Global';
  const isAuditOnly = scopeVal === 'AuditOnly';
  const condGroup = $('condition-field-group');
  if (condGroup) condGroup.style.display = isAuditOnly ? 'none' : '';

  const hasFiles = Boolean(currentArchiveInfo && currentArchiveInfo.mode !== 'empty' && (currentArchiveInfo.metrics?.fileCount || 0) > 0);
  const scopeDisplay = translateCountry(scopeVal);
  const fileCount = currentArchiveInfo?.metrics?.fileCount ?? 0;
  const mode = currentArchiveInfo?.mode || 'empty';

  if (btn && !isRunning) {
    if (!hasFiles) {
      btn.disabled = true;
      btn.textContent = t('ctaPickArchiveFirst');
    } else {
      btn.disabled = false;
      const prefix =
        mode === 'user-upload'
          ? t('ctaAnalyzeUploadPrefix')
          : mode === 'local-folder'
            ? t('ctaAnalyzeFolderPrefix')
            : t('ctaAnalyzeDemoPrefix');
      btn.textContent = isAuditOnly
        ? `${prefix} (${fileCount} ${t('filesUnitShort')}) ${t('ctaAuditOnlySuffix')}`
        : `${prefix} (${fileCount} ${t('filesUnitShort')}) ${t('ctaTrialsInJoiner')} ${scopeDisplay}`;
    }
  }

  if (noteEl) {
    if (!hasFiles) {
      noteEl.textContent = t('launchContextEmpty');
    } else {
      noteEl.textContent = t('launchContextTemplate')
        .replace('{source}', localizedArchiveTitle(currentArchiveInfo) || t('mimicArchiveTitle'))
        .replace('{files}', String(fileCount))
        .replace('{filesUnit}', t('filesUnitShort'))
        .replace('{country}', scopeDisplay);
    }
  }
}

function updateStepVisualState() {
  const uploadCard = $('main-upload-card');
  const demoCard = $('demo-source-card');
  const uploadBadge = $('badge-upload-active');
  const demoBadge = $('badge-demo-active');
  const mimicBtn = $('btn-load-mimic-demo');

  const mode = currentArchiveInfo?.mode || 'empty';
  const isUserSource = mode === 'user-upload' || mode === 'local-folder';
  const isDemoSource = mode === 'demo-mimic' || mode === 'demo-12yr';

  if (uploadCard) uploadCard.classList.toggle('is-active', isUserSource);
  if (demoCard) demoCard.classList.toggle('is-active', isDemoSource);
  if (uploadBadge) {
    uploadBadge.style.display = isUserSource ? 'inline-flex' : 'none';
    uploadBadge.textContent = t('activeArchiveBadge');
  }
  if (demoBadge) {
    demoBadge.style.display = isDemoSource ? 'inline-flex' : 'none';
    demoBadge.textContent = t('activeArchiveBadge');
  }
  if (mimicBtn && !mimicBtn.disabled) {
    mimicBtn.textContent = isDemoSource ? t('reloadMimicDemoBtn') : t('loadMimicDemoBtn');
  }
  const appendBtn = $('btn-append-files-main');
  if (appendBtn) {
    appendBtn.style.display = mode === 'user-upload' ? 'inline-flex' : 'none';
  }

  updatePrimaryCtaLabel();
  updateEngineChips();
}

function switchCachedReportLanguage(targetLang) {
  if (!currentReport?.analysis) return false;
  const srcLang = currentReport.language === 'ar' ? 'ar' : 'en';
  if (!currentReport.translations || typeof currentReport.translations !== 'object') {
    currentReport.translations = { [srcLang]: currentReport.analysis };
  } else if (!currentReport.translations[srcLang]) {
    currentReport.translations[srcLang] = currentReport.analysis;
  }
  if (currentReport.language === targetLang) return true;
  const cached = currentReport.translations[targetLang];
  if (cached && typeof cached === 'object') {
    currentReport = {
      ...currentReport,
      language: targetLang,
      analysis: cached
    };
    return true;
  }
  return false;
}

function applyTranslations() {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';

  const mapText = [
    ['t-appTitle', 'appTitle'],
    ['t-appSubtitle', 'appSubtitle'],
    ['t-disclaimerBanner', 'disclaimerBanner'],
    ['t-missionKicker', 'missionKicker'],
    ['t-pillar1Title', 'pillar1Title'],
    ['t-pillar1Desc', 'pillar1Desc'],
    ['t-pillar2Title', 'pillar2Title'],
    ['t-pillar2Desc', 'pillar2Desc'],
    ['btn-start-tour', 'tourReplayBtn'],
    ['btn-lang-toggle', 'langToggle'],
    ['t-settingsBtn', 'settingsBtn'],
    ['btn-new-case-top', 'newCaseBtn'],
    ['t-casesOpenBtn', 'casesOpenBtn'],
    ['t-casesDrawerTitle', 'casesDrawerTitle'],
    ['btn-close-cases', 'drawerClose'],
    ['btn-cases-new', 'newCaseBtn'],
    ['cases-empty-note', 'casesEmptyNote'],
    ['t-caseTitleLabel', 'caseTitleLabel'],
    ['btn-viewed-rename', 'caseRenameBtn'],
    ['btn-viewed-new', 'newCaseBtn'],
    ['t-step1Title', 'step1Title'],
    ['t-step2Title', 'step2Title'],
    ['t-step2Clarifier', 'step2Clarifier'],
    ['t-step3Title', 'step3Title'],
    ['t-engineToggleLabel', 'engineToggleLabel'],
    ['t-engineCapabilitiesNote', 'engineCapabilitiesNote'],
    ['t-drawerOpenBtn', 'drawerOpenBtn'],
    ['t-drawerTitle', 'drawerTitle'],
    ['btn-close-drawer', 'drawerClose'],
    ['t-dropzoneHint', 'dropzoneHint'],
    ['t-drawerFilesHeading', 'drawerFilesHeading'],
    ['btn-drawer-run-now', 'drawerRunNowBtn'],
    ['btn-drawer-restore-demo', 'drawerRestoreDemoBtn'],
    ['t-userUploadCardTitle', 'userUploadCardTitle'],
    ['t-userUploadCardDesc', 'userUploadCardDesc'],
    ['t-uploadLimitFiles', 'uploadLimitFiles'],
    ['t-uploadLimitSize', 'uploadLimitSize'],
    ['t-uploadLimitImages', 'uploadLimitImages'],
    ['t-uploadLimitPrivacy', 'uploadLimitPrivacy'],
    ['t-demoCardTitle', 'demoCardTitle'],
    ['t-demoCardDesc', 'demoCardDesc'],
    ['t-demoPrivacyNotice', 'demoPrivacyNotice'],
    ['btn-browse-files-main', 'browseFilesMainBtn'],
    ['btn-append-files-main', 'appendFilesMainBtn'],
    ['btn-open-drawer-secondary', 'openDrawerSecondaryBtn'],
    ['btn-drawer-browse-files', 'drawerBrowseBtn'],
    ['t-guideCap1', 'guideCap1'],
    ['t-guideStep1', 'guideStep1'],
    ['t-guideCap2', 'guideCap2'],
    ['t-guideStep2', 'guideStep2'],
    ['t-guideCap3', 'guideCap3'],
    ['t-guideStep3', 'guideStep3'],
    ['t-guideCapTimeline', 'guideCapTimeline'],
    ['t-guideTabTimeline', 'guideTabTimeline'],
    ['t-guideCapSafety', 'guideCapSafety'],
    ['t-guideTabSafety', 'guideTabSafety'],
    ['t-guideCapTrials', 'guideCapTrials'],
    ['t-guideTabTrials', 'guideTabTrials'],
    ['t-guideCapChat', 'guideCapChat'],
    ['t-guideTabChat', 'guideTabChat'],
    ['t-guideCapExport', 'guideCapExport'],
    ['t-guideTabExport', 'guideTabExport'],
    ['t-guideDrawerArchive', 'guideDrawerArchive'],
    ['t-guideDrawerCases', 'guideDrawerCases'],
    ['t-snapPanelTitle', 'snapPanelTitle'],
    ['t-translateBarReady', 'translateBarReady'],
    ['t-hostedBannerBadge', 'hostedBannerBadge'],
    ['t-hostedBannerText', 'hostedBannerText'],
    ['btn-instant-sample-mimic', 'instantSampleMimicBtn'],
    ['btn-instant-sample-12yr', 'instantSample12YrBtn'],
    ['btn-card-instant-mimic', 'cardInstantMimicBtn'],
    ['t-settingsTitle', 'settingsTitle'],
    ['t-settingsKeyLabel', hostedMode ? 'settingsKeyLabelHosted' : 'settingsKeyLabel'],
    ['settings-key-hint', hostedMode ? 'settingsKeyHintHosted' : 'settingsKeyHint'],
    ['btn-save-settings', hostedMode ? 'settingsSaveHosted' : 'settingsSave'],
    ['btn-clear-api-key', 'settingsClearKeyBtn'],
    ['btn-close-settings', 'settingsClose'],
    ['t-countryLabel', 'countryLabel'],
    ['opt-scope-global', 'scopeGlobal'],
    ['opt-scope-audit-only', 'scopeAuditOnly'],
    ['t-conditionLabel', 'conditionLabel'],
    ['t-dataModeLabel', 'dataModeLabel'],
    ['opt-data-live', 'dataModeLive'],
    ['opt-data-snapshot', 'dataModeSnapshot'],
    ['t-reasoningLabel', 'reasoningLabel'],
    ['opt-reason-low', 'reasoningLow'],
    ['opt-reason-high', 'reasoningHigh'],
    ['opt-reason-max', 'reasoningMax'],
    ['t-scaleLabel', 'scaleLabel'],
    ['opt-scale-standard', 'scaleStandard'],
    ['opt-scale-max', 'scaleMax'],
    ['btn-load-mimic-demo', 'loadMimicDemoBtn'],
    ['btn-run-agent', isRunning ? 'runningAgentBtn' : 'runAgentBtn'],
    ['t-uploadFilesLabel', 'uploadFilesLabel'],
    ['t-scanFolderLabel', 'scanFolderLabel'],
    ['btn-scan-folder', 'scanFolderBtn'],
    ['t-uploadProtocolLabel', 'uploadProtocolLabel'],
    ['btn-upload-protocol', 'uploadProtocolBtn'],
    ['t-scansPreviewHeading', 'scansPreviewHeading'],
    ['t-workflowHeading', 'workflowHeading'],
    ['t-stage1Title', 'stage1Title'],
    ['t-stage2Title', 'stage2Title'],
    ['t-stage3Title', 'stage3Title'],
    ['t-stage4Title', 'stage4Title'],
    ['t-receiptTitle', 'receiptTitle'],
    ['t-clinicalOnlyBadge', 'clinicalOnlyBadge'],
    ['btn-jump-telemetry', 'jumpTelemetryBtn'],
    ['t-receiptEgfr', 'receiptEgfr'],
    ['t-receiptInr', 'receiptInr'],
    ['t-receiptQtc', 'receiptQtc'],
    ['t-receiptSpan', 'receiptSpan'],
    ['t-metricPromptTokens', 'metricPromptTokens'],
    ['t-metricCachedPct', 'metricCachedPct'],
    ['t-metricSnapMs', 'metricSnapMs'],
    ['t-metricTotalCost', 'metricTotalCost'],
    ['t-metricSavings', 'metricSavings'],
    ['tab-btn-timeline', 'tabTimeline'],
    ['tab-btn-safety', 'tabSafety'],
    ['tab-btn-trials', 'tabTrials'],
    ['tab-btn-chat', 'tabChat'],
    ['tab-btn-export', 'tabExport'],
    ['tab-btn-telemetry', 'tabTelemetry'],
    ['t-guideCapTelemetry', 'guideCapTelemetry'],
    ['t-guideTabTelemetry', 'guideTabTelemetry'],
    ['t-telemetryHeading', 'telemetryHeading'],
    ['telemetry-empty-note', 'telemetryEmptyNote'],
    ['t-chartHeading', 'chartHeading'],
    ['no-egfr-note', 'noEgfrChartNote'],
    ['t-timelineHeading', 'timelineHeading'],
    ['t-visualFindingsHeading', 'visualFindingsHeading'],
    ['t-safetyHeading', 'safetyHeading'],
    ['t-trialsHeading', 'trialsHeading'],
    ['t-chatHeading', 'chatHeading'],
    ['t-chatSub', 'chatSub'],
    ['btn-chat-send', 'chatSendBtn'],
    ['t-exportHeading', 'exportHeading'],
    ['btn-export-md', 'exportMdBtn'],
    ['btn-export-json', 'exportJsonBtn'],
    ['btn-copy-brief', 'copyBriefBtn'],
    ['btn-clear-report', 'clearReportBtn'],
    ['t-emptyStateTitle', 'emptyStateTitle'],
    ['t-emptyStateDesc', 'emptyStateDesc']
  ];

  for (const [elId, key] of mapText) {
    const el = $(elId);
    if (el) el.textContent = t(key);
  }
  if ($('inp-condition')) $('inp-condition').placeholder = t('conditionPlaceholder');
  if ($('inp-folder-path')) $('inp-folder-path').placeholder = t('scanFolderPlaceholder');
  if ($('inp-chat')) $('inp-chat').placeholder = t('chatPlaceholder');
  if ($('inp-case-title')) $('inp-case-title').placeholder = t('caseTitlePlaceholder');
  if ($('inp-cases-search')) $('inp-cases-search').placeholder = t('casesSearchPlaceholder');

  renderChatStarters();
  renderArchiveStatus();
  updateStepVisualState();
  renderFeedbackBanner();
  renderStreamBanner();
  updateViewedCaseBanner();
  updateChatModeBanner();
  updateTranslateBar();
  renderCasesList();
  if (tourActive) renderTourStep();

  if (currentReport) {
    renderReport(currentReport);
  } else if (!isRunning) {
    resetStages();
    const isLoaded = currentArchiveInfo && currentArchiveInfo.mode !== 'empty';
    updateReceiptMetrics(isLoaded ? currentArchiveInfo.metrics : null, null);
    renderEgfrSvgChart(isLoaded ? currentArchiveInfo.metrics?.egfrTimeline || [] : [], isLoaded ? currentArchiveInfo.metrics : null);
  }
  if (chatHistory.length) renderChat();
}

function setStageState(stage, stateClass, labelText) {
  const box = $(`stage-box-${stage}`);
  const st = $(`stage-state-${stage}`);
  if (box) {
    box.classList.remove('running', 'done', 'error');
    if (stateClass) box.classList.add(stateClass);
  }
  if (st) st.textContent = labelText;
}

function resetStages() {
  for (const s of ['snap_triage', 'savant_deep', 'verify_and_gate', 'self_repair']) {
    setStageState(s, '', t('stageWaiting'));
  }
  const proofEl = $('self-repair-proof');
  if (proofEl) proofEl.style.display = 'none';
}

function translateCountry(name) {
  const map = {
    AuditOnly: 'scopeAuditOnlyShort',
    'Saudi Arabia': 'countrySAShort',
    'United Arab Emirates': 'countryAE',
    'United Kingdom': 'countryUK',
    Germany: 'countryDE',
    'United States': 'countryUS',
    Global: 'countryGlobal'
  };
  return map[name] ? t(map[name]) : String(name || t('countryGlobal'));
}

function localizedArchiveTitle(info) {
  if (!info || info.mode === 'empty') return '';
  if (info.mode === 'demo-mimic' || info.mode === 'demo-12yr') return t('mimicArchiveTitle');
  if (info.caseTitle) return info.caseTitle;
  if (info.mode === 'user-upload') return t('uploadedArchiveTitle');
  if (info.mode === 'local-folder') return t('folderArchiveTitle');
  return info.title || '';
}

function clearStaleReportView() {
  viewSeq += 1;
  if (activeTranslationController) {
    activeTranslationController.abort();
    activeTranslationController = null;
  }
  currentReport = null;
  viewedCaseMode = 'new';
  viewedChatMode = null;
  chatHistory = [];
  lastStreamState = null;
  translateStatusState = null;
  localStorage.removeItem('tp_latest_report');
  localStorage.removeItem('tp_chat_history');

  if ($('report-action-bar')) $('report-action-bar').style.display = 'none';
  if ($('report-lang-notice')) $('report-lang-notice').style.display = 'none';
  if ($('viewed-case-banner')) $('viewed-case-banner').style.display = 'none';
  if ($('exec-summary-box')) {
    $('exec-summary-box').style.display = 'none';
    $('exec-summary-box').innerHTML = '';
  }
  if ($('telemetry-empty-note')) $('telemetry-empty-note').style.display = 'block';
  if ($('snap-decisions-section')) $('snap-decisions-section').style.display = 'none';
  if ($('snap-decisions-grid')) $('snap-decisions-grid').innerHTML = '';
  if ($('snap-parallel-bar')) $('snap-parallel-bar').innerHTML = '';
  if ($('empty-state')) $('empty-state').style.display = 'block';
  if ($('translate-status-msg')) $('translate-status-msg').textContent = '';

  for (const id of ['timeline-list', 'visual-findings-list', 'safety-alerts-list', 'trials-list', 'export-preview', 'chat-log']) {
    if ($(id)) $(id).innerHTML = '';
  }

  renderStreamBanner();
  updateChatModeBanner();
  resetStages();
  const isLoaded = currentArchiveInfo && currentArchiveInfo.mode !== 'empty';
  updateReceiptMetrics(isLoaded ? currentArchiveInfo.metrics : null, null);
  renderEgfrSvgChart(isLoaded ? currentArchiveInfo.metrics?.egfrTimeline || [] : [], isLoaded ? currentArchiveInfo.metrics : null);
  renderChatStarters();
  renderCasesList();
}

async function startNewCleanCase() {
  if (isRunning) {
    setSourceFeedback('upload', 'err', 'cannotSwitchWhileRunning');
    return;
  }
  closeCasesDrawer();
  try {
    const res = await fetch('/api/archive/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archiveId: currentArchiveInfo?.archiveId || null })
    });
    if (res.ok) {
      currentArchiveInfo = await res.json();
    } else {
      currentArchiveInfo = { archiveId: null, mode: 'empty', title: '', metrics: null, warnings: [], filesPreview: [], localProtocols: [] };
    }
  } catch {
    currentArchiveInfo = { archiveId: null, mode: 'empty', title: '', metrics: null, warnings: [], filesPreview: [], localProtocols: [] };
  }

  if ($('inp-case-title')) $('inp-case-title').value = '';
  if ($('inp-condition')) $('inp-condition').value = '';
  if ($('inp-upload-files')) $('inp-upload-files').value = '';
  setSourceFeedback(null, 'info', '');
  clearStaleReportView();
  renderArchiveStatus();
}

function formatBytesHuman(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} ${t('mbUnit')}`;
  if (n >= 1024) return `${Math.round(n / 1024)} ${t('kbUnit')}`;
  return `${n} ${t('bytesUnit')}`;
}

function formatHipaaTimelineDate(rawDate, metrics, mode) {
  const str = String(rawDate || '');
  if (!isHipaaDateShifted(metrics, mode)) return str;
  const ym = str.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/);
  if (!ym || !metrics?.minYear) return str;
  const relY = Math.max(1, Number(ym[1]) - Number(metrics.minYear) + 1);
  const yearToken = lang === 'ar' ? `س${relY}` : `Y${relY}`;
  if (ym[2] && ym[3]) return `${yearToken} (${ym[2]}-${ym[3]})`;
  if (ym[2]) return `${yearToken}-${ym[2]}`;
  return yearToken;
}

function renderAutoConditionsPill() {
  const pill = $('auto-conditions-pill');
  if (!pill) return;
  const scopeVal = $('sel-country')?.value || 'Global';
  const m = currentArchiveInfo?.metrics;
  const isLoaded = Boolean(currentArchiveInfo && currentArchiveInfo.mode !== 'empty' && (m?.fileCount || 0) > 0);
  const detected = Array.isArray(m?.detectedConditions) ? m.detectedConditions : [];
  if (!isLoaded || scopeVal === 'AuditOnly' || detected.length === 0) {
    pill.style.display = 'none';
    pill.innerHTML = '';
    return;
  }
  const manualVal = String($('inp-condition')?.value || '').trim();
  pill.style.display = 'block';
  if (manualVal) {
    pill.innerHTML = `${escapeHtml(t('autoConditionsEmptyNote'))} <bdi dir="ltr">${escapeHtml(manualVal)}</bdi>`;
  } else {
    pill.innerHTML = `${escapeHtml(t('autoConditionsPrefix'))} <bdi dir="ltr"><strong>${escapeHtml(detected.join(' • '))}</strong></bdi>`;
  }
}

function renderSnapDecisionsPanel(report) {
  const panel = $('snap-decisions-section');
  const grid = $('snap-decisions-grid');
  const metaEl = $('snap-panel-meta');
  const barEl = $('snap-parallel-bar');
  if (!panel || !grid || !metaEl || !barEl) return;

  const d = report?.snapTriage?.decisions;
  if (!d || typeof d !== 'object') {
    panel.style.display = 'none';
    return;
  }

  panel.style.display = 'block';
  const pSum = report.snapParallelSummary || {};
  const ms = report.aggregateTelemetry?.snapTotalMs ?? report.snapTriage?.telemetry?.durationMs ?? 0;
  const qCount = report.aggregateTelemetry?.snapQuestionsEvaluated || pSum.totalQuestionsEvaluated || Object.keys(d).length;
  metaEl.textContent = `${qCount} ${t('decisionsUnit')} • ${ms} ${t('msUnit')} • ${t('snapDecisionsZeroOut')}`;

  const postureMap = {
    strict_organ_safety_filter: t('snapPostureStrict'),
    standard_eligibility_screen: t('snapPostureStandard'),
    safety_stabilization_first: t('snapPostureSafetyFirst')
  };

  const tiles = [
    {
      label: t('snapLabelOrgan'),
      flagged: Boolean(d.organ_toxicity_or_decline?.value),
      crit: Boolean(d.organ_toxicity_or_decline?.value),
      valText: d.organ_toxicity_or_decline?.value ? `${t('snapYes')} (${d.organ_toxicity_or_decline.probabilityPct ?? 0}%)` : `${t('snapNo')} (${d.organ_toxicity_or_decline?.probabilityPct ?? 0}%)`,
      conf: d.organ_toxicity_or_decline?.confidencePct ?? 0
    },
    {
      label: t('snapLabelPolypharmacy'),
      flagged: Boolean(d.critical_polypharmacy_risk?.value),
      crit: Boolean(d.critical_polypharmacy_risk?.value),
      valText: d.critical_polypharmacy_risk?.value ? `${t('snapYes')} (${d.critical_polypharmacy_risk.probabilityPct ?? 0}%)` : `${t('snapNo')} (${d.critical_polypharmacy_risk?.probabilityPct ?? 0}%)`,
      conf: d.critical_polypharmacy_risk?.confidencePct ?? 0
    },
    {
      label: t('snapLabelVisual'),
      flagged: Boolean(d.visual_chart_or_scan_anomaly?.value),
      crit: false,
      valText: d.visual_chart_or_scan_anomaly?.value ? `${t('snapYes')} (${d.visual_chart_or_scan_anomaly.probabilityPct ?? 0}%)` : `${t('snapNo')} (${d.visual_chart_or_scan_anomaly?.probabilityPct ?? 0}%)`,
      conf: d.visual_chart_or_scan_anomaly?.confidencePct ?? 0
    },
    {
      label: t('snapLabelBleeding'),
      flagged: Boolean(d.bleeding_or_hematologic_risk?.value),
      crit: Boolean(d.bleeding_or_hematologic_risk?.value),
      valText: d.bleeding_or_hematologic_risk?.value ? `${t('snapYes')} (${d.bleeding_or_hematologic_risk.probabilityPct ?? 0}%)` : `${t('snapNo')} (${d.bleeding_or_hematologic_risk?.probabilityPct ?? 0}%)`,
      conf: d.bleeding_or_hematologic_risk?.confidencePct ?? 0
    },
    {
      label: t('snapLabelPosture'),
      flagged: d.trial_screening_priority?.choice === 'safety_stabilization_first',
      crit: false,
      valText: postureMap[d.trial_screening_priority?.choice] || d.trial_screening_priority?.choice || '-',
      conf: d.trial_screening_priority?.confidencePct ?? 0
    },
    {
      label: t('snapLabelUrgency'),
      flagged: Number(d.medication_urgency?.score ?? 0) >= 1.5,
      crit: Number(d.medication_urgency?.score ?? 0) >= 1.8,
      valText: `${d.medication_urgency?.score ?? 0} / ${d.medication_urgency?.maxScore ?? 2}`,
      conf: d.medication_urgency?.confidencePct ?? 0
    },
    {
      label: t('snapLabelComplexity'),
      flagged: false,
      crit: false,
      valText: `${d.archive_complexity?.score ?? 0} / ${d.archive_complexity?.maxScore ?? 2}`,
      conf: d.archive_complexity?.confidencePct ?? 0
    }
  ];

  grid.innerHTML = tiles
    .map(
      (item) => `<div class="snap-decision-tile${item.crit ? ' is-crit' : item.flagged ? ' is-flagged' : ''}">
        <span class="snap-tile-label">${escapeHtml(item.label)}</span>
        <div class="snap-tile-value">
          <span>${formatRichBidi(item.valText)}</span>
          <span class="snap-tile-conf">${escapeHtml(t('snapConfLabel'))}: ${escapeHtml(item.conf)}%</span>
        </div>
      </div>`
    )
    .join('');

  const fg = report.snapFinalGate?.decisions;
  const gateMissed = Boolean(fg?.missed_boxed_warning?.value) || Boolean(fg?.missed_organ_contraindication?.value);
  const flaggedDrugNames = (pSum.drugRisksFlagged || []).map((x) => `${x.drug} (${x.probabilityPct}%)`).join(', ');
  barEl.innerHTML = `
    <span>${escapeHtml(t('snapParallelTrialsPrefix'))} <bdi dir="ltr"><strong>${escapeHtml(pSum.eligibleCount ?? 0)}</strong> ${escapeHtml(t('statusEligible'))} • <strong>${escapeHtml(pSum.borderlineCount ?? 0)}</strong> ${escapeHtml(t('statusBorderline'))} • <strong>${escapeHtml(pSum.ineligibleCount ?? 0)}</strong> ${escapeHtml(t('statusIneligible'))}</bdi></span>
    ${flaggedDrugNames ? `<span>| ${escapeHtml(t('snapDrugFlagsPrefix'))} <bdi dir="ltr">${escapeHtml(flaggedDrugNames)}</bdi></span>` : ''}
    <span class="badge ${gateMissed ? 'badge-high' : 'badge-ok'}">${escapeHtml(gateMissed ? t('snapFinalGateFlag') : t('snapFinalGatePass'))}</span>
  `;
}

function renderTokenBudgetMeter() {
  const wrap = $('token-budget-wrap');
  const labelEl = $('token-budget-label');
  const pctEl = $('token-budget-pct');
  const fillEl = $('token-budget-fill');
  const subEl = $('token-budget-sub');
  if (!wrap) return;

  const tb = currentArchiveInfo?.tokenBudget;
  const isEmpty = !currentArchiveInfo || currentArchiveInfo.mode === 'empty' || !tb || (currentArchiveInfo.metrics?.fileCount || 0) === 0;
  if (isEmpty) {
    wrap.style.display = 'none';
    return;
  }

  const maxContext = tb.maxContextTokens || 4_194_304;
  const archiveTokens = tb.archiveTokens || 0;
  const scopeVal = $('sel-country')?.value || 'Global';
  const scaleVal = $('sel-scale')?.value || 'standard';
  const reservedTokens = scopeVal === 'AuditOnly' ? 120_000 : scaleVal === 'contextmax' ? 1_100_000 : 350_000;
  const maxPatientTokens = Math.min(3_400_000, Math.max(200_000, maxContext - reservedTokens));
  const totalEst = archiveTokens + reservedTokens;
  const remainingTokens = Math.max(0, maxPatientTokens - archiveTokens);
  const pct = Number(Math.min(100, (totalEst / maxContext) * 100).toFixed(1));

  wrap.style.display = 'block';
  if (labelEl) {
    labelEl.textContent = `${t('tokenBudgetLabelPrefix')} ${totalEst.toLocaleString()} / ${maxContext.toLocaleString()}`;
  }
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (fillEl) {
    fillEl.style.width = `${Math.max(2, pct)}%`;
    fillEl.classList.remove('is-warn', 'is-crit');
    if (pct >= 90 || archiveTokens > maxPatientTokens) fillEl.classList.add('is-crit');
    else if (pct >= 72) fillEl.classList.add('is-warn');
  }
  if (subEl) {
    subEl.textContent = t('tokenBudgetSubTemplate')
      .replace('{archive}', archiveTokens.toLocaleString())
      .replace('{reserved}', reservedTokens.toLocaleString())
      .replace('{remaining}', remainingTokens.toLocaleString());
  }
}

function renderArchiveStatus() {
  const statusEl = $('archive-status');
  const m = currentArchiveInfo?.metrics;
  const isEmpty = !currentArchiveInfo || currentArchiveInfo.mode === 'empty' || !m || (m.fileCount || 0) === 0;

  if (isEmpty) {
    if (statusEl) statusEl.textContent = t('noActiveArchiveStatus');
    if ($('drawer-file-badge')) $('drawer-file-badge').textContent = '0';
    if ($('archive-warnings')) $('archive-warnings').style.display = 'none';
    if ($('drawer-files-list')) $('drawer-files-list').innerHTML = '';
    if ($('thumbs-grid')) $('thumbs-grid').innerHTML = '';
    if (!currentReport) {
      if ($('timeline-hipaa-banner')) $('timeline-hipaa-banner').style.display = 'none';
      updateReceiptMetrics(null, null);
      renderEgfrSvgChart([], null);
    }
    renderChatStarters();
    renderAutoConditionsPill();
    renderTokenBudgetMeter();
    updateStepVisualState();
    return;
  }

  const pk = currentArchiveInfo.publicKnowledge;
  const shifted = isHipaaDateShifted(m, currentArchiveInfo.mode);
  const spanSummary = formatSpanDisplay(m, currentArchiveInfo.mode);
  const spanStr = spanSummary && spanSummary !== '-' ? ` • ${spanSummary}` : '';
  const protoCount = Array.isArray(currentArchiveInfo.localProtocols) ? currentArchiveInfo.localProtocols.length : 0;
  const scopeVal = $('sel-country')?.value || pk?.country || 'Global';
  const activeCountryName = translateCountry(scopeVal);
  const trialsNote =
    scopeVal === 'AuditOnly'
      ? ` | ${t('scopeAuditOnlyShort')}${pk ? ` | ${t('fdaLabelsLabel')}: ${pk.fdaCount}` : ''}`
      : pk
        ? ` | ${t('trialsLabel')} (${activeCountryName}): ${pk.trialsCount}/${pk.trialsTotalAvailable} | ${t('fdaLabelsLabel')}: ${pk.fdaCount}`
        : '';

  if (statusEl) {
    statusEl.innerHTML = formatRichBidi(
      `${t('archiveStatusPrefix')} ${localizedArchiveTitle(currentArchiveInfo)}${spanStr} | ${t('filesLabel')}: ${m.fileCount ?? 0} | ${t('scansLabel')}: ${m.imageCount ?? 0} | ${t('protocolsLabel')}: ${protoCount}${trialsNote}`
    );
  }

  if (!currentReport) {
    const hipaaBanner = $('timeline-hipaa-banner');
    if (hipaaBanner) {
      if (shifted) {
        hipaaBanner.style.display = 'block';
        hipaaBanner.textContent = t('hipaaTimelineBanner');
      } else {
        hipaaBanner.style.display = 'none';
      }
    }
    updateReceiptMetrics(m, null);
  }

  if ($('drawer-file-badge')) {
    $('drawer-file-badge').textContent = String(m.fileCount ?? 0);
  }

  const warnBox = $('archive-warnings');
  const warnings = currentArchiveInfo.warnings || [];
  if (warnBox) {
    if (warnings.length > 0) {
      warnBox.style.display = 'block';
      warnBox.innerHTML = `${escapeHtml(t('warningsBannerPrefix'))} ${formatRichBidi(warnings.map((w) => w.message).join(' | '))}`;
    } else {
      warnBox.style.display = 'none';
    }
  }

  const listEl = $('drawer-files-list');
  const previews = currentArchiveInfo.filesPreview || [];
  if (listEl) {
    listEl.innerHTML = previews
      .map((f) => {
        const apiTag = f.subqFileId ? `<span class="badge badge-ok" dir="ltr">${escapeHtml(t('subqFilesApiBadge'))}</span>` : '';
        return `<div class="drawer-file-item">
          <span class="tabular" dir="ltr" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.filename)}</span>
          <span class="row-gap" style="flex-shrink:0">
            ${apiTag}
            <span class="tabular" dir="ltr" style="color:var(--ink-secondary);font-size:0.88rem">${escapeHtml(formatBytesHuman(f.sizeBytes))}</span>
          </span>
        </div>`;
      })
      .join('');
  }

  const grid = $('thumbs-grid');
  const imgs = previews.filter((f) => f.kind === 'image' && f.dataUri);
  if (grid) {
    grid.innerHTML = imgs
      .map(
        (img) =>
          `<div class="thumb-card"><img src="${escapeHtml(img.dataUri)}" alt="${escapeHtml(img.filename)}" /><div class="thumb-cap">${escapeHtml(img.filename)}</div></div>`
      )
      .join('');
  }

  renderChatStarters();
  renderAutoConditionsPill();
  renderTokenBudgetMeter();
  updateStepVisualState();
}

function renderEgfrSvgChart(timeline = [], metrics = null) {
  const wrap = $('egfr-svg-wrap');
  if (!wrap) return;
  if (!Array.isArray(timeline) || timeline.length === 0) {
    wrap.innerHTML = `<div id="no-egfr-note" style="font-size:0.98rem;color:var(--ink-secondary)">${escapeHtml(t('noEgfrChartNote'))}</div>`;
    return;
  }

  const m = metrics || currentReport?.metrics || currentArchiveInfo?.metrics;
  const shifted = isHipaaDateShifted(m, currentReport ? currentReport.archiveMode : currentArchiveInfo?.mode);
  const byPoint = new Map();
  for (const p of timeline) {
    byPoint.set(String(p.date || p.year || ''), p);
  }
  const allPts = [...byPoint.values()];
  const pts =
    allPts.length > 10
      ? Array.from({ length: 10 }, (_, i) => allPts[Math.round((i * (allPts.length - 1)) / 9)])
      : allPts;

  const W = 700;
  const H = 225;
  const padL = 44;
  const padR = 24;
  const padT = 26;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const mapY = (v) => padT + plotH - (Math.max(0, Math.min(100, Number(v))) / 100) * plotH;
  const threshY = mapY(30);
  const bottomY = padT + plotH;

  const coords = pts.map((p, i) => {
    const rawLabel = String(p.date || p.year || '').slice(0, pts.length > 7 ? 7 : 4);
    const label = shifted && p.relativeLabel ? p.relativeLabel : rawLabel;
    return {
      ...p,
      axisLabel: label,
      x: pts.length <= 1 ? padL + plotW / 2 : padL + (plotW * i) / (pts.length - 1),
      y: mapY(p.value)
    };
  });
  const poly = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPoints =
    coords.length > 0
      ? `${coords[0].x.toFixed(1)},${bottomY.toFixed(1)} ${poly} ${coords[coords.length - 1].x.toFixed(1)},${bottomY.toFixed(1)}`
      : '';

  const dots = coords
    .map(
      (c, i) =>
        `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${i === coords.length - 1 ? 5.5 : 4}" fill="${
          c.value < 30 ? '#B42318' : '#1F7A5A'
        }" stroke="#FFFFFF" stroke-width="1.5" />` +
        `<text x="${c.x.toFixed(1)}" y="${(c.y - 10).toFixed(1)}" font-size="12" font-family="IBM Plex Mono, monospace" font-weight="700" text-anchor="middle" fill="#122019">${escapeHtml(
          c.value
        )}</text>` +
        `<text x="${c.x.toFixed(1)}" y="${H - 10}" font-size="${pts.length > 8 ? 11 : 12}" font-family="IBM Plex Mono, monospace" text-anchor="middle" fill="#34453C">${escapeHtml(c.axisLabel)}</text>`
    )
    .join('');

  wrap.innerHTML = `
    <svg dir="ltr" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="eGFR trajectory">
      <defs>
        <linearGradient id="egfrAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#1F7A5A" stop-opacity="0.22" />
          <stop offset="100%" stop-color="#1F7A5A" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${areaPoints ? `<polygon points="${areaPoints}" fill="url(#egfrAreaGrad)" />` : ''}
      <line x1="${padL}" y1="${threshY.toFixed(1)}" x2="${W - padR}" y2="${threshY.toFixed(1)}" stroke="#B42318" stroke-width="1.8" stroke-dasharray="5,5" />
      <text x="${(W / 2).toFixed(1)}" y="${(threshY + 18).toFixed(1)}" font-size="12" font-weight="700" text-anchor="middle" fill="#B42318">${escapeHtml(t('chartThresholdLabel'))}</text>
      <polyline fill="none" stroke="#1F7A5A" stroke-width="2.8" points="${poly}" />
      ${dots}
    </svg>`;
}

function renderReport(report) {
  if (!report) return;
  currentReport = report;
  if ($('empty-state')) $('empty-state').style.display = 'none';
  if ($('telemetry-empty-note')) $('telemetry-empty-note').style.display = 'none';

  const sav = report.savantTelemetry || {};
  const agg = report.aggregateTelemetry || {};
  $('val-prompt-tokens').textContent = sav.promptTokens ? sav.promptTokens.toLocaleString() : '-';
  $('val-cached-pct').textContent = sav.promptTokens ? `${sav.cacheHitPct ?? 0}%` : '-';
  $('val-snap-ms').textContent = `${agg.snapTotalMs ?? 0} ${t('msUnit')}`;
  $('val-total-cost').textContent = `$${(agg.totalCostUsd ?? 0).toFixed(5)}`;
  $('val-savings').textContent = agg.savingsMultiplier ? `${agg.savingsMultiplier}x` : '-';

  const m = report.metrics || {};
  const repMode = report.archiveMode;
  updateReceiptMetrics(m, report);
  updateViewedCaseBanner();
  updateChatModeBanner();
  updateTranslateBar();
  renderChatStarters();

  const hipaaBanner = $('timeline-hipaa-banner');
  if (hipaaBanner) {
    if (isHipaaDateShifted(m, repMode)) {
      hipaaBanner.style.display = 'block';
      hipaaBanner.textContent = t('hipaaTimelineBanner');
    } else {
      hipaaBanner.style.display = 'none';
    }
  }

  setStageState(
    'snap_triage',
    'done',
    `${t('stageDone')} (${report.snapTriage?.telemetry?.durationMs ?? 0} ${t('msUnit')})`
  );
  setStageState(
    'savant_deep',
    'done',
    `${t('stageDone')} (${sav.durationMs ? (sav.durationMs / 1000).toFixed(1) + t('secUnit') : ''})`
  );
  setStageState(
    'verify_and_gate',
    report.verifier?.passed ? 'done' : 'error',
    `${report.verifier?.passed ? t('stageDone') : t('flaggedState')} (${report.verifier?.checkedRulesCount ?? 0} ${t('rulesUnit')}, ${report.snapFinalGate?.telemetry?.durationMs ?? 0} ${t('msUnit')})`
  );

  const proofEl = $('self-repair-proof');
  if (report.selfRepair?.triggered) {
    setStageState(
      'self_repair',
      report.selfRepair.passedAfterRepair ? 'done' : 'error',
      `${t('stageRepaired')} (${report.selfRepair.telemetry?.cacheHitPct ?? 0}% ${t('cacheUnit')})`
    );
    if (proofEl) {
      proofEl.style.display = 'block';
      proofEl.innerHTML = `${escapeHtml(t('selfRepairProofTitle'))} ${formatRichBidi(
        (report.selfRepair.reasons || []).join(' • ')
      )} → ${escapeHtml(report.selfRepair.passedAfterRepair ? t('stageDone') : t('flaggedState'))} (${escapeHtml(
        report.selfRepair.telemetry?.cacheHitPct ?? 0
      )}% ${escapeHtml(t('cacheUnit'))})`;
    }
  } else {
    setStageState('self_repair', 'done', t('stageSkipped'));
    if (proofEl) proofEl.style.display = 'none';
  }

  const a = report.analysis || {};
  const spanSummary = formatSpanDisplay(m, repMode);
  const scaleText =
    report.scale === 'contextmax' ? t('scaleBadgeMax') : report.scale === 'standard' ? t('scaleBadgeStandard') : '';
  const archiveTitle =
    report.caseTitle ||
    (repMode === 'user-upload'
      ? t('uploadedArchiveTitle')
      : repMode === 'local-folder'
        ? t('folderArchiveTitle')
        : t('mimicArchiveTitle'));

  $('exec-summary-box').style.display = 'block';
  $('exec-summary-box').innerHTML = `
    <div class="row-gap" style="flex-wrap:wrap;gap:8px;margin-bottom:8px">
      <span class="badge badge-ok">${escapeHtml(t('reportHeaderPatientLabel'))}: ${escapeHtml(archiveTitle)} (<span class="tabular">${escapeHtml(m.fileCount ?? 0)}</span> ${escapeHtml(t('filesUnitShort'))})</span>
      <span class="badge">${escapeHtml(t('reportHeaderTrialsScopeLabel'))}: ${escapeHtml(translateCountry(report.country))}</span>
      <span class="badge">${escapeHtml(t('reportHeaderSpanLabel'))}: ${escapeHtml(spanSummary)}</span>
      ${report.effectiveCondition ? `<span class="badge badge-ok" dir="ltr">${escapeHtml(t('reportConditionMatchedLabel'))}: ${escapeHtml(report.effectiveCondition)}</span>` : ''}
      ${scaleText ? `<span class="badge" dir="ltr">${escapeHtml(scaleText)}</span>` : ''}
    </div>
    <p style="margin:6px 0 0">${formatRichBidi(a.executiveSummary || '')}</p>`;

  renderSnapDecisionsPanel(report);
  renderEgfrSvgChart(m.egfrTimeline || [], m);

  $('timeline-list').innerHTML = (a.longitudinalTimeline || [])
    .map((item) => {
      const sev = String(item.severity || 'INFO').toUpperCase();
      const cls = sev === 'CRITICAL' ? 'critical' : sev === 'HIGH' ? 'high' : 'ok';
      const bCls = sev === 'CRITICAL' ? 'badge-critical' : sev === 'HIGH' ? 'badge-high' : 'badge-ok';
      const sevLabel = sev === 'CRITICAL' ? t('sevCritical') : sev === 'HIGH' ? t('sevHigh') : t('sevInfo');
      const dispDate = formatHipaaTimelineDate(item.date || item.year || '', m, repMode);
      return `<div class="finding-card ${cls}">
        <div class="row-gap" style="justify-content:space-between">
          <strong class="tabular">${escapeHtml(dispDate)}</strong>
          <span class="badge ${bCls}">${escapeHtml(sevLabel)}</span>
        </div>
        <div style="margin-top:6px">${formatRichBidi(item.event)}</div>
        <div style="margin-top:6px;font-size:0.9rem;color:var(--ink-secondary)" dir="ltr">${escapeHtml(item.sourceRef || '')}</div>
      </div>`;
    })
    .join('');

  $('visual-findings-list').innerHTML = (a.imagingAndChartFindings || [])
    .map(
      (vf) => `<div class="finding-card">
        <strong class="tabular" dir="ltr">${escapeHtml(vf.filename)}</strong>
        <div style="margin-top:6px">${formatRichBidi(vf.finding)}</div>
        <div style="margin-top:6px;font-size:0.96rem;color:var(--ink-secondary)">${formatRichBidi(vf.clinicalNote || '')}</div>
      </div>`
    )
    .join('');

  $('safety-alerts-list').innerHTML = (a.drugSafetyAlerts || [])
    .map((d) => {
      const sev = String(d.severity || 'HIGH').toUpperCase();
      const cls = sev === 'CRITICAL' ? 'critical' : 'high';
      const bCls = sev === 'CRITICAL' ? 'badge-critical' : 'badge-high';
      const sevLabel = sev === 'CRITICAL' ? t('sevCritical') : t('sevHigh');
      return `<div class="finding-card ${cls}">
        <div class="row-gap" style="justify-content:space-between">
          <strong>${formatRichBidi(d.drug)} ${d.interactingDrugs ? `+ ${formatRichBidi(d.interactingDrugs)}` : ''}</strong>
          <span class="badge ${bCls}">${escapeHtml(sevLabel)}</span>
        </div>
        <div style="margin-top:6px;font-weight:700;color:${sev === 'CRITICAL' ? 'var(--crit-fg)' : 'var(--warn-fg)'}">${formatRichBidi(
        d.fdaBoxedWarning || ''
      )}</div>
        <p style="margin:6px 0">${formatRichBidi(d.reason || '')}</p>
        <div style="font-size:0.98rem;background:var(--bg-soft);padding:10px 12px;border-radius:8px;border:1px solid var(--border-hairline)">
          <strong>${escapeHtml(t('clinicianActionLabel'))}</strong> ${formatRichBidi(d.actionForDoctor || '')}
        </div>
        <div style="margin-top:6px;font-size:0.9rem;color:var(--ink-secondary)" dir="ltr">${escapeHtml(d.sourceRef || '')}</div>
      </div>`;
    })
    .join('');

  const trials = a.trialMatches || [];
  if (report.country === 'AuditOnly' && trials.length === 0) {
    $('trials-list').innerHTML = `<div class="finding-card ok">${escapeHtml(t('trialsSkippedNote'))}</div>`;
  } else {
    const rowsHtml = trials
      .map((tm) => {
        const status = String(tm.eligibilityStatus || 'UNKNOWN').toUpperCase();
        const rowCls = status === 'ELIGIBLE' ? 'row-eligible' : status === 'INELIGIBLE' ? 'row-ineligible' : 'row-borderline';
        const bCls = status === 'ELIGIBLE' ? 'badge-ok' : status === 'INELIGIBLE' ? 'badge-critical' : 'badge-high';
        const statusLabel =
          status === 'ELIGIBLE' ? t('statusEligible') : status === 'INELIGIBLE' ? t('statusIneligible') : status === 'BORDERLINE' ? t('statusBorderline') : status;
        const nctUrl = tm.url || `https://clinicaltrials.gov/study/${encodeURIComponent(tm.nctId || '')}`;
        return `<tr class="${rowCls}">
          <td>
            <a class="trial-nct-link" href="${escapeHtml(nctUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(tm.nctId)}</a>
            <div style="font-weight:600;color:var(--ink-primary)">${formatRichBidi(tm.title)}</div>
          </td>
          <td><span class="badge ${bCls}">${escapeHtml(statusLabel)}</span></td>
          <td>${formatRichBidi(tm.matchReason || '')}</td>
          <td style="color:var(--ink-secondary);font-size:0.96rem">${formatRichBidi((tm.keyExclusionsChecked || []).join(' • '))}</td>
        </tr>`;
      })
      .join('');

    $('trials-list').innerHTML = `
      <div class="trials-table-wrap">
        <table class="trials-table">
          <thead>
            <tr>
              <th>${escapeHtml(t('colTrial'))}</th>
              <th>${escapeHtml(t('colStatus'))}</th>
              <th>${escapeHtml(t('colEvidence'))}</th>
              <th>${escapeHtml(t('colExclusions'))}</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;
  }

  $('export-preview').textContent = a.doctorDiscussionBrief || '';
}

function renderChat() {
  $('chat-log').innerHTML = chatHistory
    .map((m) => {
      const pill =
        m.telemetry && m.telemetry.promptTokens
          ? `<div class="cache-pill">${escapeHtml(t('chatCachedLabel'))}: ${escapeHtml(m.telemetry.cacheHitPct)}% (${escapeHtml(
              m.telemetry.cachedTokens?.toLocaleString()
            )} ${escapeHtml(t('chatTokensUnit'))}) | ${escapeHtml(t('chatCostLabel'))}: <bdi dir="ltr">$${escapeHtml(m.telemetry.costUsd)}</bdi></div>`
          : '';
      return `<div class="chat-msg ${m.role === 'user' ? 'user' : 'assistant'}">${formatRichBidi(m.text)}${pill}</div>`;
    })
    .join('');
}

async function refreshApiKeyBadge() {
  const dot = $('api-status-dot');
  try {
    const st = await fetch('/api/settings', { headers: apiHeaders() }).then((r) => r.json());
    hostedMode = Boolean(st.hostedMode);
    sampleReportsCount = Number(st.sampleReportsCount || 0);
    if ($('drawer-folder-scan-field')) {
      $('drawer-folder-scan-field').style.display = hostedMode ? 'none' : '';
    }
    if ($('hosted-demo-banner')) {
      $('hosted-demo-banner').style.display = sampleReportsCount > 0 ? 'flex' : 'none';
    }
    if ($('btn-card-instant-mimic')) {
      $('btn-card-instant-mimic').style.display = sampleReportsCount > 0 ? 'block' : 'none';
    }
    if ($('btn-clear-api-key')) {
      $('btn-clear-api-key').style.display = hostedMode && getByokKey() ? 'inline-flex' : 'none';
    }
    if ($('t-settingsKeyLabel')) $('t-settingsKeyLabel').textContent = t(hostedMode ? 'settingsKeyLabelHosted' : 'settingsKeyLabel');
    if ($('settings-key-hint')) $('settings-key-hint').textContent = t(hostedMode ? 'settingsKeyHintHosted' : 'settingsKeyHint');
    if ($('btn-save-settings')) $('btn-save-settings').textContent = t(hostedMode ? 'settingsSaveHosted' : 'settingsSave');
    if (dot) {
      dot.classList.remove('ok', 'missing');
      dot.classList.add(st.hasApiKey ? 'ok' : 'missing');
    }
  } catch {
    // non-fatal
  }
}

async function loadCasesList(q = '') {
  try {
    const res = await fetch(`/api/cases?limit=40&q=${encodeURIComponent(q)}`);
    const data = await safeReadJsonResponse(res);
    if (!res.ok) return;
    savedCasesIndex = Array.isArray(data.cases) ? data.cases : [];
    if ($('cases-count-badge')) {
      $('cases-count-badge').textContent = String(data.total ?? savedCasesIndex.length);
    }
    renderCasesList();
  } catch {
    // non-fatal
  }
}

function renderCasesList() {
  const listEl = $('cases-list');
  const emptyEl = $('cases-empty-note');
  if (!listEl) return;

  if (!savedCasesIndex.length) {
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.style.display = 'block';
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  listEl.innerHTML = savedCasesIndex
    .map((c) => {
      const isCurrent = Boolean(currentReport?.caseId && currentReport.caseId === c.caseId);
      const dt = String(c.updatedAt || c.createdAt || '').slice(0, 10);
      const scopeLabel = translateCountry(c.country || 'Global');
      const langsText = (c.languagesAvailable || [c.language || 'en']).map((l) => l.toUpperCase()).join(' / ');
      const egfrText = c.latestEgfr !== null && c.latestEgfr !== undefined ? ` | eGFR ${c.latestEgfr}` : '';
      const critText = c.criticalAlertsCount > 0 ? ` | ${t('sevCritical')}: ${c.criticalAlertsCount}` : '';
      return `<div class="case-item-card ${isCurrent ? 'is-current' : ''}" data-case-id="${escapeHtml(c.caseId)}">
        <div class="case-item-head">
          <h3 class="case-item-title">${escapeHtml(c.title || c.caseId)}</h3>
          ${c.isBundledSample ? `<span class="badge badge-ok">${escapeHtml(t('verifiedSampleBadge'))}</span>` : isCurrent ? `<span class="badge badge-ok">${escapeHtml(t('caseActiveBadge'))}</span>` : ''}
        </div>
        <div class="case-item-meta">${escapeHtml(dt)} • <span class="tabular">${escapeHtml(c.fileCount ?? 0)}</span> ${escapeHtml(
        t('filesUnitShort')
      )} • ${escapeHtml(scopeLabel)}${escapeHtml(egfrText)}${escapeHtml(critText)} • <span dir="ltr">${escapeHtml(langsText)}</span></div>
        <div class="case-item-actions">
          <button type="button" class="btn btn-primary" data-action="open" data-case-id="${escapeHtml(c.caseId)}">${escapeHtml(t('caseOpenBtn'))}</button>
          ${c.isBundledSample ? '' : `<button type="button" class="btn btn-secondary" data-action="rename" data-case-id="${escapeHtml(c.caseId)}">${escapeHtml(t('caseRenameBtn'))}</button>
          <button type="button" class="btn btn-danger-outline" data-action="delete" data-case-id="${escapeHtml(c.caseId)}">${escapeHtml(t('caseDeleteBtn'))}</button>`}
        </div>
      </div>`;
    })
    .join('');
}

async function openSavedCase(caseId) {
  if (isRunning) {
    setSourceFeedback('upload', 'err', 'cannotSwitchWhileRunning');
    return;
  }
  const reqSeq = ++viewSeq;
  const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}`);
  const data = await safeReadJsonResponse(res);
  if (!res.ok || !data.caseRecord) {
    throw new Error(data.error || 'Failed to open saved case');
  }
  if (reqSeq !== viewSeq) return;

  viewedCaseMode = 'saved';
  viewedChatMode = data.chatMode || (data.chatCacheWarm ? 'warm-archive' : 'report-only');
  chatHistory = Array.isArray(data.caseRecord.chatHistory) ? data.caseRecord.chatHistory : [];
  currentReport = data.caseRecord;
  lastStreamState = null;
  translateStatusState = null;

  if (currentReport.language !== lang && switchCachedReportLanguage(lang)) {
    translateStatusState = { kind: 'cached' };
  }

  renderReport(currentReport);
  renderChat();
  renderCasesList();
  closeCasesDrawer();
}

async function openBundledSampleReport(sampleId) {
  if (isRunning) {
    setSourceFeedback('upload', 'err', 'cannotSwitchWhileRunning');
    return;
  }
  const reqSeq = ++viewSeq;
  setSourceFeedback('demo', 'info', 'loadingSampleNotice');
  const res = await fetch(`/api/sample-reports/${encodeURIComponent(sampleId)}`);
  const data = await safeReadJsonResponse(res);
  if (!res.ok || !data.caseRecord) {
    setSourceFeedback('demo', 'err', 'uploadFailedPrefix', data.error || 'Failed to load verified report.');
    return;
  }
  if (reqSeq !== viewSeq) return;

  viewedCaseMode = 'saved';
  viewedChatMode = 'report-only';
  chatHistory = [];
  currentReport = { ...data.caseRecord, isBundledSample: true };
  lastStreamState = null;
  translateStatusState = null;

  if (currentReport.language !== lang && switchCachedReportLanguage(lang)) {
    translateStatusState = { kind: 'cached' };
  }

  closeDrawer();
  closeCasesDrawer();
  renderReport(currentReport);
  renderChat();
  renderCasesList();
  setSourceFeedback('demo', 'ok', 'sampleLoadedNotice');
  $('hero-dossier')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function renameCaseInteractive(caseId) {
  const existing = savedCasesIndex.find((c) => c.caseId === caseId);
  const currentTitle = existing?.title || (currentReport?.caseId === caseId ? currentReport.caseTitle : '') || '';
  const nextTitle = window.prompt(t('caseRenamePrompt'), currentTitle);
  if (nextTitle === null) return;
  const trimmed = nextTitle.trim();
  if (!trimmed) return;

  const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: trimmed })
  });
  const data = await safeReadJsonResponse(res);
  if (!res.ok) throw new Error(data.error || 'Rename failed');

  if (currentReport?.caseId === caseId) {
    currentReport = { ...currentReport, caseTitle: data.caseTitle };
    renderReport(currentReport);
  }
  await loadCasesList($('inp-cases-search')?.value || '');
}

async function deleteCaseInteractive(caseId) {
  if (!window.confirm(t('caseDeleteConfirm'))) return;
  const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' }
  });
  const data = await safeReadJsonResponse(res);
  if (!res.ok) throw new Error(data.error || 'Delete failed');

  if (currentReport?.caseId === caseId) {
    clearStaleReportView();
  }
  await loadCasesList($('inp-cases-search')?.value || '');
}

async function loadDemoArchive(showFeedback = false, caseId = 'mimic-1', { userInitiated = false } = {}) {
  const btn = $('btn-load-mimic-demo');
  if (userInitiated && btn) {
    btn.disabled = true;
    btn.textContent = t('loadingMimicBtn');
    setSourceFeedback('demo', 'info', 'loadingMimicBtn');
  }
  try {
    const country = $('sel-country').value;
    const condition = $('inp-condition').value.trim();
    const res = await fetch(
      `/api/demo?country=${encodeURIComponent(country)}&condition=${encodeURIComponent(condition)}&live=0&case=${encodeURIComponent(caseId || 'mimic-1')}`
    );
    if (!res.ok) throw new Error('Failed to load real hospital patient archive.');
    currentArchiveInfo = await res.json();
    if (userInitiated) {
      clearStaleReportView();
    }
    renderArchiveStatus();
    if (!currentReport) {
      updateReceiptMetrics(currentArchiveInfo.metrics, null);
      renderEgfrSvgChart(currentArchiveInfo.metrics?.egfrTimeline || [], currentArchiveInfo.metrics);
    }
    if (showFeedback) {
      setSourceFeedback('demo', 'ok', 'mimicLoadedNotice');
    }
  } catch (err) {
    if (userInitiated) {
      setSourceFeedback('demo', 'err', 'uploadFailedPrefix', err.message);
    }
    throw err;
  } finally {
    if (btn) {
      btn.disabled = false;
      updateStepVisualState();
    }
  }
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      resolve({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64: raw.includes(',') ? raw.split(',')[1] : raw
      });
    };
    reader.onerror = () => reject(reader.error || new Error('File read error'));
    reader.readAsDataURL(file);
  });
}

async function compressImageIfNeeded(file) {
  if (!String(file.type || '').startsWith('image/') || file.size <= 350 * 1024) {
    return readFileAsBase64(file);
  }
  try {
    const imgUrl = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = imgUrl;
    });
    const maxDim = 1400;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(imgUrl);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
    return {
      filename: file.name,
      mimeType: 'image/jpeg',
      base64: dataUrl.split(',')[1]
    };
  } catch {
    return readFileAsBase64(file);
  }
}

async function uploadFileList(fileList, { append = false } = {}) {
  const files = [...(fileList || [])];
  if (!files.length) {
    setSourceFeedback('upload', 'err', 'uploadPickFirst');
    return;
  }

  // Split large selections into safe batches (max 30 files / 20 MiB raw per POST) so browser/JSON never chokes,
  // while individual PDF/Word files up to 50 MiB travel safely in their own 1-file packet.
  const chunks = [];
  let cur = [];
  let curBytes = 0;
  for (const f of files) {
    const fSize = Number(f.size || 0);
    if (cur.length > 0 && (cur.length >= 30 || curBytes + fSize > 20 * 1024 * 1024)) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += fSize;
  }
  if (cur.length > 0) chunks.push(cur);

  try {
    let targetArchiveId = append ? currentArchiveInfo?.archiveId || null : null;
    const caseTitle = $('inp-case-title')?.value.trim() || '';
    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const batch = chunks[cIdx];
      const statusDetail =
        chunks.length > 1 ? `(${t('uploadingBatchStatus')} ${cIdx + 1}/${chunks.length} • ${batch.length})` : `(${files.length})`;
      setSourceFeedback('upload', 'info', 'uploadingFilesStatus', statusDetail);
      const encoded = await Promise.all(batch.map(compressImageIfNeeded));
      const res = await fetch('/api/archive/upload', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          files: encoded,
          archiveId: targetArchiveId,
          append: append || cIdx > 0,
          caseTitle
        })
      });
      const data = await safeReadJsonResponse(res);
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      currentArchiveInfo = data;
      targetArchiveId = data.archiveId || targetArchiveId;
    }
    if ($('inp-condition')) $('inp-condition').value = '';
    clearStaleReportView();
    renderArchiveStatus();
    setSourceFeedback('upload', 'ok', 'uploadSuccessStatus', `${currentArchiveInfo?.metrics?.fileCount ?? files.length} ${t('filesUnit')}`);
  } catch (err) {
    setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message);
  }
}

async function handleProtocolUpload() {
  const files = [...($('inp-upload-protocol').files || [])];
  if (!files.length) return;
  setSourceFeedback('upload', 'info', 'uploadingFilesStatus', `(${files.length})`);
  try {
    const encoded = await Promise.all(files.map(readFileAsBase64));
    const res = await fetch('/api/archive/protocol', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocols: encoded,
        archiveId: currentArchiveInfo?.archiveId || null
      })
    });
    const data = await safeReadJsonResponse(res);
    if (!res.ok) throw new Error(data.error || 'Guideline upload failed');
    currentArchiveInfo = data;
    renderArchiveStatus();
    setSourceFeedback('upload', 'ok', 'uploadSuccessStatus', files.map((f) => f.name).join(', '));
  } catch (err) {
    setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message);
  }
}

async function handleFolderScan() {
  const folderPath = $('inp-folder-path').value.trim();
  if (!folderPath) return;
  setSourceFeedback('upload', 'info', 'uploadingFolderStatus');
  try {
    const caseTitle = $('inp-case-title')?.value.trim() || '';
    const res = await fetch('/api/archive/scan-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderPath,
        archiveId: currentArchiveInfo?.archiveId || null,
        caseTitle
      })
    });
    const data = await safeReadJsonResponse(res);
    if (!res.ok) throw new Error(data.error || 'Folder scan failed');
    currentArchiveInfo = data;
    if ($('inp-condition')) $('inp-condition').value = '';
    clearStaleReportView();
    renderArchiveStatus();
    setSourceFeedback('upload', 'ok', 'folderLoadedNotice', `(${data.metrics?.fileCount ?? 0} ${t('filesUnit')})`);
  } catch (err) {
    setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message);
  }
}

async function runAgentWorkflow() {
  if (isRunning) return;
  if (!currentArchiveInfo || currentArchiveInfo.mode === 'empty' || !(currentArchiveInfo.metrics?.fileCount > 0)) {
    setSourceFeedback('upload', 'err', 'ctaPickArchiveFirst');
    return;
  }

  isRunning = true;
  const runViewSeq = ++viewSeq;
  resetStages();
  $('btn-run-agent').disabled = true;
  $('btn-run-agent').textContent = t('runningAgentBtn');
  lastStreamState = { kind: 'starting' };
  renderStreamBanner();

  let receivedComplete = false;
  try {
    const res = await fetch('/api/agent/run', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        archiveId: currentArchiveInfo?.archiveId || null,
        caseTitle: $('inp-case-title')?.value.trim() || '',
        country: $('sel-country').value,
        includeTrials: $('sel-country').value !== 'AuditOnly',
        condition: $('inp-condition').value.trim(),
        language: lang,
        reasoningEffort: $('sel-reasoning').value,
        scale: $('sel-scale').value,
        livePublic: $('sel-data-mode').value === 'live'
      })
    });
    if (!res.ok) {
      const errData = await safeReadJsonResponse(res);
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payloadStr = trimmed.slice(5).trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;
        const evt = JSON.parse(payloadStr);
        if (evt.stage === 'public_data') {
          lastStreamState =
            evt.status === 'done'
              ? { kind: 'public_data_done', trialsCount: evt.trialsCount, trialsTotalAvailable: evt.trialsTotalAvailable, fdaCount: evt.fdaCount }
              : { kind: 'starting' };
          renderStreamBanner();
        } else if (evt.stage === 'snap_triage') {
          const snapCount = evt.snapParallelSummary?.totalQuestionsEvaluated || 0;
          if (snapCount > 0 && $('rcpt-snap-decisions')) {
            $('rcpt-snap-decisions').textContent = `${snapCount} ${t('decisionsUnit')}`;
          }
          setStageState(
            'snap_triage',
            evt.status === 'done' ? 'done' : 'running',
            evt.status === 'done' ? `${t('stageDone')} (${evt.snapTriage?.telemetry?.durationMs ?? 0} ${t('msUnit')})` : t('stageRunning')
          );
        } else if (evt.stage === 'savant_deep') {
          setStageState('savant_deep', evt.status === 'done' ? 'done' : 'running', evt.status === 'done' ? t('stageDone') : t('stageRunning'));
        } else if (evt.stage === 'savant_stream') {
          lastStreamState = {
            kind: 'streaming',
            contentLength: evt.contentLength || 0,
            reasoningChars: evt.reasoningChars || 0,
            elapsedSec: Math.round((evt.elapsedMs || 0) / 1000)
          };
          renderStreamBanner();
        } else if (evt.stage === 'verify_and_gate') {
          setStageState('verify_and_gate', evt.status === 'done' ? 'done' : 'running', evt.status === 'done' ? t('stageDone') : t('stageRunning'));
        } else if (evt.stage === 'self_repair') {
          setStageState(
            'self_repair',
            evt.status === 'error' ? 'error' : evt.status === 'running' ? 'running' : 'done',
            evt.status === 'skipped' ? t('stageSkipped') : evt.status === 'done' ? t('stageRepaired') : t('stageRunning')
          );
        } else if (evt.stage === 'complete' && evt.report) {
          receivedComplete = true;
          if (runViewSeq === viewSeq) {
            viewedCaseMode = 'live';
            viewedChatMode = 'warm-archive';
            chatHistory = Array.isArray(evt.report.chatHistory) ? evt.report.chatHistory : [];
            renderReport(evt.report);
            renderChat();
            lastStreamState = { kind: 'completed' };
            renderStreamBanner();
          }
          loadCasesList($('inp-cases-search')?.value || '');
        } else if (evt.stage === 'error') {
          throw new Error(evt.message || 'Agent run failed');
        }
      }
    }
    if (!receivedComplete) {
      throw new Error(t('streamIncompleteError'));
    }
  } catch (err) {
    lastStreamState = { kind: 'error', message: err.message };
    renderStreamBanner();
  } finally {
    isRunning = false;
    $('btn-run-agent').disabled = false;
    updatePrimaryCtaLabel();
  }
}

async function translateCurrentReport(targetLanguage, { auto = false } = {}) {
  if (!currentReport?.analysis) return;
  const reqViewSeq = viewSeq;
  if (switchCachedReportLanguage(targetLanguage)) {
    translateStatusState = { kind: 'cached' };
    if (targetLanguage !== lang) {
      lang = targetLanguage;
      localStorage.setItem(STORAGE_KEYS.lang, lang);
    }
    applyTranslations();
    return;
  }

  if (activeTranslationController) {
    activeTranslationController.abort();
  }
  const ac = new AbortController();
  activeTranslationController = ac;
  const seq = ++translationSeq;

  const btn = $('btn-translate-report');
  const langBtn = $('btn-lang-toggle');
  const statusEl = $('translate-status-msg');
  if (btn) btn.disabled = true;
  if (langBtn) langBtn.disabled = true;
  $('exec-summary-box')?.classList.add('is-translating');

  const startedAt = Date.now();
  const updateTick = () => {
    const sec = ((Date.now() - startedAt) / 1000).toFixed(0);
    if (btn) btn.textContent = `${t('translatingReportBtn')} (${sec}${t('secUnit')})`;
    if (statusEl) {
      statusEl.textContent = `${auto ? t('autoTranslatingReportNotice') : t('translatingSecondsNotice')} (${sec}${t('secUnit')})`;
    }
  };
  updateTick();
  const iv = setInterval(updateTick, 500);

  try {
    const payload = currentReport.caseId
      ? { caseId: currentReport.caseId, targetLanguage }
      : {
          targetLanguage,
          report: {
            caseId: currentReport.caseId,
            sessionId: currentReport.sessionId,
            language: currentReport.language,
            translations: currentReport.translations,
            analysis: currentReport.analysis,
            metrics: currentReport.metrics,
            country: currentReport.country,
            archiveMode: currentReport.archiveMode,
            scale: currentReport.scale,
            reasoningEffort: currentReport.reasoningEffort,
            savantTelemetry: currentReport.savantTelemetry,
            aggregateTelemetry: currentReport.aggregateTelemetry,
            verifier: currentReport.verifier,
            selfRepair: currentReport.selfRepair,
            completedAt: currentReport.completedAt
          }
        };

    const res = await fetch('/api/translate-report', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      signal: ac.signal,
      body: JSON.stringify(payload)
    });
    const data = await safeReadJsonResponse(res);
    if (!res.ok) throw new Error(data.error || 'Translation failed');
    if (seq !== translationSeq || reqViewSeq !== viewSeq) return;

    currentReport = {
      ...currentReport,
      ...data.report,
      translations: {
        ...(currentReport.translations || {}),
        ...(data.report?.translations || {})
      }
    };

    const secTotal = ((data.telemetry?.durationMs || Date.now() - startedAt) / 1000).toFixed(1);
    translateStatusState = { kind: 'done', sec: secTotal };
    if (targetLanguage !== lang) {
      lang = targetLanguage;
      localStorage.setItem(STORAGE_KEYS.lang, lang);
    }
    applyTranslations();
    loadCasesList($('inp-cases-search')?.value || '');
  } catch (err) {
    if (err.name === 'AbortError') return;
    translateStatusState = { kind: 'error', detail: err.message };
    updateTranslateBar();
  } finally {
    clearInterval(iv);
    if (activeTranslationController === ac) activeTranslationController = null;
    if (btn) btn.disabled = false;
    if (langBtn) langBtn.disabled = false;
    $('exec-summary-box')?.classList.remove('is-translating');
    updateTranslateBar();
  }
}

async function sendChat(questionText) {
  const q = String(questionText ?? $('inp-chat').value).trim();
  if (!q) return;
  if (!currentReport?.analysis) {
    chatHistory.push({ role: 'assistant', text: t('chatNeedRunAlert') });
    renderChat();
    return;
  }

  const reqViewSeq = viewSeq;
  const sendBtn = $('btn-chat-send');
  const inp = $('inp-chat');
  $('inp-chat').value = '';
  chatHistory.push({ role: 'user', text: q });
  renderChat();

  if (sendBtn) sendBtn.disabled = true;
  if (inp) inp.disabled = true;
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        caseId: currentReport.caseId || null,
        sessionId: currentReport.sessionId || null,
        question: q,
        language: lang
      })
    });
    const data = await safeReadJsonResponse(res);
    if (reqViewSeq !== viewSeq) return;

    if (res.status === 409 || data.code === 'SESSION_EXPIRED') {
      chatHistory.push({ role: 'assistant', text: t('sessionExpiredChatNotice') });
    } else if (!res.ok) {
      chatHistory.push({ role: 'assistant', text: `${t('streamErrorPrefix')} ${data.error || `HTTP ${res.status}`}` });
    } else {
      if (data.chatMode) {
        viewedChatMode = data.chatMode;
        updateChatModeBanner();
      }
      chatHistory.push({ role: 'assistant', text: data.answer, telemetry: data.telemetry });
    }
  } catch (err) {
    if (reqViewSeq === viewSeq) {
      chatHistory.push({ role: 'assistant', text: `${t('streamErrorPrefix')} ${err.message}` });
    }
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    if (inp) inp.disabled = false;
    if (reqViewSeq === viewSeq) renderChat();
  }
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function exportBrief(kind) {
  if (!currentReport) return;
  if (kind === 'json') {
    const dateTag = String(currentReport.completedAt || new Date().toISOString()).slice(0, 10);
    const slug = String(currentReport.caseId || 'report').replace(/[^a-zA-Z0-9_-]/g, '');
    downloadText(`trialpulse-${slug}-${dateTag}.json`, JSON.stringify(currentReport, null, 2), 'application/json');
    return;
  }
  const res = await fetch('/api/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      currentReport.caseId
        ? { caseId: currentReport.caseId, language: lang }
        : { report: currentReport, language: lang }
    )
  });
  const data = await safeReadJsonResponse(res);
  if (res.ok && data.markdown) {
    $('export-preview').textContent = data.markdown;
    downloadText(data.suggestedFilename || `trialpulse-doctor-brief-${Date.now()}-${lang}.md`, data.markdown, 'text/markdown');
  }
}

const TOUR_STEPS = [
  { targetId: 'mission-strip', titleKey: 'tourStep1Title', bodyKey: 'tourStep1Body', proofKey: 'tourStep1Proof', badgeKey: 'tourStep1Badge' },
  { targetId: 'step-patient-records', titleKey: 'tourStep2Title', bodyKey: 'tourStep2Body', proofKey: 'tourStep2Proof', badgeKey: 'tourStep2Badge' },
  { targetId: 'step-trial-scope', titleKey: 'tourStep3Title', bodyKey: 'tourStep3Body', proofKey: 'tourStep3Proof', badgeKey: 'tourStep3Badge' },
  { targetId: 'step-launch', titleKey: 'tourStep4Title', bodyKey: 'tourStep4Body', proofKey: 'tourStep4Proof', badgeKey: 'tourStep4Badge' },
  { targetId: 'hero-dossier', titleKey: 'tourStep5Title', bodyKey: 'tourStep5Body', proofKey: 'tourStep5Proof', badgeKey: 'tourStep5Badge' },
  { targetId: 'workspace-card', titleKey: 'tourStep6Title', bodyKey: 'tourStep6Body', proofKey: 'tourStep6Proof', badgeKey: 'tourStep6Badge' }
];

function clearTourHighlight() {
  document.querySelectorAll('.tour-spotlight-target').forEach((el) => el.classList.remove('tour-spotlight-target'));
}

function positionTourPopover(targetEl) {
  const pop = $('tour-popover');
  if (!pop || !tourActive) return;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const popRect = pop.getBoundingClientRect();
  const popW = popRect.width || Math.min(460, vw - margin * 2);
  const popH = popRect.height || 260;

  if (!targetEl) {
    pop.style.top = `${Math.max(margin, Math.round((vh - popH) / 2))}px`;
    pop.style.left = `${Math.max(margin, Math.round((vw - popW) / 2))}px`;
    return;
  }

  const rect = targetEl.getBoundingClientRect();
  let top = rect.bottom + 14;
  if (top + popH > vh - margin) {
    const aboveTop = rect.top - popH - 14;
    top = aboveTop >= margin && aboveTop + popH <= vh - margin ? aboveTop : Math.max(margin, vh - popH - margin);
  }
  top = Math.max(margin, Math.min(vh - popH - margin, top));
  let left = lang === 'ar' ? rect.right - popW : rect.left;
  left = Math.max(margin, Math.min(vw - popW - margin, left));

  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

function renderTourStep() {
  if (!tourActive) return;
  const step = TOUR_STEPS[tourIndex] || TOUR_STEPS[0];
  const targetEl = $(step.targetId);
  clearTourHighlight();
  if (targetEl) {
    targetEl.classList.add('tour-spotlight-target');
    targetEl.scrollIntoView({ behavior: 'auto', block: 'center' });
  }

  if ($('tour-step-counter')) $('tour-step-counter').textContent = `${tourIndex + 1} / ${TOUR_STEPS.length}`;
  if ($('tour-subq-badge')) $('tour-subq-badge').textContent = t(step.badgeKey);
  if ($('tour-step-title')) $('tour-step-title').textContent = t(step.titleKey);
  if ($('tour-step-body')) $('tour-step-body').textContent = t(step.bodyKey);
  if ($('tour-step-proof')) $('tour-step-proof').textContent = t(step.proofKey);

  if ($('tour-progress-dots')) {
    $('tour-progress-dots').innerHTML = TOUR_STEPS.map(
      (_, idx) => `<span class="tour-dot${idx === tourIndex ? ' active' : ''}"></span>`
    ).join('');
  }
  if ($('btn-tour-skip')) $('btn-tour-skip').textContent = t('tourSkipBtn');
  if ($('btn-tour-prev')) {
    $('btn-tour-prev').textContent = t('tourPrevBtn');
    $('btn-tour-prev').disabled = tourIndex === 0;
  }
  if ($('btn-tour-next')) {
    $('btn-tour-next').textContent = tourIndex === TOUR_STEPS.length - 1 ? t('tourFinishBtn') : t('tourNextBtn');
  }

  requestAnimationFrame(() => positionTourPopover(targetEl));
}

function openTour(startIndex = 0) {
  closeDrawer();
  closeCasesDrawer();
  tourIndex = Math.max(0, Math.min(TOUR_STEPS.length - 1, Number(startIndex) || 0));
  tourActive = true;
  $('tour-backdrop')?.classList.add('open');
  $('tour-popover')?.classList.add('open');
  $('tour-backdrop')?.setAttribute('aria-hidden', 'false');
  $('tour-popover')?.setAttribute('aria-hidden', 'false');
  renderTourStep();
}

function closeTour(markSeen = true) {
  tourActive = false;
  clearTourHighlight();
  $('tour-backdrop')?.classList.remove('open');
  $('tour-popover')?.classList.remove('open');
  $('tour-backdrop')?.setAttribute('aria-hidden', 'true');
  $('tour-popover')?.setAttribute('aria-hidden', 'true');
  if (markSeen) {
    localStorage.setItem(STORAGE_KEYS.tourSeen, '1');
  }
}

let activeTooltipBtn = null;

function hideGlobalTooltip() {
  activeTooltipBtn = null;
  const tipEl = $('global-tooltip');
  if (tipEl) {
    tipEl.classList.remove('open');
    tipEl.setAttribute('aria-hidden', 'true');
  }
}

function showGlobalTooltip(btn) {
  const tipEl = $('global-tooltip');
  if (!tipEl || !btn) return;
  const key = btn.dataset.tipKey;
  if (!key) return;
  activeTooltipBtn = btn;
  tipEl.textContent = t(key);
  tipEl.classList.add('open');
  tipEl.setAttribute('aria-hidden', 'false');

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 12;
  const bRect = btn.getBoundingClientRect();
  const tRect = tipEl.getBoundingClientRect();
  const tW = tRect.width || 280;
  const tH = tRect.height || 72;

  let top = bRect.top - tH - 10;
  if (top < margin) {
    top = Math.min(vh - tH - margin, bRect.bottom + 10);
  }
  top = Math.max(margin, Math.min(vh - tH - margin, top));

  let left = lang === 'ar' ? bRect.right - tW : bRect.left;
  left = Math.max(margin, Math.min(vw - tW - margin, left));

  tipEl.style.top = `${Math.round(top)}px`;
  tipEl.style.left = `${Math.round(left)}px`;
}

function activateTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${tabName}`);
  });
}

async function init() {
  // Proactive PHI cleanup from older single-case browser builds
  localStorage.removeItem('tp_latest_report');
  localStorage.removeItem('tp_chat_history');

  applyTranslations();
  refreshApiKeyBadge();

  $('btn-open-drawer').addEventListener('click', openDrawer);
  $('btn-open-drawer-secondary')?.addEventListener('click', openDrawer);
  $('btn-close-drawer').addEventListener('click', closeDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);

  $('btn-open-cases').addEventListener('click', openCasesDrawer);
  $('btn-close-cases').addEventListener('click', closeCasesDrawer);
  $('cases-backdrop').addEventListener('click', closeCasesDrawer);
  $('btn-new-case-top').addEventListener('click', startNewCleanCase);
  $('btn-cases-new').addEventListener('click', startNewCleanCase);
  $('btn-viewed-new').addEventListener('click', startNewCleanCase);
  $('btn-viewed-rename').addEventListener('click', () => {
    if (currentReport?.caseId) {
      renameCaseInteractive(currentReport.caseId).catch((e) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', e.message));
    }
  });
  $('inp-cases-search').addEventListener('input', (e) => loadCasesList(e.target.value));
  $('cases-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action][data-case-id]');
    if (!btn) return;
    const action = btn.dataset.action;
    const cid = btn.dataset.caseId;
    if (!cid) return;
    if (action === 'open') openSavedCase(cid).catch((err) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message));
    else if (action === 'rename') renameCaseInteractive(cid).catch((err) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message));
    else if (action === 'delete') deleteCaseInteractive(cid).catch((err) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', err.message));
  });

  $('btn-browse-files-main')?.addEventListener('click', () => $('inp-upload-files').click());
  $('btn-append-files-main')?.addEventListener('click', () => $('inp-append-files').click());
  $('btn-drawer-browse-files')?.addEventListener('click', () => $('inp-upload-files').click());
  $('inp-upload-files')?.addEventListener('change', (e) => {
    const selected = [...(e.target.files || [])];
    e.target.value = ''; // reset immediately so selecting the same file again still fires change
    if (selected.length) uploadFileList(selected, { append: false });
  });
  $('inp-append-files')?.addEventListener('change', (e) => {
    const selected = [...(e.target.files || [])];
    e.target.value = '';
    if (selected.length) uploadFileList(selected, { append: true });
  });

  for (const dz of [$('upload-dropzone'), $('main-upload-card')]) {
    if (!dz) continue;
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('drag-over');
    });
    dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) uploadFileList(e.dataTransfer.files);
    });
  }

  $('btn-drawer-run-now').addEventListener('click', () => {
    closeDrawer();
    runAgentWorkflow();
  });
  $('btn-drawer-restore-demo').addEventListener('click', () =>
    loadDemoArchive(true, 'mimic-1', { userInitiated: true }).catch((e) => setSourceFeedback('demo', 'err', 'uploadFailedPrefix', e.message))
  );

  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  }
  $('btn-jump-telemetry')?.addEventListener('click', () => {
    activateTab('telemetry');
    $('workspace-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.addEventListener('mouseover', (e) => {
    const tipBtn = e.target.closest('.info-tip-btn');
    if (tipBtn) showGlobalTooltip(tipBtn);
  });
  document.addEventListener('mouseout', (e) => {
    const tipBtn = e.target.closest('.info-tip-btn');
    if (tipBtn && (!e.relatedTarget || !tipBtn.contains(e.relatedTarget))) {
      hideGlobalTooltip();
    }
  });
  document.addEventListener('focusin', (e) => {
    const tipBtn = e.target.closest('.info-tip-btn');
    if (tipBtn) showGlobalTooltip(tipBtn);
  });
  document.addEventListener('focusout', (e) => {
    if (e.target.closest('.info-tip-btn')) hideGlobalTooltip();
  });
  document.addEventListener('click', (e) => {
    const tipBtn = e.target.closest('.info-tip-btn');
    if (tipBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (activeTooltipBtn === tipBtn && $('global-tooltip')?.classList.contains('open')) {
        hideGlobalTooltip();
      } else {
        showGlobalTooltip(tipBtn);
      }
      return;
    }
    if (activeTooltipBtn) hideGlobalTooltip();
  });

  $('btn-lang-toggle').addEventListener('click', () => {
    const nextLang = lang === 'en' ? 'ar' : 'en';
    lang = nextLang;
    localStorage.setItem(STORAGE_KEYS.lang, lang);

    if (currentReport?.analysis && currentReport.language !== nextLang) {
      if (switchCachedReportLanguage(nextLang)) {
        translateStatusState = { kind: 'cached' };
        applyTranslations();
        return;
      }
      applyTranslations();
      translateCurrentReport(nextLang, { auto: true });
      return;
    }

    applyTranslations();
  });

  $('sel-country').addEventListener('change', () => {
    updatePrimaryCtaLabel();
    renderArchiveStatus();
    renderAutoConditionsPill();
    renderTokenBudgetMeter();
  });
  $('inp-condition')?.addEventListener('input', () => renderAutoConditionsPill());
  $('btn-start-tour')?.addEventListener('click', () => openTour(0));
  $('btn-tour-close')?.addEventListener('click', () => closeTour(true));
  $('btn-tour-skip')?.addEventListener('click', () => closeTour(true));
  $('tour-backdrop')?.addEventListener('click', () => closeTour(true));
  $('btn-tour-prev')?.addEventListener('click', () => {
    if (tourIndex > 0) {
      tourIndex -= 1;
      renderTourStep();
    }
  });
  $('btn-tour-next')?.addEventListener('click', () => {
    if (tourIndex < TOUR_STEPS.length - 1) {
      tourIndex += 1;
      renderTourStep();
    } else {
      closeTour(true);
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeTooltipBtn) hideGlobalTooltip();
      if (tourActive) closeTour(true);
    }
  });
  window.addEventListener('resize', () => {
    if (activeTooltipBtn) hideGlobalTooltip();
    if (tourActive) {
      const targetEl = $(TOUR_STEPS[tourIndex]?.targetId);
      positionTourPopover(targetEl);
    }
  });
  window.addEventListener(
    'scroll',
    () => {
      if (activeTooltipBtn) hideGlobalTooltip();
      if (tourActive) {
        const targetEl = $(TOUR_STEPS[tourIndex]?.targetId);
        positionTourPopover(targetEl);
      }
    },
    { passive: true }
  );
  for (const id of ['sel-scale', 'sel-reasoning', 'sel-data-mode']) {
    $(id)?.addEventListener('change', () => {
      updateEngineChips();
      if (id === 'sel-scale') renderTokenBudgetMeter();
    });
  }

  $('btn-load-mimic-demo').addEventListener('click', () =>
    loadDemoArchive(true, 'mimic-1', { userInitiated: true }).catch((e) => setSourceFeedback('demo', 'err', 'uploadFailedPrefix', e.message))
  );
  $('btn-instant-sample-mimic')?.addEventListener('click', () =>
    openBundledSampleReport('case-sample-mimic-iv-10014354').catch((e) => setSourceFeedback('demo', 'err', 'uploadFailedPrefix', e.message))
  );
  $('btn-card-instant-mimic')?.addEventListener('click', () =>
    openBundledSampleReport('case-sample-mimic-iv-10014354').catch((e) => setSourceFeedback('demo', 'err', 'uploadFailedPrefix', e.message))
  );
  $('btn-instant-sample-12yr')?.addEventListener('click', () =>
    openBundledSampleReport('case-sample-12yr-renal').catch((e) => setSourceFeedback('demo', 'err', 'uploadFailedPrefix', e.message))
  );
  $('btn-run-agent').addEventListener('click', runAgentWorkflow);
  $('btn-upload-protocol').addEventListener('click', () => handleProtocolUpload().catch((e) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', e.message)));
  $('btn-scan-folder').addEventListener('click', () => handleFolderScan().catch((e) => setSourceFeedback('upload', 'err', 'uploadFailedPrefix', e.message)));
  $('btn-chat-send').addEventListener('click', () => sendChat());
  $('inp-chat').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendChat();
  });
  for (const id of ['chip-starter-1', 'chip-starter-2', 'chip-starter-3', 'chip-starter-4']) {
    $(id).addEventListener('click', () => sendChat($(id).textContent));
  }

  $('btn-export-md').addEventListener('click', () => exportBrief('md'));
  $('btn-export-json').addEventListener('click', () => exportBrief('json'));
  $('btn-translate-report').addEventListener('click', async () => {
    if (!currentReport?.analysis) return;
    const targetLanguage = currentReport.language !== lang ? lang : lang === 'ar' ? 'en' : 'ar';
    await translateCurrentReport(targetLanguage, { auto: false });
  });
  $('btn-clear-report').addEventListener('click', clearStaleReportView);
  $('btn-copy-brief').addEventListener('click', async () => {
    const txt = $('export-preview').textContent || '';
    if (!txt) return;
    await navigator.clipboard.writeText(txt);
    const btn = $('btn-copy-brief');
    if (btn) {
      btn.textContent = t('copiedDoneBtn');
      setTimeout(() => {
        if (btn) btn.textContent = t('copyBriefBtn');
      }, 1800);
    }
  });

  $('btn-open-settings').addEventListener('click', async () => {
    $('settings-modal').classList.add('open');
    const st = await fetch('/api/settings', { headers: apiHeaders() }).then((r) => r.json()).catch(() => ({}));
    hostedMode = Boolean(st.hostedMode);
    if ($('btn-clear-api-key')) {
      $('btn-clear-api-key').style.display = hostedMode && getByokKey() ? 'inline-flex' : 'none';
    }
    $('settings-masked').textContent = st.hasApiKey ? `${t('keyCurrentPrefix')} ${st.maskedKey}` : t('keyNone');
  });
  $('btn-clear-api-key')?.addEventListener('click', () => {
    setByokKey('');
    $('inp-api-key').value = '';
    $('settings-masked').textContent = t('keyClearedNotice');
    if ($('btn-clear-api-key')) $('btn-clear-api-key').style.display = 'none';
    refreshApiKeyBadge();
  });
  $('btn-close-settings').addEventListener('click', () => $('settings-modal').classList.remove('open'));
  $('btn-save-settings').addEventListener('click', async () => {
    const apiKey = $('inp-api-key').value.trim();
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ apiKey })
    });
    const d = await safeReadJsonResponse(res);
    if (!res.ok) {
      $('settings-masked').textContent = d.error || t('keySaveError');
      return;
    }
    if (d.hostedByok || hostedMode) {
      setByokKey(apiKey);
    }
    $('settings-masked').textContent = `${t('keySavedPrefix')} ${d.maskedKey}`;
    $('inp-api-key').value = '';
    $('settings-modal').classList.remove('open');
    refreshApiKeyBadge();
  });

  window.addEventListener('beforeunload', (e) => {
    if (isRunning) {
      e.preventDefault();
      e.returnValue = t('leaveWarning');
    }
  });

  // Clean-Start: read current staging archive state (starts empty, preserves uploaded files on F5 if still in server RAM),
  // and load saved cases count ONLY — NEVER auto-open the previous patient's report!
  try {
    const stRes = await fetch('/api/archive/state');
    if (stRes.ok) {
      currentArchiveInfo = await stRes.json();
    }
  } catch {}
  renderArchiveStatus();
  await loadCasesList();
  if (!localStorage.getItem(STORAGE_KEYS.tourSeen) && !isRunning) {
    setTimeout(() => openTour(0), 250);
  }
}

init();
