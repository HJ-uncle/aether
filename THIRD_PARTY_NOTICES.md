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

## Notable npm Dependencies

Most desktop and engine npm dependencies are licensed under MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, or BlueOak-1.0.0. Dual-licensed packages are used under their permissive options:

- `jszip` (`(MIT OR GPL-3.0-or-later)`) — used under **MIT**
- `dompurify` (`(MPL-2.0 OR Apache-2.0)`) — used under **Apache-2.0**

Major Apache-2.0 dependencies include `pdfjs-dist`, `docx-preview`, `typescript-language-server`, `ssf`, `openai`, `pdf-parse`, `xlsx`, and `typescript`.
