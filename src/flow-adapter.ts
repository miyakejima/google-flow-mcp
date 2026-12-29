import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { APIResponse, Download, Locator, Page } from "playwright";
import { preferredPersistentApprovalIndex } from "./approval.js";
import { BrowserManager } from "./browser-manager.js";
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
  type CapabilityOption,
} from "./capabilities.js";
import { CookieBridge } from "./cookie-bridge.js";
import { FlowError } from "./errors.js";
import { fileSha256, mediaExtension, probeMedia } from "./media.js";
import {
  flattenMediaKeys,
  identitiesFor,
  resolveMediaIdentities,
  selectNewMedia,
  type MediaSnapshot,
} from "./media-selection.js";
import { canonicalFlowProjectUrl, isFlowUrl } from "./navigation.js";
import { FLOW_ACCEPTED_UPLOAD_EXTENSIONS, FLOW_ACCEPTED_VIDEO_EXTENSIONS, safeFileStem } from "./paths.js";
import { FlowStore } from "./store.js";
import {
  chooseUpscaleOption,
  extractUpscaleOptions,
  normalizeUpscaleId,
  type AssetMenuEntry,
} from "./upscale.js";
import {
  FLOW_URL,
  type FlowJob,
  type GenerationRequest,
  type MediaType,
  type UiCapabilities,
  type UiMode,
  type UpscaleFactor,
  type VideoMode,
} from "./types.js";

const LOGIN_TEXT = /sign in|choose an account|use your google account/i;
const FAILURE_TEXT = /generation failed|couldn't generate|unable to generate|not enough (?:ai )?credits|blocked by policy|try again|no se (?:ha podido|pudo) generar|error al generar|puntos insuficientes|int[eé]ntalo de nuevo/i;
const FLOW_TILE_MIN_WIDTH = 200;
const LEGACY_IMAGE_MIN_WIDTH = 256;

interface AgentSettingsCapabilities {
  models: { image: CapabilityOption[]; video: CapabilityOption[] };
  ratios: { image: string[]; video: string[] };
  outputs: { image: number[]; video: number[] };
  durationSeconds: number[];
}

interface DirectWorkspaceCapabilities extends AgentSettingsCapabilities {
  videoModes: VideoMode[];
  resolutionsByMedia: { image?: string[]; video?: string[] };
}

interface DirectDurationSlider {
  locator: Locator;
  min: number;
  max: number;
  value: number;
  minSeconds: number;
}

interface PageAccessState {
  signedIn: boolean;
  workspaceAvailable: boolean;
  pageKind: "workspace" | "signed_out" | "landing_or_unavailable";
}

export function classifyPageAccess(signedIn: boolean, workspaceAvailable: boolean): PageAccessState {
  if (workspaceAvailable) return { signedIn: true, workspaceAvailable: true, pageKind: "workspace" };
  return {
    signedIn,
    workspaceAvailable: false,
    pageKind: signedIn ? "landing_or_unavailable" : "signed_out",
  };
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
}

async function firstVisible(locators: Locator[]): Promise<Locator | null> {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 20); index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

async function lastVisible(locator: Locator): Promise<Locator | null> {
  const count = await locator.count().catch(() => 0);
  for (let index = count - 1; index >= 0; index -= 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function visibleText(locator: Locator): Promise<string[]> {
  const values: string[] = [];
  const count = Math.min(await locator.count().catch(() => 0), 100);
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) {
      const text = (await candidate.innerText().catch(() => "")).trim();
      if (text) values.push(text);
    }
  }
  return unique(values);
}

async function visibleCount(locator: Locator): Promise<number> {
  let visible = 0;
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    if (await locator.nth(index).isVisible().catch(() => false)) visible += 1;
  }
  return visible;
}

export class FlowAdapter {
  constructor(
    private readonly store: FlowStore,
    private readonly browsers: BrowserManager,
    private readonly cookieBridge: CookieBridge,
  ) {}

  async connectAccount(
    accountId?: string,
    label?: string,
    options: {
      browserMode?: "extension" | "attach_cdp";
      cdpUrl?: string;
      chooseGoogleAccount?: boolean;
      waitForBridgeSeconds?: number;
      waitForAccountSelectionSeconds?: number;
    } = {},
  ): Promise<string> {
    const attached = options.browserMode === "attach_cdp";
    const bridgeWaitSeconds = options.waitForBridgeSeconds ?? 15;
    const selectionWaitSeconds = options.waitForAccountSelectionSeconds ?? 300;
    const transferred = attached ? undefined : await this.cookieBridge.waitForSession(bridgeWaitSeconds);
    const id = accountId ?? await this.store.availableAccountId(transferred?.profile || "flow-account");
    const accountAlreadyExisted = (await this.store.listAccounts()).accounts.some((item) => item.id === id);
    const account = await this.store.ensureAccount(id, label ?? transferred?.profile, {
      browserMode: attached ? "attach_cdp" : "extension",
      ...(options.cdpUrl ? { cdpUrl: options.cdpUrl } : {}),
    });
    if (!attached) await this.store.setHeadlessAfterLogin(account.id, false);
    try {
      return await this.browsers.runExclusive(account.id, async () => {
      await this.browsers.reset(account.id);
      const page = transferred
        ? await this.browsers.importCookies(account.id, transferred.cookies)
        : await this.browsers.pageFor(account.id);
      const startUrl = options.chooseGoogleAccount
        // Google rejects labs.google as a direct AccountChooser continuation
        // with HTTP 400. Use the supported Google Account destination, then
        // navigate to Flow after the user selects an existing account.
        ? `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent("https://myaccount.google.com/")}`
        : FLOW_URL;
      await page.goto(startUrl, { waitUntil: "domcontentloaded" });
      await this.store.touchAccount(account.id);
      const deadline = Date.now() + selectionWaitSeconds * 1_000;
      let chooserCompleted = !options.chooseGoogleAccount;
      let access = chooserCompleted
        ? await this.pageAccessState(page)
        : { signedIn: false, workspaceAvailable: false, pageKind: "signed_out" as const };
      let noWorkspaceSince: number | undefined;
      while (!access.workspaceAvailable && Date.now() < deadline) {
        await page.waitForTimeout(1_000);
        if (!chooserCompleted && /^https:\/\/myaccount\.google\.com(?:\/|$)/i.test(page.url())) {
          chooserCompleted = true;
          await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
        }
        access = await this.pageAccessState(page);
        if (chooserCompleted && access.signedIn && !access.workspaceAvailable) {
          noWorkspaceSince ??= Date.now();
          if (Date.now() - noWorkspaceSince >= 5_000) break;
        } else {
          noWorkspaceSince = undefined;
        }
      }
      if (!access.workspaceAvailable && access.signedIn) {
        const message = `Google account '${account.id}' is signed in, but Flow opened its public landing page instead of the generation workspace.`;
        await this.store.markAccountAccessUnavailable(account.id, message);
        if (!attached) await this.browsers.reset(account.id);
        throw new FlowError(
          "flow_access_unavailable",
          message,
          [
            "Restart with flow_begin_account_connection, wait for the user's extension click, then call flow_complete_account_connection for an account that has Flow access.",
            "Do not open, scroll, or automate the landing page with generic browser/computer-use tools.",
          ],
        );
      }
      if (!access.workspaceAvailable && selectionWaitSeconds > 0) {
        const message = `The existing Google session received from Chromium was not accepted by Flow within ${selectionWaitSeconds} seconds.`;
        await this.store.markAccountNeedsReconnect(account.id, message);
        if (!attached) await this.browsers.reset(account.id);
        throw new FlowError(
          "login_required",
          message,
          ["Restart with flow_begin_account_connection and follow its user-confirmed two-step workflow."],
        );
      }
      const currentUrl = page.url();
      if (access.workspaceAvailable) {
        await this.openProject(page);
        if ((await this.detectUiMode(page)) === "agent") {
          await this.ensureAgentAutoApprove(page);
        }
        await this.store.markAccountConnected(account.id);
      }
      if (access.workspaceAvailable && !attached) {
        await this.store.setHeadlessAfterLogin(account.id, true);
        await this.browsers.reset(account.id);
      }
      return [
        `${access.workspaceAvailable ? "Connected" : "Opened"} Google Flow account '${account.id}' (${account.label}).`,
        account.browserMode === "attach_cdp"
          ? `Attached to Chromium CDP: ${account.cdpUrl}`
          : `Connected through Flow Login Bridge (${transferred?.cookies.length ?? 0} Google session cookies transferred locally).`,
        `Current URL: ${currentUrl}`,
        access.workspaceAvailable
          ? attached
            ? "The session is signed in and ready. The attached browser remains open."
            : "The session is signed in and ready. The temporary login window was closed; future automation runs invisibly."
          : "The account chooser contains the accounts already signed into the normal browser; no credentials need to be entered.",
      ].join("\n");
      });
    } catch (error) {
      if (!accountAlreadyExisted) await this.store.removeAccountRecord(account.id);
      throw error;
    }
  }

  async inspect(accountId?: string): Promise<UiCapabilities> {
    const account = await this.store.requireAccount(accountId);
    return this.browsers.runExclusive(account.id, async () => {
      const page = await this.readyPage(account.id, false);
      const access = await this.waitForAccessState(page, 8_000);
      if (access.workspaceAvailable) await this.store.markAccountConnected(account.id, false);
      else if (access.signedIn) {
        await this.store.markAccountAccessUnavailable(account.id, "Flow opened its public landing page instead of the generation workspace.");
      } else {
        await this.store.markAccountNeedsReconnect(account.id, "The saved Flow session is signed out.");
      }
      const body = await page.locator("body").innerText().catch(() => "");
      if (!access.workspaceAvailable) {
        const screenshot = this.store.diagnosticPath(`inspect-${account.id}`);
        await page.screenshot({ path: screenshot, fullPage: false });
        return {
          url: page.url(),
          signedIn: access.signedIn,
          workspaceAvailable: false,
          pageKind: access.pageKind,
          agentInstruction: access.signedIn
            ? "Stop. This Google account does not expose the Flow generation workspace. Restart the begin/complete account connection workflow for another account; never browse or scroll the public Flow page."
            : "Stop. Restart the begin/complete account connection workflow; never use generic browser automation to log in or operate Flow.",
          language: await page.locator("html").getAttribute("lang").then((value) => value || "unknown").catch(() => "unknown"),
          visibleModels: [],
          visibleAspectRatios: [],
          visibleDurations: [],
          availableUpscales: [],
          unavailableUpscales: [],
          upscaleOptions: [],
          pageTextExcerpt: body.slice(0, 2_000),
          screenshot,
        };
      }
      await this.openProject(page).catch(() => undefined);
      await this.dismissOverlays(page);
      const durationHints = uniqueNumbers(body.split(/\n+/)
        .map(parseDurationSeconds)
        .filter((value): value is number => value !== undefined));
      const uiMode = await this.detectUiMode(page);
      let directCapabilities: DirectWorkspaceCapabilities | undefined;
      let agentCapabilities: AgentSettingsCapabilities | undefined;
      let controlText: string[] = [];
      if (uiMode === "direct") {
        directCapabilities = await this.inspectDirectWorkspace(page);
        controlText = [
          ...directCapabilities.models.image.map((option) => option.label),
          ...directCapabilities.models.video.map((option) => option.label),
          ...directCapabilities.ratios.image,
          ...directCapabilities.ratios.video,
        ];
      } else if (await this.openAgentSettings(page)) {
        agentCapabilities = await this.readAgentSettings(page, durationHints);
        controlText = [
          ...agentCapabilities.models.image.map((option) => option.label),
          ...agentCapabilities.models.video.map((option) => option.label),
          ...agentCapabilities.ratios.image,
          ...agentCapabilities.ratios.video,
        ];
        const back = await lastVisible(page.locator("button").filter({ has: page.locator("i", { hasText: /^arrow_back$/ }) }));
        if (back) await back.click().catch(() => undefined);
      } else {
        const settings = await firstVisible([
          page.getByRole("button", { name: /settings|options|generation settings/i }).last(),
          page.getByRole("button", { name: /nano banana|veo|omni/i }).last(),
        ]);
        if (settings) {
          await settings.click().catch(() => undefined);
          await page.waitForTimeout(250);
        }
        controlText = await visibleText(page.locator('button, [role="button"], [role="option"], [role="menuitem"]'));
        await page.keyboard.press("Escape").catch(() => undefined);
      }

      const videoSnapshots = await this.mediaSnapshots(page, "video");
      const readyVideo = videoSnapshots.filter((snapshot) => snapshot.ready).at(-1);
      const upscaleOptions = readyVideo
        ? await this.readVideoDownloadOptions(page, this.mediaLocator(page, "video").nth(readyVideo.index)).catch(() => [])
        : [];
      await this.dismissOverlays(page);
      const capabilities = directCapabilities ?? agentCapabilities;
      const screenshot = this.store.diagnosticPath(`inspect-${account.id}`);
      await page.screenshot({ path: screenshot, fullPage: false });
      return {
        url: page.url(),
        signedIn: true,
        workspaceAvailable: true,
        pageKind: "workspace",
        agentInstruction: "Use only the returned live options with flow_generate_video or flow_generate_image. Do not operate Flow through generic browser/computer-use tools.",
        language: await page.locator("html").getAttribute("lang").then((value) => value || "unknown").catch(() => "unknown"),
        ...(capabilities ? {
          models: capabilities.models,
          aspectRatiosByMedia: capabilities.ratios,
          outputCountsByMedia: capabilities.outputs,
        } : {}),
        ...(directCapabilities ? {
          videoModes: directCapabilities.videoModes,
          resolutionsByMedia: directCapabilities.resolutionsByMedia,
          acceptedUploadExtensions: [...FLOW_ACCEPTED_UPLOAD_EXTENSIONS],
        } : {}),
        visibleModels: unique(capabilities
          ? [...capabilities.models.image, ...capabilities.models.video].map((option) => option.label)
          : controlText.filter((text) => /veo|omni|nano banana|imagen/i.test(text))),
        visibleAspectRatios: unique(capabilities
          ? [...capabilities.ratios.image, ...capabilities.ratios.video]
          : controlText.flatMap((text) => text.match(/\b(?:16:9|9:16|1:1|4:3|3:4)\b/g) ?? [])),
        visibleDurations: capabilities?.durationSeconds ?? durationHints,
        availableUpscales: upscaleOptions
          .filter((option) => option.kind === "upscale" && option.available)
          .map((option) => option.id),
        unavailableUpscales: upscaleOptions
          .filter((option) => option.kind === "upscale" && !option.available)
          .map((option) => option.id),
        upscaleOptions,
        pageTextExcerpt: body.slice(0, 2_000),
        screenshot,
      };
    });
  }

