import { Buffer } from "buffer";
import fs from "fs";
import path from "path";
import { minimatch } from "minimatch";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
  type GrepToolDetails,
  type GrepToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  callHost,
  COMMAND_HOST_ID,
  isRecord,
  JUPYTER_HOST_ID,
  throwIfAborted,
} from "./host";

const DRIVE = "/drive";
const MAX_WALK_ENTRIES = 20000;
const STAT_CONCURRENCY = 8;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".ipynb_checkpoints",
]);
const MAX_GREP_FILE_SIZE = 1024 * 1024;
const DEFAULT_GREP_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
const MAX_OUTPUT_LINES = 1000;
const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const MIME_TYPE = /^[a-z]+\/[\w.+-]+$/;
const MODEL_TEXT_TYPES = new Set([
  "application/json",
  "text/latex",
  "text/markdown",
  "text/plain",
]);
const MODEL_IMAGE_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const MAX_MODEL_IMAGES = 4;

interface IFileStat {
  exists: boolean;
  type?: "file" | "directory" | "notebook";
  size?: number;
}

interface IFileRead {
  content: string;
  encoding: "utf8" | "base64";
}

interface ICockleResult {
  status: "ok" | "error" | "timeout";
  output: string;
  exitCode: number | null;
  message: string;
}

interface IWalkFile {
  path: string;
  size: number;
}

interface IWalkState {
  /** Set when the walk stopped at MAX_WALK_ENTRIES before visiting everything. */
  truncated: boolean;
}

type ModelContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface IJupyterToolsOptions {
  /** Working directory for relative tool paths. Default: `/drive`. */
  cwd?: string;
  /** Include the cockle-backed `bash` tool. Default: true. */
  includeShell?: boolean;
  /** Include `discover_commands` and `execute_command`. Default: false. */
  includeJupyterCommands?: boolean;
}

/**
 * Create Pi's file and cockle tools backed by the JavaScript kernel host.
 * File writes and shell calls require approval in the JupyterLab host.
 */
export function createJupyterTools(
  options: IJupyterToolsOptions = {},
): ToolDefinition[] {
  const cwd = options.cwd ?? DRIVE;
  const access = async (absolutePath: string) => {
    if (!(await getStat(absolutePath)).exists) {
      throw new Error(`No such file or directory: ${absolutePath}`);
    }
  };
  const readFile = async (absolutePath: string) => {
    if (isPiTemporaryPath(absolutePath)) {
      return Buffer.from(await fs.promises.readFile(absolutePath));
    }
    const result = await readHostFile(absolutePath);
    return Buffer.from(result.content, result.encoding);
  };
  const writeFile = async (absolutePath: string, content: string) => {
    await callJupyterHost("file.write", { path: absolutePath, content });
  };

  const tools = [
    createReadToolDefinition(cwd, {
      operations: {
        access,
        readFile,
        detectImageMimeType: async (absolutePath: string) =>
          imageMime(absolutePath),
      },
    }),
    createWriteToolDefinition(cwd, {
      // The host creates missing parent directories when it writes.
      operations: { writeFile, mkdir: async () => {} },
    }),
    createEditToolDefinition(cwd, {
      operations: { access, readFile, writeFile },
    }),
    createLsToolDefinition(cwd, {
      operations: {
        exists: async (absolutePath: string) =>
          (await getStat(absolutePath)).exists,
        stat: async (absolutePath: string) => {
          const stat = await getStat(absolutePath);
          if (!stat.exists) {
            throw new Error(`No such file or directory: ${absolutePath}`);
          }
          return { isDirectory: () => stat.type === "directory" };
        },
        readdir: (absolutePath: string) => listDirectory(absolutePath),
      },
    }),
    createFindToolDefinition(cwd, {
      operations: {
        exists: async (absolutePath: string) =>
          (await getStat(absolutePath)).exists,
        glob: findFiles,
      },
    }),
    createGrepTool(cwd),
    ...(options.includeShell === false ? [] : [createCockleBashTool(cwd)]),
    ...(options.includeJupyterCommands ? createJupyterCommandTools() : []),
  ];

  return tools as ToolDefinition[];
}

async function findFiles(
  pattern: string,
  searchRoot: string,
  options: { ignore: string[]; limit: number },
): Promise<string[]> {
  const rootStat = await getStat(searchRoot);
  if (!rootStat.exists) {
    return [];
  }
  if (rootStat.type !== "directory") {
    return matchesGlob(path.posix.basename(searchRoot), pattern)
      ? [searchRoot]
      : [];
  }
  const results: string[] = [];
  for await (const file of walkFiles(searchRoot)) {
    const relative = path.posix.relative(searchRoot, file.path);
    if (
      matchesGlob(relative, pattern) &&
      !options.ignore.some((ignore) => matchesGlob(relative, ignore))
    ) {
      results.push(file.path);
      if (results.length >= options.limit) {
        break;
      }
    }
  }
  return results;
}

