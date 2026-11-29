import { analyzePolicy, formatError, hasWebGPU, translateReceipt } from "./analyzer.js";
import { buildReceipt, CATEGORY_LABELS } from "./receipt.js";
import {
  AUTO_SCAN_CHAR_LIMIT,
  MANUAL_SCAN_CHAR_LIMIT,
  MAX_POLICY_FILE_BYTES,
  isModelDownloadHost,
  isPolicyCandidate,
} from "./page-detection.js";
import "./style.css";

const $ = (selector) => document.querySelector(selector);
const policyInput = $("#policy");
let receipt = null;
let translation = null;
let activeScan = null;
let currentSite = null;
let activeTabRefresh = 0;
let urlRefreshTimer = null;
const scannedUrls = new Map();
$("#read-page").disabled = true;

function updateProgress(label, fraction = null) {
  const bar = $("#progress-bar");
  $("#progress-container").hidden = false;
  $("#progress-step").textContent = label;
  if (Number.isFinite(fraction)) {
    const percent = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
    bar.value = percent;
    $("#progress-percent").textContent = `${percent}%`;
  } else {
    bar.removeAttribute("value");
    $("#progress-percent").textContent = "Working…";
  }
}

function hideProgress() {
  $("#progress-container").hidden = true;
}

function updateAnalysisProgress(message, detail = {}) {
  const { stage, progress } = detail;
  const step = stage === "model" ? 2 : 3;
  const fraction = Number.isFinite(progress)
    ? stage === "model"
      ? 0.2 + progress * 0.35
      : 0.55 + progress * 0.38
    : null;
  updateProgress(`Step ${step} of 4: ${message}`, fraction);
}

policyInput.addEventListener("input", () => {
  $("#character-count").textContent = `${policyInput.value.length.toLocaleString()} characters`;
});

$("#read-page").addEventListener("click", async () => {
  showError("");
  try {
    const site = currentSite;
    if (!site) throw new Error("Wait for the current site to appear above, then try again.");
    updateProgress("Step 1 of 4: Requesting site access", null);
    const request = site.enabled
      ? Promise.resolve(true)
      : chrome.permissions.request({ origins: [site.pattern] });
    const granted = await request;
    if (!granted) throw new Error("Site access was not granted; the page was not read.");
    updateProgress("Step 1 of 4: Reading current page", null);
    const tab = await getActiveTab();
    if (tab.id !== site.tabId || originPattern(tab.url) !== site.pattern) {
      throw new Error("The active page changed. Click the ConsentReceipt toolbar button on the new page and try again.");
    }
    const page = await extractPage(tab, MANUAL_SCAN_CHAR_LIMIT);
    if (!page?.text?.trim()) throw new Error("No readable page text was found in the current tab.");
    policyInput.value = page.text.trim();
    policyInput.dispatchEvent(new Event("input"));
    updateProgress("Step 1 of 4: Policy text ready", 0.2);
    $("#status").textContent = page.totalLength > MANUAL_SCAN_CHAR_LIMIT
      ? `Page text loaded (first ${MANUAL_SCAN_CHAR_LIMIT.toLocaleString()} characters).`
      : "Page text loaded. Check it is the privacy policy before analyzing.";
  } catch (error) {
    hideProgress();
    showError(`Could not read this page. ${error.message}`);
  }
});

$("#auto-scan-site").addEventListener("click", async () => {
  if (!currentSite) return;
  showError("");
  try {
    if (currentSite.enabled) {
      updateProgress("Turning off site access…", null);
      const removed = await chrome.permissions.remove({ origins: [currentSite.pattern] });
      if (!removed) throw new Error("The browser did not revoke the site permission.");
      scannedUrls.delete(currentSite.tabId);
      hideProgress();
      $("#site-status").textContent = `Automatic scanning is off for ${currentSite.host}.`;
      await refreshActiveTab();
      return;
    }

    updateProgress("Requesting permission to scan this site…", null);
    const request = chrome.permissions.request({ origins: [currentSite.pattern] });
    const granted = await request;
    if (!granted) {
      hideProgress();
      $("#site-status").textContent = "Site access was not granted; automatic scanning remains off.";
      return;
    }
    hideProgress();
    await refreshActiveTab();
  } catch (error) {
    hideProgress();
    showError(`Could not update site access. ${error.message}`);
  }
});

