import { dirname, join } from "node:path";
import { ALIASMODE_VERSION } from "../version.ts";
import { ClaudeTasks, CLAUDE_TOOLS } from "./claude-tasks.mjs";
import { ClaudePageDriver } from "./claude-page.mjs";
import { keepBrowserWithManager } from "./browser-ownership.mjs";
import { FileUploads, UPLOAD_TOOL } from "./file-upload.mjs";
import { AmazonBackgroundRead, AMAZON_BACKGROUND_READ_TOOL } from "./amazon-background-read.mjs";
import { AmazonBackgroundContinue, AMAZON_BACKGROUND_CONTINUE_TOOLS } from "./amazon-background-continue.mjs";
import { TemporaryTasks, TEMPORARY_TOOLS } from "./temporary-tasks.mjs";

export { AgentBrowserToolProxy } from "./agent-browser-proxy.mjs";
export { keepBrowserWithManager };

const descriptorPath = process.env.ALIASMODE_RUNTIME_DESCRIPTOR ||
  join(process.env.ACCOUNT_BROWSER_DATA || "/data/account-browser", "agent-runtime.json");
export const companyRuntimeOptions = {
  descriptorPath,
  version: ALIASMODE_VERSION,
  launchIfMissing: false,
  waitMs: 10_000,
};

export function createCompanyTools(runtime, options) {
  const status = profileId => runtime.call("browser.status", { profileId });
  const root = dirname(descriptorPath);
  const temporary = options.temporaryTasks ?? new TemporaryTasks({ runtime: () => runtime, root: join(root, "temporary-tasks") });
  const uploads = options.fileUploads ?? new FileUploads({ status });
  const backgroundRead = options.backgroundRead ?? new AmazonBackgroundRead({ status });
  const backgroundContinue = options.backgroundContinue ?? new AmazonBackgroundContinue({ status });
  const claude = options.claudeTasks ?? new ClaudeTasks({
    requireOwnerChat: true,
    retirementIntervalMs: 30_000,
    driver: new ClaudePageDriver(status, undefined, async args =>
      keepBrowserWithManager(runtime, await runtime.call("browser.open", args))),
  });
  const handlers = new Map([
    [UPLOAD_TOOL.name, args => uploads.upload(args)],
    [AMAZON_BACKGROUND_READ_TOOL.name, args => backgroundRead.read(args)],
    ["aliasmode_amazon_continue_once", args => backgroundContinue.start(args)],
    ["aliasmode_amazon_continue_read", args => backgroundContinue.read(args)],
    ["aliasmode_amazon_continue_diagnose", args => backgroundContinue.diagnose(args)],
    ["aliasmode_amazon_refresh_bound", args => backgroundContinue.refresh(args)],
    ["aliasmode_amazon_continue_inspect", args => backgroundContinue.inspect(args)],
  ]);
  for (const { name } of TEMPORARY_TOOLS) {
    handlers.set(name, args => temporary[name.slice("temporary_task_".length)](args));
  }
  for (const { name } of CLAUDE_TOOLS) {
    handlers.set(name, (args, signal) => claude[name.slice("claude_task_".length)](args, { signal }));
  }
  return {
    tools: [...TEMPORARY_TOOLS, UPLOAD_TOOL, AMAZON_BACKGROUND_READ_TOOL, ...AMAZON_BACKGROUND_CONTINUE_TOOLS, ...CLAUDE_TOOLS],
    handlers,
    async close() {
      await temporary.disconnect();
      await claude.close?.();
      await backgroundContinue.close();
    },
  };
}
