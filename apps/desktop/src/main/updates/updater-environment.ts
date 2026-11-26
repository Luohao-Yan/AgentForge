import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "electron";
import { installedBundleVersion } from "./installed-version.js";

/** What the updater reads at launch. A `--dir` build has no update feed to read. */
export function createUpdaterEnvironment() {
  return {
    packaged: app.isPackaged && existsSync(path.join(process.resourcesPath, "app-update.yml")),
    version: app.getVersion(),
    disabled: process.env.RAKAZO_DISABLE_AUTO_UPDATE === "1",
    installedVersion: process.platform === "darwin" ? installedBundleVersion : undefined,
  };
}