  async generate(request: GenerationRequest): Promise<FlowJob> {
    const account = await this.store.requireConnectedAccount(request.accountId);
    const job = await this.store.createJob({ ...request, accountId: account.id });
    return this.browsers.runExclusive(account.id, async () => {
      let page: Page | undefined;
      try {
        page = await this.readyPage(account.id, true);
        await this.store.updateJob(job, "configuring", { flowProjectUrl: page.url() });
        await this.openProject(page, request.flowProject);
        await this.dismissOverlays(page);
        const uiMode = await this.detectUiMode(page);
        if (uiMode === "direct") {
          await this.clearDirectPrompt(page);
          await this.configureDirectGeneration(page, request);
          await this.attachDirectReferences(page, request);
          if (request.mediaType === "video" && request.durationSeconds !== undefined) {
            await this.applyDirectVideoDuration(page, request);
          }
          await this.fillPrompt(page, request.prompt);
        } else {
          if (uiMode === "agent" && await this.ensureAgentAutoApprove(page)) {
            await this.store.updateJob(job, "configuring", { creditConfirmationMode: "auto_approve" });
          }
          await this.configureGeneration(page, request);
          await this.attachReferences(page, request.referenceFiles);
          const promptText = uiMode === "agent"
            ? `${request.mediaType === "video"
              ? request.outputs === 1 ? "Create exactly one video" : `Create exactly ${request.outputs} videos`
              : request.outputs === 1 ? "Create exactly one image" : `Create exactly ${request.outputs} images`}: ${request.prompt}`
            : request.prompt;
          await this.fillPrompt(page, promptText);
        }

        const baselineSnapshots = await this.stableMediaBaseline(page, request.mediaType);
        const baseline = baselineSnapshots.length;
        const baselineMediaKeys = flattenMediaKeys(baselineSnapshots);
        const baselineFailureCount = (await this.readFailedTiles(page)).count;
        await this.store.updateJob(job, "submitted", {
          baselineMediaCount: baseline,
          baselineMediaKeys,
          baselineFailureCount,
          flowProjectUrl: page.url(),
        });
        await this.clickGenerate(page, request.mediaType, baseline);
        await this.store.updateJob(job, "processing");

        const initialWaitSeconds = request.mediaType === "video" ? 8 : 15;
        const generated = await this.waitForNewMedia(
          page,
          request.mediaType,
          baselineMediaKeys,
          request.outputs,
          Math.min(request.timeoutSeconds, initialWaitSeconds),
          baselineFailureCount,
        );
        if (!generated) return job;
        await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
        return await this.finalizeReadyJob(page, job, Math.min(request.timeoutSeconds, 20));
      } catch (error) {
        const screenshot = page ? await this.captureDiagnostic(page, `job-${job.id}`) : undefined;
        const message = error instanceof Error ? error.message : String(error);
        const status = error instanceof FlowError && ["login_required", "flow_access_unavailable"].includes(error.code) ? "needs_attention" : "failed";
        await this.store.updateJob(job, status, {
          error: message,
          ...(screenshot ? { diagnosticScreenshot: screenshot } : {}),
        });
        throw error;
      }
    });
  }

