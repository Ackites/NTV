; Inno Setup 6 per-user Windows installer for NTV.
;
; Invoked by `tools/release-windows.mjs` AFTER `libmpv-2.dll` is placed inside the staged `NTV/`
; directory. Installs into `%LOCALAPPDATA%\Programs\NTV` (`PrivilegesRequired=lowest`) so
; `nsh/updater` can replace files in place without UAC prompts while preserving `unins000.*`.
;
; Clean uninstall guarantees:
; - Runs `NTV.exe --nsh-unregister` (cleans AppUserModelId & notification COM CLSID).
; - Removes `{app}` (including files added by subsequent `.zip` auto-updates), updater leftovers
;   (`{app}\.nsh-updater-*` and sibling `.nsh-updater-staged-*-<app>`), shortcuts, and ARP entry.
; - Removes NTV-owned HKCU file-type ProgID (`com.ntv.app.1` & `.torrent\OpenWithProgids`).
; - Path-guards HKCU `stremio`, `magnet`, and `Run\com.ntv.app` so other apps' handlers are kept.
; - Removes `%LOCALAPPDATA%\com.ntv.app` caches (WebView2, images, torrent-cache, covers, subs).
; - Removes `%APPDATA%\com.ntv.app` user data by default (opt-out via uninstall dialog checkbox or
;   `/KEEPDATA` switch for unattended runs), and NEVER touches `%USERPROFILE%\Downloads\NTV`.

#ifndef AppName
  #define AppName "NTV"
#endif
#ifndef AppId
  #define AppId "com.ntv.app"
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef AppNumericVersion
  #define AppNumericVersion "0.0.0.0"
#endif
#ifndef SourceDir
  #error "SourceDir must be defined via /DSourceDir=<path>"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\build"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename AppName + "-" + AppVersion + "-windows-x86_64-setup"