$("#policy-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  showError("");
  updateProgress(`Step 1 of 4: Reading ${file.name}`, null);
  $("#status").textContent = `Reading ${file.name}…`;
  try {
    if (file.size > MAX_POLICY_FILE_BYTES) {
      throw new Error(`Choose a file smaller than ${Math.floor(MAX_POLICY_FILE_BYTES / (1024 * 1024))} MB.`);
    }
    let text;
    if (file.name.toLowerCase().endsWith(".pdf")) {
      const [pdfjs, worker] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      ]);
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
      const pages = [];
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        updateProgress(
          `Step 1 of 4: Reading PDF page ${pageNumber} of ${pdf.numPages}`,
          0.2 * (pageNumber - 1) / pdf.numPages,
        );
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        pages.push(content.items.map((item) => ("str" in item ? item.str : "")).join(" "));
      }
      text = pages.join("\n\n");
    } else if (file.name.toLowerCase().endsWith(".docx")) {
      const { default: mammoth } = await import("mammoth/mammoth.browser");
      const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      text = result.value;
    } else {
      text = await file.text();
    }
    if (!text.trim()) throw new Error("No selectable text was found. Scanned PDFs need OCR before upload.");
    const limitedText = text.trim().slice(0, MANUAL_SCAN_CHAR_LIMIT);
    policyInput.value = limitedText;
    policyInput.dispatchEvent(new Event("input"));
    updateProgress("Step 1 of 4: Policy text ready", 0.2);
    $("#status").textContent = text.trim().length > MANUAL_SCAN_CHAR_LIMIT
      ? `${file.name} loaded (first ${MANUAL_SCAN_CHAR_LIMIT.toLocaleString()} characters).`
      : `${file.name} loaded.`;
  } catch (error) {
    hideProgress();
    showError(`Could not read the file. ${error.message}`);
    $("#status").textContent = "";
  } finally {
    event.target.value = "";
  }
});

$("#analyze").addEventListener("click", async () => {
  showError("");
  await runAnalysis(policyInput.value.trim());
});

$("#cancel-analysis").addEventListener("click", () => {
  activeScan?.controller.abort();
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (activeScan && activeScan.tabId !== tabId) activeScan.controller.abort();
  void refreshActiveTab();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    scannedUrls.delete(tabId);
    if (activeScan?.tabId === tabId) activeScan.controller.abort();
    void chrome.storage.session.get("activeTab").then(({ activeTab }) => {
      if (activeTab?.id === tabId) return chrome.storage.session.remove("activeTab");
    }).catch((error) => {
      console.error("Could not clear the previous active-page reference.", error);
    });
    if (currentSite?.tabId === tabId) {
      currentSite = null;
      $("#auto-scan-site").disabled = true;
      $("#site-status").textContent = "Page changed. Click the ConsentReceipt toolbar button on the new page to enable site access.";
    }
  }
  if (changeInfo.status === "complete") {
    clearTimeout(urlRefreshTimer);
    void refreshActiveTab();
  } else if (changeInfo.url) {
    clearTimeout(urlRefreshTimer);
    urlRefreshTimer = setTimeout(() => void refreshActiveTab(), 500);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => scannedUrls.delete(tabId));
chrome.permissions.onAdded.addListener(() => void refreshActiveTab());
chrome.permissions.onRemoved.addListener(() => void refreshActiveTab());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.activeTab) void refreshActiveTab();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void refreshActiveTab();
  } else {
    if (activeScan?.automatic) scannedUrls.delete(activeScan.tabId);
    activeScan?.controller.abort();
  }
});
void refreshActiveTab();

$("#language").addEventListener("change", () => {
  if (!receipt) return;
  translation = null;
  renderReceipt(receipt);
  $("#status").textContent = $("#language").value === "en"
    ? ""
    : "Click Translate summaries to translate the receipt on this device.";
});

$("#translate").addEventListener("click", async () => {
  if (!receipt) return;
  const language = $("#language").value;
  if (language === "en") {
    translation = null;
    renderReceipt(receipt);
    return;
  }
  $("#translate").disabled = true;
  showError("");
  try {
    updateProgress("Translating summaries…", null);
    $("#status").textContent = "Translating summaries on this device…";
    translation = await translateReceipt(receipt, language, (message) => {
      $("#status").textContent = message;
    });
    renderReceipt(receipt);
    updateProgress("Translation ready", 1);
  } catch (error) {
    hideProgress();
    showError(error.message);
    $("#status").textContent = "";
  } finally {
    $("#translate").disabled = false;
  }
});

