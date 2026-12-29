import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDurationRange,
  cleanCapabilityLabel,
  isFlowTileThumbnailUrl,
  matchPickerOptionLabel,
  normalizeAsbUrlKey,
  normalizeCapabilityId,
  parseAspectRatio,
  parseDurationSeconds,
  parseOutputCount,
  sliderValueForDuration,
} from "../src/capabilities.js";

test("normalizes Flow model labels independently of decoration", () => {
  assert.equal(normalizeCapabilityId("Gemini Omni Flash"), "omni-flash");
  assert.equal(normalizeCapabilityId("🍌 Nano Banana 2 Lite arrow_drop_down"), "nano-banana-2-lite");
  assert.equal(normalizeCapabilityId("Veo 3.1 - Quality"), "veo-3-1-quality");
  assert.equal(cleanCapabilityLabel("🍌 Nano Banana Pro arrow_drop_down"), "Nano Banana Pro");
});

test("parses structural duration, aspect ratio, and output labels", () => {
  assert.equal(parseOutputCount("1x"), 1);
  assert.equal(parseOutputCount("x1"), 1);
  assert.equal(parseOutputCount("x4"), 4);
  assert.equal(parseDurationSeconds("Vídeo · 8s"), 8);
  assert.equal(parseDurationSeconds("Video · 10 sec"), 10);
  assert.equal(parseDurationSeconds("Length\n3 Sec"), 3);
  assert.equal(parseDurationSeconds("Length\n15 Sec"), 15);
  assert.equal(parseDurationSeconds("Video · 11s"), 11);
  assert.equal(parseDurationSeconds("2 sec"), undefined);
  assert.equal(parseDurationSeconds("16 sec"), undefined);
  assert.equal(parseAspectRatio("Aspect ratio: 9:16"), "9:16");
  assert.equal(parseAspectRatio("crop_16_9 16:9"), "16:9");
  assert.equal(parseAspectRatio("no ratio here"), undefined);
});

test("maps Omni 1.2 Flash duration slider values and ranges accurately", () => {
  assert.deepEqual(
    buildDurationRange(0, 12, 3),
    [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );
  assert.equal(sliderValueForDuration(3, 0, 12, 3), 0);
  assert.equal(sliderValueForDuration(8, 0, 12, 3), 5);
  assert.equal(sliderValueForDuration(15, 0, 12, 3), 12);
  assert.equal(sliderValueForDuration(2, 0, 12, 3), undefined);
  assert.equal(sliderValueForDuration(16, 0, 12, 3), undefined);
  assert.equal(sliderValueForDuration(7.5, 0, 12, 3), undefined);
  assert.deepEqual(buildDurationRange(1, 3, 4), [4, 5, 6]);
  assert.equal(sliderValueForDuration(5, 1, 3, 4), 2);
});

test("normalizes flow.google.com /asb/ URLs to size-independent identity keys", () => {
  assert.equal(
    normalizeAsbUrlKey("https://flow.google.com/asb/ABc123_xyz=s512-rw"),
    "url-asb:https://flow.google.com/asb/ABc123_xyz",
  );
  assert.equal(
    normalizeAsbUrlKey("https://flow.google.com/asb/ABc123_xyz=w1080-h1920-no?authuser=0"),
    "url-asb:https://flow.google.com/asb/ABc123_xyz",
  );
  assert.equal(
    normalizeAsbUrlKey("https://flow.google.com/asb/ABc123_xyz"),
    "url-asb:https://flow.google.com/asb/ABc123_xyz",
  );
  assert.equal(normalizeAsbUrlKey("https://lh3.googleusercontent.com/abc=s512"), undefined);
  assert.equal(normalizeAsbUrlKey("not-a-url"), undefined);
  assert.equal(isFlowTileThumbnailUrl("https://flow.google.com/asb/ABc123_xyz=s512-rw"), true);
  assert.equal(isFlowTileThumbnailUrl("https://flow-content.google/image/2dfa641f-3cad-4670-af3d-0ffa1c820d29?Expires=123"), true);
  assert.equal(isFlowTileThumbnailUrl("https://storage.googleapis.com/video.mp4"), false);
});

test("matches asset picker option labels for images and videos while tracking upload state", () => {
  assert.deepEqual(
    matchPickerOptionLabel("image KF2_raised_lit_cold.jpg Image", "/tmp/KF2_raised_lit_cold.jpg"),
    { matched: true, uploading: false },
  );
  assert.deepEqual(
    matchPickerOptionLabel("Uploading ref_11s Video", "/tmp/ref_11s.mp4"),
    { matched: true, uploading: true },
  );
  assert.deepEqual(
    matchPickerOptionLabel("ref_11s Video", "/tmp/ref_11s.mp4"),
    { matched: true, uploading: false },
  );
  assert.deepEqual(
    matchPickerOptionLabel("ref_11s Processing... Video", "/tmp/ref_11s.mp4"),
    { matched: true, uploading: true },
  );
  assert.deepEqual(
    matchPickerOptionLabel("ref_11s Video", "/tmp/ref_1.mp4"),
    { matched: false, uploading: false },
  );
  assert.deepEqual(
    matchPickerOptionLabel("Uploading other Video", "/tmp/ref_11s.mp4"),
    { matched: false, uploading: false },
  );
});
