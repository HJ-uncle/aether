# Third-Party Notices

This repository distributes Aether under the MIT License (`LICENSE`). Packaged releases additionally bundle or fetch third-party runtimes and libraries under their respective licenses.

## Bundled Windows Toolchains (`scripts/windows-toolchains.lock.json`)

The desktop packaging pipeline downloads and verifies the following pinned components at build time and includes their upstream license files inside the packaged installer:

| Component | Version | License | Notes & Source |
| --- | --- | --- | --- |
| Node.js | `24.24.0` | MIT (plus embedded components such as V8, OpenSSL, zlib) | Upstream `node/LICENSE` is bundled in `resources/toolchains/win32-x64/node/`. |
| CPython (`python-build-standalone`) | `3.13.18` | PSF-2.0 (plus OpenSSL-3 and bundled libraries) | Upstream `python/LICENSE.txt` and `python/licenses/LICENSE.openssl-3.txt` are bundled in `resources/toolchains/win32-x64/python/`. |
| MinGit (`git-for-windows`) | `2.56.1.windows.1` | GPL-2.0 (with components under LGPL/BSD/other licenses) | Shipped as an independent external tool executable (aggregated, not linked into Aether). Corresponding source archive pinned in `scripts/windows-toolchains.lock.json`: `https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/mingw-w64-git-2.56.1.1-1.src.tar.gz` (SHA-256: `2a0769d21e3e3cec9216ddca920fe7d7efe274e7d1c14882003a2ce7d674c7b4`). |
| ripgrep | `15.1.0` | MIT OR Unlicense | Bundled as an external CLI tool in `resources/toolchains/win32-x64/`. |

## Embedded Assets & Fonts

- `@iconify-json/mdi` (`1.2.3`, **Apache-2.0**) — 32 Material Design Icons SVG paths are inlined in `src/renderer/src/features/explorer/file-icons.ts`.
- `@fontsource-variable/inter` (`5.3.0`, **OFL-1.1**) — Inter variable font bundled via `src/renderer/src/main.tsx` (`Copyright 2016 The Inter Project Authors`, `https://github.com/rsms/inter`).

## Vendored / Patched Source & Data

- `node-pty` (`1.1.0`, **MIT**) — patched runtime scripts in `engine/scripts/patches/node-pty-1.1.0/` retain original copyright notices (Christopher Jeffrey, Peter Sunde, Daniel Imms, and Microsoft Corporation); full original license text is preserved in `engine/scripts/longrun/fixtures/node-pty-1.1.0-original/LICENSE`.
- `xterm.js` Unicode V6 width table (`6.0.0`, **MIT**) — frozen zero-width ranges in `engine/src/terminal/workspace-shell.mjs` retain the original xterm.js / SourceLair / Christopher Jeffrey MIT notice.
- `VS Code` `scmHistory` algorithm & lane palette (**MIT**, `Copyright (c) Microsoft Corporation`) — the commit history swimlane layout model and rendering sequence in `src/renderer/src/core/git/git-history-graph.ts` and `src/renderer/src/features/git/GitHistoryGraph.tsx` are aligned with Visual Studio Code's `scmHistory.ts`.
- `VS Code` / `Monaco` `Dark+` & `Light+` syntax token palettes (**MIT**, `Copyright (c) Microsoft Corporation`) — token color definitions in `src/renderer/src/core/editor/editor-theme.ts` preserve the classic Dark+/Light+ palette because Monaco 0.56 standalone themes omit these token rules.

## Agent Template Credits

The Request Refiner, Plan Simplifier, Progress Brief and Deliverable Reviewer presets adapt methods from [poteto's pstack](https://github.com/cursor/plugins/tree/main/pstack/skills): `in-your-own-words` and `sharpen`, `principle-subtract-before-you-add` and `principle-redesign-from-first-principles`, `ketchup`, and `principle-prove-it-works`, respectively. The plugin itself is not bundled.

[pstack MIT License](https://github.com/cursor/plugins/blob/main/pstack/LICENSE) — Copyright (c) 2026 Lauren Tan. The permission notice and disclaimer are identical to those in the included [MIT license](./LICENSE).

## macOS Bundled Engine Runtime

macOS full builds (`scripts/build-macos-full.mjs` / `scripts/macos-engine-runtime.mjs`) bundle the build host's Node.js binary as `runtime/node` and include the accompanying `LICENSE` file in `runtime/LICENSE` (falling back to `build/node-LICENSE` if the host Node installation does not expose an upstream `LICENSE` file).

## Notable npm Dependencies

Most desktop and engine npm dependencies are licensed under MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, or BlueOak-1.0.0. Dual-licensed packages are used under their permissive options:

- `jszip` (`(MIT OR GPL-3.0-or-later)`) — used under **MIT**
- `dompurify` (`(MPL-2.0 OR Apache-2.0)`) — used under **Apache-2.0**

Major Apache-2.0 dependencies include `pdfjs-dist`, `docx-preview`, `typescript-language-server`, `ssf`, `openai`, `pdf-parse`, `xlsx`, and `typescript`.
