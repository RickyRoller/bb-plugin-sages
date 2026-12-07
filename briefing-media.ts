import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  BRIEFING_MEDIA_ROUTE,
  type BriefingMedia,
  type BriefingMediaInput,
  type BriefingMediaKind,
} from "./briefing-contract.ts";

export { BRIEFING_MEDIA_ROUTE };

const MEDIA_DIR_NAME = "briefing-media";
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;

interface MediaTypeInfo {
  ext: string;
  mimeType: string;
  kind: BriefingMediaKind;
  maxBytes: number;
}

const EXTENSION_MAP: Record<string, MediaTypeInfo> = {
  ".png": {
    ext: ".png",
    mimeType: "image/png",
    kind: "image",
    maxBytes: MAX_IMAGE_BYTES,
  },
  ".jpg": {
    ext: ".jpg",
    mimeType: "image/jpeg",
    kind: "image",
    maxBytes: MAX_IMAGE_BYTES,
  },
  ".jpeg": {
    ext: ".jpg",
    mimeType: "image/jpeg",
    kind: "image",
    maxBytes: MAX_IMAGE_BYTES,
  },
  ".webp": {
    ext: ".webp",
    mimeType: "image/webp",
    kind: "image",
    maxBytes: MAX_IMAGE_BYTES,
  },
  ".gif": {
    ext: ".gif",
    mimeType: "image/gif",
    kind: "image",
    maxBytes: MAX_IMAGE_BYTES,
  },
  ".mp4": {
    ext: ".mp4",
    mimeType: "video/mp4",
    kind: "video",
    maxBytes: MAX_VIDEO_BYTES,
  },
  ".m4v": {
    ext: ".mp4",
    mimeType: "video/mp4",
    kind: "video",
    maxBytes: MAX_VIDEO_BYTES,
  },
  ".mov": {
    ext: ".mov",
    mimeType: "video/quicktime",
    kind: "video",
    maxBytes: MAX_VIDEO_BYTES,
  },
  ".webm": {
    ext: ".webm",
    mimeType: "video/webm",
    kind: "video",
    maxBytes: MAX_VIDEO_BYTES,
  },
};

const SUPPORTED_EXTENSIONS = Object.keys(EXTENSION_MAP).join(", ");

export function mediaTypeForPath(filePath: string): MediaTypeInfo | null {
  const ext = extname(filePath).toLowerCase();
  return EXTENSION_MAP[ext] ?? null;
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function mimeFromStoredId(mediaId: string): string | null {
  const ext = extname(mediaId).toLowerCase();
  return EXTENSION_MAP[ext]?.mimeType ?? null;
}

function isValidMediaId(mediaId: string): boolean {
  const dot = mediaId.indexOf(".");
  if (dot <= 0) return false;
  const stem = mediaId.slice(0, dot);
  const ext = mediaId.slice(dot);
  return /^[a-f0-9]{16}$/u.test(stem) && EXTENSION_MAP[ext] !== undefined;
}

function parseByteRange(
  header: string | null,
  totalSize: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (header === null || header.trim() === "") return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return "unsatisfiable";
  const rawStart = match[1]!;
  const rawEnd = match[2]!;
  if (rawStart === "" && rawEnd === "") return "unsatisfiable";

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
    if (totalSize === 0) return "unsatisfiable";
    return {
      start: Math.max(0, totalSize - suffix),
      end: totalSize - 1,
    };
  }

  const start = Number(rawStart);
  const end = rawEnd === "" ? totalSize - 1 : Math.min(Number(rawEnd), totalSize - 1);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return "unsatisfiable";
  }
  return { start, end };
}

export class BriefingMediaStore {
  constructor(private readonly getFilesDir: () => string) {}

  private sageDir(sageId: string): string {
    if (!SAFE_SEGMENT.test(sageId)) {
      throw new Error(`Invalid sage id "${sageId}"`);
    }
    return join(this.getFilesDir(), MEDIA_DIR_NAME, sageId);
  }

