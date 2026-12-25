# Change Log

All notable changes to the "context-copier" extension will be documented in this file.

## [1.0.4]

- **Dual-mode AI apply (`search-replace` patches):** Added support for surgical `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` patch blocks (both explicit `search-replace` fences and content-sniffed patch blocks) so targeted edits to large files no longer require re-outputting the entire file.
- **Deterministic 3-tier patch matching & atomic application:**
  - Matches hunks across exact, trailing-whitespace-trimmed, and indentation-flexible tiers while enforcing unique matches (`matchCount === 1`) and flagging fuzzy-indent matches in the preview.
  - Validates all hunks and checks for overlaps in memory before applying bottom-to-top, preserving original `CRLF`/`LF` line endings and trailing newline state.
- **Interactive QuickPick diff preview & safety guards:**
  - Added a **Preview Diff** button (`$(diff)`) on pending changes to inspect side-by-side diffs natively in VS Code before writing to disk.
  - Added shrink warnings on full-file overwrites that reduce files of 100+ lines by more than 50%.
  - Added a **Copy error feedback** button (`$(copy)`) on failed patches to copy a ready-to-paste diagnostic message back to the AI.
- **Tests & build tooling:** Added unit tests for `search-replace` parsing, matching tiers, ambiguity/overlap rejection, and line-ending fidelity, and increased the VS Code test runner timeout to prevent cold-start editor timeouts.

## [1.0.3]

- **Nested code block support:** Dynamically expands code fence length (e.g. ````` ```` `````) so copying files containing Markdown or code blocks doesn't break the outer structure.
- **Non-text & binary file filtering:** Automatically skips images, Office/PDF documents (`.docx`, `.pdf`, etc.), archives, executables, and files with non-UTF-8 or control-character bytes when copying or combining files and open tabs, reporting how many non-text files were skipped.
- **Multi-root workspace support:** Correctly resolves relative paths against the owning workspace folder when multiple folders are open in VS Code.
- **Parser & buffer hardening:**
  - Fixed status-tag stripping when followed by a trailing colon (e.g., `***__file.css__*** (updated):`).
  - Prevented long prose sentences with inline backticks from being misidentified as file paths.
  - Prevented unhandled file system reads when an unsaved `Untitled` buffer cannot be resolved, and ensured previous aggregated untitled tabs close cleanly without save prompts.
- **Expanded test suite:** Added comprehensive unit and VS Code integration tests covering Markdown formatting, parser edge cases, binary/non-text filtering, round-trip fidelity, and command/editor behavior.

## [1.0.2]

- **Bidirectional AI workflow:** Added `Context Copier: Apply Files from Clipboard` (`Ctrl+Alt+V` / `Cmd+Alt+V`) and `Context Copier: Apply Files from Active Document`.
- Automatically parses file blocks from Gemini, ChatGPT, and Claude responses, creates missing folders, and writes files.
- Added interactive QuickPick preview with `New file`, `Overwrite existing`, and `Unchanged` status indicators.
- Added path normalization and traversal prevention.

## [1.0.1]

- Enhanced tab context menu options to combine single tabs or all open tabs into a new document.
- Improved batch `.gitignore` pruning using VS Code's native Git API.

## [1.0.0]

- Initial release of **Context Copier**.
- Copy active file content with `Ctrl+Alt+C` / `Cmd+Alt+C`.
- Copy or combine open tabs directly from tab context menus.
- Copy multi-selected files directly from Explorer context menu.
- Recursively open non-ignored folder contents with Git ignore support.
