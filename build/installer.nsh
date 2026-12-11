!ifndef BUILD_UNINSTALLER
  !define MUI_BGCOLOR "0B0B0D"
  !define MUI_TEXTCOLOR "F5F5F7"
  !define MUI_CUSTOMFUNCTION_GUIINIT StyleTomizeWindow
  !define /ifndef WS_CAPTION 0x00C00000
  Var tomizeTitleFont
  Var tomizeBodyFont
  Var tomizeProgressLogo
  Var tomizeDirectoryShown
!endif

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; Convert coordinates from dialog units so the layout follows Windows DPI scaling.
!macro MoveTomizeControl CONTROL X Y WIDTH HEIGHT
  System::Call 'user32::GetParent(p${CONTROL})p.r7'
  System::Call '*(i${X},i${Y},i${WIDTH},i${HEIGHT})p.r8'
  System::Call 'user32::MapDialogRect(pr7,pr8)'
  System::Call '*$8(i.r3,i.r4,i.r5,i.r6)'
  System::Free $8
  System::Call 'user32::MoveWindow(p${CONTROL},ir3,ir4,ir5,ir6,i1)'
!macroend

!macro CenterTomizeText CONTROL FONT X Y WIDTH HEIGHT
  ${NSD_AddStyle} ${CONTROL} ${SS_CENTER}
  SendMessage ${CONTROL} ${WM_SETFONT} ${FONT} 0
  !insertmacro MoveTomizeControl ${CONTROL} ${X} ${Y} ${WIDTH} ${HEIGHT}
!macroend

!macro LayoutTomizePage IMAGE BITMAP TITLE TEXT
  !insertmacro MoveTomizeControl ${IMAGE} 134 16 64 60
  ${NSD_FreeImage} ${BITMAP}
  ${NSD_SetStretchedImage} ${IMAGE} "$PLUGINSDIR\modern-wizard.bmp" ${BITMAP}

  !insertmacro CenterTomizeText ${TITLE} $tomizeTitleFont 16 85 300 26
  !insertmacro CenterTomizeText ${TEXT} $tomizeBodyFont 38 114 256 32
  SetCtlColors ${TEXT} "B3B4BE" "${MUI_BGCOLOR}"
  ShowWindow $mui.Line.FullWindow ${SW_HIDE}
!macroend

!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !define MUI_WELCOMEPAGE_TITLE "TomizeCorpLauncher"
  !define MUI_WELCOMEPAGE_TEXT "Installez le launcher pour accéder aux serveurs Minecraft de TomizeCorp."
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowTomizeWelcome
  !insertmacro MUI_PAGE_WELCOME

  Function ShowTomizeWelcome
    !insertmacro LayoutTomizePage $mui.WelcomePage.Image $mui.WelcomePage.Image.Bitmap $mui.WelcomePage.Title $mui.WelcomePage.Text
    !insertmacro MoveTomizeControl $mui.Button.Next 68 197 124 20
    !insertmacro MoveTomizeControl $mui.Button.Cancel 200 197 64 20
    SendMessage $mui.Button.Next ${WM_SETTEXT} 0 "STR:&Continuer"
  FunctionEnd
!macroend

!macro customPageAfterChangeDir
  !insertmacro skipPageIfUpdated
  !define MUI_DIRECTORYPAGE_BGCOLOR "202024"
  !define MUI_DIRECTORYPAGE_TEXTCOLOR "${MUI_TEXTCOLOR}"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowTomizeDirectory
  !insertmacro MUI_PAGE_DIRECTORY

  !define MUI_PAGE_CUSTOMFUNCTION_PRE PrepareTomizeDirectory
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowTomizeProgress
!macroend