#endif
#ifndef AppIcon
  #define AppIcon SourceDir + "\nsh\icon.ico"
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
VersionInfoVersion={#AppNumericVersion}
AppPublisher=NTV
AppPublisherURL=https://github.com/Ackites/NTV
AppSupportURL=https://github.com/Ackites/NTV/issues
AppUpdatesURL=https://github.com/Ackites/NTV/releases
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
DisableDirPage=auto
DisableWelcomePage=yes
UsePreviousAppDir=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern dynamic
CloseApplications=force
CloseApplicationsFilter=*.exe,*.dll
RestartApplications=no
SetupIconFile={#AppIcon}
UninstallDisplayIcon={app}\{#AppName}.exe
UninstallDisplayName={#AppName}
ShowLanguageDialog=auto
LanguageDetectionMethod=uilanguage
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[CustomMessages]
english.UninstallOptionsTitle=Uninstall {#AppName}
chinesesimplified.UninstallOptionsTitle=卸载 {#AppName}
english.RemoveUserData=Also remove user data (%APPDATA%\{#AppId})
chinesesimplified.RemoveUserData=同时删除用户数据（%APPDATA%\{#AppId}）

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; Clear previous bundle assets and stale updater leftovers before laying down the new version.
Type: filesandordirs; Name: "{app}\nsh"
Type: filesandordirs; Name: "{app}\.nsh-updater-*"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppName}.exe"; AppUserModelID: "{#AppId}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppName}.exe"; AppUserModelID: "{#AppId}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppName}.exe"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Built-in NSH cleanup: removes HKCU AppUserModelId and notification COM CLSID, then exits immediately.
Filename: "{app}\{#AppName}.exe"; Parameters: "--nsh-unregister"; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "NtvUnregisterNotifications"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\nsh"
Type: filesandordirs; Name: "{app}\.nsh-updater-*"
Type: filesandordirs; Name: "{localappdata}\{#AppId}"

[Code]
const
  SHCNE_ASSOCCHANGED = $08000000;
  SHCNF_IDLIST = $0000;

procedure SHChangeNotify(wEventId: Longint; uFlags: Cardinal; dwItem1, dwItem2: Cardinal);
  external 'SHChangeNotify@shell32.dll stdcall';

var
  ShouldDeleteUserData: Boolean;

function HasCmdSwitch(const SwitchName: String): Boolean;
var
  I: Integer;
  Arg: String;
  Needle: String;
begin
  Result := False;
  Needle := Uppercase(SwitchName);
  for I := 1 to ParamCount do
  begin
    Arg := Uppercase(Trim(ParamStr(I)));
    if (Arg = '/' + Needle) or (Arg = '-' + Needle) or (Arg = '--' + Needle) then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

function NormalizeWinPath(const Raw: String): String;
var
  S: String;
begin
  S := Trim(Raw);
  StringChangeEx(S, '/', '\', True);
  if (Length(S) >= 8) and (Uppercase(Copy(S, 1, 8)) = '\\?\UNC\') then
    S := '\\' + Copy(S, 9, MaxInt)
  else if (Length(S) >= 4) and (Copy(S, 1, 4) = '\\?\') then
    S := Copy(S, 5, MaxInt);
  Result := Uppercase(S);
end;

function ExtractCommandExe(const CommandLine: String): String;
var
  S: String;
  P: Integer;
begin
  S := Trim(CommandLine);
  if S = '' then
  begin
    Result := '';
    Exit;
  end;
  if S[1] = '"' then
  begin
    Delete(S, 1, 1);
    P := Pos('"', S);
    if P > 0 then
      Result := Copy(S, 1, P - 1)
    else
      Result := S;
    Exit;
  end;
  P := Pos('.EXE', Uppercase(S));
  if P > 0 then
  begin
    Result := Copy(S, 1, P + 3);
    Exit;
  end;
  P := Pos(' ', S);
  if P > 0 then
    Result := Copy(S, 1, P - 1)
  else
    Result := S;
end;

function CommandPointsToInstalledExe(const CommandLine, InstalledExe: String): Boolean;
begin
  Result := (InstalledExe <> '') and
    (NormalizeWinPath(ExtractCommandExe(CommandLine)) = NormalizeWinPath(InstalledExe));
end;

procedure CleanupGuardedScheme(const Scheme, InstalledExe: String);
var
  CommandKey: String;
  CommandValue: String;
begin
  CommandKey := 'Software\Classes\' + Scheme + '\shell\open\command';
  if RegQueryStringValue(HKEY_CURRENT_USER, CommandKey, '', CommandValue) then
  begin
    if CommandPointsToInstalledExe(CommandValue, InstalledExe) then
      RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, 'Software\Classes\' + Scheme);
  end;
end;

procedure CleanupGuardedRunValue(const InstalledExe: String);
var
  RunValue: String;
begin
  if RegQueryStringValue(HKEY_CURRENT_USER, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppId}', RunValue) then
  begin
    if CommandPointsToInstalledExe(RunValue, InstalledExe) then
      RegDeleteValue(HKEY_CURRENT_USER, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AppId}');
  end;
end;

procedure CleanupStagedUpdaterDirs(const AppDir: String);
var
  CleanAppDir: String;
  ParentDir: String;
  FolderName: String;
  FindRec: TFindRec;
  SearchPattern: String;
begin
  CleanAppDir := RemoveBackslashUnlessRoot(AppDir);
  ParentDir := ExtractFileDir(CleanAppDir);
  FolderName := ExtractFileName(CleanAppDir);
  if (ParentDir = '') or (FolderName = '') then
    Exit;
  SearchPattern := AddBackslash(ParentDir) + '.nsh-updater-staged-*-' + FolderName;
  if FindFirst(SearchPattern, FindRec) then
  begin
    try
      repeat
        if (FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
          DelTree(AddBackslash(ParentDir) + FindRec.Name, True, True, True);
      until not FindNext(FindRec);
    finally
      FindClose(FindRec);
    end;
  end;
end;

procedure PromptUserDataRemoval;
var
  Form: TSetupForm;
  CheckBox: TNewCheckBox;
  OkButton: TNewButton;
  W: Integer;
begin
  Form := CreateCustomForm(ScaleX(392), ScaleY(104), False, True);
  try
    Form.Caption := ExpandConstant('{cm:UninstallOptionsTitle}');
    Form.BorderIcons := [];

    CheckBox := TNewCheckBox.Create(Form);
    CheckBox.Parent := Form;
    CheckBox.Left := ScaleX(16);
    CheckBox.Top := ScaleY(20);
    CheckBox.Width := Form.ClientWidth - ScaleX(32);
    CheckBox.Height := ScaleY(24);
    CheckBox.Caption := ExpandConstant('{cm:RemoveUserData}');
    CheckBox.Checked := True;

    OkButton := TNewButton.Create(Form);
    OkButton.Parent := Form;
    OkButton.Caption := SetupMessage(msgButtonOK);
    W := Form.CalculateButtonWidth([OkButton.Caption]);
    OkButton.Width := W;
    OkButton.Height := ScaleY(26);
    OkButton.Left := Form.ClientWidth - W - ScaleX(16);
    OkButton.Top := Form.ClientHeight - OkButton.Height - ScaleY(14);
    OkButton.ModalResult := mrOk;
    OkButton.Default := True;

    Form.ActiveControl := OkButton;
    Form.FlipAndCenterIfNeeded(True, UninstallProgressForm, False);
    Form.ShowModal();
    ShouldDeleteUserData := CheckBox.Checked;
  finally
    Form.Free();
  end;
end;

function InitializeUninstall(): Boolean;
begin
  ShouldDeleteUserData := not HasCmdSwitch('KEEPDATA');
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir: String;
  InstalledExe: String;
  LocalDataDir: String;
  RoamingDataDir: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    if (not UninstallSilent) and (not HasCmdSwitch('KEEPDATA')) then
      PromptUserDataRemoval();
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    AppDir := ExpandConstant('{app}');
    InstalledExe := ExpandConstant('{app}\{#AppName}.exe');

    // Remove NTV-owned file-type ProgID registration unconditionally.
    RegDeleteKeyIncludingSubkeys(HKEY_CURRENT_USER, 'Software\Classes\{#AppId}.1');
    RegDeleteValue(HKEY_CURRENT_USER, 'Software\Classes\.torrent\OpenWithProgids', '{#AppId}.1');

    // Remove protocol schemes and startup Run entry only if they still point to this installation.
    CleanupGuardedScheme('stremio', InstalledExe);
    CleanupGuardedScheme('magnet', InstalledExe);
    CleanupGuardedRunValue(InstalledExe);

    // Clean any sibling staged updater folders and files added to `{app}` by later `.zip` updates.
    CleanupStagedUpdaterDirs(AppDir);
    if (Length(RemoveBackslashUnlessRoot(AppDir)) > 3) and DirExists(AppDir) then
      DelTree(AppDir, True, True, True);

    // Always wipe local caches (WebView2, images, torrent-cache, auto covers, subtitles).
    LocalDataDir := ExpandConstant('{localappdata}\{#AppId}');
    if DirExists(LocalDataDir) then
      DelTree(LocalDataDir, True, True, True);

    // Wipe roaming user data unless opted out via checkbox or `/KEEPDATA`.
    // Never touch `%USERPROFILE%\Downloads\NTV` (user backup exports).
    if ShouldDeleteUserData then
    begin
      RoamingDataDir := ExpandConstant('{userappdata}\{#AppId}');
      if DirExists(RoamingDataDir) then
        DelTree(RoamingDataDir, True, True, True);
    end;

    // Notify Explorer to drop stale protocol/file-association entries immediately.
    SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, 0, 0);
  end;
end;
