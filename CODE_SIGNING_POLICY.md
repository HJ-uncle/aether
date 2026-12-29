# Code signing policy

**Aether 代码签名政策（草案）**

当前通过 GitHub 自动构建的 Aether 安装包没有发行方的数字签名。请从 [官方发布页](https://github.com/HJ-uncle/aether/releases) 下载安装包，并以对应版本的发布说明为准。

## 如何核对安装包

1. **检查文件是否完整。** 将下方命令中的文件名换成实际文件名，运行后把结果与同一版本的 `SHA256SUMS.txt` 或发布页上同名文件的 SHA-256 校验值逐位比对。

   ```powershell
   # Windows PowerShell
   Get-FileHash -LiteralPath '安装包.exe' -Algorithm SHA256
   ```

   ```sh
   # macOS 终端
   shasum -a 256 '安装包.dmg'
   ```

2. **核对构建来源。** 如果该版本提供 GitHub 构建来源证明，可用 GitHub CLI 验证安装包是否来自 Aether 仓库的发布流程：

   ```sh
   gh attestation verify '安装包.exe' --repo HJ-uncle/aether
   ```

3. **核对签名。** 如果发布说明标明 Windows 安装包已签名，请在文件的「属性 → 数字签名」中确认签名有效，且签名者与发布说明一致。

文件校验值和构建来源证明都不能替代发行方的数字签名。若校验不符、来源存疑或安全软件拦截，请暂停安装，向发布方核实，不要关闭安全防护。

另见 [Aether 隐私说明](./PRIVACY.md)。
