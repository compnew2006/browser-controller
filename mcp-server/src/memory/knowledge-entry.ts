import { z } from 'zod';

/** Detection is best effort: passing validation does not prove text has no secret. */
const suspicious = /(?:password|passwd|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|authorization|cookie|account[_ -]?id|user[_ -]?id|full[_ -]?name|اسم\s+(?:الموظف|الشخص|المستخدم))\s*[:=：]\s*\S+/iu;
const emailAddress = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/iu;
const unsafeControl = /[\p{Cc}\p{Cf}]/u;

function containsCardNumber(value: string): boolean {
  for (const match of value.matchAll(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/gu)) {
    const digits = match[0].replace(/\D/gu, '');
    if (digits.length < 13 || digits.length > 19) continue;
    let sum = 0;
    for (let index = 0; index < digits.length; index += 1) {
      let digit = Number(digits[digits.length - 1 - index]);
      if (index % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
      sum += digit;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}
export const knowledgeTimestampSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u)
  .refine((value) => {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
  });

function safeText(value: string): boolean {
  if (unsafeControl.test(value) || suspicious.test(value) || emailAddress.test(value) || containsCardNumber(value)) return false;
  for (const match of value.matchAll(/https?:\/\/[^\s]+/giu)) {
    try {
      const url = new URL(match[0]);
      if (url.username || url.password || url.search || url.hash) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function safeReference(value: string): boolean {
  if (!safeText(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export const knowledgeEntrySchema = z.object({
  id: z.string().uuid(),
  category: z.enum(['site', 'role', 'function', 'problem', 'change', 'test']),
  subject: z.string().min(1).max(160).refine(safeText),
  body: z.string().min(1).refine(safeText),
  source: z.enum(['owner_statement', 'direct_observation', 'historical_record', 'task_summary']),
  attestation: z.enum(['corroborated', 'declared']),
  sourceReference: z.string().max(512).refine(safeReference).optional(),
  observedAt: knowledgeTimestampSchema.nullable(),
  lastVerifiedAt: knowledgeTimestampSchema.nullable(),
  createdAt: knowledgeTimestampSchema,
  updatedAt: knowledgeTimestampSchema,
  status: z.enum(['unverified', 'verified_at_time', 'historical', 'needs_recheck']),
  execution: z.enum(['planned', 'performed', 'unknown', 'not_applicable']),
  testOutcome: z.enum(['not_run', 'passed', 'failed', 'unknown', 'not_applicable']),
  relatedIds: z.array(z.string().uuid()).max(100),
}).strict().superRefine((entry, context) => {
  if (Buffer.byteLength(JSON.stringify(entry), 'utf8') > 2048) {
    context.addIssue({ code: 'custom', message: 'Entry exceeds size limit' });
  }
  if ((entry.status === 'verified_at_time' || entry.testOutcome === 'passed' || entry.testOutcome === 'failed')
      && (entry.lastVerifiedAt === null || entry.attestation !== 'corroborated' || !entry.sourceReference)) {
    context.addIssue({ code: 'custom', message: 'Verified result requires evidence and verification time' });
  }
});