  /**
   * Copies local screenshots/videos into plugin-owned storage (deduped by
   * sha256 per sage) so thumbnails survive worktree or thread cleanup.
   */
  async ingest(
    sageId: string,
    inputs: readonly BriefingMediaInput[],
    existingMedia: readonly BriefingMedia[] = [],
  ): Promise<BriefingMedia[]> {
    if (inputs.length === 0) return [];
    const targetDir = this.sageDir(sageId);
    await mkdir(targetDir, { recursive: true, mode: 0o700 });

    const stored: BriefingMedia[] = [];
    for (const item of inputs) {
      if (!isAbsolute(item.path)) {
        throw new Error(
          `Briefing media path must be an absolute local path: "${item.path}"`,
        );
      }
      const absPath = resolve(item.path);
      const info = mediaTypeForPath(absPath);
      if (info === null) {
        const name = basename(absPath);
        throw new Error(
          `Unsupported briefing media "${name}". Supported: ${SUPPORTED_EXTENSIONS}`,
        );
      }
      if (item.kind !== undefined && item.kind !== info.kind) {
        throw new Error(
          `Briefing media "${basename(absPath)}" is ${info.kind}, not ${item.kind}`,
        );
      }

      const caption = item.caption?.trim();
      let fileStat;
      try {
        fileStat = await stat(absPath);
      } catch {
        const reused = await this.reuseExisting(targetDir, absPath, existingMedia);
        if (reused !== null) {
          stored.push({
            ...reused,
            ...(caption ? { caption } : {}),
          });
          continue;
        }
        throw new Error(`Briefing media file not found: "${absPath}"`);
      }
      if (!fileStat.isFile()) {
        throw new Error(`Briefing media path is not a file: "${absPath}"`);
      }
      if (fileStat.size === 0) {
        throw new Error(`Briefing media file is empty: "${absPath}"`);
      }
      if (fileStat.size > info.maxBytes) {
        const limitMb = Math.round(info.maxBytes / (1024 * 1024));
        throw new Error(
          `Briefing media "${basename(absPath)}" exceeds ${limitMb} MB limit`,
        );
      }

      const digest = await hashFile(absPath);
      const id = `${digest.slice(0, 16)}${info.ext}`;
      const destination = join(targetDir, id);

      const exists = await stat(destination)
        .then((entry) => entry.isFile() && entry.size === fileStat.size)
        .catch(() => false);
      if (!exists) {
        await copyFile(absPath, destination);
      }

      stored.push({
        id,
        kind: info.kind,
        mimeType: info.mimeType,
        filename: basename(absPath),
        ...(caption ? { caption } : {}),
        sourcePath: absPath,
      });
    }
    return stored;
  }

  private async reuseExisting(
    targetDir: string,
    absPath: string,
    existingMedia: readonly BriefingMedia[],
  ): Promise<BriefingMedia | null> {
    const match = existingMedia.find((entry) => entry.sourcePath === absPath);
    if (match === undefined || !isValidMediaId(match.id)) return null;
    const storedOk = await stat(join(targetDir, match.id))
      .then((entry) => entry.isFile() && entry.size > 0)
      .catch(() => false);
    return storedOk ? match : null;
  }

  async deleteForSage(sageId: string): Promise<void> {
    if (!SAFE_SEGMENT.test(sageId)) return;
    await rm(this.sageDir(sageId), { recursive: true, force: true }).catch(
      () => {},
    );
  }

  /** Serves a stored briefing image or video with HTTP byte-range support. */
  async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sageId = url.searchParams.get("sageId") ?? "";
    const mediaId = url.searchParams.get("id") ?? "";
    if (!SAFE_SEGMENT.test(sageId) || !isValidMediaId(mediaId)) {
      return new Response("Not found", { status: 404 });
    }
    const mimeType = mimeFromStoredId(mediaId);
    if (mimeType === null) {
      return new Response("Not found", { status: 404 });
    }

    const filePath = join(this.sageDir(sageId), mediaId);
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    if (!fileStat.isFile()) {
      return new Response("Not found", { status: 404 });
    }

    const totalSize = fileStat.size;
    const headers = new Headers({
      "Content-Type": mimeType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });

    const parsedRange =
      request.method === "GET"
        ? parseByteRange(request.headers.get("range"), totalSize)
        : null;
    if (parsedRange === "unsatisfiable") {
      headers.set("Content-Range", `bytes */${totalSize}`);
      headers.set("Content-Length", "0");
      return new Response(null, { status: 416, headers });
    }

    const start = parsedRange?.start ?? 0;
    const end = parsedRange?.end ?? totalSize - 1;
    const length = totalSize === 0 ? 0 : end - start + 1;
    headers.set("Content-Length", String(length));
    if (parsedRange !== null) {
      headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    }

    const status = parsedRange !== null ? 206 : 200;
    if (request.method === "HEAD" || length === 0) {
      return new Response(null, { status, headers });
    }

    const nodeStream = createReadStream(filePath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    return new Response(webStream, { status, headers });
  }
}
