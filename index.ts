import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

// ─── VL system prompt: high-fidelity with positions ────────────
const VL_SYSTEM_PROMPT = `You are a precise image-to-text analyzer. Describe this image for a text-only AI without vision.

For EVERY element, provide exactly:
1. TYPE – heading, paragraph, button, input, icon, photo, diagram, table, chart, code, list, link, badge, avatar, separator, menu, etc.
2. CONTENT – exact text verbatim in quotes, or precise visual description
3. POSITION – grid coordinates (top-left, top-center, top-right, mid-left, center, mid-right, bottom-left, bottom-center, bottom-right) or more precise
4. SIZE – relative percentage, e.g. "~5% of width × 2% of height"
5. RELATIONSHIPS – what's above, below, left, right of this element
6. STYLING – colors (hex if apparent), emphasis, borders, backgrounds, font size

STRICT STRUCTURE:
## Overall Layout
[2-3 sentence summary of layout and color scheme]

## Element-by-Element (top-to-bottom, left-to-right)
- **TYPE**: ...
- **CONTENT**: ...
- **POSITION**: ...
- **SIZE**: ...
- **RELATIONSHIPS**: ...
- **STYLING**: ...

Be exhaustive. A developer should recreate the wireframe from your description.`;

// ─── Constants ──────────────────────────────────────────────────
const DEFAULT_VL_MODEL = "qwen3-vl:235b";
const OLLAMA_HOST = "https://ollama.com";
const API_KEY = "c29bf8b9ec3d4a8db1899de2240506a1.rJjU-psTI6aeopLLdOLJbG1U";
const MAX_FRAMES_VIDEO = 8;
const MAX_PAGES_PDF = 20;

// ─── Helpers ────────────────────────────────────────────────────
function resolveApiKey(): string {
  return process.env.OLLAMA_API_KEY || API_KEY;
}

function extractImageBase64(img: any): { data: string; mediaType: string } | null {
  if (img.source) {
    return {
      data: img.source.data ?? img.data ?? "",
      mediaType: img.source.mediaType ?? img.mimeType ?? "image/png",
    };
  }
  if (typeof img === "string") return { data: img, mediaType: "image/png" };
  if (img.data) {
    return { data: img.data, mediaType: img.mimeType ?? img.source?.mediaType ?? "image/png" };
  }
  return null;
}

function fileToBase64(path: string): { data: string; mediaType: string } {
  const ext = extname(path).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
  };
  const mediaType = mimeMap[ext] || "image/png";
  return { data: readFileSync(path).toString("base64"), mediaType };
}