$("#listen").addEventListener("click", () => {
  if (!receipt || !("speechSynthesis" in window)) {
    showError("Speech playback is not supported in this browser.");
    return;
  }
  window.speechSynthesis.cancel();
  const language = translation ? $("#language").value : "en";
  const locale = { en: "en-US", es: "es-ES", fr: "fr-FR", hi: "hi-IN", ar: "ar-SA", "zh-CN": "zh-CN", pt: "pt-BR", de: "de-DE" }[language];
  const utterance = new SpeechSynthesisUtterance([
    receipt.company,
    translation?.overview || receipt.overview,
    ...receipt.disclosures.map((item) => {
      const summary = translation?.summaries.get(item.category) || item.summary;
      return `${CATEGORY_LABELS[item.category]}. ${summary}`;
    }),
  ].join(". "));
  utterance.lang = locale;
  window.speechSynthesis.speak(utterance);
});

$("#download").addEventListener("click", () => {
  if (!receipt) return;
  import("jspdf").then(({ jsPDF }) => {
    const pdf = new jsPDF();
    const margin = 16;
    const maxWidth = pdf.internal.pageSize.getWidth() - margin * 2;
    let y = 18;
    const addParagraph = (text, fontSize = 11, gap = 4) => {
      pdf.setFontSize(fontSize);
      const lines = pdf.splitTextToSize(text, maxWidth);
      const lineHeight = fontSize * 0.48;
      if (y + lines.length * lineHeight > 280) {
        pdf.addPage();
        y = 18;
      }
      pdf.text(lines, margin, y);
      y += lines.length * lineHeight + gap;
    };

    addParagraph("ConsentReceipt", 20, 7);
    addParagraph(receipt.company, 16, 3);
    addParagraph(translation?.overview || receipt.overview, 11, 6);
    addParagraph(`Quotes verified: ${receipt.stats.quotes_verified} of ${receipt.stats.quotes_checked}`, 10, 6);
    for (const item of receipt.disclosures) {
      addParagraph(`${CATEGORY_LABELS[item.category]} — ${item.status.replace("_", " ")}`, 13, 2);
      addParagraph(translation?.summaries.get(item.category) || item.summary, 11, 2);
      addParagraph(item.evidence ? `“${item.evidence}”` : "No supporting quote was found.", 10, 5);
    }
    addParagraph(receipt.disclaimer, 9, 3);
    addParagraph(`Policy SHA-256: ${receipt.policy_sha256}`, 8, 3);
    pdf.save(`consent-receipt-${receipt.policy_sha256.slice(0, 8)}.pdf`);
  }).catch((error) => {
    showError(`Could not create the PDF report. ${error.message}`);
  });
});

async function runAnalysis(text, options = {}) {
  if (text.length < 200) {
    hideProgress();
    showError("Paste or load the full privacy policy (at least a few paragraphs).");
    return;
  }
  if (text.length > MANUAL_SCAN_CHAR_LIMIT) {
    hideProgress();
    showError(`To keep the browser responsive, analyze no more than ${MANUAL_SCAN_CHAR_LIMIT.toLocaleString()} characters at a time.`);
    return;
  }
  if (!hasWebGPU()) {
    hideProgress();
    showError("WebGPU is unavailable. Use a current Chrome or Edge browser on a WebGPU-compatible device.");
    return;
  }

  activeScan?.controller.abort();
  const scan = {
    controller: new AbortController(),
    tabId: options.tabId,
    url: options.url,
    automatic: options.automatic === true,
  };
  activeScan = scan;
  $("#analyze").disabled = true;
  $("#cancel-analysis").hidden = false;
  $("#results").hidden = true;
  showError("");
  updateProgress("Step 1 of 4: Policy text ready", 0.2);
  $("#status").textContent = options.automatic
    ? "Likely policy page detected. Starting on-device analysis…"
    : "Starting on-device analysis…";

  try {
    const { analysis, model } = await analyzePolicy(
      text,
      (message, detail) => {
        $("#status").textContent = message;
        updateAnalysisProgress(message, detail);
      },
      scan.controller.signal,
    );
    if (scan.controller.signal.aborted) return;
    updateProgress("Step 4 of 4: Verifying quotes and preparing receipt", 0.95);
    receipt = await buildReceipt(text, analysis, model);
    translation = null;
    $("#language").value = "en";
    renderReceipt(receipt);
    updateProgress("Step 4 of 4: Receipt ready", 1);
    $("#status").textContent = options.automatic
      ? options.truncated
        ? `Auto-scan complete (first ${AUTO_SCAN_CHAR_LIMIT.toLocaleString()} characters only).`
        : "Policy page auto-scanned on this device."
      : "Receipt ready. Policy text was analyzed on this device.";
  } catch (error) {
    if (scan.controller.signal.aborted || error.name === "AbortError") {
      hideProgress();
      $("#status").textContent = "Analysis stopped.";
    } else {
      if (scan.automatic) scannedUrls.delete(scan.tabId);
      hideProgress();
      showError(`Analysis failed: ${formatError(error)}`);
      $("#status").textContent = "";
    }
  } finally {
    if (activeScan === scan) {
      activeScan = null;
      $("#analyze").disabled = false;
      $("#cancel-analysis").hidden = true;
    }
  }
}

