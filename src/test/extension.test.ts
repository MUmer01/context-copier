import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  decodePasteableText,
  formatFileAsMarkdown,
  isBinaryFilePath,
  isPasteableText,
} from '../extension';
import {
  applySearchReplaceHunks,
  parseFileOperationsFromMarkdown,
  parseFilesFromMarkdown,
} from '../applyFiles';

suite('Context Copier Comprehensive Test Suite', () => {
  suite('Extension Activation & Commands', () => {
    test('registers all 9 context-copier commands', async () => {
      // Force extension activation
      const ext = vscode.extensions.getExtension('mumer01.context-copier');
      if (ext && !ext.isActive) {
        await ext.activate();
      }

      const allCommands = await vscode.commands.getCommands(true);
      const expectedCommands = [
        'context-copier.copySelectedFiles',
        'context-copier.openAllFolderFiles',
        'context-copier.copyCurrentFile',
        'context-copier.copySelectedTab',
        'context-copier.copyAllTabs',
        'context-copier.aggregateSelectedTab',
        'context-copier.aggregateAllTabs',
        'context-copier.applyFromClipboard',
        'context-copier.applyFromActiveEditor',
      ];

      for (const cmd of expectedCommands) {
        assert.ok(
          allCommands.includes(cmd),
          `Command "${cmd}" should be registered in VS Code`,
        );
      }
    });

    test('applyFromClipboard returns safely when clipboard is empty or whitespace', async () => {
      await vscode.env.clipboard.writeText('   \n\t  ');
      await vscode.commands.executeCommand('context-copier.applyFromClipboard');
      assert.ok(true);
    });

    test('applyFromActiveEditor returns safely when active document is whitespace-only', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-empty-'));
      const emptyFile = path.join(tempDir, 'empty.md');
      const emptyUri = vscode.Uri.file(emptyFile);
      try {
        fs.writeFileSync(emptyFile, '   \n  ', 'utf8');

        const doc = await vscode.workspace.openTextDocument(emptyUri);
        await vscode.window.showTextDocument(doc);
        await vscode.commands.executeCommand(
          'context-copier.applyFromActiveEditor',
        );
        assert.ok(true);
      } finally {
        if (
          vscode.window.activeTextEditor?.document.uri.toString() ===
          emptyUri.toString()
        ) {
          await vscode.commands.executeCommand(
            'workbench.action.closeActiveEditor',
          );
        }
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });
  });

  suite('Binary & Non-Pasteable File Filtering', () => {
    test('identifies common binary file extensions while allowing text formats', () => {
      assert.strictEqual(isBinaryFilePath('images/logo.png'), true);
      assert.strictEqual(isBinaryFilePath('photos/PIC.JPG'), true);
      assert.strictEqual(isBinaryFilePath('docs/spec.docx'), true);
      assert.strictEqual(isBinaryFilePath('docs/manual.pdf'), true);
      assert.strictEqual(isBinaryFilePath('build/app.zip'), true);
      assert.strictEqual(isBinaryFilePath('assets/font.woff2'), true);
      assert.strictEqual(isBinaryFilePath('bin/tool.exe'), true);
      assert.strictEqual(isBinaryFilePath('data/app.sqlite'), true);

      assert.strictEqual(isBinaryFilePath('src/index.ts'), false);
      assert.strictEqual(isBinaryFilePath('images/icon.svg'), false);
      assert.strictEqual(isBinaryFilePath('notebooks/analysis.ipynb'), false);
      assert.strictEqual(isBinaryFilePath('README.md'), false);
      assert.strictEqual(isBinaryFilePath('Dockerfile'), false);
    });

    test('validates pasteable UTF-8 text and rejects NUL bytes, control chars, and invalid UTF-8', () => {
      assert.strictEqual(isPasteableText('const ok = true;\r\n\t// 🚀 اردو'), true);
      assert.strictEqual(isPasteableText('has\u0000null'), false);
      assert.strictEqual(isPasteableText('bell\u0007char'), false);

      const empty = decodePasteableText(new Uint8Array(0));
      assert.strictEqual(empty, '');

      const validUtf8 = decodePasteableText(
        Buffer.from('export const x = "hello 👋";\n', 'utf8'),
      );
      assert.strictEqual(validUtf8, 'export const x = "hello 👋";\n');

      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
      ]);
      assert.strictEqual(decodePasteableText(pngBytes), null);

      const docxZipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
      assert.strictEqual(decodePasteableText(docxZipBytes), null);

      const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x41, 0x00]);
      assert.strictEqual(decodePasteableText(invalidUtf8), null);
    });
  });

  suite('formatFileAsMarkdown', () => {
    test('formats simple file with triple backticks', () => {
      const result = formatFileAsMarkdown({
        relativePath: 'src/main.js',
        content: 'console.log("hello");',
      });

      assert.strictEqual(
        result,
        '---\n`/src/main.js`\n\n```\nconsole.log("hello");\n```\n---\n\n',
      );
    });

    test('formats empty file content cleanly', () => {
      const result = formatFileAsMarkdown({
        relativePath: 'src/empty.txt',
        content: '',
      });

      assert.strictEqual(result, '---\n`/src/empty.txt`\n\n```\n\n```\n---\n\n');
    });

    test('does not expand triple backtick fence for inline 1- or 2-backtick spans', () => {
      const result = formatFileAsMarkdown({
        relativePath: 'docs/inline.md',
        content: 'Use `foo` and ``bar`` in markdown.',
      });

      assert.strictEqual(
        result,
        '---\n`/docs/inline.md`\n\n```\nUse `foo` and ``bar`` in markdown.\n```\n---\n\n',
      );
    });

    test('does not expand backtick fence when content contains tilde fences', () => {
      const result = formatFileAsMarkdown({
        relativePath: 'docs/tildes.md',
        content: '~~~js\nconst x = 1;\n~~~',
      });

      assert.ok(result.includes('```\n~~~js\nconst x = 1;\n~~~\n```'));
    });

    test('dynamically expands outer fence when content contains 3 backticks', () => {
      const innerMarkdown = '# Title\n\n```js\nconst x = 1;\n```';
      const result = formatFileAsMarkdown({
        relativePath: 'README.md',
        content: innerMarkdown,
      });

      assert.ok(
        result.includes('````\n# Title'),
        'Outer fence should expand to 4 backticks',
      );
      assert.ok(
        result.endsWith('````\n---\n\n'),
        'Closing fence should match 4 backticks',
      );
    });

    test('expands to 5 backticks when content contains 4 backticks', () => {
      const complexDoc = 'Here is a block:\n````\nnested block\n````';
      const result = formatFileAsMarkdown({
        relativePath: 'docs/test.md',
        content: complexDoc,
      });

      assert.ok(
        result.includes('`````\nHere is a block:'),
        'Outer fence should expand to 5 backticks',
      );
      assert.ok(
        result.endsWith('`````\n---\n\n'),
        'Closing fence should match 5 backticks',
      );
    });

    test('ensures content always ends with a newline', () => {
      const withoutNewline = formatFileAsMarkdown({
        relativePath: 'src/no-newline.txt',
        content: 'hello',
      });
      assert.ok(withoutNewline.includes('```\nhello\n```'));

      const withNewline = formatFileAsMarkdown({
        relativePath: 'src/with-newline.txt',
        content: 'hello\n',
      });
      assert.ok(withNewline.includes('```\nhello\n```'));
    });

    test('normalizes missing or repeated leading slashes', () => {
      const multiSlash = formatFileAsMarkdown({
        relativePath: '///src/components/Button.tsx',
        content: 'export const Button = () => null;',
      });
      const singleSlash = formatFileAsMarkdown({
        relativePath: '/src/components/Button.tsx',
        content: 'export const Button = () => null;',
      });

      assert.ok(multiSlash.startsWith('---\n`/src/components/Button.tsx`\n\n'));
      assert.strictEqual(multiSlash, singleSlash);
    });
  });

  suite('parseFilesFromMarkdown', () => {
    test('parses standard native format', () => {
      const markdown = `
---
\`/src/index.ts\`

\`\`\`typescript
export const greeting = 'Hello World';
\`\`\`
---
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/index.ts');
      assert.strictEqual(
        files[0].content,
        "export const greeting = 'Hello World';\n",
      );
    });

    test('parses variable-length fences (nested markdown files)', () => {
      const markdown = `
---
\`/docs/guide.md\`

\`\`\`\`
# Guide

\`\`\`bash
npm run build
\`\`\`
\`\`\`\`
---
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'docs/guide.md');
      assert.ok(files[0].content.includes('```bash\nnpm run build\n```'));
    });

    test('closes fence when closing fence is longer than opening fence', () => {
      const markdown = `
\`src/long-close.ts\`
\`\`\`ts
const a = 1;
\`\`\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].content, 'const a = 1;\n');
    });

    test('keeps tilde fences intact inside backtick fences and vice versa', () => {
      const markdown = `
\`docs/mixed-fences.md\`
\`\`\`\`markdown
~~~yaml
key: value
~~~
\`\`\`\`

\`docs/reverse-mixed.md\`
~~~markdown
\`\`\`json
{ "ok": true }
\`\`\`
~~~
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 2);
      assert.ok(files[0].content.includes('~~~yaml\nkey: value\n~~~'));
      assert.ok(files[1].content.includes('```json\n{ "ok": true }\n```'));
    });

    test('parses indented code fences inside markdown lists', () => {
      const markdown = `
1. \`src/indented.ts\`
   \`\`\`ts
   export const indented = true;
   \`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/indented.ts');
      assert.strictEqual(files[0].content, '   export const indented = true;\n');
    });

    test('parses tilde code fences (~) including info strings containing backticks', () => {
      const markdown = `
---
\`/src/styles.css\`

~~~css \`example\`
body { margin: 0; }
~~~
---
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/styles.css');
      assert.strictEqual(files[0].content, 'body { margin: 0; }\n');
    });

    test('ignores backtick fences whose info string contains a backtick (CommonMark rule)', () => {
      const markdown = `
\`src/invalid-info.ts\`
\`\`\`ts \`inline\`
const bad = true;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 0);
    });

    test('parses known extensionless files and dotfiles', () => {
      const markdown = `
\`Dockerfile\`
\`\`\`dockerfile
FROM node:20
\`\`\`

\`Makefile\`
\`\`\`makefile
build:
\techo "building"
\`\`\`

\`.gitignore\`
\`\`\`
node_modules/
\`\`\`

\`.env\`
\`\`\`
PORT=3000
\`\`\`

\`LICENSE\`
\`\`\`
MIT
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.deepStrictEqual(
        files.map((f) => f.relativePath),
        ['Dockerfile', 'Makefile', '.gitignore', '.env', 'LICENSE'],
      );
    });

    test('normalizes Windows backslashes, leading ./, and leading slashes', () => {
      const markdown = `
\`./src\\utils\\helper.ts\`
\`\`\`ts
export const ok = true;
\`\`\`

\`///nested\\path\\index.js\`
\`\`\`js
module.exports = {};
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 2);
      assert.strictEqual(files[0].relativePath, 'src/utils/helper.ts');
      assert.strictEqual(files[1].relativePath, 'nested/path/index.js');
    });

    test('unwraps nested markdown decorations, prefixes, and status tags', () => {
      const markdown = `
### File: \`src/config.json\`
\`\`\`json
{ "port": 3000 }
\`\`\`

* **src/models/user.py**:
\`\`\`python
class User:
    pass
\`\`\`

1. \`src/app.vue\` (new)
\`\`\`html
<template><div>Hello</div></template>
\`\`\`

***__src/styles/theme.css__*** (updated):
\`\`\`css
:root {}
\`\`\`

Path: src/routes/home.ts (modified)
\`\`\`ts
export const route = '/';
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.deepStrictEqual(
        files.map((f) => f.relativePath),
        [
          'src/config.json',
          'src/models/user.py',
          'src/app.vue',
          'src/styles/theme.css',
          'src/routes/home.ts',
        ],
      );
    });

    test('looks back past horizontal rules and up to 3 non-empty lines, but stops after 3', () => {
      const withinLimit = `
**src/within.ts**
---

Short description here:

\`\`\`ts
export const within = 1;
\`\`\`
`;
      const beyondLimit = `
**src/too-far.ts**
First explanatory line
Second explanatory line
Third explanatory line
\`\`\`ts
export const tooFar = 1;
\`\`\`
`;
      const parsedWithin = parseFilesFromMarkdown(withinLimit);
      assert.strictEqual(parsedWithin.length, 1);
      assert.strictEqual(parsedWithin[0].relativePath, 'src/within.ts');

      const parsedBeyond = parseFilesFromMarkdown(beyondLimit);
      assert.strictEqual(parsedBeyond.length, 0);
    });

    test('does not leak path from an earlier block into a subsequent pathless block', () => {
      const markdown = `
\`src/first.ts\`
\`\`\`ts
export const first = 1;
\`\`\`

\`\`\`ts
export const secondWithoutPath = 2;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/first.ts');
    });

    test('ignores inline code path embedded in a long prose sentence', () => {
      const markdown = `
Please review the full implementation inside \`src/index.ts\` before deploying to production:
\`\`\`ts
export const x = 1;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 0);
    });

    test('extracts path from various first-line comment syntaxes', () => {
      const markdown = `
\`\`\`typescript
// src/services/api.ts
export function fetchUser() {}
\`\`\`

\`\`\`python
# filepath: utils/helper.py
def calculate():
    return 42
\`\`\`

\`\`\`html
<!-- templates/card.html -->
<div>Card</div>
\`\`\`

\`\`\`sql
-- db/001_init.sql
CREATE TABLE users (id INT);
\`\`\`

\`\`\`css
/* styles/base.css */
body { color: #111; }
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.deepStrictEqual(
        files.map((f) => f.relativePath),
        [
          'src/services/api.ts',
          'utils/helper.py',
          'templates/card.html',
          'db/001_init.sql',
          'styles/base.css',
        ],
      );
      assert.strictEqual(files[0].content, 'export function fetchUser() {}\n');
      assert.strictEqual(files[2].content, '<div>Card</div>\n');
      assert.strictEqual(files[3].content, 'CREATE TABLE users (id INT);\n');
      assert.strictEqual(files[4].content, 'body { color: #111; }\n');
    });

    test('does not treat ordinary comments without file paths as file path comments', () => {
      const markdown = `
\`\`\`ts
// Initialize application state
const ready = true;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 0);
    });

    test('ignores terminal shell commands unless the path has a shell or patch extension', () => {
      const ignoredShell = `
Run the following in terminal:
\`\`\`bash
npm install express
npm start
\`\`\`

\`src/app.ts\`
\`\`\`sh
echo "not a ts file"
\`\`\`

\`\`\`powershell
# scripts/helper.ps1
Write-Host "skipped comment fallback for shell"
\`\`\`
`;
      assert.strictEqual(parseFilesFromMarkdown(ignoredShell).length, 0);

      const allowedShellFiles = `
\`scripts/deploy.sh\`
\`\`\`bash
#!/usr/bin/env bash
echo "deploying"
\`\`\`

\`patches/fix.patch\`
\`\`\`diff
--- a/file.txt
+++ b/file.txt
\`\`\`
`;
      const parsed = parseFilesFromMarkdown(allowedShellFiles);
      assert.deepStrictEqual(
        parsed.map((f) => f.relativePath),
        ['scripts/deploy.sh', 'patches/fix.patch'],
      );
    });

    test('ignores external URLs, trailing slashes, illegal path characters, and >260 char paths', () => {
      const longPath = `${'a/'.repeat(135)}file.ts`;
      const markdown = `
\`https://example.com/repo/file.ts\`
\`\`\`ts
const a = 1;
\`\`\`

\`http://localhost:3000/test.ts\`
\`\`\`ts
const b = 2;
\`\`\`

\`src/components/\`
\`\`\`ts
const c = 3;
\`\`\`

\`src/invalid<name>.ts\`
\`\`\`ts
const d = 4;
\`\`\`

\`${longPath}\`
\`\`\`ts
const e = 5;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 0);
    });

    test('handles empty code block with a valid file path', () => {
      const markdown = `
\`src/empty.ts\`
\`\`\`ts
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/empty.ts');
      assert.strictEqual(files[0].content, '');
    });

    test('deduplicates identical file paths, keeping the latest content', () => {
      const markdown = `
\`src/main.ts\`
\`\`\`ts
const version = 1;
\`\`\`

Updated version:
\`src/main.ts\`
\`\`\`ts
const version = 2;
\`\`\`
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/main.ts');
      assert.strictEqual(files[0].content, 'const version = 2;\n');
    });

    test('handles CRLF line endings cleanly', () => {
      const markdown =
        '---\r\n`/src/crlf.ts`\r\n\r\n```ts\r\nconst a = 1;\r\n```\r\n---\r\n';
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].relativePath, 'src/crlf.ts');
      assert.strictEqual(files[0].content, 'const a = 1;\n');
    });

    test('ignores unclosed/malformed code blocks safely', () => {
      const markdown = `
\`src/unclosed.ts\`
\`\`\`ts
const open = true;
// missing closing fence
`;
      const files = parseFilesFromMarkdown(markdown);
      assert.strictEqual(
        files.length,
        0,
        'Unclosed code block should be ignored without throwing',
      );
    });
  });

  suite('Search/Replace Patch Parsing & Application', () => {
    test('parses explicit search-replace fence with multiple hunks', () => {
      const markdown = `
\`/src/bigFile.ts\`

\`\`\`search-replace
<<<<<<< SEARCH
const timeout = 3000;
return fetchData(url, { timeout });
=======
const timeout = 10000;
return fetchData(url, { timeout });
>>>>>>> REPLACE

<<<<<<< SEARCH
export const version = 1;
=======
export const version = 2;
>>>>>>> REPLACE
\`\`\`
`;
      const ops = parseFileOperationsFromMarkdown(markdown);
      assert.strictEqual(ops.length, 1);
      assert.strictEqual(ops[0].kind, 'patch');
      if (ops[0].kind === 'patch') {
        assert.strictEqual(ops[0].relativePath, 'src/bigFile.ts');
        assert.strictEqual(ops[0].parseError, undefined);
        assert.strictEqual(ops[0].hunks.length, 2);
        assert.deepStrictEqual(ops[0].hunks[0].searchLines, [
          'const timeout = 3000;',
          'return fetchData(url, { timeout });',
        ]);
      }
    });

    test('content-sniffs pure search-replace markers inside a language fence', () => {
      const markdown = `
\`/src/service.ts\`

\`\`\`typescript
<<<<<<< SEARCH
const retries = 1;
=======
const retries = 3;
>>>>>>> REPLACE
\`\`\`
`;
      const ops = parseFileOperationsFromMarkdown(markdown);
      assert.strictEqual(ops.length, 1);
      assert.strictEqual(ops[0].kind, 'patch');
    });

    test('does not misclassify a full file that happens to contain marker literals in code', () => {
      const markdown = `
\`/src/example.test.ts\`

\`\`\`typescript
const sample = \`
<<<<<<< SEARCH
old
=======
new
>>>>>>> REPLACE
\`;
assert.ok(sample);
\`\`\`
`;
      const ops = parseFileOperationsFromMarkdown(markdown);
      assert.strictEqual(ops.length, 1);
      assert.strictEqual(ops[0].kind, 'full');
    });

    test('merges multiple search-replace blocks targeting the same file', () => {
      const markdown = `
\`/src/app.ts\`
\`\`\`search-replace
<<<<<<< SEARCH
const a = 1;
=======
const a = 10;
>>>>>>> REPLACE
\`\`\`

\`/src/app.ts\`
\`\`\`search-replace
<<<<<<< SEARCH
const b = 2;
=======
const b = 20;
>>>>>>> REPLACE
\`\`\`
`;
      const ops = parseFileOperationsFromMarkdown(markdown);
      assert.strictEqual(ops.length, 1);
      assert.strictEqual(ops[0].kind, 'patch');
      if (ops[0].kind === 'patch') {
        assert.strictEqual(ops[0].hunks.length, 2);
      }
    });

    test('reports parseError on malformed or empty search-replace blocks', () => {
      const unclosed = `
\`/src/bad.ts\`
\`\`\`search-replace
<<<<<<< SEARCH
const a = 1;
=======
const a = 2;
\`\`\`
`;
      const unclosedOps = parseFileOperationsFromMarkdown(unclosed);
      assert.strictEqual(unclosedOps.length, 1);
      assert.strictEqual(unclosedOps[0].kind, 'patch');
      if (unclosedOps[0].kind === 'patch') {
        assert.ok(unclosedOps[0].parseError);
      }

      const emptySearch = `
\`/src/empty-search.ts\`
\`\`\`search-replace
<<<<<<< SEARCH
=======
const added = true;
>>>>>>> REPLACE
\`\`\`
`;
      const emptySearchOps = parseFileOperationsFromMarkdown(emptySearch);
      assert.strictEqual(emptySearchOps.length, 1);
      assert.strictEqual(emptySearchOps[0].kind, 'patch');
      if (emptySearchOps[0].kind === 'patch') {
        assert.ok(emptySearchOps[0].parseError);
      }
    });

    test('applies multi-hunk patch regardless of hunk order and supports line deletion', () => {
      const original = [
        'import { a } from "./a";',
        'import { unused } from "./unused";',
        '',
        'export function run() {',
        '  const x = 1;',
        '  return x;',
        '}',
        '',
      ].join('\n');

      const result = applySearchReplaceHunks(original, [
        {
          searchLines: ['  const x = 1;', '  return x;'],
          replaceLines: ['  const x = 42;', '  return x;'],
        },
        {
          searchLines: [
            'import { a } from "./a";',
            'import { unused } from "./unused";',
          ],
          replaceLines: ['import { a } from "./a";'],
        },
      ]);

      assert.strictEqual(result.ok, true);
      if (result.ok) {
        assert.strictEqual(
          result.patchedText,
          [
            'import { a } from "./a";',
            '',
            'export function run() {',
            '  const x = 42;',
            '  return x;',
            '}',
            '',
          ].join('\n'),
        );
      }
    });

    test('preserves CRLF line endings and files without trailing newline', () => {
      const originalCrlf = 'const a = 1;\r\nconst b = 2;\r\n';
      const crlfResult = applySearchReplaceHunks(originalCrlf, [
        { searchLines: ['const b = 2;'], replaceLines: ['const b = 99;'] },
      ]);
      assert.strictEqual(crlfResult.ok, true);
      if (crlfResult.ok) {
        assert.strictEqual(crlfResult.patchedText, 'const a = 1;\r\nconst b = 99;\r\n');
      }

      const noTrailingNewline = 'const a = 1;\nconst b = 2;';
      const noNlResult = applySearchReplaceHunks(noTrailingNewline, [
        { searchLines: ['const b = 2;'], replaceLines: ['const b = 3;'] },
      ]);
      assert.strictEqual(noNlResult.ok, true);
      if (noNlResult.ok) {
        assert.strictEqual(noNlResult.patchedText, 'const a = 1;\nconst b = 3;');
      }
    });

    test('rejects ambiguous matches instead of guessing', () => {
      const original = [
        'function first() {',
        '  return null;',
        '}',
        'function second() {',
        '  return null;',
        '}',
      ].join('\n');

      const result = applySearchReplaceHunks(original, [
        { searchLines: ['  return null;'], replaceLines: ['  return false;'] },
      ]);
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.ok(result.error.includes('ambiguous'));
      }
    });

    test('handles trailing whitespace and indentation-flexible fallback cleanly', () => {
      const original = [
        'export function compute() {',
        '    const value = 10;   ',
        '    return value * 2;',
        '}',
      ].join('\n');

      // Tier 2: trailing spaces omitted in search
      const trimmedResult = applySearchReplaceHunks(original, [
        {
          searchLines: ['    const value = 10;', '    return value * 2;'],
          replaceLines: ['    const value = 20;', '    return value * 2;'],
        },
      ]);
      assert.strictEqual(trimmedResult.ok, true);
      if (trimmedResult.ok) {
        assert.deepStrictEqual(trimmedResult.qualities, ['trimmed-whitespace']);
      }

      // Tier 3: 2-space indent in search/replace against 4-space indent in file
      const indentResult = applySearchReplaceHunks(original, [
        {
          searchLines: ['  const value = 10;', '  return value * 2;'],
          replaceLines: [
            '  const value = 20;',
            '  if (value > 0) {',
            '    return value * 2;',
            '  }',
          ],
        },
      ]);
      assert.strictEqual(indentResult.ok, true);
      if (indentResult.ok) {
        assert.deepStrictEqual(indentResult.qualities, ['fuzzy-indent']);
        assert.strictEqual(
          indentResult.patchedText,
          [
            'export function compute() {',
            '    const value = 20;',
            '    if (value > 0) {',
            '      return value * 2;',
            '    }',
            '}',
          ].join('\n'),
        );
      }
    });

    test('rejects overlapping hunks and fails atomically if any hunk fails', () => {
      const original = 'line1\nline2\nline3\nline4\n';

      const overlapping = applySearchReplaceHunks(original, [
        { searchLines: ['line1', 'line2'], replaceLines: ['A', 'B'] },
        { searchLines: ['line2', 'line3'], replaceLines: ['C', 'D'] },
      ]);
      assert.strictEqual(overlapping.ok, false);
      if (!overlapping.ok) {
        assert.ok(overlapping.error.includes('overlap'));
      }

      const partialFail = applySearchReplaceHunks(original, [
        { searchLines: ['line1'], replaceLines: ['LINE_1'] },
        { searchLines: ['does_not_exist'], replaceLines: ['X'] },
      ]);
      assert.strictEqual(partialFail.ok, false);
    });
  });

  suite('Full Round-Trip Fidelity', () => {
    test('format -> parse round-trip preserves exact path and nested markdown content', () => {
      const originalPath = 'docs/architecture/overview.md';
      const originalContent =
        '# System Architecture\n\n```json\n{ "version": 2 }\n```\n\nFinal note.\n';

      const formattedMarkdown = formatFileAsMarkdown({
        relativePath: originalPath,
        content: originalContent,
      });

      const parsed = parseFilesFromMarkdown(formattedMarkdown);

      assert.strictEqual(parsed.length, 1);
      assert.strictEqual(parsed[0].relativePath, originalPath);
      assert.strictEqual(parsed[0].content, originalContent);
    });

    test('multi-file format -> parse round-trip preserves all files accurately', () => {
      const inputFiles = [
        {
          relativePath: 'README.md',
          content: '# Project\n\n````ts\nconst nested = 1;\n````\n',
        },
        {
          relativePath: '.gitignore',
          content: 'dist/\nnode_modules/\n',
        },
        {
          relativePath: 'src/util.ts',
          content: 'export const id = (x: number) => x;',
        },
      ];

      const combined = inputFiles.map(formatFileAsMarkdown).join('');
      const parsed = parseFilesFromMarkdown(combined);

      assert.strictEqual(parsed.length, 3);
      assert.strictEqual(parsed[0].relativePath, 'README.md');
      assert.strictEqual(parsed[0].content, inputFiles[0].content);
      assert.strictEqual(parsed[1].relativePath, '.gitignore');
      assert.strictEqual(parsed[1].content, inputFiles[1].content);
      assert.strictEqual(parsed[2].relativePath, 'src/util.ts');
      assert.strictEqual(parsed[2].content, `${inputFiles[2].content}\n`);
    });
  });

  suite('Command & Editor Integration', () => {
    test('copySelectedFiles copies multiple files and deduplicates duplicate URIs', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-copy-'));
      try {
        const fileA = path.join(tempDir, 'alpha.ts');
        const fileB = path.join(tempDir, 'beta.ts');
        fs.writeFileSync(fileA, 'export const alpha = 1;\n', 'utf8');
        fs.writeFileSync(fileB, 'export const beta = 2;\n', 'utf8');

        const uriA = vscode.Uri.file(fileA);
        const uriB = vscode.Uri.file(fileB);

        await vscode.commands.executeCommand(
          'context-copier.copySelectedFiles',
          uriA,
          [uriA, uriB, uriA],
        );

        const clipboard = await vscode.env.clipboard.readText();
        assert.ok(clipboard.includes('alpha.ts'));
        assert.ok(clipboard.includes('export const alpha = 1;'));
        assert.ok(clipboard.includes('beta.ts'));
        assert.ok(clipboard.includes('export const beta = 2;'));
        assert.strictEqual(
          (clipboard.match(/export const alpha = 1;/g) || []).length,
          1,
          'Duplicate URI should only be copied once',
        );
      } finally {
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    test('copySelectedFiles skips non-text/binary files (.png, .docx, raw binary)', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bin-'));
      try {
        const textFile = path.join(tempDir, 'valid.ts');
        const pngFile = path.join(tempDir, 'image.png');
        const docxFile = path.join(tempDir, 'document.docx');
        const mysteryFile = path.join(tempDir, 'unknown.custom');

        fs.writeFileSync(textFile, 'export const valid = true;\n', 'utf8');
        fs.writeFileSync(
          pngFile,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        );
        fs.writeFileSync(
          docxFile,
          Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]),
        );
        fs.writeFileSync(
          mysteryFile,
          Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
        );

        const uris = [
          vscode.Uri.file(textFile),
          vscode.Uri.file(pngFile),
          vscode.Uri.file(docxFile),
          vscode.Uri.file(mysteryFile),
        ];

        await vscode.commands.executeCommand(
          'context-copier.copySelectedFiles',
          uris[0],
          uris,
        );

        const clipboard = await vscode.env.clipboard.readText();
        assert.ok(clipboard.includes('valid.ts'));
        assert.ok(clipboard.includes('export const valid = true;'));
        assert.ok(!clipboard.includes('image.png'));
        assert.ok(!clipboard.includes('document.docx'));
        assert.ok(!clipboard.includes('unknown.custom'));
        assert.ok(!clipboard.includes('\u0000'));
      } finally {
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    test('copySelectedFiles preserves existing clipboard when only binary files are selected', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-only-bin-'));
      try {
        const pngFile = path.join(tempDir, 'only.png');
        fs.writeFileSync(
          pngFile,
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        );

        await vscode.env.clipboard.writeText('existing clipboard text');
        const pngUri = vscode.Uri.file(pngFile);

        await vscode.commands.executeCommand(
          'context-copier.copySelectedFiles',
          pngUri,
          [pngUri],
        );

        const clipboard = await vscode.env.clipboard.readText();
        assert.strictEqual(clipboard, 'existing clipboard text');
      } finally {
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    test('copyAllTabs skips open binary tabs (e.g. image preview) and copies open text tabs', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-tabs-'));
      const textFile = path.join(tempDir, 'tab-text.ts');
      const pngFile = path.join(tempDir, 'tab-image.png');
      const textUri = vscode.Uri.file(textFile);
      const pngUri = vscode.Uri.file(pngFile);

      try {
        fs.writeFileSync(textFile, 'export const fromTab = 123;\n', 'utf8');
        // Minimal valid 1x1 PNG
        fs.writeFileSync(
          pngFile,
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64',
          ),
        );

        const textDoc = await vscode.workspace.openTextDocument(textUri);
        await vscode.window.showTextDocument(textDoc, { preview: false });
        await vscode.commands.executeCommand('vscode.open', pngUri, {
          preview: false,
        });

        await vscode.commands.executeCommand('context-copier.copyAllTabs');

        const clipboard = await vscode.env.clipboard.readText();
        assert.ok(clipboard.includes('tab-text.ts'));
        assert.ok(clipboard.includes('export const fromTab = 123;'));
        assert.ok(!clipboard.includes('tab-image.png'));
        assert.ok(!clipboard.includes('\u0000'));
      } finally {
        const targetUris = new Set([textUri.toString(), pngUri.toString()]);
        for (const group of vscode.window.tabGroups.all) {
          for (const tab of group.tabs) {
            const input = tab.input;
            const tabUri =
              input && typeof input === 'object' && 'uri' in input
                ? (input as { uri: vscode.Uri }).uri
                : undefined;
            if (tabUri && targetUris.has(tabUri.toString())) {
              await vscode.window.tabGroups.close(tab);
            }
          }
        }
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    test('copyCurrentFile copies active editor content to clipboard', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-active-'));
      const filePath = path.join(tempDir, 'current.ts');
      const fileUri = vscode.Uri.file(filePath);
      try {
        fs.writeFileSync(filePath, 'export const active = true;\n', 'utf8');

        const doc = await vscode.workspace.openTextDocument(fileUri);
        await vscode.window.showTextDocument(doc);
        await vscode.commands.executeCommand('context-copier.copyCurrentFile');

        const clipboard = await vscode.env.clipboard.readText();
        assert.ok(clipboard.includes('current.ts'));
        assert.ok(clipboard.includes('export const active = true;'));
      } finally {
        if (
          vscode.window.activeTextEditor?.document.uri.toString() ===
          fileUri.toString()
        ) {
          await vscode.commands.executeCommand(
            'workbench.action.closeActiveEditor',
          );
        }
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });

    test('aggregateSelectedTab opens a new markdown document with aggregated header', async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agg-'));
      const filePath = path.join(tempDir, 'agg.ts');
      const fileUri = vscode.Uri.file(filePath);
      try {
        fs.writeFileSync(filePath, 'export const aggregated = 42;\n', 'utf8');

        const doc = await vscode.workspace.openTextDocument(fileUri);
        await vscode.window.showTextDocument(doc);

        await vscode.commands.executeCommand(
          'context-copier.aggregateSelectedTab',
          fileUri,
        );

        const aggregatedEditor = vscode.window.activeTextEditor;
        assert.ok(aggregatedEditor, 'Expected an active aggregated editor');
        assert.strictEqual(aggregatedEditor.document.languageId, 'markdown');
        const text = aggregatedEditor.document.getText();
        assert.ok(text.startsWith('<!-- Aggregated file contents -->'));
        assert.ok(text.includes('agg.ts'));
        assert.ok(text.includes('export const aggregated = 42;'));
      } finally {
        if (vscode.window.activeTextEditor?.document.isUntitled) {
          await vscode.commands.executeCommand(
            'workbench.action.revertAndCloseActiveEditor',
          );
        }
        if (
          vscode.window.activeTextEditor?.document.uri.toString() ===
          fileUri.toString()
        ) {
          await vscode.commands.executeCommand(
            'workbench.action.closeActiveEditor',
          );
        }
        fs.rmSync(tempDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    });
  });
});
