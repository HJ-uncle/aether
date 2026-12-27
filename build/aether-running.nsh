; Simple running-app check for both setup and uninstall.
; nsProcess returns 603 when no matching process is found.
!macro customCheckAppRunning
  Push $0
  Push $1
  aetherCheckAgain:
    nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCmp $0 603 aetherReady
    IfSilent aetherClose
    !ifndef BUILD_UNINSTALLER
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "检测到 Aether 正在运行，是否关闭并继续安装？" IDYES aetherClose
    !else
      MessageBox MB_YESNO|MB_ICONEXCLAMATION "检测到 Aether 正在运行，是否关闭并继续卸载？" IDYES aetherClose
    !endif
    Goto aetherCancelled
  aetherClose:
    nsProcess::_CloseProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCpy $1 25
    aetherWaitClose:
      Sleep 200
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $0
      StrCmp $0 603 aetherReady
      IntOp $1 $1 - 1
      IntCmp $1 0 aetherForceKill aetherForceKill aetherWaitClose
  aetherForceKill:
    nsProcess::_KillProcess "${APP_EXECUTABLE_FILENAME}"
    Pop $0
    StrCpy $1 25
    aetherWaitKill:
      Sleep 200
      nsProcess::_FindProcess "${APP_EXECUTABLE_FILENAME}"
      Pop $0
      StrCmp $0 603 aetherReady
      IntOp $1 $1 - 1
      IntCmp $1 0 aetherKillFailed aetherKillFailed aetherWaitKill
  aetherKillFailed:
    IfSilent aetherCancelled
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "无法关闭 Aether，请手动退出后重试。" IDRETRY aetherCheckAgain
  aetherCancelled:
    Pop $1
    Pop $0
    SetErrorLevel 1618
    Quit
  aetherReady:
    nsProcess::_KillProcess "chrome-cookie-host.exe"
    Pop $0
    Pop $1
    Pop $0
!macroend

!macro customInstall
  ; NSIS string comparison (!=) is case-insensitive, so upgrading from "aether" to "Aether"
  ; would keep lowercase shortcut filenames on NTFS unless renamed explicitly.
  ${if} ${FileExists} "$DESKTOP\aether.lnk"
    Rename "$DESKTOP\aether.lnk" "$DESKTOP\Aether.lnk"
  ${endIf}
  ${if} ${FileExists} "$SMPROGRAMS\aether.lnk"
    Rename "$SMPROGRAMS\aether.lnk" "$SMPROGRAMS\Aether.lnk"
  ${endIf}
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\io.github.aether.cookie_sync"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\io.github.aether.cookie_sync"
!macroend
