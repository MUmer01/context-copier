import * as vscode from 'vscode';
import * as path from 'path';

export interface ParsedFile {
  relativePath: string;
  content: string;
}

export interface SearchReplaceHunk {
  searchLines: string[];
  replaceLines: string[];
}

export type ParsedFileOperation =
  | {
      kind: 'full';
      relativePath: string;
      content: string;
    }
  | {
      kind: 'patch';
      relativePath: string;
      hunks: SearchReplaceHunk[];
      parseError?: string;
    };

export type HunkMatchQuality = 'exact' | 'trimmed-whitespace' | 'fuzzy-indent';

export type PatchApplyResult =
  | {
      ok: true;
      patchedText: string;
      hunkCount: number;
      qualities: HunkMatchQuality[];
    }
  | {
      ok: false;
      error: string;
    };

type CandidateStatus =
  | 'new'
  | 'modified'
  | 'patch'
  | 'unchanged'
  | 'patch-error';

interface FileApplyCandidate {
  relativePath: string;
  targetUri: vscode.Uri;
  originalText: string;
  content: string;
  status: CandidateStatus;
  detailMessage?: string;
  shrinkPercent?: number;
  hunkCount?: number;
  hasFuzzyIndent?: boolean;
}

interface ApplyQuickPickItem extends vscode.QuickPickItem {
  candidate: FileApplyCandidate;
}

const PREVIEW_SCHEME = 'context-copier-preview';

const previewContents = new Map<string, string>();
const previewDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
let previewProviderRegistered = false;

const KNOWN_EXTENSIONLESS_FILES = new Set([
  'dockerfile',
  'makefile',
  'procfile',
  'license',
  'readme',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.eslintrc',
  '.prettierrc',
  '.env',
  '.npmrc',
  '.nvmrc',
]);

const SHELL_LANGUAGES = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'fish',
  'powershell',
  'pwsh',
  'cmd',
  'bat',
  'console',
  'terminal',
  'diff',
]);

const PATCH_FENCE_LANGUAGES = new Set([
  'search-replace',
  'search_replace',
  'patch-replace',
]);

const SEARCH_MARKER_REGEX = /^\s*<<<<<<<\s*SEARCH\s*$/;
const DIVIDER_MARKER_REGEX = /^\s*=======\s*$/;
const REPLACE_MARKER_REGEX = /^\s*>>>>>>>\s*REPLACE\s*$/;

/**
 * Registers the virtual document provider used for side-by-side diff previews.
 */
export function registerApplyFilesProviders(): vscode.Disposable {
  if (previewProviderRegistered) {
    return new vscode.Disposable(() => {});
  }

  previewProviderRegistered = true;
  const provider: vscode.TextDocumentContentProvider = {
    onDidChange: previewDidChangeEmitter.event,
    provideTextDocumentContent(uri: vscode.Uri): string {
      return previewContents.get(uri.toString()) ?? '';
    },
  };

  const registration = vscode.workspace.registerTextDocumentContentProvider(
    PREVIEW_SCHEME,
    provider,
  );

  return new vscode.Disposable(() => {
    registration.dispose();
    previewContents.clear();
    previewProviderRegistered = false;
  });
}

/**
 * Command handler: Parses markdown from clipboard and applies files to workspace.
 */
export async function applyFromClipboardHandler(): Promise<void> {
  const clipboardText = await vscode.env.clipboard.readText();
  if (!clipboardText || !clipboardText.trim()) {
    vscode.window.showWarningMessage('Clipboard is empty.');
    return;
  }

  await applyFilesFromMarkdownText(clipboardText);
}

/**
 * Command handler: Parses markdown from the active text editor and applies files to workspace.
 */
export async function applyFromActiveEditorHandler(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showWarningMessage('No active editor found.');
    return;
  }

  const text = editor.document.getText();
  if (!text.trim()) {
    vscode.window.showWarningMessage('Active document is empty.');
    return;
  }

  await applyFilesFromMarkdownText(text);
}

/**
 * Parses fenced code blocks with associated file paths into full-file or search/replace operations.
 */
