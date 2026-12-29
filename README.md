# Aether

Aether 是一款 AI 桌面工作台。你可以在同一个会话里让多个 Agent 协作，查看文件和交付成果，使用浏览器、终端和 Git。

[下载安装包](https://github.com/HJ-uncle/aether/releases) · [首次使用](docs/user-guide.md#第一次使用) · [从源码运行](#开发启动) · [GitHub 仓库](https://github.com/HJ-uncle/aether) · [反馈问题](https://github.com/HJ-uncle/aether/issues) · [MIT 许可](LICENSE)

## 文档入口

| 需要了解什么 | 文档 |
| --- | --- |
| 第一次使用、会话、补充、队列、工作区、回退、子代理、自动化与设置 | [使用指南](docs/user-guide.md) |
| 登录、新建账号、恢复凭据、第三方绑定、过期与退出 | [账号与登录](docs/accounts-and-login.md) |
| 当前功能 → 源码 → 文档覆盖，以及尚未开放的能力 | [功能覆盖表](docs/feature-map.md) |
| 页面、进程、IPC、数据身份与插件挂载 | [前端结构](docs/frontend-architecture.md) |
| Agent、工具配置、技能、MCP、知识库、记忆与权限 | [工具配置与资源](docs/tool-profiles.md) |
| 浏览器操作、AI 归属、停止与故障恢复 | [浏览器工作流](docs/browser-workflow-reliability.md) |
| 默认只读预览、Office 限制与编辑器基础设施 | [编辑器与预览边界](docs/editor-code-oss.md) |
| 离线文档中心（快速上手、模型、配置、能力扩展与插件 API） | [Aether 文档中心](docs/plugin-api/content/learn.html) · [插件参考](docs/plugin-api/content/overview.html) |
| 开发约定、测试和临时文件管理 | [AGENTS.md](AGENTS.md) |

## 当前功能

- 会话：流式输出、附件与引用、即时补充、持久下一轮队列、历史、归档、状态标记、复制／导出及回退。
- 协作：Agent 与模型配置，调研／执行／通用子代理，运行中补充、停止和已有上下文续跑。
- 工作区：默认或指定任务目录、项目分组、资料与资源页签、成果及文件变化审阅、本地／远端会话文件操作。
- 阅读与执行：只读代码／文本、图片、视频、PDF／Office 预览，浏览器、搜索、Git、本地或远端终端和后台命令。
- 资源与调度：记忆、技能、MCP、知识库、代码图、自动化计划与运行历史。
- 管理与扩展：个人账号、服务连接、手动诊断采样、插件开发／授权／发布、全局通知与会话服务。
- 外观：深色／浅色、强调色、可调整分栏、命令面板与键盘设置。

默认文件页为只读预览。仓库保留的 Monaco 编辑存储、保存命令及语言服务代码，不代表默认界面已经提供完整可写 IDE；PDF 和 Office 预览也不等于原应用编辑或无损排版。

主导航为工作台、项目、Agent、Skill、MCP、插件、自动化；引擎监控与设置固定在左侧栏底部。协议中的 `work`／`code` 或自动化工具配置文案不代表两套前端界面。功能边界与可达入口见功能覆盖表。

## 架构

| 目录 | 职责 |
| --- | --- |
| `src/main/` | 引擎宿主与连接、账号、文件、浏览器、PTY、Git、搜索和系统能力 |
| `src/preload/` | `window.aether` 具名 IPC 桥 |
| `src/shared/` | 进程间契约、领域数据与身份类型 |
| `src/renderer/src/app/` | 应用壳、导航、页面装配与内置命令 |
| `src/renderer/src/features/` | 26 个功能域 |
| `src/renderer/src/core/` | 引擎客户端、文件目标、状态、主题及共享基础设施 |
| `src/renderer/src/ui/` | 共享控件、菜单、弹窗、布局 |
| `e2e/`、`e2e/config/` | 测试源码与集中配置 |

内置与远端服务的 HTTP／SSE 均由主进程代理，统一处理凭据、实例身份和连接生命周期。渲染层不直连引擎。会话文件操作按来源、账号、会话及工作区绑定路由，不把远端路径解释成同名本地文件。

## 开发启动

准备 Git 和 Node.js 24（含 npm）。桌面端和引擎 `engine/` 在同一个仓库中，只需克隆一次。Windows 开发还需安装 [Windows 打包](#windows-打包) 中列出的 .NET Framework 编译组件。

```bash
git clone https://github.com/HJ-uncle/aether.git
cd aether
npm run install:all
npm run dev
```

`npm run dev` 调用 [scripts/dev.mjs](scripts/dev.mjs)，把当前引擎源码构建到 `engine/.tmp/aether-dev/` 下的新目录，验证构建标识后启动客户端。不会覆盖 `engine/dist/` 或重启已有引擎；编译失败或编译期间源码变化会停止启动。

前端使用开发热更新；引擎在本次运行中固定使用启动时快照。修改引擎后，等任务结束，再停止并重新运行开发命令。快照不会在其他实例运行时自动清理。

| 选项 | 用途 |
| --- | --- |
| `AETHER_ENGINE_SOURCE` | 指定另一份引擎源码 |
| `AETHER_IDE_ENGINE_ENTRY` | 显式入口，跳过源码构建；入口需有有效构建清单 |
| `npm run dev -- --prepare-only` | 只准备并核对引擎，不打开客户端 |

开发时显式入口优先于已导入引擎；安装版使用所选运行时。默认内置模式自动启动引擎，首选端口为 12323，实际端口以连接状态为准。

### 独立实例

默认启动保持单实例。需要独立的设置、凭据和内置引擎数据时，可显式创建隔离 profile：

```powershell
npx electron . --new-instance
npx electron . --aether-instance=work-2
```

命名实例可重复使用，同名仍保持单实例；打包应用接受相同参数。内置实例独立分配端口。连接同一远端服务时，数据仍由远端账号与租户决定，不能仅靠本地 profile 名称推断远端数据隔离。

## 首次配置与远端服务

启动后打开「设置 → 引擎管理」选择引擎；需要登录时进入「设置 → 个人账号」，模型供应商的密钥填在「设置 → 模型」。桌面不提供第三方模型密钥或额度。

本地内置支持启动、停止、重启、导入并选择 Windows 引擎包及恢复默认运行时。导入不停止当前引擎；选择新版本并重启会影响正在运行的任务。导入版本保存在当前用户数据目录的 `engine/runtimes/`，业务数据继续使用当前实例目录。

连接已有服务时，在「引擎管理 → 连接其他引擎」填写地址，在高级设置中按需填写该服务的实例令牌，再点「应用并连接」。如果管理员提供了服务 API Key 或 JWT，请在「个人账号 → 高级认证 → 服务访问凭据」核对当前服务后填写，点「应用凭据」。选择工作区在新建任务时进行；已有会话沿用其工作区。

远端会话已接入附件上传、历史操作、会话工作区文件、搜索、成果与变更审阅，以及对应的 Git／终端链路。能力仍受引擎版本与权限约束；本机系统打开方式、本地 HTML 预览和本机语言服务不会因此自动作用于远端磁盘。请以具体能力状态为准，不沿用早期“远端仅支持聊天”的限制清单。

## 本地使用 Python、Node.js 和 Git

Windows x64 完整安装包自带 Python、Node.js、npm、npx 和 Git。在 Aether 的本地终端可直接运行 `python hello.py` 或 `node hello.js`；标准库脚本不需要联网，也不用把解释器加进系统 PATH。需要 Python 依赖时，建议装到项目自己的环境里：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

本地终端和本机引擎启动的项目命令优先使用已激活的虚拟环境，以及 PATH 上已有的安装或版本管理器。仅打开含 `.venv` 或版本声明的项目不会自动执行其中的程序或下载新版本。引擎本身仍由配套的 Node 启动。远端引擎、容器和要求 Bash 的脚本需在各自的执行环境准备相应工具；离线安装第三方包也需要先备好依赖。

Git 面板、本地终端和本机引擎也可以使用安装包里的 Git。已在 PATH 选定 Git 时，优先使用该版本；没有可用的本机 Git 时，回退到随包的 MinGit。可离线建仓、查看差异、暂存和提交；访问远端时仍使用自己的账号或 SSH 密钥。Aether 不会修改系统 PATH。

## 离线文档中心与插件文档

公开静态文档唯一内容源是 `docs/plugin-api/content/*.html`，顶部分栏与页面导航在 `docs/plugin-api/pages.mjs`（包含「快速上手」「模型」「配置」「能力扩展」「Aether 插件」五个分栏）。插件可贡献页面、导航、工作区、服务、命令、菜单、视图、状态栏、设置等；支持范围、权限和限制以 HTML 参考为准。

```bash
npm run docs:dev
npm run docs:check
npm run docs:build
npm run docs:test
```

构建后可离线打开 `docs/plugin-api/dist/index.html`（插件 API 概览位于 `docs/plugin-api/dist/plugin-overview.html`），不要手改生成产物。修改受监控实现后先人工审阅文档与实际行为，再运行 `npm run docs:review`；不能以自动更新快照代替审阅。详见[维护说明](docs/plugin-api/maintenance.html)。

## 构建与测试

```bash
npm run typecheck
npm run build
npm run lint
npm run test:e2e
```

`build` 依次执行插件文档检查、HTML 构建、Node／Web 类型检查和 electron-vite 构建，产物在 `out/`。`test:e2e` 通过 `pretest:e2e` 先构建，再运行 `e2e/config/playwright.config.ts`。

手动筛选测试时必须先构建，真实 Electron 用例读取 `out/`，不会自动使用最新源码：

```bash
npx playwright test --config e2e/config/playwright.config.ts e2e/account-simplify-ui.spec.ts
npx playwright test --config e2e/config/playwright.config.ts -g "资源管理器"
```

真实窗口测试串行运行，使用隔离 profile、端口和引擎数据，不连接用户生产数据。测试报告、日志、截图、夹具和一次性脚本统一放入已忽略的 `.e2e-tmp/<任务名>/`；不要放在根目录。测试总数随代码变化，应以当前 `--list` 和实际结果为准，不把历史通过数字当作当前基线。

## Windows 打包

客户端和引擎依赖已安装时，可在客户端仓库一键构建 Windows x64 本地测试安装包。此命令不做正式发行验签：

```powershell
npm run build:win:full
```

默认从仓库内的 `engine/` 源码构建（也可用 `AETHER_ENGINE_SOURCE` 指定源码目录），生成一份新的 bundle `.tgz`，再用它打包客户端。流程校验归档摘要与包内引擎构建标识，成功后打印安装包和 `.tgz` 的路径。只生成本地产物，不上传。

Windows 完整构建需要 .NET Framework 4.x 的 64 位 C# 编译器（`Framework64\v4.0.30319\csc.exe`）及 WPF/UI Automation 程序集。构建时从 C# 源码编译 `chrome-cookie-host.exe`、`command-supervisor.exe`、`aether-sandbox-runner.exe` 和 `aether-desktop-cua.exe`。产品名统一为 `Aether`，产品版本取自根 `package.json`，不使用独立的引擎版本号。编译失败会中止，不会改用仓库中的旧 EXE。受控签名构建在签名和验签后重新计算引擎助手的摘要。

也可单独打包客户端：

```bash
npm run build:win
npm run build:unpack
```

这两个命令默认先构建引擎。若显式用 `AETHER_ENGINE_TGZ` 指向 Windows x64 引擎发布包，则复用包内的引擎助手，不重新编译它们；请选用与本次桌面版本匹配的归档。Node（含匹配的 npm/npx）取自 Node.js 官方 Windows 发行包，CPython 取自 Astral 的 python-build-standalone，MinGit 取自 Git for Windows 官方 Windows x64 发行包；精确版本、上游地址和 SHA-256 均在 [运行时锁文件](scripts/windows-toolchains.lock.json)。

首次 `npm run prepare:engine` 会在构建机下载并校验这些归档；遇到连接重置、超时或临时 HTTP 错误时会自动重试，后续构建可复用 `.e2e-tmp/toolchains/downloads/`。离线构建可将 `AETHER_NODE_ARCHIVE`、`AETHER_PYTHON_ARCHIVE` 和 `AETHER_GIT_ARCHIVE` 分别指向与锁文件一致的本地归档。安装后使用这些工具不需要再次下载。

`npm run verify:toolchains` 验证已准备的 Python、venv、pip、Node、npm、npx 和 Git；也可运行 `node scripts/verify-windows-toolchains.mjs <解包应用的resources目录>` 检查实际发行产物。`npm run verify:engine` 单独检查引擎原生依赖与语言服务。

要验证实际 Windows 发行包，可让端到端用例直接启动解包后的程序。用例覆盖没有系统工具和已选项目工具两种环境，检查本地终端、Git 仓库操作和离线 MCP 服务。

```powershell
$env:AETHER_E2E_PACKAGED_EXE = (Resolve-Path '.\dist\win-unpacked\aether.exe').Path
npx --no-install playwright test --config e2e/config/playwright.config.ts e2e/windows-bundled-toolchains.spec.ts --output .e2e-tmp/windows-toolchain-qa/e2e
```

### Windows 正式签名与装机验收

在获批的 Windows x64 发行机、发行账户下运行。把公信 CA 签发的组织代码签名证书注册在 `Cert:\CurrentUser\My`，私钥留在可供 Windows SignTool 使用的 HSM 中。通过发行机配置提供以下非秘密值（不要提交证书私钥、PIN 或令牌）：

| 环境变量 | 值 |
|---|---|
| `AETHER_WIN_SIGNTOOL` | 锁定版本的 Windows SDK `signtool.exe` 完整路径 |
| `AETHER_WIN_SIGN_THUMBPRINT` | 本次获批证书的 40 位十六进制指纹；文件摘要仍是 SHA-256 |
| `AETHER_WIN_SIGN_SUBJECT` | 获批证书的完整 Windows `Subject`，不是简称 |
| `AETHER_WIN_SIGN_TIMESTAMP_URL` | 批准的 HTTPS RFC 3161 SHA-256 时间戳地址；不可含凭据 |

```powershell
npm run release:win:x64
```

该命令复用完整打包，验证引擎归档，在 `dist/win-release-*/` 中签名并生成本轮候选包。只有三个目标都已签名且构建端验签通过，才写出 `windows-release-manifest.json`。命令不会上传；没有通过验签的目录不能分发，不能用 `build:win` 或 `build:win:full` 的产物代替。若缺证书、签名权限或可用的时间戳服务，先由发行负责人恢复这些条件，不使用 PFX 环境变量或关闭时间戳。签名机应只运行获批的构建，并串行打包。

发行机和无私钥的 Windows 验收 VM 必须按现行组织策略运行本地验签脚本。若要求脚本签名，由发行管理员签署同一份验签脚本；若机器禁止运行脚本，使用已获批准的发行或验收主机，不放宽策略。验收 VM 配置 SignTool，并从发行审批记录独立取得发布者、证书指纹、最终安装包和签名清单的 SHA-256。先验最终安装包，再安装；用实际安装目录验主程序和卸载器。`$candidate` 指包含这份安装包与原样签名清单的目录。

```powershell
.\scripts\verify-windows-release.ps1 -Mode File -Artifact $setup -ExpectedInstallerSha256 $approvedSha256
.\scripts\verify-windows-release.ps1 -Mode Installed -Manifest "$candidate\windows-release-manifest.json" `
  -InstallDirectory $installedAppDirectory -ExpectedInstallerSha256 $approvedSha256 `
  -ExpectedManifestSha256 $approvedManifestSha256
```

`$setup` 是实际下载的安装包；两个获批摘要均采用 `sha256:<小写十六进制>`。第二条命令输出同时绑定包和清单摘要的已装产物验签回执；将回执、安装结果和脱敏证据保存到 `.e2e-tmp/windows-release/`。验签成功后还要完成真实窗口及 360 验收：保持默认防护，使用可还原 VM 串行测试干净安装、原样历史包覆盖升级、签名版覆盖升级到下一签名版、卸载及重装。确认首启、工具链以及升级与重装后测试用户数据仍可读取；分别记录 360 和 SmartScreen 的版本、触发阶段、进程、目标和结果。可将上面的打包用例指向实际安装后的主程序（`AETHER_E2E_PACKAGED_EXE`）再运行。

若出现拦截、隔离、数据丢失、安装异常或验签失败，停止分发。旧版卸载器的非阻断提示须单独记录，由发行负责人评估是否仅做限量灰度；干净安装、签名版升级或正常卸载仍有同类提示时，不扩大分发。用 360 官方误报渠道提交脱敏证据；若要提交产物样本须先获外发授权。灰度和正式渠道使用同一份已验收文件，上传后复核 SHA-256，不重新打包或补签已验收产物。

## macOS 打包

在 macOS 构建机上可一键完成文档检查、类型检查、客户端构建和 macOS 安装包生成：

```bash
npm run build:mac:full
```

完整打包使用构建机的本机架构，将配套引擎和独立 Node.js 一并放入 macOS 安装包，并校验实际 `.app` 内的引擎文件；不会发布到更新服务器。`build:mac` 保留为只运行 electron-vite 和 electron-builder 的快速打包入口，不包含内置引擎；Linux 仍使用 `build:linux`。

## GitHub Releases 发布与安装包校验

推送 `v*` 标签后会触发 [`.github/workflows/release.yml`](.github/workflows/release.yml)：先并行构建未签名的 Windows x64 安装包（`.exe`、`.blockmap`）与 macOS 安装包（`.dmg`），随后在 `publish` 任务中汇总产物（校验下载摘要）、生成并自检 `SHA256SUMS.txt`、检查标签冲突，再通过 `actions/attest@v4`（需要 `id-token: write` 与 `attestations: write`）为所有发布文件（含 `SHA256SUMS.txt`）签发 GitHub 构建来源证明，最后发布到 GitHub Releases 并核对已发布的资产与证明记录。

从 GitHub Releases 下载安装包后，可按以下方式核对完整性与官方构建来源：

```powershell
# Windows PowerShell：计算 SHA-256，并与同版本下载的 SHA256SUMS.txt 逐字比对
Get-FileHash .\aether-<版本号>-setup.exe -Algorithm SHA256
```

```bash
# macOS 终端：计算 DMG 的 SHA-256，并与 SHA256SUMS.txt 比对
shasum -a 256 ./aether-<版本号>.dmg

# Windows / macOS（需安装 GitHub CLI）：核对 GitHub 构建来源证明
gh attestation verify ./aether-<版本号>-setup.exe --repo HJ-uncle/aether
# 如需进一步限定必须由本仓库发布工作流签发，可追加：
# gh attestation verify ./aether-<版本号>-setup.exe --repo HJ-uncle/aether --signer-workflow HJ-uncle/aether/.github/workflows/release.yml
```

- **能力边界**：`SHA256SUMS.txt` 与构建来源证明用于确认文件未被篡改且来自官方 GitHub Actions 构建，不能替代 Windows Authenticode 或 Apple Developer 代码签名，也不能自动消除 SmartScreen、macOS 隔离提示或杀毒软件告警。
- **仓库可见性**：GitHub Artifact Attestations 对所有公开仓库免费可用；若在私有或内部 Fork 中运行 `publish`，需要 GitHub Enterprise Cloud 计划。

开发前阅读 [AGENTS.md](AGENTS.md)。当前说明依据 2026-11-17 源码核对；历史调查和验证报告用于追溯，不覆盖现行指南。