async function refreshActiveTab() {
  const refreshId = ++activeTabRefresh;
  let tab;
  try {
    tab = await getActiveTab();
  } catch (error) {
    if (refreshId !== activeTabRefresh) return;
    currentSite = null;
    $("#read-page").disabled = true;
    $("#auto-scan-site").disabled = true;
    $("#site-status").textContent = `Open a regular website and click the ConsentReceipt toolbar button to connect it. Edge blocks access to pages such as edge://extensions. (${error.message})`;
    return;
  }
  if (refreshId !== activeTabRefresh) return;

  const pattern = originPattern(tab.url);
  if (!pattern) {
    currentSite = null;
    $("#read-page").disabled = true;
    $("#auto-scan-site").disabled = true;
    $("#site-status").textContent = "Automatic scanning is available on regular HTTP(S) websites.";
    return;
  }

  const host = new URL(tab.url).hostname;
  if (isModelDownloadHost(host)) {
    if (activeScan?.tabId === tab.id) activeScan.controller.abort();
    currentSite = null;
    $("#read-page").disabled = true;
    $("#auto-scan-site").disabled = true;
    $("#site-status").textContent = "Auto-scan is unavailable on model-download sites; those permissions are used only to fetch the AI model.";
    return;
  }

  let enabled;
  try {
    enabled = await chrome.permissions.contains({ origins: [pattern] });
  } catch (error) {
    if (refreshId !== activeTabRefresh) return;
    currentSite = null;
    $("#read-page").disabled = true;
    $("#auto-scan-site").disabled = true;
    $("#site-status").textContent = `Could not check site access: ${error.message}`;
    return;
  }
  if (refreshId !== activeTabRefresh) return;
  currentSite = { tabId: tab.id, url: tab.url, pattern, host, enabled };
  $("#read-page").disabled = false;
  $("#auto-scan-site").disabled = false;
  $("#auto-scan-site").textContent = enabled
    ? `Disable auto-scan for ${host}`
    : `Enable auto-scan for ${host}`;
  $("#site-status").textContent = enabled
    ? `Automatic scanning is enabled for ${host}. Only likely ToS/privacy pages are analyzed.`
    : `Automatic scanning is off for ${host}; page content is not read automatically.`;

  const pageKey = normalizedPageUrl(tab.url);
  if (activeScan && (activeScan.tabId !== tab.id || normalizedPageUrl(activeScan.url || "") !== pageKey)) {
    activeScan.controller.abort();
  }
  if (!enabled && activeScan?.tabId === tab.id) activeScan.controller.abort();
  if (!enabled || tab.status !== "complete" || document.visibilityState !== "visible" || scannedUrls.get(tab.id) === pageKey) return;

  let page;
  try {
    updateProgress("Step 1 of 4: Reading the allowed page", null);
    page = await extractPage(tab, AUTO_SCAN_CHAR_LIMIT);
  } catch (error) {
    if (refreshId === activeTabRefresh) {
      hideProgress();
      $("#site-status").textContent = `Could not inspect this page: ${error.message}`;
    }
    return;
  }
  if (refreshId !== activeTabRefresh || !page) return;
  scannedUrls.set(tab.id, pageKey);

  if (!isPolicyCandidate(page)) {
    hideProgress();
    $("#site-status").textContent = `Auto-scan is on for ${host}; this page doesn’t look like a privacy policy or terms page.`;
    return;
  }

  const text = page.text.slice(0, AUTO_SCAN_CHAR_LIMIT).trim();
  policyInput.value = text;
  policyInput.dispatchEvent(new Event("input"));
  await runAnalysis(text, {
    automatic: true,
    tabId: tab.id,
    url: tab.url,
    truncated: page.totalLength > AUTO_SCAN_CHAR_LIMIT,
  });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (typeof tab?.id !== "number") throw new Error("Could not find the active browser tab.");
  let url = tab.url || tab.pendingUrl;
  if (!url) {
    const { activeTab } = await chrome.storage.session.get("activeTab");
    if (activeTab?.id === tab.id) url = activeTab.url;
  }
  if (!url) {
    const [page] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => location.href,
    });
    url = page?.result;
  }
  if (!url) {
    throw new Error("Could not determine this page’s address. Click the ConsentReceipt toolbar button on the page, then try again.");
  }
  return { ...tab, url };
}