function createJupyterCommandTools(): ToolDefinition[] {
  const discover = defineTool({
    name: "discover_commands",
    label: "Discover Commands",
    description:
      "Find JupyterLab commands, including their IDs and argument schemas.",
    promptSnippet: "Find available JupyterLab commands",
    promptGuidelines: [
      'Search for commands with the query "jupyterlab-ai-commands".',
    ],
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      additionalProperties: false,
    } as ToolDefinition["parameters"],
    async execute(_toolCallId, params, signal) {
      const result = await callHost(
        COMMAND_HOST_ID,
        "commands.discover",
        params,
        signal,
      );
      return {
        content: [
          { type: "text", text: JSON.stringify(result) ?? "No commands found" },
        ],
        details: undefined,
      };
    },
  });
  const execute = defineTool({
    name: "execute_command",
    label: "Execute Command",
    description: "Execute an approved JupyterLab command with its arguments.",
    promptSnippet: "Run an approved JupyterLab command",
    promptGuidelines: [
      "Discover commands before using them; never guess a command ID.",
      "Provide args as an object matching the discovered argument schema.",
      "For code execution, start a kernel and then use jupyterlab-ai-commands:execute-in-kernel.",
    ],
    parameters: {
      type: "object",
      properties: {
        commandId: { type: "string" },
        args: { type: "object", additionalProperties: true },
      },
      required: ["commandId"],
      additionalProperties: false,
    } as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const result = await callHost(
        COMMAND_HOST_ID,
        "commands.execute",
        params,
        signal,
      );
      if (!isRecord(result)) {
        throw new Error("The Jupyter command returned an invalid result");
      }
      const mimeBundles = collectMimeBundles(result);
      return {
        content: commandResultContent(result),
        details: { result, mimeBundles },
        isError: result.success === false,
      };
    },
  });
  return [discover, execute] as ToolDefinition[];
}

/**
 * Model-facing content for a command result: JSON text with rich MIME data
 * replaced by placeholders, plus up to MAX_MODEL_IMAGES images.
 */
function commandResultContent(value: Record<string, unknown>): ModelContent[] {
  const images: ModelContent[] = [];
  const visit = (item: unknown, isBundle = false): unknown => {
    if (Array.isArray(item)) {
      return item.map((entry) => visit(entry));
    }
    if (!isRecord(item)) {
      return item;
    }
    return Object.fromEntries(
      Object.entries(item).map(([key, entry]) => {
        if (!isBundle || !MIME_TYPE.test(key) || MODEL_TEXT_TYPES.has(key)) {
          return [key, visit(entry, key === "data")];
        }
        if (
          MODEL_IMAGE_TYPES.has(key) &&
          typeof entry === "string" &&
          images.length < MAX_MODEL_IMAGES
        ) {
          images.push({
            type: "image",
            data: entry.replace(/\s/g, ""),
            mimeType: key,
          });
          return [key, "[attached image]"];
        }
        return [key, `[${key} output]`];
      }),
    );
  };
  // The JSON round trip drops values that cannot be sent to the model.
  const modelValue = JSON.parse(JSON.stringify(value));
  const text = JSON.stringify(visit(modelValue)) ?? "Command completed";
  return [{ type: "text", text }, ...images];
}

function collectMimeBundles(value: unknown): Array<Record<string, unknown>> {
  const bundles: Array<Record<string, unknown>> = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    if (!isRecord(item)) {
      return;
    }
    if (
      isRecord(item.data) &&
      Object.keys(item.data).some((key) => MIME_TYPE.test(key))
    ) {
      bundles.push(item.data);
    }
    for (const [key, entry] of Object.entries(item)) {
      if (key !== "data") {
        visit(entry);
      }
    }
  };
  visit(value);
  return bundles;
}

function createCockleBashTool(cwd: string) {
  const tool = createBashToolDefinition(cwd, {
    operations: {
      exec: async (command, workingDirectory, { onData, signal, timeout }) => {
        const result = asCockleResult(
          await callJupyterHost(
            "shell.exec",
            { command, cwd: workingDirectory, timeout },
            signal,
          ),
        );
        let output = result.output.replace(ANSI_PATTERN, "");
        // A failed shell may explain itself only in `message`.
        if (result.status === "error" && result.message.trim()) {
          const separator = output && !output.endsWith("\n") ? "\n" : "";
          output += `${separator}${result.message.trim()}\n`;
        }
        if (output) {
          onData(Buffer.from(output));
        }
        if (result.status === "timeout") {
          throw new Error(
            `timeout:${timeout ?? DEFAULT_SHELL_TIMEOUT_SECONDS}`,
          );
        }
        return { exitCode: result.exitCode ?? 1 };
      },
    },
    exposeSessionEnvironment: false,
  });
  return { ...tool, executionMode: "sequential" as const };
}

