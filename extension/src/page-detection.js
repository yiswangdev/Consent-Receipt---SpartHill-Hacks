export const AUTO_SCAN_CHAR_LIMIT = 30_000;
export const MANUAL_SCAN_CHAR_LIMIT = 60_000;
export const MAX_POLICY_FILE_BYTES = 20 * 1024 * 1024;
const MODEL_DOWNLOAD_HOSTS = ["huggingface.co", "raw.githubusercontent.com"];

const POLICY_LABEL = /\b(?:privacy policy|privacy notice|terms of service|terms of use|terms and conditions|user agreement|data protection policy)\b/i;
const POLICY_PATH = /(?:privacy|terms|legal|data[-_]?protection)/i;
const POLICY_CONTENT = /\b(?:personal information|personal data|we collect|data controller|retention period|your rights)\b/i;

export function isPolicyCandidate({ url, title, headings, text }) {
  if (typeof text !== "string" || text.trim().length < 1_200) return false;
  const headingText = [title, ...(headings || [])].join(" ");
  if (POLICY_LABEL.test(headingText)) return true;

  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (POLICY_PATH.test(path)) return true;

  const openingText = text.slice(0, 8_000);
  return POLICY_LABEL.test(openingText) &&
    POLICY_CONTENT.test(openingText) &&
    text.length >= 2_500;
}

export function isModelDownloadHost(hostname) {
  const normalized = hostname.toLowerCase();
  return MODEL_DOWNLOAD_HOSTS.some((host) => normalized === host || normalized.endsWith(`.${host}`)) ||
    normalized.endsWith(".hf.co");
}