export function parseFileOperationsFromMarkdown(
  markdown: string,
): ParsedFileOperation[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const opMap = new Map<string, ParsedFileOperation>();

  let i = 0;
  let lastFenceCloseLine = -1;

  while (i < lines.length) {
    const openMatch = lines[i].match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (!openMatch) {
      i++;
      continue;
    }

    const fenceIndent = openMatch[1];
    const fence = openMatch[2];
    const fenceChar = fence[0];
    const fenceLength = fence.length;
    const infoString = openMatch[3].trim();

    // CommonMark rule: backtick fence info strings cannot contain backticks
    if (fenceChar === '`' && infoString.includes('`')) {
      i++;
      continue;
    }

    const fenceStartLine = i;
    const contentLines: string[] = [];
    i++;

    while (i < lines.length) {
      const closeMatch = lines[i].match(/^\s*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === fenceChar &&
        closeMatch[1].length >= fenceLength
      ) {
        break;
      }
      contentLines.push(lines[i]);
      i++;
    }

    // If no closing fence was found, ignore malformed block
    if (i >= lines.length) {
      break;
    }

    const lang = infoString.split(/\s+/)[0].toLowerCase();
    let filePath = findPrecedingFilePath(
      lines,
      fenceStartLine,
      lastFenceCloseLine,
      lang,
    );

    const isExplicitPatchLang = PATCH_FENCE_LANGUAGES.has(lang);

    // Fallback: check if first line inside the code block is a file path comment (e.g. // src/app.ts)
    if (
      !filePath &&
      !isExplicitPatchLang &&
      contentLines.length > 0 &&
      !SHELL_LANGUAGES.has(lang)
    ) {
      const commentPath = extractPathFromFirstLineComment(contentLines[0]);
      if (commentPath) {
        filePath = commentPath;
        contentLines.shift();
      }
    }

    if (filePath) {
      const normalizedPatchLines = stripFenceIndent(contentLines, fenceIndent);
      const isPatchBlock =
        isExplicitPatchLang || isPureSearchReplaceBlock(normalizedPatchLines);

      if (isPatchBlock) {
        const parsedPatch = parseSearchReplaceHunks(normalizedPatchLines);
        const existingOp = opMap.get(filePath);

        if (existingOp && existingOp.kind === 'patch') {
          existingOp.hunks.push(...parsedPatch.hunks);
          if (parsedPatch.parseError && !existingOp.parseError) {
            existingOp.parseError = parsedPatch.parseError;
          }
        } else {
          opMap.set(filePath, {
            kind: 'patch',
            relativePath: filePath,
            hunks: parsedPatch.hunks,
            parseError: parsedPatch.parseError,
          });
        }
      } else {
        let content = contentLines.join('\n');
        if (content.length > 0 && !content.endsWith('\n')) {
          content += '\n';
        }
        opMap.set(filePath, {
          kind: 'full',
          relativePath: filePath,
          content,
        });
      }
    }

    lastFenceCloseLine = i;
    i++;
  }

  return Array.from(opMap.values());
}

/**
 * Parses fenced full-file blocks with associated file paths from an AI Markdown response.
 */
export function parseFilesFromMarkdown(markdown: string): ParsedFile[] {
  return parseFileOperationsFromMarkdown(markdown)
    .filter(
      (op): op is Extract<ParsedFileOperation, { kind: 'full' }> =>
        op.kind === 'full',
    )
    .map((op) => ({
      relativePath: op.relativePath,
      content: op.content,
    }));
}

function stripFenceIndent(lines: string[], fenceIndent: string): string[] {
  if (!fenceIndent) {
    return lines;
  }

  return lines.map((line) =>
    line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line,
  );
}

/**
 * Returns true only when the block contains at least one complete SEARCH/REPLACE hunk
 * and has no stray code outside the hunks (preventing accidental misclassification of tests/docs).
 */
