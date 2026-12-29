export interface CapabilityOption {
  id: string;
  label: string;
  selected: boolean;
}

const ICON_WORDS = /\b(?:arrow_drop_down|crop_16_9|crop_9_16|crop_landscape|crop_portrait|crop_square)\b/gi;

export function cleanCapabilityLabel(value: string): string {
  return value
    .replace(ICON_WORDS, " ")
    .replace(/[🍌]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCapabilityId(value: string): string {
  return cleanCapabilityLabel(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/^gemini\s+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseOutputCount(value: string): number | undefined {
  const match = cleanCapabilityLabel(value).match(/^(?:x\s*)?(\d+)(?:\s*x)?$/i);
  return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
}

export function parseDurationSeconds(value: string): number | undefined {
  const match = value.match(/\b(1[0-5]|[3-9])\s*(?:s|sec|seconds?|seg|segundos?)\b/i);
  return match?.[1] ? Number.parseInt(match[1], 10) : undefined;
}

export function parseAspectRatio(value: string): string | undefined {
  const match = value.match(/\b([1-9]\d?:[1-9]\d?)\b/);
  return match?.[1];
}

export function buildDurationRange(minSlider: number, maxSlider: number, minSeconds: number): number[] {
  if (!Number.isFinite(minSlider) || !Number.isFinite(maxSlider) || !Number.isFinite(minSeconds)) return [];
  const start = Math.ceil(minSlider);
  const end = Math.floor(maxSlider);
  if (end < start) return [];
  const values: number[] = [];
  for (let value = start; value <= end; value += 1) {
    values.push(minSeconds + (value - start));
  }
  return values;
}

export function sliderValueForDuration(
  targetSeconds: number,
  minSlider: number,
  maxSlider: number,
  minSeconds: number,
): number | undefined {
  if (
    !Number.isInteger(targetSeconds)
    || !Number.isFinite(minSlider)
    || !Number.isFinite(maxSlider)
    || !Number.isFinite(minSeconds)
  ) {
    return undefined;
  }
  const start = Math.ceil(minSlider);
  const end = Math.floor(maxSlider);
  const value = start + (targetSeconds - minSeconds);
  if (value < start || value > end) return undefined;
  return value;
}

export function normalizeAsbUrlKey(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "flow.google.com" || !parsed.pathname.startsWith("/asb/")) return undefined;
    const normalizedPath = parsed.pathname.replace(/=(?:[swh]\d+[^/]*|rw[^/]*)$/i, "");
    return `url-asb:${parsed.origin}${normalizedPath}`;
  } catch {
    return undefined;
  }
}

export function isFlowTileThumbnailUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  if (normalizeAsbUrlKey(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "flow-content.google" && parsed.pathname.startsWith("/image/");
  } catch {
    return false;
  }
}

export function matchPickerOptionLabel(
  optionText: string,
  filePath: string,
): { matched: boolean; uploading: boolean } {
  const normalized = optionText.replace(/\s+/g, " ").trim();
  const isUploading = /\buploading\b/i.test(normalized) || /\bprocessing(?:\.\.\.|…)?/i.test(normalized);
  const fileName = (filePath.split(/[\\/]/).pop() ?? filePath).trim();
  const dotIndex = fileName.lastIndexOf(".");
  const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
  const stripped = normalized
    .replace(/^(?:(?:uploading|image|videocam|movie|video_library)\s+)+/i, "")
    .replace(/(?:\s+(?:image|video|processing(?:\.\.\.|…)?))+$/i, "")
    .trim();
  const candidate = stripped.toLowerCase();
  const matched = Boolean(fileName) && (
    candidate === fileName.toLowerCase()
    || (Boolean(stem) && candidate === stem.toLowerCase())
  );
  return { matched, uploading: matched && isUploading };
}