!macro customFinishPage
  !define MUI_FINISHPAGE_TITLE "Installation terminée"
  !define MUI_FINISHPAGE_TEXT "TomizeCorpLauncher est prêt. Choisissez un serveur depuis le launcher."
  !ifndef HIDE_RUN_AFTER_FINISH
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_TEXT "Ouvrir TomizeCorpLauncher"
    !define MUI_FINISHPAGE_RUN_FUNCTION StartTomizeLauncher
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowTomizeFinish
  !insertmacro MUI_PAGE_FINISH

  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartTomizeLauncher
      StrCpy $1 ""
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
  !endif

  Function ShowTomizeFinish
    !insertmacro LayoutTomizePage $mui.FinishPage.Image $mui.FinishPage.Image.Bitmap $mui.FinishPage.Title $mui.FinishPage.Text
    ShowWindow $mui.Button.Back ${SW_HIDE}
    ShowWindow $mui.Button.Cancel ${SW_HIDE}
    ShowWindow $mui.Button.Next ${SW_SHOW}
    !insertmacro MoveTomizeControl $mui.Button.Next 103 197 126 20
    ${If} ${RebootFlag}
      !insertmacro MoveTomizeControl $mui.FinishPage.RebootNow 103 142 175 13
      !insertmacro MoveTomizeControl $mui.FinishPage.RebootLater 103 157 175 13
    ${Else}
      !ifndef HIDE_RUN_AFTER_FINISH
        !insertmacro MoveTomizeControl $mui.FinishPage.Run 107 143 118 16
        System::Call 'uxtheme::SetWindowTheme(p$mui.FinishPage.Run,w " ",w " ")'
      !endif
    ${EndIf}
  FunctionEnd