function isPureSearchReplaceBlock(lines: string[]): boolean {
  let state: 'outside' | 'search' | 'replace' = 'outside';
  let hunkCount = 0;

  for (const line of lines) {
    if (state === 'outside') {
      if (SEARCH_MARKER_REGEX.test(line)) {
        state = 'search';
      } else if (line.trim().length > 0) {
        return false;
      }
    } else if (state === 'search') {
      if (DIVIDER_MARKER_REGEX.test(line)) {
        state = 'replace';
      }
    } else if (state === 'replace') {
      if (REPLACE_MARKER_REGEX.test(line)) {
        state = 'outside';
        hunkCount++;
      }
    }
  }

  return state === 'outside' && hunkCount > 0;
}

function parseSearchReplaceHunks(lines: string[]): {
  hunks: SearchReplaceHunk[];
  parseError?: string;
} {
  const hunks: SearchReplaceHunk[] = [];
  let state: 'outside' | 'search' | 'replace' = 'outside';
  let currentSearch: string[] = [];
  let currentReplace: string[] = [];

  for (const line of lines) {
    if (state === 'outside') {
      if (SEARCH_MARKER_REGEX.test(line)) {
        state = 'search';
        currentSearch = [];
        currentReplace = [];
      } else if (line.trim().length > 0) {
        return {
          hunks,
          parseError: `Unexpected text outside SEARCH/REPLACE block: "${line.trim().slice(0, 60)}"`,
        };
      }
    } else if (state === 'search') {
      if (DIVIDER_MARKER_REGEX.test(line)) {
        state = 'replace';
      } else if (SEARCH_MARKER_REGEX.test(line) || REPLACE_MARKER_REGEX.test(line)) {
        return {
          hunks,
          parseError: 'Malformed SEARCH block: missing "=======" divider.',
        };
      } else {
        currentSearch.push(line);
      }
    } else if (state === 'replace') {
      if (REPLACE_MARKER_REGEX.test(line)) {
        if (currentSearch.length === 0) {
          return {
            hunks,
            parseError:
              'Empty SEARCH block is not allowed; include surrounding context lines.',
          };
        }
        hunks.push({
          searchLines: currentSearch,
          replaceLines: currentReplace,
        });
        state = 'outside';
      } else if (SEARCH_MARKER_REGEX.test(line)) {
        return {
          hunks,
          parseError: 'Malformed REPLACE block: missing ">>>>>>> REPLACE" marker.',
        };
      } else {
        currentReplace.push(line);
      }
    }
  }

  if (state === 'search') {
    return {
      hunks,
      parseError: 'Unclosed SEARCH block: missing "=======" and ">>>>>>> REPLACE".',
    };
  }

  if (state === 'replace') {
    return {
      hunks,
      parseError: 'Unclosed REPLACE block: missing ">>>>>>> REPLACE".',
    };
  }

  if (hunks.length === 0) {
    return {
      hunks,
      parseError: 'No SEARCH/REPLACE hunks found in patch block.',
    };
  }

  return { hunks };
}

/**
 * Applies search/replace hunks atomically in memory using a 3-tier deterministic matcher.
 */
