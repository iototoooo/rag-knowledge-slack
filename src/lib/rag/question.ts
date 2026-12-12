import { z } from "zod";

export const MAX_QUESTION_CHARS = 500;

/** Slack の装飾 (<@U123>, <#C123|name>, <!here>, <https://...|label>) を除去 */
export function stripSlackMarkup(text: string): string {
  return text
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, " ")
    .replace(/<#[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, name: string | undefined) => (name ? `#${name}` : " "))
    .replace(/<![^>]*>/g, " ")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const questionSchema = z
  .string()
  .transform((s) => stripSlackMarkup(s).normalize("NFKC").replace(/\s+/g, " ").trim())
  .pipe(
    z
      .string()
      .min(2, "質問が短すぎます")
      .max(MAX_QUESTION_CHARS, `質問は${MAX_QUESTION_CHARS}文字以内にしてください`)
      .refine((s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s), "制御文字は使用できません"),
  );

export type QuestionResult = { ok: true; question: string } | { ok: false; error: string };

export function validateQuestion(raw: unknown): QuestionResult {
  const r = questionSchema.safeParse(raw);
  return r.success ? { ok: true, question: r.data } : { ok: false, error: r.error.issues[0]?.message ?? "invalid" };
}
