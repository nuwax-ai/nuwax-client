param(
  [string]$RepairScript = (Join-Path $PSScriptRoot '../nuwa-electron-shell/crates/agent-electron-client/build/repair-shortcuts.ps1')
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows is required.' }
. $RepairScript
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('nuwax-shortcut-fixture-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixtureRoot) | Out-Null
function Assert($Value, [string]$Message) { if (!$Value) { throw $Message } }
function Hash([string]$Path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Path))).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
$wsh = New-Object -ComObject WScript.Shell
$shell = New-Object -ComObject Shell.Application
$appId = 'com.nuwax-ai.nuwax'
$roots = @(Get-NuwaxShortcutRoots 'CurrentUser') + @(Get-NuwaxShortcutRoots 'AllUsers')
$template = @(Get-NuwaxShortcutFiles $roots | Where-Object { (Get-NuwaxShortcutId $shell $_) -ceq $appId }) | Select-Object -First 1
if (!$template) { throw 'An existing Nuwax shortcut with its application identity is required as a read-only template.' }
$templateHash = Hash $template
$menu = Join-Path $fixtureRoot 'fake-start-menu'
$desktop = Join-Path $fixtureRoot 'fake-desktop'
$newApp = Join-Path $fixtureRoot 'new-install\Nuwax.exe'
$otherApp = Join-Path $fixtureRoot 'other-live-install\Nuwax.exe'
foreach ($directory in @($menu,$desktop,[IO.Path]::GetDirectoryName($newApp),[IO.Path]::GetDirectoryName($otherApp))) { [IO.Directory]::CreateDirectory($directory) | Out-Null }
[IO.File]::WriteAllText($newApp, 'Synthetic executable; never run')
[IO.File]::WriteAllText($otherApp, 'Synthetic other installation; never run')
function Make-Link([string]$Path,[string]$Target) {
  [IO.File]::Copy($template,$Path)
  $link=$wsh.CreateShortcut($Path);$link.TargetPath=$Target;$link.WorkingDirectory=[IO.Path]::GetDirectoryName($Target);$link.IconLocation=(Join-Path $fixtureRoot 'missing-old-icon.ico') + ',0';$link.Save()
  Assert ((Get-NuwaxShortcutId $shell $Path) -ceq $appId) 'Fixture copy lost the original application identity.'
}
$alias=Join-Path $menu 'personal-alias.lnk'
$other=Join-Path $menu 'other-installation.lnk'
Make-Link $alias (Join-Path $fixtureRoot 'removed-old-install\Nuwax.exe')
Make-Link $other $otherApp
$otherHash=Hash $other
$state=Join-Path $fixtureRoot 'captured.json'
$menuRoots=@([pscustomobject]@{Path=$menu;Recurse=$true})
$capture=Invoke-NuwaxShortcutRepair 'Capture' $state $newApp $appId $menuRoots
Assert ($capture.Captured -eq 2) 'The two synthetic aliases were not captured.'
$repair=Invoke-NuwaxShortcutRepair 'Repair' $state $newApp $appId $menuRoots
Assert ($repair.Changed -eq 1 -and $repair.Failed -eq 0) 'The stale shortcut was not repaired.'
$link=$wsh.CreateShortcut($alias)
Assert ($link.TargetPath -ieq $newApp -and $link.IconLocation -ieq ($newApp+',0')) 'Shortcut target or icon did not point to the new installation.'
Assert ($link.WorkingDirectory -ieq [IO.Path]::GetDirectoryName($newApp)) 'Shortcut working directory was not repaired.'
Assert ((Get-NuwaxShortcutId $shell $alias) -ceq $appId) 'Shortcut application identity changed.'
Assert ((Hash $other) -eq $otherHash) 'A different live installation was retargeted.'
$again=Invoke-NuwaxShortcutRepair 'Repair' $state $newApp $appId $menuRoots
Assert ($again.Changed -eq 0 -and $again.Failed -eq 0) 'Repeated repair was not idempotent.'
$otherBytes=[IO.File]::ReadAllBytes($otherApp)
[IO.File]::Delete($otherApp)
$protected=Invoke-NuwaxShortcutRepair 'Repair' $state $newApp $appId $menuRoots $otherApp
Assert ($protected.Changed -eq 0 -and (Hash $other) -eq $otherHash) 'A damaged installation in the other scope lost its alias.'
$link=$wsh.CreateShortcut($other);$link.TargetPath=$newApp;$link.Save()
$protected=Invoke-NuwaxShortcutRepair 'Repair' $state $newApp $appId $menuRoots $otherApp
Assert ($protected.Changed -eq 1 -and (Hash $other) -eq $otherHash) 'A default alias overwritten by builder was not restored to the other copy.'
[IO.File]::WriteAllBytes($otherApp,$otherBytes)
[IO.File]::Delete($alias)
$restored=Invoke-NuwaxShortcutRepair 'Repair' $state $newApp $appId $menuRoots
Assert ([IO.File]::Exists($alias) -and $restored.Changed -eq 1) 'A captured Start menu alias was not restored.'
$desktopLink=Join-Path $desktop 'optional-desktop.lnk'
Make-Link $desktopLink (Join-Path $fixtureRoot 'removed-old-install\Nuwax.exe')
$desktopState=Join-Path $fixtureRoot 'desktop.json'
$desktopRoots=@([pscustomobject]@{Path=$desktop;Recurse=$false})
$null=Invoke-NuwaxShortcutRepair 'Capture' $desktopState $newApp $appId $desktopRoots
[IO.File]::Delete($desktopLink)
$null=Invoke-NuwaxShortcutRepair 'Repair' $desktopState $newApp $appId $desktopRoots
Assert (![IO.File]::Exists($desktopLink)) 'An opted-out desktop shortcut was recreated.'
$removed=Invoke-NuwaxShortcutRepair 'Remove' $state $newApp $appId $menuRoots
Assert ($removed.Changed -eq 1 -and $removed.Failed -eq 0 -and ![IO.File]::Exists($alias)) 'Exact-target alias was not removed.'
Assert ((Hash $other) -eq $otherHash) 'Removing aliases changed another installation.'