export function applySearchReplaceHunks(
  originalText: string,
  hunks: SearchReplaceHunk[],
): PatchApplyResult {
  if (hunks.length === 0) {
    return { ok: false, error: 'No hunks to apply.' };
  }

  const eol = originalText.includes('\r\n') ? '\r\n' : '\n';
  const normalizedSource = originalText.replace(/\r\n/g, '\n');
  const sourceLines = normalizedSource.split('\n');

  interface MatchedHunk {
    hunkIndex: number;
    startLine: number;
    lineCount: number;
    replaceLines: string[];
    quality: HunkMatchQuality;
  }

  const matchedHunks: MatchedHunk[] = [];

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx];
    const match = findUniqueHunkMatch(sourceLines, hunk.searchLines, hIdx + 1);

    if (!match.ok) {
      return { ok: false, error: match.error };
    }

    const adjustedReplace =
      match.quality === 'fuzzy-indent'
        ? adjustReplacementIndentation(
            sourceLines,
            match.startLine,
            hunk.searchLines,
            hunk.replaceLines,
          )
        : hunk.replaceLines;

    matchedHunks.push({
      hunkIndex: hIdx,
      startLine: match.startLine,
      lineCount: hunk.searchLines.length,
      replaceLines: adjustedReplace,
      quality: match.quality,
    });
  }

  // Verify no two matched hunks overlap
  const sortedAsc = [...matchedHunks].sort((a, b) => a.startLine - b.startLine);
  for (let idx = 1; idx < sortedAsc.length; idx++) {
    const prev = sortedAsc[idx - 1];
    const curr = sortedAsc[idx];
    if (prev.startLine + prev.lineCount > curr.startLine) {
      return {
        ok: false,
        error: `Hunk ${prev.hunkIndex + 1} and Hunk ${curr.hunkIndex + 1} overlap in the target file.`,
      };
    }
  }

  // Apply bottom-to-top so line indices remain valid
  const resultLines = [...sourceLines];
  const sortedDesc = [...matchedHunks].sort((a, b) => b.startLine - a.startLine);
  for (const matched of sortedDesc) {
    resultLines.splice(
      matched.startLine,
      matched.lineCount,
      ...matched.replaceLines,
    );
  }

  let patchedText = resultLines.join('\n');
  if (eol === '\r\n') {
    patchedText = patchedText.replace(/\n/g, '\r\n');
  }

  return {
    ok: true,
    patchedText,
    hunkCount: hunks.length,
    qualities: matchedHunks.map((m) => m.quality),
  };
}

function findUniqueHunkMatch(
  sourceLines: string[],
  searchLines: string[],
  hunkNumber: number,
):
  | { ok: true; startLine: number; quality: HunkMatchQuality }
  | { ok: false; error: string } {
  if (searchLines.length === 0) {
    return {
      ok: false,
      error: `Hunk ${hunkNumber} has an empty SEARCH block.`,
    };
  }

  if (searchLines.length > sourceLines.length) {
    return {
      ok: false,
      error: `Hunk ${hunkNumber} could not be matched (SEARCH block is longer than file).`,
    };
  }

  // Tier 1: Exact line-by-line match
  const exactMatches = findMatchingStartLines(
    sourceLines,
    searchLines,
    (a, b) => a === b,
  );
  if (exactMatches.length === 1) {
    return { ok: true, startLine: exactMatches[0], quality: 'exact' };
  }
  if (exactMatches.length > 1) {
    return {
      ok: false,
      error: `Hunk ${hunkNumber} is ambiguous (matched ${exactMatches.length} locations). Add more surrounding context lines.`,
    };
  }

  // Tier 2: Trailing-whitespace trimmed match
  const trimmedMatches = findMatchingStartLines(
    sourceLines,
    searchLines,
    (a, b) => a.replace(/[ \t]+$/, '') === b.replace(/[ \t]+$/, ''),
  );
  if (trimmedMatches.length === 1) {
    return {
      ok: true,
      startLine: trimmedMatches[0],
      quality: 'trimmed-whitespace',
    };
  }
  if (trimmedMatches.length > 1) {
    return {
      ok: false,
      error: `Hunk ${hunkNumber} is ambiguous (matched ${trimmedMatches.length} locations). Add more surrounding context lines.`,
    };
  }

  // Tier 3: Indentation-flexible match (requires at least one non-whitespace line)
  if (searchLines.some((line) => line.trim().length > 0)) {
    const indentMatches = findMatchingStartLines(
      sourceLines,
      searchLines,
      (a, b) => a.trim() === b.trim(),
    );
    if (indentMatches.length === 1) {
      return {
        ok: true,
        startLine: indentMatches[0],
        quality: 'fuzzy-indent',
      };
    }
    if (indentMatches.length > 1) {
      return {
        ok: false,
        error: `Hunk ${hunkNumber} is ambiguous (matched ${indentMatches.length} locations ignoring indentation). Add more surrounding context lines.`,
      };
    }
  }

  return {
    ok: false,
    error: `Hunk ${hunkNumber} not found in target file.`,
  };
}