!macroend

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Function LayoutTomizeHeader
      ShowWindow $mui.Line.Standard ${SW_HIDE}
      ShowWindow $mui.Branding.Background ${SW_HIDE}
      ShowWindow $mui.Branding.Text ${SW_HIDE}
      !insertmacro MoveTomizeControl $mui.Header.Image 134 16 64 60
      ${If} $tomizeProgressLogo == ""
        ${NSD_SetStretchedImage} $mui.Header.Image "$PLUGINSDIR\modern-header.bmp" $tomizeProgressLogo
      ${EndIf}
      !insertmacro CenterTomizeText $mui.Header.Text $tomizeTitleFont 16 85 300 26
      !insertmacro CenterTomizeText $mui.Header.SubText $tomizeBodyFont 18 114 296 22
      SetCtlColors $mui.Header.SubText "B3B4BE" "${MUI_BGCOLOR}"
    FunctionEnd

    Function ShowTomizeDirectory
      StrCpy $tomizeDirectoryShown "1"
      !insertmacro MUI_HEADER_TEXT "Dossier d’installation" "Un sous-dossier TomizeCorpLauncher sera ajouté si nécessaire."
      Call LayoutTomizeHeader
      !insertmacro MoveTomizeControl $mui.DirectoryPage 0 132 331 62
      SetCtlColors $mui.DirectoryPage "" "${MUI_BGCOLOR}"
      ShowWindow $mui.DirectoryPage.Text ${SW_HIDE}
      ShowWindow $mui.DirectoryPage.DirectoryBox ${SW_HIDE}
      System::Call 'user32::GetWindowLong(p$mui.DirectoryPage.Directory,i${GWL_EXSTYLE})i.r0'
      IntOp $1 ${WS_EX_CLIENTEDGE} ~
      IntOp $0 $0 & $1
      System::Call 'user32::SetWindowLong(p$mui.DirectoryPage.Directory,i${GWL_EXSTYLE},ir0)'
      System::Call 'user32::SetWindowPos(p$mui.DirectoryPage.Directory,p0,i0,i0,i0,i0,i0x37)'
      SetCtlColors $mui.DirectoryPage.SpaceRequired "B3B4BE" "${MUI_BGCOLOR}"
      SetCtlColors $mui.DirectoryPage.SpaceAvailable "B3B4BE" "${MUI_BGCOLOR}"
      System::Call 'uxtheme::SetWindowTheme(p$mui.DirectoryPage.BrowseButton,w "DarkMode_Explorer",p0)'
      !insertmacro MoveTomizeControl $mui.DirectoryPage.Directory 37 14 178 15
      !insertmacro MoveTomizeControl $mui.DirectoryPage.BrowseButton 223 13 71 17
      !insertmacro MoveTomizeControl $mui.DirectoryPage.SpaceRequired 37 41 130 15
      !insertmacro MoveTomizeControl $mui.DirectoryPage.SpaceAvailable 169 41 125 15
      !insertmacro MoveTomizeControl $mui.Button.Back 43 197 66 20
      !insertmacro MoveTomizeControl $mui.Button.Next 117 197 100 20
      !insertmacro MoveTomizeControl $mui.Button.Cancel 225 197 64 20
    FunctionEnd

    Function PrepareTomizeDirectory
      ; The selected path is committed by NSIS after the directory page closes.
      ${If} $tomizeDirectoryShown == "1"
        ${GetFileName} "$INSTDIR" $0
        ${If} $0 != "${APP_FILENAME}"
          StrCpy $1 $INSTDIR 1 -1
          ${If} $1 == "\"
            StrCpy $INSTDIR "$INSTDIR${APP_FILENAME}"
          ${Else}
            StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    FunctionEnd

    Function ShowTomizeProgress
      !insertmacro MUI_HEADER_TEXT "Installation en cours" "Copie des fichiers de TomizeCorpLauncher…"
      Call LayoutTomizeHeader
      ShowWindow $mui.Button.Back ${SW_HIDE}
      ShowWindow $mui.Button.Next ${SW_HIDE}
      !insertmacro MoveTomizeControl $mui.Button.Cancel 126 197 80 20

      ; NSIS continues to update the original progress bar as it installs files.
      SetCtlColors $mui.InstFilesPage "" "${MUI_BGCOLOR}"
      !insertmacro MoveTomizeControl $mui.InstFilesPage 0 138 332 54
      ShowWindow $mui.InstFilesPage.Text ${SW_HIDE}
      !insertmacro MoveTomizeControl $mui.InstFilesPage.ProgressBar 56 5 220 8
      System::Call 'uxtheme::SetWindowTheme(p$mui.InstFilesPage.ProgressBar,w " ",w " ")'
      SendMessage $mui.InstFilesPage.ProgressBar ${PBM_SETBKCOLOR} 0 0x413730
      SendMessage $mui.InstFilesPage.ProgressBar ${PBM_SETBARCOLOR} 0 0xFFC06A

      ; Crop the classic progress control's inset frame.
      System::Call 'user32::GetWindowRect(p$mui.InstFilesPage.ProgressBar,@r0)'
      System::Call '*$0(i.r1,i.r2,i.r3,i.r4)'
      IntOp $3 $3 - $1
      IntOp $4 $4 - $2
      IntOp $3 $3 - 2
      IntOp $4 $4 - 2
      System::Call 'gdi32::CreateRectRgn(i2,i2,ir3,ir4)p.r0'
      ${If} $0 != 0
        System::Call 'user32::SetWindowRgn(p$mui.InstFilesPage.ProgressBar,pr0,i1)i.r1'
        ${If} $1 == 0
          System::Call 'gdi32::DeleteObject(pr0)'
        ${EndIf}
      ${EndIf}
    FunctionEnd

    Function StyleTomizeWindow
      CreateFont $tomizeTitleFont "Segoe UI" 21 650
      CreateFont $tomizeBodyFont "Segoe UI" 10 400

      ; Remove the caption while keeping the dimensions of the installer content.
      System::Call 'user32::GetClientRect(p$HWNDPARENT,@r0)'
      System::Call '*$0(i,i,i.r3,i.r4)'
      System::Call 'user32::GetWindowLong(p$HWNDPARENT,i${GWL_STYLE})i.r0'
      IntOp $1 ${WS_CAPTION} ~
      IntOp $0 $0 & $1
      System::Call 'user32::SetWindowLong(p$HWNDPARENT,i${GWL_STYLE},ir0)'
      ; SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
      System::Call 'user32::SetWindowPos(p$HWNDPARENT,p0,i0,i0,ir3,ir4,i0x36)'
      ; MUI's header separator (unlike the footer lines) has no named variable.
      GetDlgItem $0 $HWNDPARENT 1036
      ShowWindow $0 ${SW_HIDE}
      SetCtlColors $HWNDPARENT "" "${MUI_BGCOLOR}"
      SetCtlColors $mui.Branding.Background "" "${MUI_BGCOLOR}"
      SetCtlColors $mui.Branding.Text "B3B4BE" "${MUI_BGCOLOR}"
      System::Call 'uxtheme::SetWindowTheme(p$mui.Button.Next,w "DarkMode_Explorer",p0)'
      System::Call 'uxtheme::SetWindowTheme(p$mui.Button.Cancel,w "DarkMode_Explorer",p0)'
      System::Call 'uxtheme::SetWindowTheme(p$mui.Button.Back,w "DarkMode_Explorer",p0)'
    FunctionEnd
  !endif
!macroend
