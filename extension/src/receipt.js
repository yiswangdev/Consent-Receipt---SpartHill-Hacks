export const CATEGORIES = [
  "data_collection",
  "data_usage",
  "data_sharing",
  "user_rights",
  "data_retention",
];

export const CATEGORY_LABELS = {
  data_collection: "What they collect",
  data_usage: "How they use it",
  data_sharing: "Who they share it with",
  user_rights: "Your rights",
  data_retention: "How long they keep it",
};

export const DISCLAIMER =
  "This is an AI-assisted disclosure review, not legal advice or a legal certification. " +
  "Verified means the quoted text exists in the policy; it does not guarantee the summary " +
  "interprets it correctly. Read the highlighted passages yourself.";

const STATUS_RANK = { not_found: 0, unclear: 1, disclosed: 2 };
const QUOTE_TRANSLATION = {
  "\u2019": "'",
  "\u2018": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u00a0": " ",
};

export function splitPolicy(policyText, maxChars = 6000) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError("maxChars must be a positive integer.");
  }

  const chunks = [];
  let start = 0;
  while (start < policyText.length) {
    let end = Math.min(start + maxChars, policyText.length);
    if (end < policyText.length) {
      const region = policyText.slice(start, end);
      const midpoint = Math.floor(maxChars / 2);
      const breaks = [...region.matchAll(/\n{2,}|(?<=[.!?])\s+/g)];
      const semanticBreak = breaks.length ? breaks[breaks.length - 1].index + breaks[breaks.length - 1][0].length : 0;
      if (semanticBreak >= midpoint) {
        end = start + semanticBreak;
      } else {
        const whitespace = [...region.matchAll(/\s+/g)];
        const fallback = whitespace.length ? whitespace[whitespace.length - 1].index + whitespace[whitespace.length - 1][0].length : 0;
        end = fallback > 0 ? start + fallback : end;
      }
    }
    chunks.push(policyText.slice(start, end));
    start = end;
  }
  return chunks;
}

export function findEvidence(policyText, evidence) {
  const quote = String(evidence || "")
    .replace(/[\u2019\u2018\u201c\u201d\u00a0]/g, (char) => QUOTE_TRANSLATION[char])
    .trim()
    .replace(/^["']|["']$/g, "");
  if (quote.length < 12) return null;

  const pattern = quote.split(/\s+/).map(escapeRegExp).join("\\s+");
  const match = new RegExp(pattern, "i").exec(
    policyText.replace(/[\u2019\u2018\u201c\u201d\u00a0]/g, (char) => QUOTE_TRANSLATION[char]),
  );
  return match ? [match.index, match.index + match[0].length] : null;
}

export async function buildReceipt(policyText, analysis, model) {
  const byCategory = new Map((analysis.disclosures || []).map((item) => [item.category, item]));
  const disclosures = CATEGORIES.map((category) => {
    const item = byCategory.get(category);
    if (!item) {
      return {
        category,
        summary: "The analysis returned nothing for this category.",
        evidence: "",
        status: "not_found",
        evidence_verified: null,
        span: null,
      };
    }
    const span = item.evidence ? findEvidence(policyText, item.evidence) : null;
    return {
      ...item,
      evidence_verified: item.evidence ? span !== null : null,
      span,
    };
  });
  const checked = disclosures.filter((item) => item.evidence_verified !== null);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(policyText));
  const policySha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  return {
    company: analysis.company || "Unknown",
    overview: analysis.overview || "",
    generated_at: new Date().toISOString(),
    policy_sha256: policySha256,
    model,
    disclosures,
    stats: {
      quotes_checked: checked.length,
      quotes_verified: checked.filter((item) => item.evidence_verified).length,
    },
    disclaimer: DISCLAIMER,
    policy_text: policyText,
  };
}

export function mergeAnalyses(previous, current) {
  const first = new Map((previous?.disclosures || []).map((item) => [item.category, item]));
  const next = new Map((current.disclosures || []).map((item) => [item.category, item]));
  const disclosures = CATEGORIES.map((category) => {
    const candidates = [first.get(category), next.get(category)].filter(Boolean);
    if (candidates.length === 0) {
      return { category, summary: "The policy says nothing about this category.", evidence: "", status: "not_found" };
    }
    return candidates.reduce((best, candidate) =>
      STATUS_RANK[candidate.status] > STATUS_RANK[best.status] ? candidate : best);
  });

  return {
    company: previous?.company && previous.company !== "Unknown" ? previous.company : current.company || "Unknown",
    overview: previous?.overview || current.overview || "",
    disclosures,
  };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