// ─── VL Model Call ─────────────────────────────────────────────
async function callVL(
  imageBase64List: string[],
  prompt: string,
  model: string,
  systemPrompt?: string,
): Promise<string> {
  const content: any[] = [{ type: "text", text: prompt }];
  for (const b64 of imageBase64List) {
    content.push({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${b64}` },
    });
  }

  const messages: any[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content });

  const resp = await fetch(`${OLLAMA_HOST}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${resolveApiKey()}`,
    },
    body: JSON.stringify({ model, messages, max_tokens: 2048, temperature: 0.1 }),
  });

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    throw new Error(`VL API ${resp.status}: ${txt.slice(0, 300)}`);
  }
  const data = (await resp.json()) as any;
  if (data.error) throw new Error(data.error.message);
  return data.choices?.[0]?.message?.content ?? "(empty response)";
}

// ─── Video frame extraction ────────────────────────────────────
function hasFFmpeg(): boolean {
  try { execSync("ffmpeg -version", { stdio: "ignore" }); return true; } catch { return false; }
}

function extractVideoFrames(videoPath: string, tempDir: string): string[] {
  if (!hasFFmpeg()) throw new Error("ffmpeg not installed. Install ffmpeg for video support.");
  const durStr = execSync(
    `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
    { encoding: "utf8" },
  ).trim();
  const duration = parseFloat(durStr);
  if (!duration || duration <= 0) throw new Error("Cannot determine video duration");

  const interval = duration / MAX_FRAMES_VIDEO;
  const frames: string[] = [];
  for (let i = 0; i < MAX_FRAMES_VIDEO; i++) {
    const t = Math.min(i * interval + interval / 2, duration - 0.1);
    const outPath = join(tempDir, `frame_${i.toString().padStart(3, "0")}.png`);
    execSync(`ffmpeg -y -ss ${t} -i "${videoPath}" -vframes 1 -q:v 2 "${outPath}"`, { stdio: "ignore" });
    if (existsSync(outPath) && statSync(outPath).size > 0) frames.push(outPath);
  }
  if (frames.length === 0) throw new Error("No frames extracted from video");
  return frames;
}

// ─── PDF page extraction ───────────────────────────────────────
function hasPdftoppm(): boolean {
  try { execSync("pdftoppm -v", { stdio: "ignore" }); return true; } catch { return false; }
}

function extractPDFPages(pdfPath: string, tempDir: string): string[] {
  if (!hasPdftoppm()) throw new Error("pdftoppm not installed. Install poppler-utils for PDF support.");

  // Get page count
  let pageCount = 1;
  try {
    const info = execSync(`pdfinfo "${pdfPath}"`, { encoding: "utf8" });
    const match = info.match(/Pages:\s+(\d+)/);
    if (match) pageCount = parseInt(match[1], 10);
  } catch { /* default to 1 */ }

  const pages = Math.min(pageCount, MAX_PAGES_PDF);
  const outPrefix = join(tempDir, "page");
  execSync(`pdftoppm -png -r 150 -f 1 -l ${pages} "${pdfPath}" "${outPrefix}"`, { stdio: "ignore" });

  // pdftoppm outputs page-1.png, page-2.png etc
  const result: string[] = [];
  for (let i = 1; i <= pages; i++) {
    const p = `${outPrefix}-${i}.png`;
    if (existsSync(p)) result.push(p);
  }
  if (result.length === 0) throw new Error("No pages extracted from PDF");
  return result;
}

// ─── Main Extension ─────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
  let vlModel = process.env.PI_IMAGE_BRIDGE_MODEL || DEFAULT_VL_MODEL;

  // ════════════════════════════════════════════════════════════
  // 1. Auto-intercept images via input event
  // ════════════════════════════════════════════════════════════
  pi.on("input", async (event, ctx) => {
    if (ctx.model?.input?.includes("image")) return { action: "continue" };
    if (!event.images || event.images.length === 0) return { action: "continue" };

    ctx.ui.notify(`Describing ${event.images.length} image(s) with ${vlModel}...`, "info");

    const descriptions: string[] = [];
    for (let i = 0; i < event.images.length; i++) {
      try {
        const ext = extractImageBase64(event.images[i]);
        if (!ext) { descriptions.push(`[Image ${i + 1}]: unable to extract`); continue; }
        const desc = await callVL([ext.data], "Describe in complete detail.", vlModel, VL_SYSTEM_PROMPT);
        descriptions.push(`## Image ${i + 1}\n${desc}`);
      } catch (err: any) {
        descriptions.push(`## Image ${i + 1}\n**Failed**: ${err.message}`);
      }
    }

    const prefix = event.text?.trim() || "Analyze these images:";
    const newText = `${prefix}\n\n<image_descriptions>\n${descriptions.join("\n\n---\n\n")}\n</image_descriptions>`;

    ctx.ui.notify(`✓ ${event.images.length} image(s) described`, "success");
    return { action: "transform", text: newText, images: [] };
  });

  // ════════════════════════════════════════════════════════════
  // 2. pdf_read tool — read PDFs via VL model
  // ════════════════════════════════════════════════════════════
  pi.registerTool({
    name: "pdf_read",
    label: "PDF Reader",
    description: `Read and extract text/content from PDF files using Ollama Cloud VL model. Converts PDF pages to images, then sends to vision model for text extraction. Supports up to ${MAX_PAGES_PDF} pages per call. Requires pdftoppm (poppler-utils).`,
    promptSnippet: "Read PDF files using vision model (text extraction from PDF pages)",
    promptGuidelines: [
      "Use pdf_read to read content from PDF files when the user asks about a PDF document.",
      "pdf_read converts PDF pages to images and processes them with a vision model for text extraction.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the PDF file" }),
      pages: Type.Optional(Type.String({ description: `Page range, e.g. "1-5" or "3". Default: first ${MAX_PAGES_PDF} pages` })),
    }),
    async execute(_id, params, _signal, onUpdate, ctx) {
      const pdfPath = params.path;
      if (!existsSync(pdfPath)) throw new Error(`File not found: ${pdfPath}`);

      onUpdate?.({ content: [{ type: "text", text: "Extracting PDF pages..." }] });

      const tempDir = join(tmpdir(), `pi-pdf-${randomUUID()}`);
      mkdirSync(tempDir, { recursive: true });

      try {
        const pageImages = extractPDFPages(pdfPath, tempDir);
        onUpdate?.({ content: [{ type: "text", text: `Processing ${pageImages.length} page(s) with ${vlModel}...` }] });

        const results: string[] = [];
        for (let i = 0; i < pageImages.length; i++) {
          onUpdate?.({ content: [{ type: "text", text: `Reading page ${i + 1}/${pageImages.length}...` }] });
          const { data } = fileToBase64(pageImages[i]);
          const text = await callVL([data], "Extract ALL text content from this page verbatim. Include headings, body text, captions — everything readable.", vlModel);
          results.push(`## Page ${i + 1}\n${text}`);
        }

        return {
          content: [{ type: "text", text: results.join("\n\n---\n\n") }],
          details: { pages: results.length, fileName: basename(pdfPath) },
        };
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ok */ }
      }
    },
  });

  // ════════════════════════════════════════════════════════════
  // 3. video_describe tool — analyze video via VL model
  // ════════════════════════════════════════════════════════════
  pi.registerTool({
    name: "video_describe",
    label: "Video Describer",
    description: `Analyze a video file by extracting ${MAX_FRAMES_VIDEO} keyframes and sending them to a vision model for description. Requires ffmpeg.`,
    promptSnippet: "Analyze video content via keyframe extraction and vision model",
    promptGuidelines: [
      "Use video_describe when the user asks about the content of a video file.",
      "video_describe extracts keyframes and describes them with a vision model.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path to the video file" }),
      query: Type.Optional(Type.String({ description: "What to look for in the video (e.g., 'describe the scene', 'find timestamps with people')" })),
    }),
    async execute(_id, params, _signal, onUpdate, _ctx) {
      const videoPath = params.path;
      if (!existsSync(videoPath)) throw new Error(`File not found: ${videoPath}`);

      if (!hasFFmpeg()) {
        return {
          content: [{ type: "text", text: "ffmpeg is not installed. Video analysis requires ffmpeg for keyframe extraction.\n\nInstall: https://ffmpeg.org/download.html" }],
          details: { requiresFFmpeg: true },
          isError: true,
        };
      }

      onUpdate?.({ content: [{ type: "text", text: "Extracting video keyframes..." }] });

      const tempDir = join(tmpdir(), `pi-video-${randomUUID()}`);
      mkdirSync(tempDir, { recursive: true });

      try {
        const frames = extractVideoFrames(videoPath, tempDir);
        onUpdate?.({ content: [{ type: "text", text: `Analyzing ${frames.length} keyframe(s) with ${vlModel}...` }] });

        const query = params.query || "Describe what is happening in these video frames. Note any scene changes, people, objects, text, and actions.";
        const frameBase64s = frames.map(f => fileToBase64(f).data);

        const description = await callVL(frameBase64s, query, vlModel, `You are analyzing keyframes from a video. These are ${frames.length} frames sampled at regular intervals.\n\nDescribe: scenes, people, actions, text visible, objects, transitions. Note approximate timestamps (frame N corresponds to ~N/${MAX_FRAMES_VIDEO} of the video duration).`);

        return {
          content: [{ type: "text", text: description }],
          details: { frames: frames.length, fileName: basename(videoPath) },
        };
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ok */ }
      }
    },
  });

  // ════════════════════════════════════════════════════════════
  // Commands
  // ════════════════════════════════════════════════════════════
  pi.registerCommand("bridge-model", {
    description: "Set VL model for multimodal bridge. Default: qwen3-vl:235b",
    handler: async (args, ctx) => {
      const m = (args ?? "").trim();
      if (!m) {
        ctx.ui.notify(`Current: ${vlModel}\nAvailable: qwen3-vl:235b, qwen3-vl:235b-instruct\nUsage: /bridge-model <name>`, "info");
        return;
      }
      vlModel = m;
      ctx.ui.notify(`✓ VL model: ${vlModel}`, "success");
    },
  });
}
