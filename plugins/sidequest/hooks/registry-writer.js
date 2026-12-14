#!/usr/bin/env node
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/hooks/registry-writer.ts
var registry_writer_exports = {};
__export(registry_writer_exports, {
  SCHEMA_VERSION: () => SCHEMA_VERSION,
  breadcrumb: () => breadcrumb,
  breadcrumbCurrent: () => breadcrumbCurrent,
  ensureBreadcrumbDetached: () => ensureBreadcrumbDetached,
  pluginVersion: () => pluginVersion,
  registryPath: () => registryPath,
  writeBreadcrumb: () => writeBreadcrumb,
  writerLockPath: () => writerLockPath
});
module.exports = __toCommonJS(registry_writer_exports);
var import_node_fs2 = __toESM(require("node:fs"));

// src/hooks/shared/registry-breadcrumb.ts
var import_node_child_process = require("node:child_process");
var import_node_crypto = __toESM(require("node:crypto"));
var import_node_fs = __toESM(require("node:fs"));
var import_node_os = __toESM(require("node:os"));
var import_node_path2 = __toESM(require("node:path"));

// src/hooks/shared/paths.ts
var import_node_path = __toESM(require("node:path"));
function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || import_node_path.default.join(__dirname, "..");
}

// src/hooks/shared/registry-breadcrumb.ts
var SCHEMA_VERSION = 1;
var WRITER_LOCK_STALE_MS = 30 * 1e3;
function registryHome() {
  const override = String(process.env.SIDEQUEST_REGISTRY_HOME || "").trim();
  return override || import_node_os.default.homedir();
}
function pluginVersion(root) {
  const parsed = JSON.parse(import_node_fs.default.readFileSync(import_node_path2.default.join(root, ".claude-plugin", "plugin.json"), "utf8"));
  if (!parsed || typeof parsed !== "object" || !("version" in parsed)) throw new Error("plugin manifest has no version");
  return String(parsed.version);
}
function registryPath(home = registryHome()) {
  return import_node_path2.default.join(home, ".claude", "toolshed", "registry", "sidequest.json");
}
function writerLockPath(home = registryHome()) {
  return import_node_path2.default.join(import_node_path2.default.dirname(registryPath(home)), ".sidequest.writer.lock");
}
function futureSchema(file) {
  try {
    const value = JSON.parse(import_node_fs.default.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || !("schemaVersion" in value)) return false;
    const schemaVersion = value.schemaVersion;
    return Number.isInteger(schemaVersion) && Number(schemaVersion) > SCHEMA_VERSION;
  } catch (_) {
    return false;
  }
}
function serialized(value) {
  return JSON.stringify(value, null, 2) + "\n";
}
function writeAtomically(file, value) {
  import_node_fs.default.mkdirSync(import_node_path2.default.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${import_node_crypto.default.randomUUID()}.tmp`;
  try {
    import_node_fs.default.writeFileSync(temporary, serialized(value), { mode: 384 });
    import_node_fs.default.renameSync(temporary, file);
  } finally {
    try {
      import_node_fs.default.unlinkSync(temporary);
    } catch (_) {
    }
  }
}
function breadcrumb(root, version) {
  return {
    schemaVersion: SCHEMA_VERSION,
    name: "sidequest",
    version,
    root,
    capabilities: ["tickets", "dashboard"]
  };
}
function writeBreadcrumb(options = {}) {
  const root = options.root || pluginRoot();
  const home = options.home || registryHome();
  const version = options.version || pluginVersion(root);
  const file = registryPath(home);
  if (futureSchema(file)) return { written: false, reason: "future-schema", file };
  writeAtomically(file, breadcrumb(root, version));
  return { written: true, file };
}
function breadcrumbCurrent(options = {}) {
  const root = options.root || pluginRoot();
  const file = registryPath(options.home || registryHome());
  const version = options.version || pluginVersion(root);
  try {
    if (import_node_fs.default.readFileSync(file, "utf8") === serialized(breadcrumb(root, version))) return true;
  } catch (_) {
    return false;
  }
  return futureSchema(file);
}
function acquireWriterLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      import_node_fs.default.mkdirSync(import_node_path2.default.dirname(lockFile), { recursive: true });
      import_node_fs.default.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (!error || error.code !== "EEXIST") return false;
      try {
        if (Date.now() - import_node_fs.default.statSync(lockFile).mtimeMs <= WRITER_LOCK_STALE_MS) return false;
        import_node_fs.default.rmSync(lockFile, { force: true });
      } catch (_) {
        return false;
      }
    }
  }
  return false;
}
function ensureBreadcrumbDetached(options = {}) {
  const root = options.root || pluginRoot();
  const home = options.home || registryHome();
  try {
    if (breadcrumbCurrent({ ...options, root, home })) return "current";
  } catch (_) {
    return "failed";
  }
  const lockFile = writerLockPath(home);
  if (!acquireWriterLock(lockFile)) return "in-flight";
  try {
    const child = (0, import_node_child_process.spawn)(process.execPath, [import_node_path2.default.join(root, "hooks", "registry-writer.js"), "--lock", lockFile], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root, SIDEQUEST_REGISTRY_HOME: home }
    });
    child.on("error", () => {
      try {
        import_node_fs.default.rmSync(lockFile, { force: true });
      } catch (_) {
      }
    });
    child.unref();
    return "spawned";
  } catch (_) {
    try {
      import_node_fs.default.rmSync(lockFile, { force: true });
    } catch (_2) {
    }
    return "failed";
  }
}

// src/hooks/registry-writer.ts
function lockArgument() {
  const index = process.argv.indexOf("--lock");
  return index >= 0 ? String(process.argv[index + 1] || "") : "";
}
if (require.main === module) {
  try {
    writeBreadcrumb();
  } catch (_) {
  }
  const lock = lockArgument();
  if (lock) {
    try {
      import_node_fs2.default.rmSync(lock, { force: true });
    } catch (_) {
    }
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  SCHEMA_VERSION,
  breadcrumb,
  breadcrumbCurrent,
  ensureBreadcrumbDetached,
  pluginVersion,
  registryPath,
  writeBreadcrumb,
  writerLockPath
});
