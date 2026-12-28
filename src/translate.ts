/*
 * Automatic translator (DeepL, or a LibreTranslate server). The API key stays
 * on the server. The name "SY Chat" is never translated.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response, NextFunction, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";

/* Names that are never translated. */
const BRAND = /SY[ -]?Chat|Sigui Yohan/gi;

const LANGUAGES = ["en", "fr", "es", "de", "it", "pt", "nl", "pl", "ru", "uk", "tr", "ar", "zh", "ja", "ko"] as const;

const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const unescapeXml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/gi, "'")
    .replace(/&amp;/g, "&");

export const protect = (text: string) =>
  escapeXml(text).replace(BRAND, (brand) => `<span translate="no">${brand}</span>`);

export const restore = (text: string) =>
  unescapeXml(text.replace(/<span translate="no">([\s\S]*?)<\/span>/g, "$1"));

/* Interface texts of index.html: the only ones translated before login. */
function interfaceTexts(): Set<string> {
  /* The password button is created by the browser script. */
  const found = new Set<string>(["Show password", "Hide password"]);

  try {
    const html = readFileSync(join(process.cwd(), "public", "index.html"), "utf8")
      .replace(/<(script|style|svg)[\s\S]*?<\/\1>/g, "");

    for (const match of html.matchAll(/>([^<>]+)<|(?:placeholder|title)="([^"]+)"/g)) {
      const text = unescapeXml(match[1] ?? match[2] ?? "").trim();
      if (text) found.add(text);
    }
  } catch {
    /* without the list, anonymous translation is simply refused */
  }

  return found;
}

export function registerTranslate(
  app: Express,
  requireCsrf: (req: Request, res: Response, next: NextFunction) => unknown,
) {
  const deeplKey = (process.env.DEEPL_API_KEY ?? "").trim();
  const libreUrl = (process.env.LIBRETRANSLATE_URL ?? "").trim().replace(/\/+$/, "");
  const libreKey = (process.env.LIBRETRANSLATE_API_KEY ?? "").trim();
  const enabled = Boolean(deeplKey || libreUrl);
  const publicTexts = interfaceTexts();
  const cache = new Map<string, string>();

  async function callProvider(texts: string[], target: string): Promise<string[]> {
    const signal = AbortSignal.timeout(10_000);
    const response = deeplKey
      ? await fetch(`https://${deeplKey.endsWith(":fx") ? "api-free" : "api"}.deepl.com/v2/translate`, {
          method: "POST",
          signal,
          headers: {
            authorization: `DeepL-Auth-Key ${deeplKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            text: texts.map(protect),
            target_lang: target === "en" ? "EN-US" : target === "pt" ? "PT-PT" : target.toUpperCase(),
            tag_handling: "html",
          }),
        })
      : await fetch(`${libreUrl}/translate`, {
          method: "POST",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            q: texts.map(protect),
            source: "auto",
            target,
            format: "html",
            api_key: libreKey || undefined,
          }),
        });

    if (!response.ok) {
      throw new Error(`translation provider answered ${response.status}`);
    }

    const data: any = await response.json();
    const out: unknown[] = deeplKey
      ? data.translations?.map((t: any) => t.text)
      : data.translatedText;

    if (!Array.isArray(out) || out.length !== texts.length) {
      throw new Error("unexpected answer from the translation provider");
    }

    return out.map((value) => restore(String(value)));
  }

  app.get("/api/translate/config", (_req, res) => {
    res.json({ enabled, languages: LANGUAGES });
  });

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });

  app.post("/api/translate", limiter, requireCsrf as RequestHandler, async (req, res) => {
    const parsed = z
      .object({
        texts: z.array(z.string().min(1).max(2000)).min(1).max(40),
        target: z.enum(LANGUAGES),
      })
      .safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid translation request." });
    }

    if (!enabled) {
      return res.status(503).json({ error: "The translator is not configured." });
    }

    const { texts, target } = parsed.data;

    if (!req.session.userId && !texts.every((text) => publicTexts.has(text))) {
      return res.status(401).json({ error: "Authentication required." });
    }

    const missing = [...new Set(texts)].filter((text) => !cache.has(`${target}\n${text}`));

    try {
      const fresh = missing.length ? await callProvider(missing, target) : [];
      const answers = new Map(missing.map((text, i) => [text, fresh[i] as string]));
      const translations = texts.map((text) => answers.get(text) ?? cache.get(`${target}\n${text}`) ?? text);

      for (const [text, value] of answers) {
        if (cache.size >= 5000) cache.delete(cache.keys().next().value as string);
        cache.set(`${target}\n${text}`, value);
      }

      res.json({ translations });
    } catch (error) {
      console.warn(`[translate] ${error instanceof Error ? error.message : error}`);
      res.status(502).json({ error: "Translation is not available right now." });
    }
  });
}
