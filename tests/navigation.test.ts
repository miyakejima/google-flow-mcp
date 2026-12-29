import assert from "node:assert/strict";
import test from "node:test";
import { canonicalFlowProjectUrl, isFlowUrl } from "../src/navigation.js";

test("asset editor URLs return to their language-preserving project workspace", () => {
  assert.equal(
    canonicalFlowProjectUrl("https://labs.google/fx/es/tools/flow/project/project-1/edit/asset-2?view=full#clip"),
    "https://labs.google/fx/es/tools/flow/project/project-1",
  );
  assert.equal(
    canonicalFlowProjectUrl("https://labs.google/fx/tools/flow/project/project-1"),
    "https://labs.google/fx/tools/flow/project/project-1",
  );
  assert.equal(
    canonicalFlowProjectUrl("https://flow.google.com/project/project-2/edit/asset-3?view=full"),
    "https://flow.google.com/project/project-2",
  );
  assert.equal(isFlowUrl("https://flow.google.com/"), true);
  assert.equal(isFlowUrl("https://labs.google/fx/tools/flow"), true);
  assert.equal(isFlowUrl("https://accounts.google.com/"), false);
});
