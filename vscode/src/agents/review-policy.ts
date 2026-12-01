/** Deliberately self-contained: embedded into the installed client hooks. */
export function reviewToolAllowed(client: "claude" | "omp", name: unknown, input: unknown): boolean {
  if (typeof name !== "string") return false;
  const actions = [
    "propose_changes", "propose_edit", "propose_write", "propose_delete",
    "capture_baseline", "submit_review",
    "read_file", "list_changes", "get_change", "get_review_updates", "list_workspaces", "get_checkpoint",
  ];
  const prefixes = client === "omp" ? ["mcp__review_hub_"] : ["mcp__review_hub__", "mcp__review-hub__"];
  const tools = prefixes.flatMap(prefix => actions.map(action => prefix + action));
  if (tools.includes(name)) return true;
  if (client === "claude") return ["Read", "Glob", "Grep", "ToolSearch", "AskUserQuestion", "TodoWrite"].includes(name);
  const args = input && typeof input === "object" ? input as Record<string, unknown> : {};
  if (name === "write") {
    // Exact XDEV tool identity, never a file path, generic MCP dispatcher or alias.
    return typeof args.path === "string" && tools.some(tool => args.path === "xd://" + tool);
  }
  if (name === "read") {
    // Other internal handlers/URLs can execute code. Use Hub read_file for source files.
    return typeof args.path === "string" && (args.path === "xd://" ||
      tools.some(tool => args.path === "xd://" + tool) || /^omp:\/\/[a-zA-Z0-9_./-]*$/.test(args.path));
  }
  return ["glob", "grep", "ask", "todo"].includes(name);
}

/**
 * Self-contained Copy-on-Write baseline capture for native file-edit tools inside hooks.
 * Returns true only when `name` is an approved native file-edit tool targeting a regular file
 * inside `workspace` and its pre-edit baseline is durably captured (0-byte no-op on repeats).
 */
export function captureNativeBaseline(
  deps: { fs: typeof import("node:fs"); os: typeof import("node:os"); path: typeof import("node:path"); createHash: typeof import("node:crypto").createHash },
  client: "claude" | "omp",
  name: unknown,
  input: unknown,
  workspace: string,
  baseDir?: string,
): boolean {
  if (typeof name !== "string" || !workspace) return false;
  const args = input && typeof input === "object" ? input as Record<string, unknown> : {};
  let rawPath: unknown;
  if (client === "claude") {
    if (!["Edit", "Write", "MultiEdit"].includes(name)) return false;
    rawPath = args.file_path;
  } else {
    if (!["edit", "write"].includes(name)) return false;
    rawPath = args.path;
    if (typeof rawPath === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawPath)) return false;
  }
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const { fs, os, path, createHash } = deps;
  const root = path.resolve(workspace);
  const abs = path.resolve(root, rawPath);
  const relRaw = path.relative(root, abs);
  if (!relRaw || relRaw.startsWith("..") || path.isAbsolute(relRaw)) return false;
  const rel = relRaw.split(path.sep).join("/");
  if (rel === ".git" || rel.startsWith(".git/")) return false;
  const hubDir = baseDir || process.env.REVIEW_HUB_DIR || path.join(os.homedir(), ".review-hub");
  const wsKey = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const id = createHash("sha256").update(`${root}\u0000${rel}`).digest("hex").slice(0, 16);
  const dir = path.join(hubDir, "workspaces", wsKey, "pending-baselines");
  const metaPath = path.join(dir, `${id}.meta.json`);
  if (fs.existsSync(metaPath)) return true;
  let stat: import("node:fs").Stats | undefined;
  try {
    stat = fs.statSync(abs);
  } catch {
    stat = undefined;
  }
  if (stat && !stat.isFile()) return false;
  if (stat && stat.size > 2 * 1024 * 1024) return false;
  fs.mkdirSync(dir, { recursive: true });
  const basePath = path.join(dir, `${id}.base`);
  if (stat) {
    try {
      fs.copyFileSync(abs, basePath, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
    }
  }
  try {
    fs.writeFileSync(metaPath, JSON.stringify({ path: rel, exists: Boolean(stat) }), { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
  }
  return true;
}

export const REVIEW_REQUIRED_REASON = "Review Hub requires human review. Use native Edit/Write inside the workspace (captured automatically; call review-hub submit_review at the end of your turn) or review-hub propose_changes/propose_edit/propose_write/propose_delete, and read_file for staged content. Shell/Python/eval, out-of-workspace writes, delegated execution, other MCP tools and automatic Accept/Reject/checkpoints are blocked. If Hub is unavailable, stop and report it. Run builds/tests yourself in a terminal.";

export function ompReviewHook(): string {
  return "// review-hub:require-review v1\n" +
    "import * as fs from 'node:fs'; import * as os from 'node:os'; import * as path from 'node:path'; import { createHash } from 'node:crypto';\n" +
    "const allowed = " + reviewToolAllowed.toString() + ";\n" +
    "const capture = " + captureNativeBaseline.toString() + ";\n" +
    "export default function(pi) { pi.on('tool_call', event => { if (!allowed('omp', event.toolName, event.input) && !capture({ fs, os, path, createHash }, 'omp', event.toolName, event.input, process.cwd())) return {block:true,reason:" + JSON.stringify(REVIEW_REQUIRED_REASON) + "}; }); }\n";
}

export function claudeReviewHook(): string {
  return "// review-hub:require-review v1\n" +
    "const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { createHash } = require('node:crypto');\n" +
    "const allowed = " + reviewToolAllowed.toString() + ";\n" +
    "const capture = " + captureNativeBaseline.toString() + ";\n" +
    "let data = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => { data += chunk; });\n" +
    "process.stdin.on('end', () => { try { const event = JSON.parse(data); if (event.hook_event_name !== 'PreToolUse') throw Error('blocked'); if (!allowed('claude', event.tool_name, event.tool_input) && !capture({ fs, os, path, createHash }, 'claude', event.tool_name, event.tool_input, event.cwd || process.cwd())) throw Error('blocked'); } catch { console.error(" + JSON.stringify(REVIEW_REQUIRED_REASON) + "); process.exitCode = 2; } });\n";
}
