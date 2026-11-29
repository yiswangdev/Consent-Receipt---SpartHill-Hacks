import assert from "node:assert/strict";
import test from "node:test";
import { buildReceipt, CATEGORIES, findEvidence, mergeAnalyses, splitPolicy } from "../src/receipt.js";
import {
  ANALYSIS_RESPONSE_FORMAT,
  checkWebGPUAdapter,
  formatError,
  mergeChunkAnalyses,
  TRANSLATION_RESPONSE_FORMAT,
} from "../src/analyzer.js";
import {
  isPolicyCandidate,
  isModelDownloadHost,
  AUTO_SCAN_CHAR_LIMIT,
  MANUAL_SCAN_CHAR_LIMIT,
} from "../src/page-detection.js";

test("evidence matching ignores case, whitespace, and curly quote differences", () => {
  const policy = "We collect your name,\n email, and location to provide this service.";
  const span = findEvidence(policy, "we collect your name, email, and location to provide this service.");
  assert.deepEqual(span, [0, policy.length]);
  assert.equal(findEvidence(policy, "We collect data"), null);
});

test("receipt always orders all categories and only verifies found quotes", async () => {
  const policy = "We retain personal data for 30 days before deleting it.";
  const receipt = await buildReceipt(policy, {
    company: "Example",
    overview: "A sample policy.",
    disclosures: [{
      category: "data_retention",
      summary: "Data is kept for 30 days.",
      evidence: "We retain personal data for 30 days before deleting it.",
      status: "disclosed",
    }],
  }, "test/model");
  assert.deepEqual(receipt.disclosures.map((item) => item.category), CATEGORIES);
  assert.deepEqual(receipt.disclosures[4].span, [0, policy.length]);
  assert.equal(receipt.stats.quotes_verified, 1);
  assert.equal(receipt.disclosures[0].status, "not_found");
  assert.match(receipt.policy_sha256, /^[a-f0-9]{64}$/);
});

test("policy splitting preserves every character and uses bounded chunks", () => {
  const policy = `${"First sentence. ".repeat(120)}\n\n${"Second paragraph. ".repeat(100)}`;
  const chunks = splitPolicy(policy, 700);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 700));
  assert.equal(chunks.join(""), policy);
});

test("merging keeps the strongest disclosure and its verifiable evidence", () => {
  const previous = {
    company: "Example",
    overview: "An overview.",
    disclosures: [{ category: "data_sharing", summary: "Sharing is unclear.", evidence: "We may share information.", status: "unclear" }],
  };
  const current = {
    company: "Unknown",
    overview: "Later overview.",
    disclosures: [{ category: "data_sharing", summary: "They do not sell it.", evidence: "We do not sell your personal information.", status: "disclosed" }],
  };
  const merged = mergeAnalyses(previous, current);
  assert.equal(merged.company, "Example");
  assert.equal(merged.disclosures.find((item) => item.category === "data_sharing").status, "disclosed");
  assert.equal(merged.disclosures.find((item) => item.category === "data_sharing").evidence, "We do not sell your personal information.");
});

test("chunk merging combines useful details but only keeps evidence from analyzed chunks", () => {
  const previous = {
    company: "Example",
    overview: "The policy collects email.",
    disclosures: [{
      category: "data_collection",
      summary: "The policy collects email.",
      evidence: "We collect your email address.",
      status: "disclosed",
    }],
  };
  const current = {
    company: "Unknown",
    overview: "The policy collects location.",
    disclosures: [{
      category: "data_collection",
      summary: "The policy collects location.",
      evidence: "We collect your location data.",
      status: "disclosed",
    }],
  };
  const combined = {
    company: "Unknown",
    overview: "The policy collects email and location.",
    disclosures: [{
      category: "data_collection",
      summary: "The policy collects email and location.",
      evidence: "We collect email and location.",
      status: "unclear",
    }],
  };

  const result = mergeChunkAnalyses(previous, current, combined);
  const collection = result.disclosures.find((item) => item.category === "data_collection");
  assert.equal(collection.summary, "The policy collects email and location.");
  assert.equal(collection.evidence, "We collect your email address.");
  assert.equal(collection.status, "disclosed");
  assert.equal(result.company, "Example");
});

test("automatic detection recognizes policy pages without treating footer links as policies", () => {
  const longText = "This page explains how we collect personal data and your rights. ".repeat(50);
  assert.equal(isPolicyCandidate({
    url: "https://example.com/privacy",
    title: "About",
    headings: ["About us"],
    text: longText,
  }), true);
  assert.equal(isPolicyCandidate({
    url: "https://example.com/",
    title: "Welcome",
    headings: ["Home"],
    text: `Welcome to our site. Privacy Policy Terms of Service. ${"General news content. ".repeat(100)}`,
  }), false);
  assert.equal(isPolicyCandidate({
    url: "https://policies.google.com/terms?hl=en",
    title: "Google Terms of Service",
    headings: ["Terms of Service"],
    text: longText,
  }), true);
  assert.equal(AUTO_SCAN_CHAR_LIMIT < MANUAL_SCAN_CHAR_LIMIT, true);
});

test("model-download hosts are excluded from automatic page scanning", () => {
  assert.equal(isModelDownloadHost("huggingface.co"), true);
  assert.equal(isModelDownloadHost("cdn-lfs.huggingface.co"), true);
  assert.equal(isModelDownloadHost("raw.githubusercontent.com"), true);
  assert.equal(isModelDownloadHost("example.com"), false);
});

test("model errors preserve WebLLM worker string rejections", () => {
  assert.equal(formatError("Failed to fetch model weights."), "Failed to fetch model weights.");
  assert.equal(formatError(new Error("GPU device lost")), "GPU device lost");
  assert.match(formatError(undefined), /no error details/i);
});

test("WebGPU adapter preflight requests high-performance and explains unavailable adapters", async () => {
  let requestedOptions;
  await checkWebGPUAdapter({
    requestAdapter: async (options) => {
      requestedOptions = options;
      return {};
    },
  });
  assert.deepEqual(requestedOptions, { powerPreference: "high-performance" });

  await assert.rejects(
    checkWebGPUAdapter({ requestAdapter: async () => null }),
    /edge:\/\/settings\/system.*edge:\/\/gpu/,
  );
  await assert.rejects(
    checkWebGPUAdapter({ requestAdapter: async () => { throw new Error("GPU is blocked"); } }),
    /GPU is blocked.*edge:\/\/gpu/,
  );
});

test("WebLLM JSON response formats include schemas for analysis and translation", () => {
  const analysisSchema = JSON.parse(ANALYSIS_RESPONSE_FORMAT.schema);
  const translationSchema = JSON.parse(TRANSLATION_RESPONSE_FORMAT.schema);
  assert.deepEqual(analysisSchema.required, ["company", "overview", "disclosures"]);
  assert.deepEqual(
    analysisSchema.properties.disclosures.items.properties.category.enum,
    CATEGORIES,
  );
  assert.deepEqual(translationSchema.required, ["overview", "disclosures"]);
  assert.deepEqual(
    translationSchema.properties.disclosures.items.properties.category.enum,
    CATEGORIES,
  );
});