function findMatchingStartLines(
  sourceLines: string[],
  searchLines: string[],
  compare: (sourceLine: string, searchLine: string) => boolean,
): number[] {
  const matches: number[] = [];
  const maxStart = sourceLines.length - searchLines.length;

  for (let start = 0; start <= maxStart; start++) {
    let allMatch = true;
    for (let offset = 0; offset < searchLines.length; offset++) {
      if (!compare(sourceLines[start + offset], searchLines[offset])) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      matches.push(start);
    }
  }

  return matches;
}

function adjustReplacementIndentation(
  sourceLines: string[],
  matchStart: number,
  searchLines: string[],
  replaceLines: string[],
): string[] {
  const anchorIdx = searchLines.findIndex((line) => line.trim().length > 0);
  if (anchorIdx === -1) {
    return replaceLines;
  }

  const fileIndent = leadingWhitespace(sourceLines[matchStart + anchorIdx]);
  const searchIndent = leadingWhitespace(searchLines[anchorIdx]);

  if (fileIndent === searchIndent) {
    return replaceLines;
  }

  return replaceLines.map((line) => {
    if (line.trim().length === 0) {
      return '';
    }
    if (searchIndent.length === 0) {
      return `${fileIndent}${line}`;
    }
    if (line.startsWith(searchIndent)) {
      return `${fileIndent}${line.slice(searchIndent.length)}`;
    }
    return line;
  });
}

function leadingWhitespace(line: string): string {
  const match = line.match(/^[ \t]*/);
  return match ? match[0] : '';
}

function findPrecedingFilePath(
  lines: string[],
  fenceStartLine: number,
  lastFenceCloseLine: number,
  lang: string,
): string | null {
  let nonEmptyChecked = 0;

  for (let idx = fenceStartLine - 1; idx > lastFenceCloseLine; idx--) {
    const trimmed = lines[idx].trim();

    // Skip blank lines and markdown horizontal rules (---, ***, ___)
    if (!trimmed || /^[-*_]{3,}$/.test(trimmed)) {
      continue;
    }

    nonEmptyChecked++;
    const extracted = extractFilePathFromLine(trimmed, lang);
    if (extracted) {
      return extracted;
    }

    // Only inspect up to 3 non-empty lines above the code block
    if (nonEmptyChecked >= 3) {
      break;
    }
  }

  return null;
}

function extractFilePathFromLine(line: string, lang: string): string | null {
  // Prefer explicit inline code span if the line contains one (e.g. "### `/src/extension.ts`" or "**`package.json`**:")
  const backtickMatches = Array.from(line.matchAll(/`([^`]+)`/g));
  if (backtickMatches.length === 1) {
    const insideBackticks = normalizeCandidatePath(backtickMatches[0][1]);
    const outsideBackticks = line
      .replace(/`[^`]+`/, '')
      .replace(/[#*:_\-\d.>]/g, '')
      .replace(
        /\b(file|path|filename|create|update|updated|modified|new|patch)\b/gi,
        '',
      )
      .trim();

    if (outsideBackticks.length > 15) {
      return null;
    }

    if (looksLikeFilePath(insideBackticks, lang)) {
      return insideBackticks;
    }
  }

  // Otherwise, clean markdown decorations from the whole line
  let cleaned = line
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:file|filename|path)\s*:\s*/i, '')
    .replace(/:\s*$/, '')
    .replace(/\s*\((?:new|updated|created|modified|patch)\)\s*$/i, '')
    .replace(/:\s*$/, '')
    .trim();

  cleaned = unwrapMarkdown(cleaned);
  const normalized = normalizeCandidatePath(cleaned);

  if (looksLikeFilePath(normalized, lang)) {
    return normalized;
  }

  return null;
}

