; Windows NSIS installer hooks for Lantern.
;
; Registers Lantern solely as an "Open with" candidate without ever writing or
; overwriting the default handler of Software\Classes\.ext (Tauri's built-in
; APP_ASSOCIATE macro overwrites .ext defaults and claims bare ProgID keys, so
; bundle.fileAssociations is kept macOS-only and Windows uses these hooks).
;
; SHCTX follows Tauri's SetContext / MultiUser context (per-user or per-machine).

!macro LANTERN_REGISTER_OPEN_WITH EXT DESCRIPTION
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".${EXT}" ""
  WriteRegStr SHCTX "Software\Classes\com.klaragraff.lantern.${EXT}" "" "${DESCRIPTION}"
  WriteRegStr SHCTX "Software\Classes\com.klaragraff.lantern.${EXT}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr SHCTX "Software\Classes\com.klaragraff.lantern.${EXT}\shell\open" "" "Open with ${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\com.klaragraff.lantern.${EXT}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "com.klaragraff.lantern.${EXT}" ""
!macroend

!macro LANTERN_UNREGISTER_OPEN_WITH EXT
  DeleteRegValue SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "com.klaragraff.lantern.${EXT}"
  DeleteRegKey SHCTX "Software\Classes\com.klaragraff.lantern.${EXT}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open" "" "Open with ${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open" "FriendlyAppName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

  !insertmacro LANTERN_REGISTER_OPEN_WITH "epub" "EPUB Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "pdf" "PDF Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "txt" "Plain Text Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "md" "Markdown Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "markdown" "Markdown Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "html" "HTML Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "htm" "HTML Document"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "mobi" "MOBI Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "azw" "MOBI Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "azw3" "MOBI Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "fb2" "FictionBook Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "fbz" "FictionBook Ebook"
  !insertmacro LANTERN_REGISTER_OPEN_WITH "cbz" "Comic Book Archive"

  ; Notify Explorer that Open With candidates changed (SHCNE_ASSOCCHANGED | SHCNF_FLUSH).
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "epub"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "pdf"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "txt"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "md"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "markdown"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "html"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "htm"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "mobi"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "azw"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "azw3"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "fb2"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "fbz"
  !insertmacro LANTERN_UNREGISTER_OPEN_WITH "cbz"

  DeleteRegKey SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe"

  ; Notify Explorer that Open With candidates changed (SHCNE_ASSOCCHANGED | SHCNF_FLUSH).
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
!macroend
