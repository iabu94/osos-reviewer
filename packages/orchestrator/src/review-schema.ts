import type { ReviewFinding, ReviewReport } from "@osos-reviewer/shared";
import { z } from "zod";

const findingCategoryEnum = z.enum([
  "integration",
  "reusability",
  "symbol_impact",
  "coding_standard",
  "other",
]);

const findingSeverityEnum = z.enum([
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

const findingConfidenceEnum = z.enum(["confirmed", "potential"]);

const nullableLineNumber = z.number().nullable();

export const reviewFindingSchema: z.ZodType<ReviewFinding> = z.object({
  category: findingCategoryEnum,
  severity: findingSeverityEnum,
  confidence: findingConfidenceEnum,
  title: z.string().min(1),
  description: z.string().min(1),
  evidence: z.string().min(1),
  repo: z.string().optional(),
  filePath: z.string().optional(),
  lineStart: nullableLineNumber.optional(),
  lineEnd: nullableLineNumber.optional(),
  relatedSymbol: z.string().optional(),
  relatedStandard: z.string().optional(),
  suggestedAction: z.string().optional(),
});

export const reviewReportSchema: z.ZodType<ReviewReport> = z.object({
  summary: z.string().min(1),
  findings: z.array(reviewFindingSchema),
});

const FINDING_CATEGORY_VALUES = [
  "integration",
  "reusability",
  "symbol_impact",
  "coding_standard",
  "other",
] as const;

const FINDING_SEVERITY_VALUES = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
] as const;

const FINDING_CONFIDENCE_VALUES = ["confirmed", "potential"] as const;

const reviewFindingJsonSchema = {
  type: "object",
  required: [
    "category",
    "severity",
    "confidence",
    "title",
    "description",
    "evidence",
  ],
  additionalProperties: false,
  properties: {
    category: { type: "string", enum: [...FINDING_CATEGORY_VALUES] },
    severity: { type: "string", enum: [...FINDING_SEVERITY_VALUES] },
    confidence: { type: "string", enum: [...FINDING_CONFIDENCE_VALUES] },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    evidence: { type: "string", minLength: 1 },
    repo: { type: "string" },
    filePath: { type: "string" },
    lineStart: { type: ["number", "null"] },
    lineEnd: { type: ["number", "null"] },
    relatedSymbol: { type: "string" },
    relatedStandard: { type: "string" },
    suggestedAction: { type: "string" },
  },
} as const;

export const REVIEW_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["summary", "findings"],
  additionalProperties: false,
  properties: {
    summary: { type: "string", minLength: 1 },
    findings: {
      type: "array",
      items: reviewFindingJsonSchema,
    },
  },
} as const;

/**
 * Output schema of the large-review merge call: the review report plus
 * `duplicateGroups`, groups of existing finding ids (F1, F2, ...) that share one root cause.
 */
export const MERGE_OUTPUT_JSON_SCHEMA = {
  type: "object",
  required: ["summary", "findings", "duplicateGroups"],
  additionalProperties: false,
  properties: {
    ...REVIEW_OUTPUT_JSON_SCHEMA.properties,
    duplicateGroups: {
      type: "array",
      items: { type: "array", items: { type: "string" } },
    },
  },
} as const;

/** `duplicateGroups` from a merge call's structured output; [] when absent or malformed. */
export function parseDuplicateGroups(structuredOutput: unknown): string[][] {
  const groups = (structuredOutput as { duplicateGroups?: unknown } | null)?.duplicateGroups;
  if (!Array.isArray(groups)) return [];
  return groups
    .filter((g): g is unknown[] => Array.isArray(g))
    .map((g) => g.filter((id): id is string => typeof id === "string"))
    .filter((g) => g.length >= 2);
}

export function parseReviewReport(input: unknown): ReviewReport {
  return reviewReportSchema.parse(input);
}