function extractPathFromFirstLineComment(firstLine: string): string | null {
  const match = firstLine
    .trim()
    .match(
      /^(?:\/\/|#|<!--|--|\/\*)\s*(?:filepath|file|path)?\s*:?\s*([^\r\n*<>|?"]+?)(?:\s*-->|\s*\*\/)?\s*$/i,
    );

  if (!match) {
    return null;
  }

  const candidate = normalizeCandidatePath(match[1]);
  if (looksLikeFilePath(candidate, '')) {
    return candidate;
  }

  return null;
}

function unwrapMarkdown(text: string): string {
  let current = text.trim();
  let changed = true;

  while (changed) {
    changed = false;
    for (const [start, end] of [
      ['**', '**'],
      ['__', '__'],
      ['`', '`'],
      ['*', '*'],
      ['_', '_'],
    ]) {
      if (
        current.startsWith(start) &&
        current.endsWith(end) &&
        current.length > start.length + end.length
      ) {
        current = current
          .slice(start.length, current.length - end.length)
          .trim();
        changed = true;
      }
    }
  }

  return current;
}

function normalizeCandidatePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function looksLikeFilePath(candidate: string, lang: string): boolean {
  if (!candidate || candidate.length > 260) {
    return false;
  }

  if (
    /^https?:\/\//i.test(candidate) ||
    /[\r\n]/.test(candidate) ||
    /[<>|?*"`\u0000-\u001F]/.test(candidate) ||
    candidate.endsWith('/')
  ) {
    return false;
  }

  if (
    SHELL_LANGUAGES.has(lang) &&
    !/\.(sh|bash|zsh|ps1|bat|cmd|diff|patch)$/i.test(candidate)
  ) {
    return false;
  }

  const baseName = path.posix.basename(candidate).toLowerCase();
  const hasSlash = candidate.includes('/');
  const hasExtension = /\.[a-z0-9]{1,12}$/i.test(baseName);

  return hasSlash || hasExtension || KNOWN_EXTENSIONLESS_FILES.has(baseName);
}

async function applyFilesFromMarkdownText(markdownText: string): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showWarningMessage(
      'Please open a folder or workspace before applying files.',
    );
    return;
  }

  const targetFolder =
    workspaceFolders.length === 1
      ? workspaceFolders[0]
      : await vscode.window.showWorkspaceFolderPick({
          placeHolder: 'Select workspace folder to apply files into',
        });

  if (!targetFolder) {
    return;
  }

  const parsedOps = parseFileOperationsFromMarkdown(markdownText);
  if (parsedOps.length === 0) {
    vscode.window.showWarningMessage(
      'No file blocks found. Make sure each code block is preceded by a file path (e.g. `/src/file.ts`).',
    );
    return;
  }

  const rootFsPath = path.resolve(targetFolder.uri.fsPath);
  const candidates: FileApplyCandidate[] = [];

  for (const op of parsedOps) {
    const resolvedTarget = path.resolve(rootFsPath, op.relativePath);
    const relativeCheck = path.relative(rootFsPath, resolvedTarget);

    // Prevent path traversal outside workspace root
    if (
      relativeCheck.startsWith('..') ||
      path.isAbsolute(relativeCheck) ||
      !relativeCheck
    ) {
      continue;
    }

    const targetUri = vscode.Uri.file(resolvedTarget);
    const existing = await readExistingFileText(targetUri);

    if (op.kind === 'full') {
      if (!existing.exists) {
        candidates.push({
          relativePath: op.relativePath,
          targetUri,
          originalText: '',
          content: op.content,
          status: 'new',
        });
      } else if (existing.text === op.content) {
        candidates.push({
          relativePath: op.relativePath,
          targetUri,
          originalText: existing.text,
          content: op.content,
          status: 'unchanged',
        });
      } else {
        const existingLines = existing.text.split('\n').length;
        const newLines = op.content.split('\n').length;
        const shrinkPercent =
          existingLines >= 100 && newLines < existingLines * 0.5
            ? Math.round(((existingLines - newLines) / existingLines) * 100)
            : undefined;

        candidates.push({
          relativePath: op.relativePath,
          targetUri,
          originalText: existing.text,
          content: op.content,
          status: 'modified',
          shrinkPercent,
        });
      }
      continue;
    }

    // Patch operation
    if (op.parseError) {
      candidates.push({
        relativePath: op.relativePath,
        targetUri,
        originalText: existing.text,
        content: existing.text,
        status: 'patch-error',
        detailMessage: op.parseError,
      });
      continue;
    }

    if (!existing.exists) {
      candidates.push({
        relativePath: op.relativePath,
        targetUri,
        originalText: '',
        content: '',
        status: 'patch-error',
        detailMessage: 'Cannot patch non-existent file.',
      });
      continue;
    }

    const patchResult = applySearchReplaceHunks(existing.text, op.hunks);
    if (!patchResult.ok) {
      candidates.push({
        relativePath: op.relativePath,
        targetUri,
        originalText: existing.text,
        content: existing.text,
        status: 'patch-error',
        detailMessage: patchResult.error,
      });
      continue;
    }

    if (patchResult.patchedText === existing.text) {
      candidates.push({
        relativePath: op.relativePath,
        targetUri,
        originalText: existing.text,
        content: existing.text,
        status: 'unchanged',
      });
      continue;
    }

    candidates.push({
      relativePath: op.relativePath,
      targetUri,
      originalText: existing.text,
      content: patchResult.patchedText,
      status: 'patch',
      hunkCount: patchResult.hunkCount,
      hasFuzzyIndent: patchResult.qualities.includes('fuzzy-indent'),
    });
  }

  if (candidates.length === 0) {
    vscode.window.showWarningMessage('No valid workspace file paths found.');
    return;
  }

  const diffButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('diff'),
    tooltip: 'Preview Diff',
  };

  const copyErrorButton: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('copy'),
    tooltip: 'Copy error feedback for AI',
  };

  const quickPickItems: ApplyQuickPickItem[] = candidates.map((candidate) => {
    let icon = '$(new-file)';
    let description = 'New file';
    let detail: string | undefined;
    let buttons: vscode.QuickInputButton[] = [diffButton];

    if (candidate.status === 'modified') {
      icon = '$(edit)';
      description = candidate.shrinkPercent
        ? `Overwrite existing (⚠️ -${candidate.shrinkPercent}% lines)`
        : 'Overwrite existing';
    } else if (candidate.status === 'patch') {
      icon = '$(diff-modified)';
      const hunkLabel = `${candidate.hunkCount} hunk${candidate.hunkCount === 1 ? '' : 's'}`;
      description = candidate.hasFuzzyIndent
        ? `Patch (${hunkLabel}, fuzzy indent)`
        : `Patch (${hunkLabel})`;
    } else if (candidate.status === 'unchanged') {
      icon = '$(check)';
      description = 'Unchanged';
      buttons = [];
    } else if (candidate.status === 'patch-error') {
      icon = '$(error)';
      description = 'Patch failed (skipped)';
      detail = candidate.detailMessage;
      buttons = [copyErrorButton];
    }

    return {
      label: `${icon} ${candidate.relativePath}`,
      description,
      detail,
      picked:
        candidate.status !== 'unchanged' && candidate.status !== 'patch-error',
      buttons,
      candidate,
    };
  });

  const selectedItems = await showApplyQuickPick(
    quickPickItems,
    `Apply Files to "${targetFolder.name}"`,
  );

  if (!selectedItems || selectedItems.length === 0) {
    return;
  }

  const validItems = selectedItems.filter(
    (item) => item.candidate.status !== 'patch-error',
  );
  const skippedFailedCount = selectedItems.length - validItems.length;

  if (validItems.length === 0) {
    vscode.window.showWarningMessage(
      'Selected patch(es) failed to match and could not be applied.',
    );
    return;
  }

  let createdCount = 0;
  let updatedCount = 0;
  const writtenUris: vscode.Uri[] = [];

  for (const item of validItems) {
    const { targetUri, content, status } = item.candidate;
    await writeFileSafely(targetUri, content);
    writtenUris.push(targetUri);

    if (status === 'new') {
      createdCount++;
    } else {
      updatedCount++;
    }
  }

  const skippedNote =
    skippedFailedCount > 0
      ? ` (${skippedFailedCount} failed patch(es) skipped)`
      : '';

  const action = await vscode.window.showInformationMessage(
    `Applied ${writtenUris.length} file(s): ${createdCount} created, ${updatedCount} updated${skippedNote}.`,
    'Open Applied Files',
  );

  if (action === 'Open Applied Files') {
    for (const uri of writtenUris) {
      await vscode.commands.executeCommand('vscode.open', uri, {
        preview: false,
        preserveFocus: true,
      });
    }
  }
}

