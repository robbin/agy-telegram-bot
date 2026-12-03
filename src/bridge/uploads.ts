import { constants, mkdirSync, lstatSync, realpathSync, openSync, writeFileSync, fchmodSync, closeSync, unlinkSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { within } from "../config.js";

import { UiError, UiErrorCode } from "../i18n.js";

export const UPLOAD_FAILED = UiErrorCode.UploadFailed;
export function sanitizeFilename(name: string): string {
  const clean = name.normalize("NFKC").replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.{2,}/g, "_")
    .replace(/^[._-]+/, "").slice(0, 100);
  return clean || "document";
}
export function saveUpload(cwd: string, name: string, data: Buffer): string {
  let fd: number | undefined, created: string | undefined;
  try {
    const root = realpathSync(cwd), directory = resolve(root, ".telegram-uploads");
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== directory) throw new Error();
    const file = resolve(directory, Date.now() + "-" + randomBytes(4).toString("hex") + "-" + sanitizeFilename(name));
    if (!within(file, directory) || dirname(file) !== directory) throw new Error();
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = file;
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    closeSync(fd); fd = undefined;
    created = undefined;
    return file;
  } catch {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
    if (created) { try { unlinkSync(created); } catch {} }
    throw new UiError(UPLOAD_FAILED);
  }
}