$names = @('Nuwax', 'Brand before upgrade', 'Localized brand')
$oldDefault = Join-Path $desktop 'Brand before upgrade.lnk'
$localized = Join-Path $desktop 'Localized brand.lnk'
$personal = Join-Path $desktop 'My work shortcut.lnk'
Make-Link $oldDefault $newApp
Make-Link $personal $newApp
$oldHash = Hash $oldDefault
$personalHash = Hash $personal
Make-Link $localized $otherApp
$foreignHash = Hash $localized
$collision = Invoke-NuwaxShortcutLocalization $newApp $appId @($desktop, $menu) 'Localized brand' $names
Assert ($collision.Failed -eq 1 -and (Hash $oldDefault) -eq $oldHash -and (Hash $localized) -eq $foreignHash) 'Localization overwrote another installation or lost the working shortcut.'
[IO.File]::Delete($localized)
$migration = Invoke-NuwaxShortcutLocalization $newApp $appId @($desktop, $menu) 'Localized brand' $names
Assert ($migration.Failed -eq 0 -and $migration.Changed -eq 1) 'The default shortcut was not migrated.'
Assert (![IO.File]::Exists($oldDefault) -and (Hash $localized) -eq $oldHash) 'Renaming changed the shortcut or left the old name in place.'
Assert ((Hash $personal) -eq $personalHash -and ![IO.File]::Exists((Join-Path $menu 'Localized brand.lnk'))) 'Localization altered a custom shortcut or recreated a deleted entry.'
[IO.File]::Copy($localized, $oldDefault)
$repeat = Invoke-NuwaxShortcutLocalization $newApp $appId @($desktop) 'Localized brand' $names
Assert ($repeat.Changed -eq 1 -and ![IO.File]::Exists($oldDefault)) 'A duplicate installer shortcut survived the upgrade.'
$english = Invoke-NuwaxShortcutLocalization $newApp $appId @($desktop) 'Nuwax' $names
Assert ($english.Changed -eq 1 -and ![IO.File]::Exists($localized) -and (Hash (Join-Path $desktop 'Nuwax.lnk')) -eq $oldHash) 'A later upgrade did not apply the new display language.'
Assert ((Hash $template) -eq $templateHash) 'The real shortcut template was changed.'
@{passed=$true;fixtureRoot=$fixtureRoot;realShortcutModified=$false;syntheticExecutablesRun=$false;cases=@('stale-target-and-icon','working-directory','application-identity','other-live-installation-preserved','idempotent','start-menu-alias-restored','desktop-opt-out-preserved','exact-target-remove','remove-preserves-other-installation','damaged-other-scope-alias-preserved','overwritten-other-scope-alias-restored','name-collision-preserves-both-links','default-shortcut-localization','no-custom-or-deleted-link-changes','duplicate-confirmed-before-removal','language-change-on-upgrade')} | ConvertTo-Json -Depth 4
