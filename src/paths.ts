import path from "node:path";
import { FlowError } from "./errors.js";
import type { MediaType, VideoMode } from "./types.js";

export const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const FLOW_ACCEPTED_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".heif", ".heic"] as const;
export const FLOW_ACCEPTED_VIDEO_EXTENSIONS = [".mp4", ".m4v", ".mov", ".3gp", ".avi"] as const;
export const FLOW_ACCEPTED_UPLOAD_EXTENSIONS = [
  ...FLOW_ACCEPTED_IMAGE_EXTENSIONS,
  ...FLOW_ACCEPTED_VIDEO_EXTENSIONS,
] as const;
export const FLOW_AUDIO_ONLY_EXTENSIONS = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".wma"] as const;

export function validateAccountId(accountId: string): string {
  const normalized = accountId.trim().toLowerCase();
  if (!ACCOUNT_ID_PATTERN.test(normalized)) {
    throw new FlowError(
      "validation_error",
      "accountId must be 1-48 lowercase letters, numbers, underscores, or hyphens and must start with a letter or number.",
      ["Use an ID such as personal, work, or creator_2."],
    );
  }
  return normalized;
}

export function requireAbsoluteDirectory(value: string, field = "outputDirectory"): string {
  const resolved = path.resolve(value);
  if (!path.isAbsolute(value)) {
    throw new FlowError(
      "validation_error",
      `${field} must be an absolute path. Received: ${value}`,
    );
  }
  return resolved;
}

export function safeFileStem(value: string): string {
  const stem = value
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9-_ ]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 80);
  return stem || "flow-asset";
}

export function assertExistingFiles(files: string[]): string[] {
  return files.map((file) => {
    if (!path.isAbsolute(file)) {
      throw new FlowError("validation_error", `Reference file paths must be absolute: ${file}`);
    }
    return path.resolve(file);
  });
}

export function validateReferenceFiles(
  files: string[],
  mediaType: MediaType,
  videoMode?: VideoMode,
): string[] {
  const resolved = assertExistingFiles(files);
  const imageExts = new Set<string>(FLOW_ACCEPTED_IMAGE_EXTENSIONS);
  const videoExts = new Set<string>(FLOW_ACCEPTED_VIDEO_EXTENSIONS);
  const audioOnlyExts = new Set<string>(FLOW_AUDIO_ONLY_EXTENSIONS);

  for (const file of resolved) {
    const ext = path.extname(file).toLowerCase();
    if (audioOnlyExts.has(ext)) {
      throw new FlowError(
        "unsupported_option",
        `Flow does not accept standalone audio files (${ext}): ${file}`,
        [
          `Flow's upload picker only accepts images and videos (${FLOW_ACCEPTED_UPLOAD_EXTENSIONS.join(", ")}).`,
          "Pass audio inside an .mp4 or .mov reference video carrying motion and audio in video Ingredients mode.",
        ],
      );
    }
    if (mediaType === "image" || videoMode === "frames") {
      if (videoExts.has(ext)) {
        const modeLabel = mediaType === "image" ? "image generation" : "video Frames mode";
        throw new FlowError(
          "unsupported_option",
          `Video reference files (${ext}) are not supported in ${modeLabel}: ${file}`,
          [
            mediaType === "image"
              ? `Supported image extensions: ${FLOW_ACCEPTED_IMAGE_EXTENSIONS.join(", ")}.`
              : "Use image files for Frames mode, or switch videoMode to 'ingredients' to attach .mp4/.mov references.",
          ],
        );
      }
      if (!imageExts.has(ext)) {
        throw new FlowError(
          "unsupported_option",
          `Unsupported reference file extension (${ext || "none"}): ${file}`,
          [`Supported image extensions: ${FLOW_ACCEPTED_IMAGE_EXTENSIONS.join(", ")}.`],
        );
      }
      continue;
    }
    if (!imageExts.has(ext) && !videoExts.has(ext)) {
      throw new FlowError(
        "unsupported_option",
        `Unsupported reference file extension (${ext || "none"}): ${file}`,
        [`Supported extensions for video Ingredients mode: ${FLOW_ACCEPTED_UPLOAD_EXTENSIONS.join(", ")}.`],
      );
    }
  }
  return resolved;
}