async function showApplyQuickPick(
  items: ApplyQuickPickItem[],
  title: string,
): Promise<ApplyQuickPickItem[] | undefined> {
  if (!previewProviderRegistered) {
    registerApplyFilesProviders();
  }

  return new Promise<ApplyQuickPickItem[] | undefined>((resolve) => {
    const quickPick = vscode.window.createQuickPick<ApplyQuickPickItem>();
    quickPick.title = title;
    quickPick.placeholder =
      'Select files to create or update (click $(diff) to preview, Enter to apply)';
    quickPick.canSelectMany = true;
    quickPick.ignoreFocusOut = true;
    quickPick.items = items;
    quickPick.selectedItems = items.filter((item) => item.picked);

    let resolved = false;

    const finish = (result: ApplyQuickPickItem[] | undefined) => {
      if (resolved) {
        return;
      }
      resolved = true;
      quickPick.dispose();
      resolve(result);
    };

    quickPick.onDidTriggerItemButton(async (event) => {
      const { candidate } = event.item;
      if (candidate.status === 'patch-error') {
        const feedback = `Could not apply patch to \`/${candidate.relativePath}\`: ${candidate.detailMessage ?? 'Match failed.'} Please re-output that hunk with exact surrounding context lines.`;
        await vscode.env.clipboard.writeText(feedback);
        vscode.window.showInformationMessage(
          `Copied patch error feedback for "${candidate.relativePath}" to clipboard.`,
        );
        return;
      }

      await openCandidatePreview(candidate);
    });

    quickPick.onDidAccept(() => {
      finish([...quickPick.selectedItems]);
    });

    quickPick.onDidHide(() => {
      finish(undefined);
    });

    quickPick.show();
  });
}

