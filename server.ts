import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MAX_CONTENT_CHARS = 6000;

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { "User-Agent": "aistudio-build" } },
});

const TITLE_SYSTEM_INSTRUCTION =
  "You generate a single, accurate, compelling page title from the user's note content. " +
  "Capture the exact core topic and intent clearly and vividly, not a generic label. " +
  "Return ONLY the plain title text: 2 to 7 words, title case or natural sentence case, " +
  "no quotation marks, no trailing period, no markdown, no prefixes like 'Title:', and no extra lines.";

function cleanGeneratedTitle(raw: string): string {
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";
  return firstLine
    .replace(/^(?:title\s*:\s*)+/i, "")
    .replace(/^#+\s*/, "")
    .replace(/^[*_"'`“”‘’]+|[*_"'`“”‘’]+$/g, "")
    .replace(/[.!?]+$/, (m) => (m === "!" || m === "?" ? m : ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function getHttpStatus(err: unknown): number {
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.status === "number") return record.status;
    if (typeof record.code === "number") return record.code;
  }
  return 500;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "Failed to generate title.";
}

async function generateTitle(content: string): Promise<string> {
  const trimmed = content.trim().slice(0, MAX_CONTENT_CHARS);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const interaction = await ai.interactions.create(
        {
          model: "gemini-3.5-flash-lite",
          system_instruction: TITLE_SYSTEM_INSTRUCTION,
          input: `Write the best fitting title for this page:\n\n${trimmed}`,
          store: false,
          generation_config: { thinking_level: "minimal" },
        },
        { signal: controller.signal }
      );
      const raw = typeof interaction.output_text === "string" ? interaction.output_text : "";
      return cleanGeneratedTitle(raw);
    } catch (err) {
      lastErr = err;
      const status = getHttpStatus(err);
      const retryable = status === 429 || (status >= 500 && status < 600);
      if (!retryable || attempt === 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 450 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: "64kb" }));

  app.post("/api/title", async (req, res) => {
    const rawContent = req.body?.content;
    if (typeof rawContent !== "string" || !rawContent.trim()) {
      res.status(400).json({ error: "Content is required." });
      return;
    }
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({ error: "GEMINI_API_KEY is not configured." });
      return;
    }
    try {
      const title = await generateTitle(rawContent);
      if (!title) {
        res.status(502).json({ error: "No title was generated." });
        return;
      }
      res.json({ title });
    } catch (err) {
      const status = getHttpStatus(err);
      const httpStatus = status >= 400 && status < 600 ? status : 502;
      console.error("Title generation failed:", getErrorMessage(err));
      res.status(httpStatus).json({ error: getErrorMessage(err) });
    }
  });

  if (process.env.NODE_ENV === "production") {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: "custom",
    });
    app.use(vite.middlewares);
    app.get("*", async (_req, res, next) => {
      try {
        const htmlPath = path.resolve(__dirname, "index.html");
        const html = await fs.promises.readFile(htmlPath, "utf-8");
        res.status(200).set({ "Content-Type": "text/html" }).end(html);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        next(err);
      }
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Server failed to start:", err);
  process.exit(1);
});