async function extractPage(tab, limit) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: readPageContent,
    args: [limit],
  });
  return result?.result;
}

function readPageContent(limit) {
  const pageText = document.body?.innerText || "";
  return {
    url: location.href,
    title: document.title,
    headings: [...document.querySelectorAll("h1, h2")].slice(0, 10).map((heading) => heading.innerText),
    text: pageText.slice(0, limit + 1),
    totalLength: pageText.length,
  };
}

function originPattern(tabUrl) {
  try {
    const url = new URL(tabUrl);
    return url.protocol === "http:" || url.protocol === "https:"
      ? `${url.protocol}//${url.hostname}/*`
      : null;
  } catch {
    return null;
  }
}

function normalizedPageUrl(tabUrl) {
  try {
    const url = new URL(tabUrl);
    url.hash = "";
    return url.href;
  } catch {
    return tabUrl;
  }
}

function renderReceipt(value) {
  $("#results").hidden = false;
  $("#company").textContent = value.company === "Unknown" ? "Privacy policy receipt" : value.company;
  $("#overview").textContent = translation?.overview || value.overview;
  $("#verification").textContent = `Quotes verified: ${value.stats.quotes_verified} of ${value.stats.quotes_checked}`;
  $("#disclaimer").textContent = value.disclaimer;
  $("#translation-note").hidden = !translation;

  const container = $("#disclosures");
  container.replaceChildren();
  for (const item of value.disclosures) {
    const article = document.createElement("article");
    article.className = "disclosure";
    const heading = document.createElement("h3");
    heading.textContent = CATEGORY_LABELS[item.category];
    const badge = document.createElement("span");
    badge.className = `badge ${item.status}`;
    badge.textContent = item.status.replace("_", " ");
    const summary = document.createElement("p");
    summary.textContent = translation?.summaries.get(item.category) || item.summary;
    const quote = document.createElement("blockquote");
    quote.textContent = item.evidence || "The policy doesn’t say.";
    const verification = document.createElement("span");
    verification.className = item.evidence_verified === false ? "unverified" : "verified";
    verification.textContent = item.evidence_verified === null
      ? ""
      : item.evidence_verified
        ? "Quote found in policy"
        : "Quote not found in policy. Treat this summary with caution.";
    article.append(heading, badge, summary, quote, verification);
    container.append(article);
  }
  renderPolicy(value);
}

function renderPolicy(value) {
  const preview = $("#policy-preview");
  preview.replaceChildren();
  const spans = value.disclosures
    .filter((item) => item.span)
    .map((item) => ({ start: item.span[0], end: item.span[1] }))
    .sort((left, right) => left.start - right.start);
  let position = 0;
  for (const span of spans) {
    if (span.start < position) continue;
    preview.append(document.createTextNode(value.policy_text.slice(position, span.start)));
    const mark = document.createElement("mark");
    mark.textContent = value.policy_text.slice(span.start, span.end);
    preview.append(mark);
    position = span.end;
  }
  preview.append(document.createTextNode(value.policy_text.slice(position)));
}

function showError(message) {
  $("#error").textContent = message;
  $("#error").hidden = !message;
}
