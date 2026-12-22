; Tauri includes this file in its installer template (`installerHooks`).
;
; It adds a page with two choices right before the installation: starting with
; Windows and pinning the tray icon. The template has no place for a page, so
; the macro of the page after it is replaced by one that adds both. Saved with
; a BOM, or NSIS wouldn't read the Turkish letters as UTF-8.

!include nsDialogs.nsh
!include WinVer.nsh

!define OPT_RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define OPT_APPROVEDKEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
!define OPT_ICONSKEY "Control Panel\NotifyIconSettings"

; Each 0 or 1. The page sets the last one: without it (silent installs and
; updates) the user's choices stay as they are.
Var OptStartup
Var OptPinTray
Var OptChosen

Var OptStartupCheckbox
Var OptPinTrayCheckbox

; Before the first page, as uninstalling the old version (the second one)
; removes the startup entry
!define MUI_CUSTOMFUNCTION_GUIINIT OptReadCurrent

!macroundef MUI_PAGE_INSTFILES
!macro MUI_PAGE_INSTFILES
  Page custom OptShowPage OptLeavePage

  Function OptReadCurrent
    Push $0
    Push $1
    Push $2

    ; On when there is an entry that isn't switched off in Task Manager (then
    ; the first byte of its value there is odd)
    StrCpy $OptStartup 0
    ReadRegStr $0 HKCU "${OPT_RUNKEY}" "${PRODUCTNAME}"
    ${If} $0 != ""
      StrCpy $OptStartup 1
      System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${OPT_APPROVEDKEY}", w "${PRODUCTNAME}", i 8, p 0, @ r1, *i 64) i .r0'
      ${If} $0 = 0
        System::Call '*$1(&i1 .r2)'
        IntOp $2 $2 & 1
        ${IfThen} $2 = 1 ${|} StrCpy $OptStartup 0 ${|}
      ${EndIf}
    ${EndIf}

    ; Suggested, unless the user has decided about the icon before
    StrCpy $OptPinTray 1
    StrCpy $0 0
    ${Do}
      EnumRegKey $1 HKCU "${OPT_ICONSKEY}" $0
      ${IfThen} $1 == "" ${|} ${ExitDo} ${|}
      IntOp $0 $0 + 1
      ReadRegStr $2 HKCU "${OPT_ICONSKEY}\$1" "ExecutablePath"
      ${If} $2 == "$INSTDIR\${MAINBINARYNAME}.exe"
        ClearErrors
        ReadRegDWORD $2 HKCU "${OPT_ICONSKEY}\$1" "IsPromoted"
        ${IfNot} ${Errors}
          StrCpy $OptPinTray $2
        ${EndIf}
        ${ExitDo}
      ${EndIf}
    ${Loop}
    ClearErrors

    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  Function OptShowPage
    ${IfThen} $PassiveMode = 1 ${|} Abort ${|}
    !insertmacro MUI_HEADER_TEXT "Seçenekler" "${PRODUCTNAME} nasıl çalışsın?"

    nsDialogs::Create 1018
    Pop $0

    ${NSD_CreateCheckbox} 0 10u 100% 10u "Bilgisayar açılınca ${PRODUCTNAME}'i başlat"
    Pop $OptStartupCheckbox
    ${NSD_SetState} $OptStartupCheckbox $OptStartup
    ${NSD_CreateLabel} 12u 22u -12u 10u "Penceresi açılmaz, sistem tepsisinde bekler."
    Pop $0

    ; Before Windows 11 an icon couldn't be pinned this way
    ${If} ${AtLeastBuild} 22000
      ${NSD_CreateCheckbox} 0 46u 100% 10u "Simgesini sistem tepsisine sabitle"
      Pop $OptPinTrayCheckbox
      ${NSD_SetState} $OptPinTrayCheckbox $OptPinTray
      ${NSD_CreateLabel} 12u 58u -12u 20u "Saatin yanında hep görünür. Kayıt yapılıp yapılmadığını simgeden anlarsınız."
      Pop $0
    ${EndIf}

    nsDialogs::Show
  FunctionEnd

  ; Called by Next only, but the choices are kept for coming back too
  Function OptLeavePage
    StrCpy $OptChosen 1
    ${NSD_GetState} $OptStartupCheckbox $OptStartup
    ${If} ${AtLeastBuild} 22000
      ${NSD_GetState} $OptPinTrayCheckbox $OptPinTray
    ${EndIf}
  FunctionEnd

  ; As in the replaced macro
  !insertmacro MUI_PAGE_INIT
  !insertmacro MUI_PAGEDECLARATION_INSTFILES
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $OptChosen = 1
    ; The entry the app's own setting makes (`AUTOSTART_FLAG` in lib.rs)
    ${If} $OptStartup = 1
      WriteRegStr HKCU "${OPT_RUNKEY}" "${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --flag-launched-as-startup"
    ${Else}
      DeleteRegValue HKCU "${OPT_RUNKEY}" "${PRODUCTNAME}"
    ${EndIf}
    DeleteRegValue HKCU "${OPT_APPROVEDKEY}" "${PRODUCTNAME}"

    ; Windows makes the icon's key when the icon is first shown, so this is a
    ; note for the app (tray_pin.rs)
    ${If} ${AtLeastBuild} 22000
      WriteRegDWORD HKCU "${MANUPRODUCTKEY}" "PinTrayIcon" $OptPinTray
    ${EndIf}
  ${EndIf}
!macroend