  async refreshJob(jobId: string, timeoutSeconds = 15): Promise<FlowJob> {
    const job = await this.store.getJob(jobId);
    if (["completed", "failed", "needs_attention"].includes(job.status)) return job;
    return this.browsers.runExclusive(job.accountId, async () => {
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      if (job.status === "ready" && job.generatedAssets?.length) {
        return await this.finalizeReadyJob(page, job, timeoutSeconds);
      }
      if (job.upscaleSubmitted && job.upscaleBaselineMediaKeys?.length) {
        const upscaled = await this.waitForNewMedia(page, "video", job.upscaleBaselineMediaKeys, 1, timeoutSeconds);
        if (upscaled) {
          await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(upscaled) });
          return await this.finalizeReadyJob(page, job, timeoutSeconds);
        }
        return job;
      }
      if (!job.baselineMediaKeys) {
        throw new FlowError("job_asset_identity_missing", "This job predates exact asset tracking and cannot be refreshed safely. Generate it again with the current MCP version.");
      }
      try {
        const generated = await this.waitForNewMedia(
          page,
          job.mediaType,
          job.baselineMediaKeys,
          job.outputs,
          timeoutSeconds,
          job.baselineFailureCount ?? 0,
        );
        if (generated && job.status === "processing") {
          await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
          return await this.finalizeReadyJob(page, job, timeoutSeconds);
        }
        return job;
      } catch (error) {
        if (error instanceof FlowError && error.code === "generation_failed") {
          const screenshot = await this.captureDiagnostic(page, `job-${job.id}`);
          await this.store.updateJob(job, "failed", {
            error: error.message,
            ...(screenshot ? { diagnosticScreenshot: screenshot } : {}),
          });
        }
        throw error;
      }
    });
  }

  async upscaleJob(jobId: string, factor: Exclude<UpscaleFactor, "none">, timeoutSeconds: number): Promise<FlowJob> {
    const job = await this.store.getJob(jobId);
    if (job.mediaType !== "video") throw new FlowError("validation_error", "Only video jobs can be upscaled.");
    return this.browsers.runExclusive(job.accountId, async () => {
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      await this.store.updateJob(job, "upscaling", { upscale: factor });
      const ready = await this.upscaleLatest(page, job, factor, timeoutSeconds);
      if (ready && job.status !== "completed") await this.store.updateJob(job, "ready");
      return job;
    });
  }

  async downloadJob(jobId: string): Promise<FlowJob> {
    const job = await this.store.getJob(jobId);
    return this.browsers.runExclusive(job.accountId, async () => {
      const page = await this.readyPage(job.accountId, true, job.flowProjectUrl);
      await this.store.updateJob(job, "downloading");
      await this.downloadTracked(page, job);
      return job;
    });
  }

  private async finalizeReadyJob(page: Page, job: FlowJob, timeoutSeconds: number): Promise<FlowJob> {
    if (job.mediaType === "video" && job.upscale !== "none" && !job.chosenUpscale) {
      await this.store.updateJob(job, "upscaling");
      const upscaled = await this.upscaleLatest(page, job, job.upscale, timeoutSeconds);
      if (!upscaled || job.status === "completed") return job;
    }
    if (job.downloadRequested) {
      await this.store.updateJob(job, "downloading");
      await this.downloadTracked(page, job);
    } else {
      await this.store.updateJob(job, "completed");
    }
    return job;
  }

  private async readyPage(accountId: string, requireLogin: boolean, url?: string): Promise<Page> {
    const page = await this.browsers.pageFor(accountId);
    if (!isFlowUrl(page.url())) {
      await page.goto(url || FLOW_URL, { waitUntil: "domcontentloaded" });
    } else if (url && page.url() !== url) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    }
    await page.waitForTimeout(1_000);
    if (requireLogin) {
      const access = await this.waitForAccessState(page, 8_000);
      if (!access.signedIn) {
        await this.store.markAccountNeedsReconnect(accountId, "The saved Flow session is signed out.");
        throw new FlowError(
          "login_required",
          `Google Flow account '${accountId}' is not signed in.`,
          [
            `Call flow_begin_account_connection, tell the user to click Connect Flow in the extension, then call flow_complete_account_connection with accountId '${accountId}'.`,
            "Never substitute generic browser/computer-use automation for the MCP login or generation tools.",
          ],
        );
      }
      if (!access.workspaceAvailable) {
        const message = `Google account '${accountId}' is signed in, but Flow opened its public landing page instead of the generation workspace.`;
        await this.store.markAccountAccessUnavailable(accountId, message);
        throw new FlowError(
          "flow_access_unavailable",
          message,
          [
            "Restart the flow_begin_account_connection and flow_complete_account_connection workflow and select an account that has Flow access.",
            "Do not open, scroll, click, or automate the public Flow page with browser/computer-use tools.",
          ],
        );
      }
      await this.store.markAccountConnected(accountId, false);
    }
    return page;
  }

  private async pageAccessState(page: Page): Promise<PageAccessState> {
    const workspaceAvailable = await this.hasWorkspace(page);
    const signedIn = await this.isSignedIn(page);
    return classifyPageAccess(signedIn, workspaceAvailable);
  }

  private async waitForAccessState(page: Page, timeoutMs: number): Promise<PageAccessState> {
    const deadline = Date.now() + timeoutMs;
    let state = await this.pageAccessState(page);
    while (!state.workspaceAvailable && Date.now() < deadline) {
      await page.waitForTimeout(500);
      state = await this.pageAccessState(page);
    }
    return state;
  }

  private async hasWorkspace(page: Page): Promise<boolean> {
    if (/\/(?:tools\/flow\/)?project\//i.test(page.url())) return true;
    if (await firstVisible([this.promptLocator(page)])) return true;
    if (await page.locator('a[href*="/tools/flow/project/"], a[href*="/project/"]').count().catch(() => 0)) return true;
    const createControls = page.locator("button").filter({ has: page.locator("i", { hasText: /^add_2$/ }) });
    if ((await createControls.count().catch(() => 0)) > 0) return true;
    const newProjectControl = await firstVisible([
      page.getByRole("button", { name: /new project|create project|start.*project|新建项目|创建项目|nuevo proyecto|crear proyecto/i }),
    ]);
    return Boolean(newProjectControl);
  }

  private async isSignedIn(page: Page): Promise<boolean> {
    if (/accounts\.google\.com/i.test(page.url())) return false;
    const signIn = await firstVisible([
      page.getByRole("button", { name: /^sign in$/i }),
      page.getByRole("link", { name: /^sign in$/i }),
    ]);
    if (signIn) return false;
    const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 8_000);
    if (LOGIN_TEXT.test(body)) return false;
    if (await firstVisible([this.promptLocator(page)])) return true;
    const accountControl = await firstVisible([
      page.locator('button[aria-label*="Google Account" i], a[aria-label*="Google Account" i]'),
      page.locator('img[alt*="profile" i], img[alt*="account" i]'),
      page.locator('button img[src*="googleusercontent.com/a/"]'),
    ]);
    return Boolean(accountControl);
  }

  private promptLocator(page: Page): Locator {
    return page.locator([
      'div[role="textbox"][aria-label="What do you want to create?"]',
      'textarea[placeholder*="prompt" i]',
      'textarea[placeholder*="describe" i]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][data-placeholder*="prompt" i]',
      "textarea",
    ].join(", "));
  }

  private async detectUiMode(page: Page): Promise<UiMode> {
    if (await firstVisible([page.locator('button[aria-label="Settings trigger"]')])) return "direct";
    const agentTrigger = await firstVisible([
      page.locator("button").filter({ has: page.locator("i", { hasText: /^tune$/ }) }),
      page.locator("button").filter({ has: page.locator("i", { hasText: /^settings_2$/ }) }),
    ]);
    return agentTrigger ? "agent" : "legacy";
  }

  private async dismissOverlays(page: Page): Promise<void> {
    const mobileMenu = page.locator("flow-mobile-long-press-menu");
    if (await firstVisible([mobileMenu])) {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(150);
      const backdrop = await firstVisible([page.locator(".cdk-overlay-backdrop-showing")]);
      if (backdrop && await firstVisible([mobileMenu])) {
        await backdrop.click({ force: true }).catch(() => undefined);
        await page.waitForTimeout(150);
      }
    }
    const rightsModal = page.locator('[role="dialog"]').filter({ hasText: /rights to use/i });
    if (await firstVisible([rightsModal])) {
      const cancel = await firstVisible([rightsModal.getByRole("button", { name: /^cancel$/i })]);
      if (cancel) {
        await cancel.click().catch(() => undefined);
        await page.waitForTimeout(150);
      }
    }
    const pickerClose = await firstVisible([
      page.locator('div[role="dialog"][aria-label="Add assets to the project"] button[aria-label="Close"]'),
    ]);
    if (pickerClose) {
      await pickerClose.click().catch(() => undefined);
      await page.waitForTimeout(150);
    }
    const lingeringOverlay = await firstVisible([
      page.locator('[role="menu"], [role="listbox"], .cdk-overlay-backdrop-showing'),
    ]);
    if (lingeringOverlay) {
      await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(150);
    }
  }

  private async clearDirectPrompt(page: Page): Promise<void> {
    const clear = await firstVisible([page.locator('button[aria-label="Clear prompt"]')]);
    if (!clear) return;
    await clear.click().catch(() => undefined);
    await page.waitForTimeout(200);
  }

  private directSettingsOpenLocator(page: Page): Locator {
    return page.locator('[role="radio"], button[aria-label="Select model family"]');
  }

  private async openDirectSettings(page: Page): Promise<boolean> {
    if (await firstVisible([this.directSettingsOpenLocator(page)])) return true;
    const trigger = await firstVisible([page.locator('button[aria-label="Settings trigger"]')]);
    if (!trigger) return false;
    await trigger.click();
    await page.waitForTimeout(250);
    return Boolean(await firstVisible([this.directSettingsOpenLocator(page)]));
  }

  private async closeDirectSettings(page: Page): Promise<void> {
    if (!(await firstVisible([this.directSettingsOpenLocator(page)]))) return;
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(200);
    if (await firstVisible([this.directSettingsOpenLocator(page)])) {
      const trigger = await firstVisible([page.locator('button[aria-label="Settings trigger"]')]);
      if (trigger) {
        await trigger.click().catch(() => undefined);
        await page.waitForTimeout(200);
      }
    }
  }

  private async findDirectRadio(page: Page, predicate: (label: string) => boolean): Promise<Locator | null> {
    const radios = page.locator('[role="radio"]');
    const count = await radios.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const radio = radios.nth(index);
      if (!(await radio.isVisible().catch(() => false))) continue;
      if (predicate(cleanCapabilityLabel(await radio.innerText().catch(() => "")))) return radio;
    }
    return null;
  }

  private async clickDirectRadio(page: Page, predicate: (label: string) => boolean, label: string): Promise<void> {
    const radio = await this.findDirectRadio(page, predicate);
    if (!radio) throw new FlowError("unsupported_option", `Flow Direct UI did not offer the requested ${label}.`);
    if ((await radio.getAttribute("aria-checked")) !== "true") {
      await radio.click();
      await page.waitForTimeout(200);
    }
  }

  private async closeSubmenuKeepSettings(page: Page): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(150);
    await this.openDirectSettings(page);
  }

  private async readDirectModels(page: Page): Promise<CapabilityOption[]> {
    const dropdown = await firstVisible([page.locator('button[aria-label="Select model family"]')]);
    if (!dropdown) return [];
    const selectedLabel = cleanCapabilityLabel(await dropdown.innerText().catch(() => ""));
    const selectedId = normalizeCapabilityId(selectedLabel);
    await dropdown.click();
    await page.waitForTimeout(200);
    const labels = await visibleText(page.locator('button[role="menuitem"], [role="menuitem"]'));
    await this.closeSubmenuKeepSettings(page);
    return labels
      .map(cleanCapabilityLabel)
      .filter((label) => /(?:banana|omni|veo|imagen)/i.test(label))
      .map((label) => ({
        id: normalizeCapabilityId(label),
        label,
        selected: normalizeCapabilityId(label) === selectedId,
      }));
  }

  private async selectDirectModel(page: Page, requestedModel: string): Promise<void> {
    const dropdown = await firstVisible([page.locator('button[aria-label="Select model family"]')]);
    if (!dropdown) throw new FlowError("ui_changed", "Could not find Flow Direct UI model selector.");
    const requestedId = normalizeCapabilityId(requestedModel);
    const currentId = normalizeCapabilityId(await dropdown.innerText().catch(() => ""));
    if (currentId === requestedId) return;
    await dropdown.click();
    await page.waitForTimeout(200);
    const items = page.locator('button[role="menuitem"], [role="menuitem"]');
    const count = await items.count().catch(() => 0);
    const available: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const item = items.nth(index);
      if (!(await item.isVisible().catch(() => false))) continue;
      const label = cleanCapabilityLabel(await item.innerText().catch(() => ""));
      if (!label) continue;
      available.push(`${normalizeCapabilityId(label)} (${label})`);
      if (normalizeCapabilityId(label) === requestedId) {
        await item.click();
        await page.waitForTimeout(250);
        await this.openDirectSettings(page);
        return;
      }
    }
    await this.closeSubmenuKeepSettings(page);
    throw new FlowError("unsupported_option", `Model '${requestedModel}' is not offered in Flow Direct UI.`, available);
  }

  private async readDirectAspectRatios(page: Page, media: MediaType): Promise<string[]> {
    if (media === "video") {
      const labels = await visibleText(page.locator('[role="radio"]'));
      return unique(labels.map(parseAspectRatio).filter((ratio): ratio is string => Boolean(ratio)));
    }
    const dropdown = await firstVisible([page.locator('button[aria-label^="Aspect ratio:"]')]);
    if (!dropdown) return [];
    const current = parseAspectRatio(await dropdown.getAttribute("aria-label") ?? "");
    await dropdown.click();
    await page.waitForTimeout(200);
    const options = await visibleText(page.locator('[role="option"], [role="menuitem"], [role="listbox"] button, .cdk-overlay-pane button'));
    await this.closeSubmenuKeepSettings(page);
    const parsed = options.map(parseAspectRatio).filter((ratio): ratio is string => Boolean(ratio));
    return unique([...(current ? [current] : []), ...parsed]);
  }

  private async selectDirectImageAspectRatio(page: Page, targetRatio: string): Promise<void> {
    const dropdown = await firstVisible([page.locator('button[aria-label^="Aspect ratio:"]')]);
    if (!dropdown) throw new FlowError("ui_changed", "Could not find Flow Direct UI image aspect ratio dropdown.");
    const currentRatio = parseAspectRatio(await dropdown.getAttribute("aria-label") ?? "");
    if (currentRatio === targetRatio) return;
    await dropdown.click();
    await page.waitForTimeout(200);
    const options = page.locator('[role="option"], [role="menuitem"], [role="listbox"] button, .cdk-overlay-pane button');
    const count = await options.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const option = options.nth(index);
      if (!(await option.isVisible().catch(() => false))) continue;
      if (parseAspectRatio(await option.innerText().catch(() => "")) === targetRatio) {
        await option.click();
        await page.waitForTimeout(200);
        return;
      }
    }
    await this.closeSubmenuKeepSettings(page);
    throw new FlowError("unsupported_option", `Aspect ratio '${targetRatio}' is not offered for image generation.`);
  }

  private async readDirectDurationSlider(page: Page): Promise<DirectDurationSlider | null> {
    const slider = await firstVisible([page.locator('input[type="range"][aria-label="Length"]')]);
    if (!slider) return null;
    const raw = await slider.evaluate((element) => {
      const input = element as HTMLInputElement;
      const min = Number.parseFloat(input.min);
      const max = Number.parseFloat(input.max);
      const value = Number.parseFloat(input.value);
      let containerText = "";
      let current: HTMLElement | null = input.parentElement;
      for (let depth = 0; current && depth < 3; depth += 1, current = current.parentElement) {
        const text = current.innerText || current.textContent || "";
        if (/\b(?:sec|seconds?|s)\b/i.test(text)) {
          containerText = text;
          break;
        }
      }
      return { min, max, value, containerText };
    });
    if (!Number.isFinite(raw.min) || !Number.isFinite(raw.max) || !Number.isFinite(raw.value)) return null;
    const displayedSeconds = parseDurationSeconds(raw.containerText);
    if (displayedSeconds === undefined) return null;
    const minSeconds = displayedSeconds - (raw.value - raw.min);
    return { locator: slider, min: raw.min, max: raw.max, value: raw.value, minSeconds };
  }

  private async readDirectDurationRange(page: Page): Promise<number[]> {
    const slider = await this.readDirectDurationSlider(page);
    return slider ? buildDurationRange(slider.min, slider.max, slider.minSeconds) : [];
  }

  private parseDirectRadioCapabilities(labels: string[]): {
    outputs: number[];
    resolutions: string[];
    videoModes: VideoMode[];
  } {
    const cleaned = labels.map(cleanCapabilityLabel);
    const outputs = uniqueNumbers(cleaned.map(parseOutputCount).filter((value): value is number => value !== undefined && value >= 1 && value <= 4));
    const resolutions = unique(cleaned.filter((text) => /^(?:\d{3,4}p|[124]k)$/i.test(text)).map((text) => text.toLowerCase()));
    const videoModes: VideoMode[] = [];
    if (cleaned.some((text) => /\bframes\b/i.test(text))) videoModes.push("frames");
    if (cleaned.some((text) => /\bingredients\b/i.test(text))) videoModes.push("ingredients");
    return { outputs, resolutions, videoModes };
  }

  private async inspectDirectWorkspace(page: Page): Promise<DirectWorkspaceCapabilities> {
    if (!(await this.openDirectSettings(page))) {
      throw new FlowError("ui_changed", "Could not open Flow Direct UI settings.");
    }
    const imageRadio = await this.findDirectRadio(page, (label) => /\bimage\b/i.test(label));
    const initialMedia: MediaType = imageRadio && (await imageRadio.getAttribute("aria-checked")) === "true" ? "image" : "video";
    try {
      await this.clickDirectRadio(page, (label) => /\bimage\b/i.test(label), "Image mode");
      const imageModels = await this.readDirectModels(page);
      const imageRatios = await this.readDirectAspectRatios(page, "image");
      const imageCaps = this.parseDirectRadioCapabilities(await visibleText(page.locator('[role="radio"]')));

      await this.clickDirectRadio(page, (label) => /\bvideo\b/i.test(label), "Video mode");
      const videoModels = await this.readDirectModels(page);
      const originalVideoModel = videoModels.find((option) => option.selected);
      const videoRatios = await this.readDirectAspectRatios(page, "video");
      const initialVideoCaps = this.parseDirectRadioCapabilities(await visibleText(page.locator('[role="radio"]')));
      let videoResolutions = initialVideoCaps.resolutions;
      let durationSeconds = await this.readDirectDurationRange(page);

      if (!durationSeconds.length || !videoResolutions.length) {
        let switched = false;
        for (const candidate of videoModels.filter((option) => !option.selected)) {
          await this.selectDirectModel(page, candidate.id).catch(() => undefined);
          switched = true;
          if (!durationSeconds.length) durationSeconds = await this.readDirectDurationRange(page);
          if (!videoResolutions.length) {
            videoResolutions = this.parseDirectRadioCapabilities(await visibleText(page.locator('[role="radio"]'))).resolutions;
          }
          if (durationSeconds.length && videoResolutions.length) break;
        }
        if (switched && originalVideoModel) {
          await this.selectDirectModel(page, originalVideoModel.id).catch(() => undefined);
        }
      }

      const resolutionsByMedia: { image?: string[]; video?: string[] } = {
        ...(imageCaps.resolutions.length ? { image: imageCaps.resolutions } : {}),
        ...(videoResolutions.length ? { video: videoResolutions } : {}),
      };
      return {
        models: { image: imageModels, video: videoModels },
        ratios: { image: imageRatios, video: videoRatios },
        outputs: { image: imageCaps.outputs, video: initialVideoCaps.outputs },
        durationSeconds,
        videoModes: initialVideoCaps.videoModes,
        resolutionsByMedia,
      };
    } finally {
      await this.clickDirectRadio(
        page,
        (label) => (initialMedia === "image" ? /\bimage\b/i : /\bvideo\b/i).test(label),
        initialMedia,
      ).catch(() => undefined);
      await this.closeDirectSettings(page);
    }
  }

  private async configureDirectGeneration(page: Page, request: GenerationRequest): Promise<void> {
    if (!(await this.openDirectSettings(page))) {
      throw new FlowError("ui_changed", "Could not open Flow Direct UI settings.");
    }
    try {
      await this.clickDirectRadio(
        page,
        (label) => (request.mediaType === "video" ? /\bvideo\b/i : /\bimage\b/i).test(label),
        `${request.mediaType} mode`,
      );
      if (request.mediaType === "video") {
        const targetVideoMode = request.videoMode
          ?? (request.startFrame || request.endFrame ? "frames" : request.referenceFiles.length > 0 ? "ingredients" : undefined);
        if (targetVideoMode) {
          await this.clickDirectRadio(
            page,
            (label) => (targetVideoMode === "frames" ? /\bframes\b/i : /\bingredients\b/i).test(label),
            `video mode '${targetVideoMode}'`,
          );
        }
      }
      if (request.model && request.model !== "ui-default") {
        await this.selectDirectModel(page, request.model);
      }
      if (request.aspectRatio && request.aspectRatio !== "ui-default") {
        if (request.mediaType === "image") {
          await this.selectDirectImageAspectRatio(page, request.aspectRatio);
        } else {
          await this.clickDirectRadio(
            page,
            (label) => parseAspectRatio(label) === request.aspectRatio,
            `aspect ratio '${request.aspectRatio}'`,
          );
        }
      }
      if (request.resolution) {
        const targetResolution = request.resolution.trim().toLowerCase();
        await this.clickDirectRadio(
          page,
          (label) => label.toLowerCase() === targetResolution,
          `resolution '${request.resolution}'`,
        );
      }
      await this.clickDirectRadio(
        page,
        (label) => parseOutputCount(label) === request.outputs,
        `output count 'x${request.outputs}'`,
      );
    } finally {
      await this.closeDirectSettings(page);
    }
  }

  private async applyDirectVideoDuration(page: Page, request: GenerationRequest): Promise<void> {
    if (request.durationSeconds === undefined) return;
    if (!(await this.openDirectSettings(page))) {
      throw new FlowError("ui_changed", "Could not open Flow Direct UI settings to apply video duration.");
    }
    try {
      const slider = await this.readDirectDurationSlider(page);
      if (!slider) {
        throw new FlowError(
          "unsupported_option",
          "The selected video model does not expose a duration slider in Flow Direct UI. Omit durationSeconds to use Flow's default duration.",
        );
      }
      const targetValue = sliderValueForDuration(request.durationSeconds, slider.min, slider.max, slider.minSeconds);
      if (targetValue === undefined) {
        const allowed = buildDurationRange(slider.min, slider.max, slider.minSeconds);
        throw new FlowError(
          "unsupported_option",
          `Duration ${request.durationSeconds}s is not offered by this model. Supported durations: ${allowed.join(", ")}s.`,
        );
      }
      await slider.locator.fill(String(targetValue));
      await page.waitForTimeout(150);
      let actualValue = Number.parseFloat(await slider.locator.inputValue().catch(() => ""));
      if (actualValue !== targetValue) {
        await slider.locator.evaluate((element, value) => {
          const input = element as HTMLInputElement;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(input, String(value));
          else input.value = String(value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }, targetValue);
        await page.waitForTimeout(150);
        actualValue = Number.parseFloat(await slider.locator.inputValue().catch(() => ""));
      }
      if (actualValue !== targetValue) {
        throw new FlowError(
          "ui_changed",
          `Flow Direct UI did not accept duration ${request.durationSeconds}s on the Length slider.`,
        );
      }
    } finally {
      await this.closeDirectSettings(page);
    }
  }

  private async acceptRightsModal(page: Page): Promise<boolean> {
    const rightsModal = page.locator('[role="dialog"]').filter({ hasText: /rights to use/i });
    if (!(await firstVisible([rightsModal]))) return false;
    const agree = await firstVisible([rightsModal.getByRole("button", { name: /^i agree$/i })]);
    if (!agree) return false;
    await agree.click();
    await page.waitForTimeout(300);
    return true;
  }

  private async countMatchingPickerOptions(dialog: Locator, filePath: string): Promise<{ ready: number; uploading: number; firstReady: Locator | null }> {
    const options = dialog.locator('button[role="option"]');
    const count = await options.count().catch(() => 0);
    let ready = 0;
    let uploading = 0;
    let firstReady: Locator | null = null;
    for (let index = 0; index < count; index += 1) {
      const option = options.nth(index);
      const text = await option.innerText().catch(() => "");
      const match = matchPickerOptionLabel(text, filePath);
      if (!match.matched) continue;
      const rowText = (await option.textContent().catch(() => "")) ?? "";
      const hasSpinner = await option.evaluate((el) =>
        Boolean(el.querySelector('[role="progressbar"], mat-spinner, mat-progress-spinner, [aria-busy="true"]')),
      ).catch(() => false);
      if (match.uploading || hasSpinner || /processing(?:\.\.\.|…)?/i.test(rowText)) {
        uploading += 1;
      } else {
        ready += 1;
        firstReady ??= option;
      }
    }
    return { ready, uploading, firstReady };
  }

  private async waitForPickerUploadsIdle(
    page: Page,
    dialog: Locator,
    files: string[],
    timeoutMs: number,
    waitGalleryProcessing: boolean,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.acceptRightsModal(page);
      const galleryProcessing = waitGalleryProcessing && await page.locator("body").evaluate((body) =>
        /\bProcessing(?:\.\.\.|…)/i.test((body as HTMLElement).innerText || body.textContent || ""),
      ).catch(() => false);
      if (!galleryProcessing) {
        let allReady = true;
        for (const file of files) {
          const state = await this.countMatchingPickerOptions(dialog, file);
          if (!state.firstReady || state.uploading > 0) {
            allReady = false;
            break;
          }
        }
        if (allReady) return;
      }
      await page.waitForTimeout(1_000);
    }
    throw new FlowError(
      "generation_timeout",
      `Timed out waiting for uploaded media (${files.map((file) => path.basename(file)).join(", ")}) to finish processing in Flow's asset picker.`,
    );
  }

  private async ensurePickerAssetsUploaded(
    page: Page,
    dialog: Locator,
    accountId: string,
    files: string[],
  ): Promise<void> {
    const projectUrl = page.url();
    const hashes = new Map<string, string>();
    const toUpload: string[] = [];
    for (const file of files) {
      const hash = await fileSha256(file);
      hashes.set(file, hash);
      const cached = await this.store.hasUploadedAsset(accountId, projectUrl, hash);
      const existing = cached ? await this.countMatchingPickerOptions(dialog, file) : null;
      if (!cached || !existing?.firstReady) {
        toUpload.push(file);
      }
    }
    if (!toUpload.length) return;
    await this.uploadFilesIntoPicker(page, dialog, toUpload);
    await page.waitForTimeout(1_500);
    const videoExts = new Set<string>(FLOW_ACCEPTED_VIDEO_EXTENSIONS);
    const batchHasVideo = toUpload.some((file) => videoExts.has(path.extname(file).toLowerCase()));
    await this.waitForPickerUploadsIdle(page, dialog, toUpload, batchHasVideo ? 180_000 : 45_000, batchHasVideo);
    for (const file of toUpload) {
      const hash = hashes.get(file);
      if (hash) await this.store.recordUploadedAsset(accountId, projectUrl, hash, path.basename(file));
    }
  }

  private async uploadFilesIntoPicker(page: Page, dialog: Locator, files: string[]): Promise<void> {
    const uploadButton = await firstVisible([dialog.locator('button[aria-label="Upload media"]')]);
    if (!uploadButton) throw new FlowError("ui_changed", "Could not find Flow's 'Upload media' button in the asset picker.");
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
    await uploadButton.click();
    const chooser = await chooserPromise;
    await chooser.setFiles(files);
    const modalDeadline = Date.now() + 2_500;
    while (Date.now() < modalDeadline) {
      if (await this.acceptRightsModal(page)) break;
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(1_000);
  }

  private async waitForChipReady(page: Page, chipsBefore: number): Promise<void> {
    const chips = page.locator(
      "flow-ingredient-bar flow-ingredient-chip, flow-ingredient-bar flow-image-ingredient-chip, flow-ingredient-bar flow-video-ingredient-chip",
    );
    const deadline = Date.now() + 8_000;
    let added = false;
    while (Date.now() < deadline) {
      if ((await chips.count().catch(() => 0)) > chipsBefore) {
        added = true;
        break;
      }
      await page.waitForTimeout(250);
    }
    if (!added) {
      throw new FlowError("ui_changed", "Selected asset did not appear in Flow's prompt ingredient bar.");
    }
    const processingDeadline = Date.now() + 60_000;
    while (Date.now() < processingDeadline) {
      const chipText = await chips.evaluateAll((elements) => elements.map((el) => el.textContent ?? "").join(" ")).catch(() => "");
      if (!/processing(?:\.\.\.|…)?|\buploading\b/i.test(chipText)) return;
      await page.waitForTimeout(1_000);
    }
    throw new FlowError("generation_timeout", "Attached Flow ingredient chip remained busy after 60 seconds.");
  }

  private async attachDirectFrame(page: Page, accountId: string, slotName: "Start" | "End", filePath: string): Promise<void> {
    const slotButton = await firstVisible([page.getByRole("button", { name: new RegExp(`^${slotName}$`) })]);
    if (!slotButton) {
      throw new FlowError("ui_changed", `Could not find the '${slotName}' frame slot button in Flow Frames mode.`);
    }
    await slotButton.click();
    const dialog = page.locator('div[role="dialog"][aria-label="Add assets to the project"]');
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    await this.ensurePickerAssetsUploaded(page, dialog, accountId, [filePath]);
    const state = await this.countMatchingPickerOptions(dialog, filePath);
    if (!state.firstReady) {
      throw new FlowError("ui_changed", `Uploaded frame '${path.basename(filePath)}' was not found in Flow's asset picker.`);
    }
    await state.firstReady.scrollIntoViewIfNeeded();
    await state.firstReady.click();
    await dialog.waitFor({ state: "hidden", timeout: 5_000 }).catch(async () => {
      const close = await firstVisible([dialog.locator('button[aria-label="Close"]')]);
      await close?.click().catch(() => undefined);
    });
    await page.waitForTimeout(300);
  }

  private async attachDirectReferences(page: Page, request: GenerationRequest): Promise<void> {
    const isFramesMode = request.mediaType === "video"
      && (request.videoMode === "frames" || Boolean(request.startFrame || request.endFrame));
    if (isFramesMode) {
      const startFile = request.startFrame ?? request.referenceFiles[0];
      const endFile = request.endFrame ?? request.referenceFiles[1];
      const frameFiles = [startFile, endFile].filter((file): file is string => Boolean(file));
      if (!frameFiles.length) return;
      for (const file of frameFiles) await access(file);
      if (startFile) await this.attachDirectFrame(page, request.accountId, "Start", startFile);
      if (endFile) await this.attachDirectFrame(page, request.accountId, "End", endFile);
      return;
    }

    if (!request.referenceFiles.length) return;
    for (const file of request.referenceFiles) await access(file);
    const openPicker = async (): Promise<Locator> => {
      const dialog = page.locator('div[role="dialog"][aria-label="Add assets to the project"]');
      if (await firstVisible([dialog])) return dialog;
      const addButton = await firstVisible([page.locator('button[aria-label="Add ingredients to the prompt box"]')]);
      if (!addButton) {
        throw new FlowError("ui_changed", "Could not find 'Add ingredients to the prompt box' in Flow Direct UI.");
      }
      await addButton.click();
      await dialog.waitFor({ state: "visible", timeout: 10_000 });
      return dialog;
    };

    const dialog = await openPicker();
    await this.ensurePickerAssetsUploaded(page, dialog, request.accountId, request.referenceFiles);
    for (const file of request.referenceFiles) {
      const activeDialog = await openPicker();
      const state = await this.countMatchingPickerOptions(activeDialog, file);
      if (!state.firstReady) {
        throw new FlowError("ui_changed", `Uploaded media '${path.basename(file)}' was not found in Flow's asset picker.`);
      }
      const chipsBefore = await page
        .locator("flow-ingredient-bar flow-ingredient-chip, flow-ingredient-bar flow-image-ingredient-chip, flow-ingredient-bar flow-video-ingredient-chip")
        .count()
        .catch(() => 0);
      await state.firstReady.scrollIntoViewIfNeeded();
      await state.firstReady.click();
      await this.waitForChipReady(page, chipsBefore);
    }
    const close = await firstVisible([dialog.locator('button[aria-label="Close"]')]);
    if (close) {
      await close.click().catch(() => undefined);
      await page.waitForTimeout(200);
    }
  }

  private async openProject(page: Page, projectName?: string): Promise<void> {
    const projectWorkspaceUrl = canonicalFlowProjectUrl(page.url());
    if (projectWorkspaceUrl !== page.url()) {
      await page.goto(projectWorkspaceUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1_000);
    }
    if (await firstVisible([this.promptLocator(page)])) return;

    await Promise.race([
      page.locator('a[href*="/tools/flow/project/"], a[href*="/project/"]').first().waitFor({ state: "visible", timeout: 8_000 }),
      page.locator("button").filter({ has: page.locator("i", { hasText: /^add_2$/ }) }).last()
        .waitFor({ state: "visible", timeout: 8_000 }),
      page.getByRole("button", { name: /new project|create project|start.*project|新建项目|创建项目|nuevo proyecto|crear proyecto/i }).first()
        .waitFor({ state: "visible", timeout: 8_000 }),
    ]).catch(() => undefined);

    if (projectName) {
      const project = await firstVisible([
        page.getByRole("link", { name: new RegExp(projectName, "i") }),
        page.getByRole("button", { name: new RegExp(projectName, "i") }),
        page.getByText(projectName, { exact: false }),
      ]);
      if (project) {
        await project.click();
        if (await this.waitForPrompt(page)) return;
      }
    }

    const recentProject = await firstVisible([
      page.locator('a[href*="/tools/flow/project/"], a[href*="/project/"]').first(),
    ]);
    if (recentProject) {
      await recentProject.click();
      if (await this.waitForPrompt(page)) return;
    }

    const create = await firstVisible([
      page.getByRole("button", { name: /new project|create project|start.*project|新建项目|创建项目/i }),
      page.getByRole("button", { name: /nuevo proyecto|crear proyecto/i }),
      page.locator("button").filter({ has: page.locator("i", { hasText: /^add_2$/ }) }).last(),
      page.getByText(/\+\s*new project|new project|新建项目/i),
    ]);
    if (!create) {
      throw new FlowError(
        "ui_changed",
        "Could not find a Flow project or the New project control.",
        ["Reconnect with flow_begin_account_connection and flow_complete_account_connection, then retry."],
      );
    }
    await create.click();
    if (!(await this.waitForPrompt(page))) {
      throw new FlowError("ui_changed", "A Flow project opened, but the prompt editor could not be located.");
    }
  }

  private async waitForPrompt(page: Page, timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await firstVisible([this.promptLocator(page)])) return true;
      await page.waitForTimeout(500);
    }
    return false;
  }

  private async configureGeneration(page: Page, request: GenerationRequest): Promise<void> {
    const durationHints = uniqueNumbers((await page.locator("body").innerText().catch(() => ""))
      .split(/\n+/)
      .map((text) => parseDurationSeconds(text))
      .filter((value): value is number => value !== undefined));
    if (await this.openAgentSettings(page)) {
      await this.configureAgentGeneration(page, request, durationHints);
      return;
    }

    const settings = await firstVisible([
      page.getByRole("button", { name: /settings|options|generation settings/i }).last(),
      page.getByRole("button", { name: /nano banana|veo|omni|image|video/i }).last(),
    ]);
    if (!settings) {
      throw new FlowError("ui_changed", "Could not find Flow's generation settings/model control.");
    }
    await settings.click();
    await page.waitForTimeout(300);

    await this.clickChoice(page, request.mediaType === "video" ? /^video$/i : /^image$/i, "media type");
    if (request.model && request.model !== "ui-default") {
      await this.openAndChoose(page, /model/i, new RegExp(this.escapeRegex(request.model), "i"), "model");
    }
    if (request.aspectRatio && request.aspectRatio !== "ui-default") {
      await this.openAndChoose(
        page,
        /aspect ratio|orientation/i,
        new RegExp(`^${this.escapeRegex(request.aspectRatio)}$`, "i"),
        "aspect ratio",
      );
    }
    if (request.mediaType === "video" && request.durationSeconds) {
      await this.openAndChoose(
        page,
        /duration|length/i,
        new RegExp(`^${request.durationSeconds}\\s*(?:s|sec|seconds?)$`, "i"),
        "duration",
      );
    }
    await this.openAndChoose(
      page,
      /outputs?|variations?/i,
      new RegExp(`^${request.outputs}(?:\\s+outputs?)?$`, "i"),
      "output count",
    );
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  private async openAgentSettings(page: Page): Promise<boolean> {
    const tune = await firstVisible([
      page.locator("button").filter({ has: page.locator("i", { hasText: /^tune$/ }) }),
      page.locator("button").filter({ has: page.locator("i", { hasText: /^settings_2$/ }) }),
    ]);
    if (!tune) return false;
    await tune.click();
    await page.waitForTimeout(400);
    return (await page.locator('[role="tablist"]').count()) >= 2;
  }

  private async readAgentSettings(page: Page, durationHints: number[]): Promise<AgentSettingsCapabilities> {
    const ratioGroups: string[][] = [];
    const outputGroups: number[][] = [];
    const tablists = page.locator('[role="tablist"]');
    const tablistCount = await tablists.count();
    for (let index = 0; index < tablistCount; index += 1) {
      const list = tablists.nth(index);
      if (!(await list.isVisible().catch(() => false))) continue;
      const labels = await visibleText(list.locator('[role="tab"]'));
      const ratios = unique(labels.flatMap((label) => label.match(/\b(?:16:9|9:16|1:1|4:3|3:4)\b/g) ?? []));
      if (ratios.length) ratioGroups.push(ratios);
      const outputs = uniqueNumbers(labels.map(parseOutputCount).filter((value): value is number => value !== undefined));
      if (outputs.length && outputs.every((value) => value >= 1 && value <= 4)) outputGroups.push(outputs);
    }

    const modelGroups: CapabilityOption[][] = [];
    const dropdowns = page.locator('button[aria-haspopup="menu"]');
    const dropdownCount = await dropdowns.count();
    for (let index = 0; index < dropdownCount; index += 1) {
      const dropdown = dropdowns.nth(index);
      if (!(await dropdown.isVisible().catch(() => false))) continue;
      const selectedLabel = cleanCapabilityLabel(await dropdown.innerText().catch(() => ""));
      if (!/(?:banana|omni|veo|imagen)/i.test(selectedLabel)) continue;
      await dropdown.click();
      await page.waitForTimeout(200);
      const labels = await visibleText(page.locator('[role="menuitem"]'));
      const options = labels
        .map(cleanCapabilityLabel)
        .filter((label) => /(?:banana|omni|veo|imagen)/i.test(label))
        .map((label) => ({
          id: normalizeCapabilityId(label),
          label,
          selected: normalizeCapabilityId(label) === normalizeCapabilityId(selectedLabel),
        }));
      if (options.length) modelGroups.push(options);
      await page.keyboard.press("Escape").catch(() => undefined);
    }

    return {
      models: {
        image: modelGroups[0] ?? [],
        video: modelGroups.at(-1) ?? [],
      },
      ratios: {
        image: ratioGroups[0] ?? [],
        video: ratioGroups.at(-1) ?? [],
      },
      outputs: {
        image: outputGroups[0] ?? [],
        video: outputGroups.at(-1) ?? [],
      },
      durationSeconds: uniqueNumbers(durationHints),
    };
  }

  private async configureAgentGeneration(
    page: Page,
    request: GenerationRequest,
    durationHints: number[],
  ): Promise<void> {
    const capabilities = await this.readAgentSettings(page, durationHints);
    const media = request.mediaType;
    const modelOptions = capabilities.models[media];
    if (request.model && request.model !== "ui-default") {
      const requestedId = normalizeCapabilityId(request.model);
      const requested = modelOptions.find((option) => option.id === requestedId);
      if (!requested) {
        throw new FlowError(
          "unsupported_option",
          `Model '${request.model}' is not offered for ${media} generation.`,
          modelOptions.map((option) => `${option.id} (${option.label})`),
        );
      }
      if (!requested.selected) {
        const modelButtons = page.locator('button[aria-haspopup="menu"]').filter({ hasText: /banana|omni|veo|imagen/i });
        const target = media === "image" ? await firstVisible([modelButtons.first()]) : await firstVisible([modelButtons.last()]);
        if (!target) throw new FlowError("ui_changed", `Could not find the ${media} model dropdown.`);
        await target.click();
        await page.waitForTimeout(200);
        const items = page.locator('[role="menuitem"]');
        let choice: Locator | null = null;
        const count = await items.count();
        for (let index = 0; index < count; index += 1) {
          const item = items.nth(index);
          if (!await item.isVisible().catch(() => false)) continue;
          if (normalizeCapabilityId(await item.innerText().catch(() => "")) === requestedId) {
            choice = item;
            break;
          }
        }
        if (!choice) throw new FlowError("ui_changed", `Flow listed '${requested.label}', but its menu item disappeared.`);
        await choice.click();
      }
    }

    if (request.aspectRatio && request.aspectRatio !== "ui-default") {
      await this.chooseAgentTab(page, request.aspectRatio, media, "aspect ratio", (label) => label.includes(":"));
    }
    await this.chooseAgentTab(
      page,
      String(request.outputs),
      media,
      "output count",
      (label) => label.split(/\s+/).some((part) => parseOutputCount(part) !== undefined),
      (label) => parseOutputCount(label) === request.outputs,
    );

    if (request.mediaType === "video" && request.durationSeconds) {
      if (!capabilities.durationSeconds.length) {
        throw new FlowError(
          "unsupported_option",
          "The current Flow Agent UI does not expose a selectable video duration. Omit durationSeconds to use the selected model's Flow default.",
        );
      }
      if (!capabilities.durationSeconds.includes(request.durationSeconds)) {
        throw new FlowError(
          "unsupported_option",
          `The current video configuration offers ${capabilities.durationSeconds.join(", ")} seconds, not ${request.durationSeconds} seconds.`,
        );
      }
    }

    const save = await lastVisible(page.locator("button"));
    if (!save) throw new FlowError("ui_changed", "Could not find the agent-settings save control.");
    await save.click();
    await page.waitForTimeout(500);
  }

  private async chooseAgentTab(
    page: Page,
    requested: string,
    media: MediaType,
    label: string,
    groupPredicate: (text: string) => boolean,
    choicePredicate: (text: string) => boolean = (text) => cleanCapabilityLabel(text) === requested,
  ): Promise<void> {
    const groups: Locator[] = [];
    const tablists = page.locator('[role="tablist"]');
    const count = await tablists.count();
    for (let index = 0; index < count; index += 1) {
      const list = tablists.nth(index);
      if (!await list.isVisible().catch(() => false)) continue;
      const text = (await list.innerText().catch(() => "")).replace(/\s+/g, " ");
      if (groupPredicate(text)) groups.push(list);
    }
    const group = media === "image" ? groups[0] : groups.at(-1);
    if (!group) throw new FlowError("unsupported_option", `Flow did not expose a ${media} ${label} control.`);
    const tabs = group.locator('[role="tab"]');
    const tabCount = await tabs.count();
    for (let index = 0; index < tabCount; index += 1) {
      const tab = tabs.nth(index);
      if (choicePredicate(await tab.innerText().catch(() => ""))) {
        await tab.click();
        return;
      }
    }
    throw new FlowError("unsupported_option", `The requested ${label} '${requested}' is not offered for ${media}.`);
  }

  private async openAndChoose(page: Page, controlName: RegExp, choice: RegExp, label: string): Promise<void> {
    let selected = await this.tryClickChoice(page, choice);
    if (selected) return;
    const control = await firstVisible([
      page.getByRole("button", { name: controlName }),
      page.getByText(controlName),
    ]);
    if (control) {
      await control.click();
      await page.waitForTimeout(250);
      selected = await this.tryClickChoice(page, choice);
    }
    if (!selected) {
      throw new FlowError(
        "unsupported_option",
        `The requested ${label} was not offered by the current Flow UI for this account or generation mode.`,
        ["Call flow_inspect_account to see visible controls, or use ui-default where supported."],
      );
    }
  }

  private async clickChoice(page: Page, choice: RegExp, label: string): Promise<void> {
    if (!(await this.tryClickChoice(page, choice))) {
      throw new FlowError("ui_changed", `Could not select Flow ${label}.`);
    }
  }

  private async tryClickChoice(page: Page, choice: RegExp): Promise<boolean> {
    const candidate = await firstVisible([
      page.getByRole("option", { name: choice }),
      page.getByRole("menuitem", { name: choice }),
      page.getByRole("button", { name: choice }),
      page.getByText(choice, { exact: true }),
    ]);
    if (!candidate) return false;
    await candidate.click();
    await page.waitForTimeout(200);
    return true;
  }

  private async attachReferences(page: Page, files: string[]): Promise<void> {
    if (!files.length) return;
    for (const file of files) await access(file);
    let input = page.locator('input[type="file"]');
    if ((await input.count()) === 0) {
      const add = await firstVisible([
        page.getByRole("button", { name: /add.*(?:image|media|ingredient|reference|frame)|upload/i }),
        page.getByText(/add.*(?:image|media|ingredient|reference|frame)|upload/i),
      ]);
      if (add) await add.click();
      input = page.locator('input[type="file"]');
    }
    if ((await input.count()) === 0) {
      throw new FlowError("ui_changed", "Reference files were supplied, but Flow's file input could not be found.");
    }
    await input.last().setInputFiles(files);
    await page.waitForTimeout(1_000);
  }

  private async fillPrompt(page: Page, prompt: string): Promise<void> {
    const editor = await firstVisible([this.promptLocator(page)]);
    if (!editor) throw new FlowError("ui_changed", "Could not locate Flow's prompt editor.");
    const tag = await editor.evaluate((element) => element.tagName.toLowerCase());
    if (tag === "textarea" || tag === "input") await editor.fill(prompt);
    else {
      await editor.click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.insertText(prompt);
    }
  }

  private async ensureAgentAutoApprove(page: Page): Promise<boolean> {
    await page.keyboard.press("Escape").catch(() => undefined);
    const closeSettings = async (): Promise<void> => {
      const close = await lastVisible(
        page.locator("button").filter({ has: page.locator("i", { hasText: /^close$/ }) }),
      );
      if (close) await close.click().catch(() => undefined);
      else await page.keyboard.press("Escape").catch(() => undefined);
      await page.waitForTimeout(200);
    };
    const waitForRadio = async (timeoutMs: number): Promise<Locator | null> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const radio = await firstVisible([page.locator('[role="radio"][value="AUTO_APPROVE"]')]);
        if (radio) return radio;
        await page.waitForTimeout(200);
      }
      return firstVisible([page.locator('[role="radio"][value="AUTO_APPROVE"]')]);
    };
    const collectSettingsTriggers = async (): Promise<Locator[]> => {
      const triggers: Locator[] = [];
      for (const iconPattern of [/^tune$/, /^settings_2$/]) {
        const buttons = page.locator("button").filter({ has: page.locator("i", { hasText: iconPattern }) });
        const count = await buttons.count().catch(() => 0);
        for (let index = count - 1; index >= 0; index -= 1) {
          const candidate = buttons.nth(index);
          if (await candidate.isVisible().catch(() => false)) triggers.push(candidate);
        }
      }
      return triggers;
    };
    const openSettings = async (waitMs: number, required: boolean): Promise<Locator | null> => {
      const deadline = Date.now() + waitMs;
      let triggers: Locator[] = [];
      while (true) {
        const alreadyOpen = await firstVisible([page.locator('[role="radio"][value="AUTO_APPROVE"]')]);
        if (alreadyOpen) return alreadyOpen;
        triggers = await collectSettingsTriggers();
        if (triggers.length > 0 || Date.now() >= deadline) break;
        await page.waitForTimeout(250);
      }
      if (!triggers.length) {
        if (required) {
          throw new FlowError("ui_changed", "Flow Agent settings could not be opened to disable repeated credit confirmations.");
        }
        return null;
      }
      for (const trigger of triggers) {
        await trigger.click().catch(() => undefined);
        const radio = await waitForRadio(800);
        if (radio) return radio;
        await closeSettings();
      }
      if (required) {
        throw new FlowError("ui_changed", "Flow Agent settings did not expose the language-independent AUTO_APPROVE option.");
      }
      return null;
    };

    let autoApprove = await openSettings(3_000, false);
    if (!autoApprove) return false;
    if (await autoApprove.getAttribute("aria-checked") !== "true") {
      await autoApprove.click();
      const save = await lastVisible(page.locator("button:not([role])").filter({ hasNot: page.locator("i") }));
      if (!save) {
        throw new FlowError("ui_changed", "Flow Agent settings did not expose its Save control.");
      }
      await save.click();
      await page.waitForTimeout(500);
      if (await autoApprove.isVisible().catch(() => false)) await closeSettings();

      autoApprove = await openSettings(2_000, true);
      if (!autoApprove || await autoApprove.getAttribute("aria-checked") !== "true") {
        throw new FlowError("generation_failed", "Flow did not persist its AUTO_APPROVE credit-confirmation setting after Save.");
      }
    }
    await closeSettings();
    return true;
  }

  private async clickGenerate(page: Page, mediaType: MediaType, mediaBaseline: number): Promise<void> {
    const agentUi = Boolean(await firstVisible([
      page.locator("button").filter({ has: page.locator("i", { hasText: /^tune$/ }) }),
    ]));
    const checkIcons = page.locator("i.google-symbols").filter({ hasText: /^check$/ });
    const approvalBaseline = await visibleCount(checkIcons);
    const button = await firstVisible([
      page.locator('button[aria-label="Start generation"]'),
      page.locator("button").filter({ has: page.locator("i", { hasText: /^arrow_forward$/ }) }).last(),
      page.getByRole("button", { name: /^generate(?: image| video)?$/i }).last(),
      page.getByRole("button", { name: /^(?:crear|generar)$/i }).last(),
      page.getByText(/^generate(?: image| video)?$/i),
    ]);
    if (!button) throw new FlowError("ui_changed", "Could not find Flow's Generate control.");
    if (!(await button.isEnabled().catch(() => true))) {
      throw new FlowError("generation_failed", "Flow's Generate control is disabled after configuring the request.");
    }
    await button.click();
    await page.waitForTimeout(500);
    if (agentUi) {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const checks = await visibleCount(checkIcons);
        const preferredApproval = preferredPersistentApprovalIndex(approvalBaseline, checks);
        if (preferredApproval !== null) {
          const persistentCheck = await lastVisible(checkIcons);
          if (!persistentCheck) continue;
          const approve = persistentCheck.locator("xpath=ancestor::button[1]");
          await approve.click();
          await page.waitForTimeout(500);
          return;
        }
        if (await this.mediaLocator(page, mediaType).count() > mediaBaseline) return;
        const body = (await page.locator("body").innerText().catch(() => "")).slice(-8_000);
        if (FAILURE_TEXT.test(body)) throw new FlowError("generation_failed", "Flow reported that generation could not start.");
        await page.waitForTimeout(1_000);
      }
      throw new FlowError("ui_changed", "Flow Agent did not expose a credit confirmation or begin generation within 120 seconds.");
    }
    const dialog = await firstVisible([page.locator('[role="dialog"]')]);
    if (dialog) {
      const confirm = await lastVisible(dialog.locator("button"));
      if (confirm && await confirm.isEnabled().catch(() => false)) {
        const icon = await confirm.locator("i").innerText().catch(() => "");
        const text = (await confirm.innerText().catch(() => "")).trim();
        if (!/^close$/i.test(icon.trim()) && !/^(?:close|cancel)$/i.test(text)) await confirm.click();
      }
    }
  }

  private mediaLocator(page: Page, type: MediaType): Locator {
    if (type === "video") return page.locator("video, flow-video-tile img.thumbnail.fluid-media, flow-video-tile img.fluid-media");
    return page.locator('img.image.fluid-image, img[src*="/asb/"], img[src*="flow-content.google/image/"], img[src^="blob:"], img[src*="googleusercontent"], img[src*="ggpht"]');
  }

  private async readFailedTiles(page: Page): Promise<{ count: number; latestMessage?: string }> {
    const messages = await page.locator("flow-video-tile, flow-image-tile").evaluateAll((elements) =>
      elements
        .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
        .filter((text) => /\bwarning\s+failed\b|\bour policies prevent\b|\byou will be refunded\b|\bgeneration failed\b|\bblocked by policy\b/i.test(text)),
    ).catch(() => [] as string[]);
    const latest = messages[0]?.slice(0, 320);
    return { count: messages.length, ...(latest ? { latestMessage: latest } : {}) };
  }

  private async mediaSnapshots(page: Page, type: MediaType): Promise<MediaSnapshot[]> {
    const raw = await this.mediaLocator(page, type).evaluateAll(
      (elements, params: { targetType: MediaType; flowTileMinWidth: number; legacyImageMinWidth: number }) => elements.map((element, index) => {
      const { targetType, flowTileMinWidth, legacyImageMinWidth } = params;
      const src = element instanceof HTMLImageElement
        ? (element.currentSrc || element.getAttribute("src") || "")
        : element instanceof HTMLVideoElement
          ? (element.currentSrc || element.getAttribute("src") || "")
          : "";
      const insideIngredientBar = Boolean(element.closest("flow-ingredient-bar"));
      const insideDialog = Boolean(element.closest('[role="dialog"]'));
      const insideVideoTile = Boolean(element.closest("flow-video-tile"));
      const isAvatar = element instanceof HTMLImageElement && (
        Boolean(element.closest('[class*="gb_"]'))
        || /\b(?:ogw\/|ring\/pr_)/i.test(src)
        || /\bgb_/i.test(element.className)
      );
      if (insideIngredientBar || insideDialog || isAvatar) return null;
      if (targetType === "image" && insideVideoTile) return null;

      const keys: string[] = [];
      let sourceUrl: string | undefined;
      const addUrl = (rawUrl: string | null | undefined) => {
        if (!rawUrl) return;
        try {
          sourceUrl ??= new URL(rawUrl, window.location.href).href;
        } catch {
          return;
        }
        keys.push(`url:${rawUrl}`);
        if (!rawUrl.startsWith("blob:")) {
          try {
            const parsed = new URL(rawUrl, window.location.href);
            const originalParameterCount = [...parsed.searchParams].length;
            for (const name of [...parsed.searchParams.keys()]) {
              if (/^(?:x-goog-|signature$|sig$|expire$|expires$|token$|key-pair-id$|keyname$)/i.test(name)) {
                parsed.searchParams.delete(name);
              }
            }
            parsed.hash = "";
            parsed.searchParams.sort();
            if (parsed.searchParams.size > 0 || originalParameterCount === 0) {
              keys.push(`url-stable:${parsed.toString()}`);
            }
          } catch {
            return;
          }
        }
      };

      if (element instanceof HTMLVideoElement) {
        addUrl(element.currentSrc);
        addUrl(element.getAttribute("src"));
        addUrl(element.poster);
        for (const source of element.querySelectorAll("source")) addUrl(source.src || source.getAttribute("src"));
      } else if (element instanceof HTMLImageElement) {
        addUrl(element.currentSrc);
        addUrl(element.getAttribute("src"));
      }

      let current: Element | null = element;
      for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
        for (const attribute of ["data-asset-id", "data-generation-id", "data-media-id"]) {
          const value = current.getAttribute(attribute);
          if (value) keys.push(`${attribute}:${value}`);
        }
      }

      if (!keys.length) {
        const html = element as HTMLElement;
        html.dataset.flowMcpAssetKey ||= `dom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        keys.push(html.dataset.flowMcpAssetKey);
      }

      const isFlowTileImage = element instanceof HTMLImageElement && (src.includes("/asb/") || src.includes("flow-content.google/image/"));
      const tile = element.closest("flow-video-tile, flow-image-tile, [data-media-id], [data-asset-id], [data-generation-id]");
      const tileText = (tile?.textContent ?? "").replace(/\s+/g, " ").trim();
      const stillGenerating = /processing(?:\.\.\.|…)?|\b\d{1,3}%/i.test(tileText);

      const ready = element instanceof HTMLVideoElement
        ? element.readyState >= 1 && Number.isFinite(element.duration) && element.duration > 0
        : element instanceof HTMLImageElement && element.complete && !stillGenerating && (
          isFlowTileImage ? element.naturalWidth >= flowTileMinWidth : element.naturalWidth >= legacyImageMinWidth
        );
      return { index, keys: [...new Set(keys)], ready, ...(sourceUrl ? { sourceUrl } : {}) };
    }).filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      { targetType: type, flowTileMinWidth: FLOW_TILE_MIN_WIDTH, legacyImageMinWidth: LEGACY_IMAGE_MIN_WIDTH },
    );

    return raw.map((snapshot) => {
      const asbKeys = snapshot.keys
        .filter((key) => key.startsWith("url:"))
        .map((key) => normalizeAsbUrlKey(key.slice(4)))
        .filter((key): key is string => Boolean(key));
      if (snapshot.sourceUrl) {
        const fromSource = normalizeAsbUrlKey(snapshot.sourceUrl);
        if (fromSource) asbKeys.push(fromSource);
      }
      return {
        ...snapshot,
        keys: [...new Set([...snapshot.keys, ...asbKeys])],
      };
    });
  }

  private async stableMediaBaseline(page: Page, type: MediaType): Promise<MediaSnapshot[]> {
    const deadline = Date.now() + 3_000;
    let previous = "";
    let stableRounds = 0;
    let snapshots: MediaSnapshot[] = [];
    while (Date.now() < deadline && stableRounds < 2) {
      snapshots = await this.mediaSnapshots(page, type);
      const signature = JSON.stringify(snapshots.map((snapshot) => snapshot.keys).sort());
      stableRounds = signature === previous ? stableRounds + 1 : 0;
      previous = signature;
      if (stableRounds < 2) await page.waitForTimeout(400);
    }
    return snapshots;
  }

  private async waitForNewMedia(
    page: Page,
    type: MediaType,
    baselineKeys: string[],
    expectedCount: number,
    timeoutSeconds: number,
    baselineFailureCount = 0,
  ): Promise<MediaSnapshot[] | null> {
    const deadline = Date.now() + timeoutSeconds * 1_000;
    const isDirect = (await this.detectUiMode(page)) === "direct";
    while (Date.now() < deadline) {
      if (isDirect) {
        const failedTiles = await this.readFailedTiles(page);
        if (failedTiles.count > baselineFailureCount) {
          throw new FlowError(
            "generation_failed",
            failedTiles.latestMessage
              ? `Flow generation failed: ${failedTiles.latestMessage}`
              : "Flow reported that the generation failed.",
          );
        }
      } else {
        const body = (await page.locator("body").innerText().catch(() => "")).slice(-10_000);
        if (FAILURE_TEXT.test(body)) {
          throw new FlowError("generation_failed", "Flow reported that the generation failed or requires attention.");
        }
      }
      const media = this.mediaLocator(page, type);
      await media.evaluateAll((elements) => {
        for (const element of elements) {
          if (element instanceof HTMLVideoElement && element.readyState < 1 && (element.networkState === 0 || element.networkState === 3)) {
            element.preload = "metadata";
            element.load();
          }
        }
      }).catch(() => undefined);
      const candidates = selectNewMedia(await this.mediaSnapshots(page, type), baselineKeys);
      const readiness = await Promise.all(candidates.map(async (candidate) => ({
        candidate,
        ready: candidate.ready
          || (!isFlowTileThumbnailUrl(candidate.sourceUrl) && await this.isMediaSourceReady(page, candidate, type)),
      })));
      const ready = readiness.filter((entry) => entry.ready).map((entry) => entry.candidate);
      if (ready.length >= expectedCount) {
        return ready.slice(0, expectedCount);
      }
      await page.waitForTimeout(2_000);
    }
    return null;
  }

  private async isMediaSourceReady(page: Page, candidate: MediaSnapshot, type: MediaType): Promise<boolean> {
    if (!candidate.sourceUrl || candidate.sourceUrl.startsWith("blob:")) return false;
    try {
      const response = await page.context().request.head(candidate.sourceUrl, { timeout: 8_000 });
      const contentType = response.headers()["content-type"]?.toLowerCase() ?? "";
      const ready = response.ok() && contentType.startsWith(`${type}/`);
      await response.dispose();
      return ready;
    } catch {
      return false;
    }
  }

  private async openAssetMenu(page: Page, media: Locator): Promise<void> {
    await page.keyboard.press("Escape").catch(() => undefined);
    let surface = media;
    if (!await surface.isVisible().catch(() => false)) {
      const parentButton = media.locator("xpath=ancestor::button[1]");
      if (await parentButton.isVisible().catch(() => false)) surface = parentButton;
    }
    if (!await surface.isVisible().catch(() => false)) {
      throw new FlowError("ui_changed", "The generated asset exists, but Flow did not expose a visible asset card.");
    }
    await surface.scrollIntoViewIfNeeded();
    await surface.dispatchEvent("contextmenu", { button: 2 });
    await page.waitForTimeout(300);
    const menuVisible = await firstVisible([
      page.locator('[role="menuitem"]').filter({ hasText: /download/i }),
      page.locator('[role="menuitem"]').filter({ has: page.locator("i.google-symbols", { hasText: /^download$/ }) }),
      page.locator('[role="menu"]'),
    ]);
    if (menuVisible) return;

    await page.keyboard.press("Escape").catch(() => undefined);
    await surface.hover();
    const more = await firstVisible([
      surface.locator("xpath=ancestor-or-self::*[position() <= 4]//button").filter({ has: page.locator("i.google-symbols", { hasText: /^more_vert$/ }) }).last(),
      page.getByRole("button", { name: /more|menu|options/i }).last(),
      page.locator('button[aria-label*="more" i], button[aria-label*="menu" i]').last(),
    ]);
    if (!more) throw new FlowError("ui_changed", "Could not open the generated asset's context menu.");
    await more.click();
    await page.waitForTimeout(300);
  }

  private async readVideoDownloadOptions(page: Page, media: Locator): Promise<import("./types.js").UpscaleOption[]> {
    await media.evaluate((element) => {
      if (!(element instanceof HTMLVideoElement)) return;
      if (element.readyState < 1) {
        element.preload = "metadata";
        element.load();
      }
    }).catch(() => undefined);
    await page.waitForTimeout(500);
    const originalHeight = await media.evaluate((element) => element instanceof HTMLVideoElement ? element.videoHeight : 0)
      .catch(() => 0);
    await this.openAssetMenu(page, media);
    const download = await firstVisible([
      page.locator('[role="menuitem"]').filter({ has: page.locator("i.google-symbols", { hasText: /^download$/ }) }),
      page.locator('[role="menuitem"]').filter({ hasText: /download/i }),
    ]);
    if (download) {
      const hasPopup = await download.getAttribute("aria-haspopup");
      if (!hasPopup) return [];
      await download.hover({ force: true });
      await page.waitForTimeout(400);
    }
    const entries: AssetMenuEntry[] = [];
    const items = page.locator('[role="menuitem"], [role="option"]');
    const itemCount = await items.count();
    for (let index = 0; index < itemCount; index += 1) {
      const item = items.nth(index);
      if (!await item.isVisible().catch(() => false)) continue;
      const text = await item.innerText().catch(() => "");
      if (!text.trim()) continue;
      const disabled = await item.evaluate((element) =>
        element.getAttribute("aria-disabled") === "true"
          || element.hasAttribute("data-disabled")
          || (element instanceof HTMLButtonElement && element.disabled),
      ).catch(() => false);
      entries.push({ text, disabled });
    }
    return extractUpscaleOptions(entries, originalHeight || undefined);
  }

  private async findVisibleMenuOption(page: Page, id: string): Promise<Locator | null> {
    const items = page.locator('[role="menuitem"], [role="option"]');
    const itemCount = await items.count();
    for (let index = 0; index < itemCount; index += 1) {
      const item = items.nth(index);
      if (!await item.isVisible().catch(() => false)) continue;
      if (normalizeUpscaleId(await item.innerText().catch(() => "")) === normalizeUpscaleId(id)) return item;
    }
    return null;
  }

  private async upscaleLatest(
    page: Page,
    job: FlowJob,
    requested: Exclude<UpscaleFactor, "none">,
    timeoutSeconds: number,
  ): Promise<boolean> {
    const media = this.mediaLocator(page, "video");
    const before = await this.mediaSnapshots(page, "video");
    const tracked = this.resolveTrackedMedia(before, job);
    const targetSnapshot = tracked.at(-1);
    if (!targetSnapshot) throw new FlowError("unsupported_option", "No generated video is visible to upscale.");
    const target = media.nth(targetSnapshot.index);
    const discovered = await this.readVideoDownloadOptions(page, target);
    const options = discovered
      .filter((option) => option.kind === "upscale" && option.available)
      .map((option) => option.id);

    const chosen = chooseUpscaleOption(options, requested);
    await this.store.updateJob(job, "upscaling", {
      availableUpscales: options,
      chosenUpscale: chosen,
      upscaleSubmitted: true,
      upscaleBaselineMediaKeys: flattenMediaKeys(before),
    });
    const choice = await this.findVisibleMenuOption(page, chosen);
    if (!choice) throw new FlowError("ui_changed", `Flow offered '${chosen}', but its control disappeared before selection.`);
    const downloadWait = page.waitForEvent("download", { timeout: timeoutSeconds * 1_000 })
      .then((download) => ({ kind: "download" as const, download }))
      .catch(() => ({ kind: "download_timeout" as const }));
    const mediaWait = this.waitForNewMedia(page, "video", flattenMediaKeys(before), 1, timeoutSeconds)
      .then((generated) => ({ kind: "media" as const, generated }));
    await choice.click();
    const result = await Promise.race([downloadWait, mediaWait]);
    if (result.kind === "download") {
      await this.saveCapturedDownload(job, result.download, chosen);
      return true;
    }
    const generated = result.kind === "media" ? result.generated : (await mediaWait).generated;
    if (!generated) {
      await this.store.updateJob(job, "processing");
      return false;
    }
    await this.store.updateJob(job, "ready", { generatedAssets: identitiesFor(generated) });
    return true;
  }

  private resolveTrackedMedia(snapshots: MediaSnapshot[], job: FlowJob): MediaSnapshot[] {
    if (!job.generatedAssets?.length) {
      throw new FlowError(
        "job_asset_identity_missing",
        "This job has no exact generated-asset identity. Refusing to guess from gallery order; generate it again with the current MCP version.",
      );
    }
    const resolved = resolveMediaIdentities(snapshots, job.generatedAssets);
    if (!resolved) {
      throw new FlowError(
        "generated_asset_not_found",
        "Flow no longer exposes a unique match for this job's generated asset. Refusing to download a different gallery item.",
      );
    }
    return resolved;
  }

  private async pickOriginalDownloadOption(
    page: Page,
    preferredResolution?: string,
    requireExplicitDownloadMatch = false,
  ): Promise<Locator | null> {
    const items = page.locator('[role="menuitem"], [role="option"]');
    const count = await items.count().catch(() => 0);
    const enabled: Array<{ locator: Locator; text: string }> = [];
    for (let index = 0; index < count; index += 1) {
      const locator = items.nth(index);
      if (!(await locator.isVisible().catch(() => false))) continue;
      const text = (await locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (!text) continue;
      const disabled = await locator.evaluate((element) =>
        element.getAttribute("aria-disabled") === "true"
          || element.hasAttribute("data-disabled")
          || (element instanceof HTMLButtonElement && element.disabled),
      ).catch(() => false);
      if (!disabled) enabled.push({ locator, text });
    }
    if (!enabled.length) return null;
    if (preferredResolution) {
      const targetId = normalizeUpscaleId(preferredResolution);
      const exactRes = enabled.find((entry) => normalizeUpscaleId(entry.text) === targetId);
      if (exactRes) return exactRes.locator;
    }
    const explicitOriginal = enabled.find((entry) => /\boriginal\b/i.test(entry.text));
    if (explicitOriginal) return explicitOriginal.locator;
    const upscaleOptions = extractUpscaleOptions(enabled.map((entry) => ({ text: entry.text })));
    const originalByKind = upscaleOptions.find((option) => option.kind === "original" && option.available);
    if (originalByKind) {
      return enabled.find((entry) => normalizeUpscaleId(entry.text) === originalByKind.id)?.locator ?? null;
    }
    const nonUpscale = enabled.filter((entry) => !/upscal|gif|animated|delete|trash|remove|share|copy|rename|favorite|like|reuse|prompt|flag|report|feedback|^download$|^open$|^edit$/i.test(entry.text));
    const withResolution = nonUpscale.find((entry) => /\b(?:\d{3,4}p|[124]k)\b/i.test(entry.text));
    if (withResolution) return withResolution.locator;
    if (requireExplicitDownloadMatch) return null;
    return nonUpscale[0]?.locator ?? null;
  }

  private async downloadViaUi(page: Page, job: FlowJob, media: Locator, offset: number, assetCount: number): Promise<string> {
    await this.dismissOverlays(page);
    await media.scrollIntoViewIfNeeded();
    const clickAndCapture = async (trigger: Locator, allowSubmenu: boolean): Promise<Download | null> => {
      const downloadWait = page.waitForEvent("download", { timeout: 60_000 }).catch(() => null);
      await trigger.click();
      if (!allowSubmenu) return await downloadWait;
      const firstResult = await Promise.race([
        downloadWait,
        page.waitForTimeout(1_000).then(() => "pending" as const),
      ]);
      if (firstResult && firstResult !== "pending") return firstResult;
      const submenuOption = await this.pickOriginalDownloadOption(page, job.resolution, true);
      if (submenuOption) {
        await submenuOption.click();
      }
      return await downloadWait;
    };

    let download: Download | null = null;
    await media.hover().catch(() => undefined);
    await page.waitForTimeout(200);
    const tile = await firstVisible([
      media.locator("xpath=ancestor::*[self::flow-video-tile or self::flow-image-tile][1]"),
      media.locator("xpath=ancestor::*[@data-media-id or @data-asset-id or @data-generation-id][1]"),
    ]);
    const hotbarDownload = tile ? await firstVisible([tile.locator('button[aria-label="Download"]')]) : null;
    const hotbarInteractive = hotbarDownload
      ? await hotbarDownload.evaluate((el) => {
        let cur: Element | null = el;
        while (cur) {
          const style = window.getComputedStyle(cur);
          if (Number.parseFloat(style.opacity || "1") < 0.1 || style.pointerEvents === "none") return false;
          cur = cur.parentElement;
        }
        return true;
      }).catch(() => false)
      : false;
    if (hotbarDownload && hotbarInteractive) {
      download = await clickAndCapture(hotbarDownload, true);
    }

    if (!download) {
      await this.openAssetMenu(page, media);
      const menuItem = await firstVisible([
        page.locator('[role="menuitem"]').filter({ has: page.locator("i.google-symbols", { hasText: /^download$/ }) }),
        page.locator('[role="menuitem"]').filter({ hasText: /download/i }),
      ]);
      if (!menuItem) {
        throw new FlowError("download_failed", "Could not find Flow's Download action for the tracked gallery asset.");
      }
      if (await menuItem.getAttribute("aria-haspopup")) {
        await menuItem.hover({ force: true });
        await page.waitForTimeout(300);
        const submenuOption = await this.pickOriginalDownloadOption(page, job.resolution);
        if (!submenuOption) {
          throw new FlowError("download_failed", "Flow's Download submenu did not offer an original download option.");
        }
        download = await clickAndCapture(submenuOption, false);
      } else {
        download = await clickAndCapture(menuItem, true);
      }
    }

    await this.dismissOverlays(page);
    if (!download) {
      throw new FlowError("download_failed", "Flow did not start a browser download for the tracked gallery asset.");
    }
    await mkdir(job.outputDirectory, { recursive: true });
    const suggested = download.suggestedFilename();
    const extension = path.extname(suggested) || (job.mediaType === "video" ? ".mp4" : ".png");
    const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
    const suffix = assetCount > 1 ? `-${offset + 1}` : "";
    const destination = path.join(job.outputDirectory, `${stem}-${job.id.slice(0, 8)}${suffix}${extension}`);
    await download.saveAs(destination);
    return destination;
  }

  private async downloadTracked(page: Page, job: FlowJob): Promise<void> {
    await mkdir(job.outputDirectory, { recursive: true });
    const media = this.mediaLocator(page, job.mediaType);
    const tracked = this.resolveTrackedMedia(await this.mediaSnapshots(page, job.mediaType), job);
    const assetCount = tracked.length;
    const downloaded: string[] = [];

    for (let offset = 0; offset < assetCount; offset += 1) {
      const targetSnapshot = tracked[offset]!;
      const targetLocator = media.nth(targetSnapshot.index);
      const isTileImg = job.mediaType === "video"
        && (await targetLocator.evaluate((el) => el.tagName === "IMG").catch(() => false));
      if (isTileImg || isFlowTileThumbnailUrl(targetSnapshot.sourceUrl)) {
        downloaded.push(await this.downloadViaUi(page, job, targetLocator, offset, assetCount));
        continue;
      }
      if (!targetSnapshot.sourceUrl) {
        throw new FlowError("download_failed", "The tracked Flow asset has no downloadable source URL.");
      }
      let response: APIResponse | undefined;
      try {
        let contentType: string;
        let body: Buffer;
        if (targetSnapshot.sourceUrl.startsWith("blob:")) {
          const captured = await page.evaluate(async (url) => {
            const result = await fetch(url);
            if (!result.ok) throw new Error(`HTTP ${result.status}`);
            const bytes = new Uint8Array(await result.arrayBuffer());
            let binary = "";
            for (let index = 0; index < bytes.length; index += 32_768) {
              binary += String.fromCharCode(...bytes.subarray(index, index + 32_768));
            }
            return { base64: btoa(binary), contentType: result.headers.get("content-type") ?? "" };
          }, targetSnapshot.sourceUrl);
          contentType = captured.contentType.toLowerCase();
          body = Buffer.from(captured.base64, "base64");
        } else {
          response = await page.context().request.get(targetSnapshot.sourceUrl, { timeout: 120_000 });
          contentType = response.headers()["content-type"]?.toLowerCase() ?? "";
          if (!response.ok()) {
            throw new FlowError("download_failed", `Flow returned HTTP ${response.status()} for the tracked asset.`);
          }
          body = await response.body();
        }
        if (!contentType.startsWith(`${job.mediaType}/`)) {
          throw new FlowError("download_failed", `Flow returned ${contentType || "an unknown content type"} for the tracked asset.`);
        }
        const extension = mediaExtension(contentType, job.mediaType);
        const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
        const suffix = assetCount > 1 ? `-${offset + 1}` : "";
        const destination = path.join(job.outputDirectory, `${stem}-${job.id.slice(0, 8)}${suffix}${extension}`);
        await writeFile(destination, body);
        downloaded.push(destination);
      } catch (error) {
        if (error instanceof FlowError) throw error;
        throw new FlowError("download_failed", `Could not download the tracked Flow asset: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        await response?.dispose().catch(() => undefined);
      }
    }

    const probes = await Promise.all(downloaded.map((file) => probeMedia(file)));
    const completed = await this.store.updateJob(job, "completed", {
      downloadedFiles: downloaded,
      mediaProbe: probes,
    });
    await this.writeManifest(completed);
  }

  private async saveCapturedDownload(job: FlowJob, download: Download, suffix: string): Promise<void> {
    await mkdir(job.outputDirectory, { recursive: true });
    const suggested = download.suggestedFilename();
    const extension = path.extname(suggested) || ".mp4";
    const stem = safeFileStem(job.fileName || job.prompt.slice(0, 60));
    const normalizedSuffix = safeFileStem(normalizeUpscaleId(suffix));
    const destination = path.join(
      job.outputDirectory,
      `${stem}-${job.id.slice(0, 8)}-${normalizedSuffix}${extension}`,
    );
    await download.saveAs(destination);
    const probe = await probeMedia(destination);
    const completed = await this.store.updateJob(job, "completed", {
      downloadedFiles: [...(job.downloadedFiles ?? []), destination],
      mediaProbe: [...(job.mediaProbe ?? []), probe],
    });
    await this.writeManifest(completed);
  }

  private async writeManifest(job: FlowJob): Promise<void> {
    if (!job.downloadedFiles?.length) return;
    const first = job.downloadedFiles[0]!;
    const manifest = `${first.slice(0, first.length - path.extname(first).length)}.flow.json`;
    await writeFile(manifest, `${JSON.stringify(job, null, 2)}\n`, "utf8");
  }

  private async captureDiagnostic(page: Page, prefix: string): Promise<string | undefined> {
    try {
      const file = this.store.diagnosticPath(prefix);
      await page.screenshot({ path: file, fullPage: false });
      return file;
    } catch {
      return undefined;
    }
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
}