async function openCandidatePreview(
  candidate: FileApplyCandidate,
): Promise<void> {
  const previewUri = vscode.Uri.from({
    scheme: PREVIEW_SCHEME,
    path: `/${candidate.relativePath}`,
    query: String(Date.now()),
  });

  previewContents.set(previewUri.toString(), candidate.content);
  previewDidChangeEmitter.fire(previewUri);

  if (candidate.status === 'new') {
    await vscode.commands.executeCommand('vscode.open', previewUri, {
      preview: true,
      preserveFocus: true,
    });
    return;
  }

  await vscode.commands.executeCommand(
    'vscode.diff',
    candidate.targetUri,
    previewUri,
    `${candidate.relativePath} (Preview)`,
    {
      preview: true,
      preserveFocus: true,
    },
  );
}

async function readExistingFileText(
  targetUri: vscode.Uri,
): Promise<{ exists: boolean; text: string }> {
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => d.uri.toString() === targetUri.toString(),
  );

  if (openDoc) {
    return { exists: true, text: openDoc.getText() };
  }

  try {
    const existingBytes = await vscode.workspace.fs.readFile(targetUri);
    return { exists: true, text: Buffer.from(existingBytes).toString('utf8') };
  } catch {
    return { exists: false, text: '' };
  }
}

async function writeFileSafely(
  targetUri: vscode.Uri,
  content: string,
): Promise<void> {
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => d.uri.toString() === targetUri.toString(),
  );

  if (openDoc) {
    const edit = new vscode.WorkspaceEdit();
    const lastLine = Math.max(0, openDoc.lineCount - 1);
    const lastChar = openDoc.lineAt(lastLine).text.length;
    const fullRange = new vscode.Range(0, 0, lastLine, lastChar);

    edit.replace(targetUri, fullRange, content);
    await vscode.workspace.applyEdit(edit);
    await openDoc.save();
    return;
  }

  const parentDir = vscode.Uri.file(path.dirname(targetUri.fsPath));
  await vscode.workspace.fs.createDirectory(parentDir);
  await vscode.workspace.fs.writeFile(targetUri, Buffer.from(content, 'utf8'));
}