/**
 * Pi's grep tool runs ripgrep; this one searches host files with JavaScript
 * regular expressions and keeps Pi's output format and details.
 */
function createGrepTool(cwd: string) {
  const tool = createGrepToolDefinition(cwd);
  type GrepExecute = NonNullable<typeof tool.execute>;
  type GrepContext = Parameters<GrepExecute>[4];
  return {
    ...tool,
    description:
      "Search file contents using JavaScript regular expressions. Returns matching lines with file paths and line numbers. Skips .git, node_modules, __pycache__, .ipynb_checkpoints, binary files, and files over 1MB.",
    promptSnippet: "Search file contents for patterns",
    async execute(
      _toolCallId: string,
      params: GrepToolInput,
      signal: AbortSignal | undefined,
      _onUpdate: Parameters<GrepExecute>[3],
      context: GrepContext,
    ) {
      const base = context?.cwd || cwd;
      const root = path.posix.resolve(base, params.path || ".");
      const limit = Math.max(1, Math.floor(params.limit ?? DEFAULT_GREP_LIMIT));
      const contextLines = Math.max(0, Math.floor(params.context ?? 0));
      // Like Pi's grep: drop a leading "./", keeping a "!" negation.
      const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
      const regex = new RegExp(
        params.literal
          ? params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : params.pattern,
        params.ignoreCase ? "i" : "",
      );
      const stat = await getStat(root, signal);
      if (!stat.exists) {
        throw new Error(`Path not found: ${root}`);
      }
      const walk: IWalkState = { truncated: false };
      const files =
        stat.type === "directory"
          ? walkFiles(root, signal, walk)
          : singleFile({ path: root, size: stat.size ?? 0 });

      const output: string[] = [];
      let matches = 0;
      let skipped = 0;
      let outputCapped = false;
      let linesTruncated = false;
      for await (const file of files) {
        throwIfAborted(signal);
        if (matches >= limit || outputCapped) {
          break;
        }
        if (
          glob &&
          stat.type === "directory" &&
          !matchesGlob(path.posix.relative(root, file.path), glob)
        ) {
          continue;
        }
        if (file.size > MAX_GREP_FILE_SIZE || imageMime(file.path)) {
          skipped++;
          continue;
        }
        const { content, encoding } = await readHostFile(file.path, signal);
        if (encoding !== "utf8" || content.includes("\u0000")) {
          skipped++;
          continue;
        }
        const lines = content.split(/\r?\n/);
        const matchIndexes: number[] = [];
        for (let index = 0; index < lines.length; index++) {
          if (regex.test(lines[index])) {
            matchIndexes.push(index);
            if (matches + matchIndexes.length >= limit) {
              break;
            }
          }
        }
        matches += matchIndexes.length;
        const isMatch = new Set(matchIndexes);
        const display = path.posix.relative(base, file.path) || file.path;
        let printedThrough = -1;
        for (const index of matchIndexes) {
          const start = Math.max(printedThrough + 1, index - contextLines);
          const end = Math.min(lines.length - 1, index + contextLines);
          for (let current = start; current <= end; current++) {
            if (output.length >= MAX_OUTPUT_LINES) {
              outputCapped = true;
              break;
            }
            const separator = isMatch.has(current) ? ":" : "-";
            const { text, wasTruncated } = truncateLine(
              lines[current],
              GREP_MAX_LINE_LENGTH,
            );
            linesTruncated ||= wasTruncated;
            output.push(
              `${display}${separator}${current + 1}${separator} ${text}`,
            );
          }
          printedThrough = end;
        }
      }

      if (!output.length) {
        const suffix = walk.truncated
          ? `\n\n[Search stopped after ${MAX_WALK_ENTRIES} entries. Narrow path or glob]`
          : "";
        return {
          content: [{ type: "text" as const, text: `No matches found${suffix}` }],
          details: undefined,
        };
      }
      const details: GrepToolDetails = {};
      const notices: string[] = [];
      if (matches >= limit) {
        notices.push(
          `${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`,
        );
        details.matchLimitReached = limit;
      }
      const truncation = truncateHead(output.join("\n"), {
        maxLines: MAX_OUTPUT_LINES,
      });
      if (outputCapped) {
        notices.push(`${MAX_OUTPUT_LINES} output lines limit reached`);
      }
      // Output is already capped at MAX_OUTPUT_LINES, so only bytes can truncate.
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (linesTruncated) {
        notices.push(
          `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
        );
        details.linesTruncated = true;
      }
      if (skipped) {
        notices.push(`${skipped} large or binary files skipped`);
      }
      if (walk.truncated) {
        notices.push(
          `Search stopped after ${MAX_WALK_ENTRIES} entries. Narrow path or glob`,
        );
      }
      const suffix = notices.length ? `\n\n[${notices.join(". ")}]` : "";
      return {
        content: [
          { type: "text" as const, text: truncation.content + suffix },
        ],
        details: Object.keys(details).length ? details : undefined,
      };
    },
  };
}

async function* singleFile(file: IWalkFile): AsyncGenerator<IWalkFile> {
  yield file;
}

/**
 * Yield the files under `root` breadth-first, skipping tool and cache
 * directories. The host has no recursive listing, so each entry needs a
 * stat call; these run concurrently, and callers can stop early.
 */
async function* walkFiles(
  root: string,
  signal?: AbortSignal,
  state: IWalkState = { truncated: false },
): AsyncGenerator<IWalkFile> {
  const pending = [root];
  let visited = 0;
  while (pending.length) {
    throwIfAborted(signal);
    const directory = pending.shift()!;
    const names = await listDirectory(directory, signal);
    const batch = names.slice(0, MAX_WALK_ENTRIES - visited);
    visited += batch.length;
    const entries = await mapConcurrent(batch, async (name) => {
      const absolutePath = path.posix.join(directory, name);
      return { name, absolutePath, stat: await getStat(absolutePath, signal) };
    });
    for (const { name, absolutePath, stat } of entries) {
      if (stat.type === "directory") {
        if (!SKIPPED_DIRECTORIES.has(name)) {
          pending.push(absolutePath);
        }
      } else if (stat.exists) {
        yield { path: absolutePath, size: stat.size ?? 0 };
      }
    }
    if (
      batch.length < names.length ||
      (visited >= MAX_WALK_ENTRIES && pending.length)
    ) {
      state.truncated = true;
      return;
    }
  }
}

async function mapConcurrent<T, R>(
  items: T[],
  map: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await map(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STAT_CONCURRENCY, items.length) }, worker),
  );
  return results;
}

function matchesGlob(relativePath: string, pattern: string): boolean {
  return minimatch(relativePath, pattern, { dot: true, matchBase: true });
}

function callJupyterHost(
  method: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  return callHost(JUPYTER_HOST_ID, method, args, signal);
}

async function listDirectory(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  if (isPiTemporaryPath(absolutePath)) {
    return fs.promises.readdir(absolutePath);
  }
  const value = await callJupyterHost("file.list", { path: absolutePath }, signal);
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new Error("The Jupyter host returned an invalid directory listing");
  }
  return value;
}

async function readHostFile(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<IFileRead> {
  const value = await callJupyterHost("file.read", { path: absolutePath }, signal);
  if (
    !isRecord(value) ||
    typeof value.content !== "string" ||
    (value.encoding !== "utf8" && value.encoding !== "base64")
  ) {
    throw new Error("The Jupyter host returned invalid file contents");
  }
  return { content: value.content, encoding: value.encoding };
}

async function getStat(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<IFileStat> {
  if (isPiTemporaryPath(absolutePath)) {
    try {
      const stat = await fs.promises.stat(absolutePath);
      return {
        exists: true,
        type: stat.isDirectory() ? "directory" : "file",
        size: stat.size,
      };
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") {
        return { exists: false };
      }
      throw error;
    }
  }
  const value = await callJupyterHost("file.stat", { path: absolutePath }, signal);
  if (
    !isRecord(value) ||
    typeof value.exists !== "boolean" ||
    (value.type !== undefined &&
      value.type !== "file" &&
      value.type !== "directory" &&
      value.type !== "notebook") ||
    (value.size !== undefined && typeof value.size !== "number")
  ) {
    throw new Error("The Jupyter host returned an invalid file stat");
  }
  return {
    exists: value.exists,
    type: value.type,
    size: value.size,
  };
}

/** Pi's bounded temporary output files live in the in-memory fs shim. */
function isPiTemporaryPath(value: string): boolean {
  return value === "/tmp" || /^\/tmp\/pi-[^/]+$/.test(value);
}

function asCockleResult(value: unknown): ICockleResult {
  if (
    !isRecord(value) ||
    (value.status !== "ok" &&
      value.status !== "error" &&
      value.status !== "timeout") ||
    typeof value.output !== "string" ||
    (typeof value.exitCode !== "number" && value.exitCode !== null) ||
    typeof value.message !== "string"
  ) {
    throw new Error("The cockle shell returned an invalid result");
  }
  return {
    status: value.status,
    output: value.output,
    exitCode: value.exitCode,
    message: value.message,
  };
}

function imageMime(file: string): string | undefined {
  switch (path.posix.extname(file).toLowerCase()) {
    case ".gif":
      return "image/gif";
    case ".jpeg":
    case ".jpg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return undefined;
  }
}
