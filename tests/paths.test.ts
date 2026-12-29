import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { FlowError } from "../src/errors.js";
import { requireAbsoluteDirectory, safeFileStem, validateAccountId, validateReferenceFiles } from "../src/paths.js";

test("validateAccountId normalizes valid IDs", () => {
  assert.equal(validateAccountId(" Creator_2 "), "creator_2");
});

test("validateAccountId rejects path-like IDs", () => {
  assert.throws(() => validateAccountId("../personal"), /accountId must be/);
});

test("safeFileStem removes filesystem punctuation", () => {
  assert.equal(safeFileStem('Rain: a "neon" city?'), "Rain-a-neon-city");
});

test("output directories must be absolute", () => {
  assert.throws(() => requireAbsoluteDirectory("public/generated/flow"), /absolute path/);
  assert.equal(requireAbsoluteDirectory(path.resolve("public/generated/flow")), path.resolve("public/generated/flow"));
});

test("validateReferenceFiles enforces Flow upload rules per mediaType and videoMode", () => {
  const image = path.resolve("/tmp/kf2.jpg");
  const video = path.resolve("/tmp/ref_11s.mp4");
  const mov = path.resolve("/tmp/ref_clip.mov");
  const mp3 = path.resolve("/tmp/voice.mp3");
  const wav = path.resolve("/tmp/audio.wav");
  const txt = path.resolve("/tmp/notes.txt");

  assert.deepEqual(
    validateReferenceFiles([image, video, mov], "video", "ingredients"),
    [image, video, mov],
  );
  assert.deepEqual(validateReferenceFiles([image], "image"), [image]);
  assert.deepEqual(validateReferenceFiles([image], "video", "frames"), [image]);

  for (const audio of [mp3, wav]) {
    assert.throws(
      () => validateReferenceFiles([audio], "video", "ingredients"),
      (error: unknown) => error instanceof FlowError && error.code === "unsupported_option",
    );
  }
  assert.throws(
    () => validateReferenceFiles([video], "image"),
    (error: unknown) => error instanceof FlowError && error.code === "unsupported_option",
  );
  assert.throws(
    () => validateReferenceFiles([video], "video", "frames"),
    (error: unknown) => error instanceof FlowError && error.code === "unsupported_option",
  );
  assert.throws(
    () => validateReferenceFiles([txt], "video", "ingredients"),
    (error: unknown) => error instanceof FlowError && error.code === "unsupported_option",
  );
});
