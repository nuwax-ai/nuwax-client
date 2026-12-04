param([Parameter(Mandatory = $true)][string]$RecoveryScript)
$ErrorActionPreference = 'Stop'
$RecoveryScript = [IO.Path]::GetFullPath($RecoveryScript)
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('nuwax-backup-retention-test-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixture) | Out-Null
[IO.File]::WriteAllText((Join-Path $fixture 'owner.txt'), 'Synthetic backups only')
[IO.File]::WriteAllText((Join-Path $fixture 'System.dll'), 'Native NSIS plugin shadow fixture')
$utf8 = [Text.UTF8Encoding]::new($false)
function Assert($condition, [string]$message) { if (!$condition) { throw $message } }
function Put([string]$path, [string]$value) {
  Assert ($path.StartsWith($fixture + '\', [StringComparison]::OrdinalIgnoreCase)) 'Fixture path escaped'
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)) | Out-Null
  [IO.File]::WriteAllText($path, $value, $utf8)
}
function Hash([string]$path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($path))).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
function Run([string]$action, [string]$install, [string]$state, [string]$inventory = '', [switch]$NoWait) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = "$env:WINDIR\SysWOW64\WindowsPowerShell\v1.0\powershell.exe"
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $RecoveryScript + '" -Action ' + $action + ' -InstallDir "' + $install + '" -StatePath "' + $state + '"'
  if (-not $inventory -and $action -in @('Cleanup', 'Complete')) {
    $inventory = Join-Path ([IO.Path]::GetDirectoryName($install)) 'current-embedded.json'
    $current = Inventory (Join-Path $install 'Nuwax.exe')
    $current.fileHashes['resources/app.asar'] = (Hash $script:commonPayload)
    Put $inventory ($current | ConvertTo-Json -Depth 5 -Compress)
  }
  if ($inventory) { $psi.Arguments += ' -PayloadInventoryPath "' + $inventory + '"' }
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.WorkingDirectory = $fixture
  $p = [Diagnostics.Process]::Start($psi)
  $stdout = $p.StandardOutput.ReadToEndAsync(); $stderr = $p.StandardError.ReadToEndAsync()
  if ($NoWait) { return @{ process = $p; stdout = $stdout; stderr = $stderr } }
  if (!$p.WaitForExit(30000)) { $p.Kill(); throw 'Recovery test exceeded 30 seconds' }
  return @{ code = $p.ExitCode; output = $stdout.Result + $stderr.Result }
}
function Inventory([string]$file) {
  @{ schemaVersion = 1; executable = 'Nuwax.exe'; files = @('Nuwax.exe', 'resources/app.asar');
    directories = @('resources'); fileHashes = @{ 'Nuwax.exe' = (Hash $file); 'resources/app.asar' = (Hash $file) } }
}
function Seed([string]$case, [int]$days, [string]$mode = 'owned') {
  $parent = Join-Path $fixture $case
  $install = Join-Path $parent 'installation'
  $date = [DateTime]::UtcNow.AddDays(-$days)
  $backup = Join-Path $parent ('Nuwax-installer-recovery-' + $date.ToString('yyyyMMddTHHmmssZ') + '-' + [Guid]::NewGuid().ToString('N'))
  Put "$install\Nuwax.exe" 'CURRENT MUST STAY'
  Put "$backup\entry-000000" 'old owned payload'
  Put "$backup\entry-000001\app.asar" 'old owned payload'
  Put "$backup\uninstaller-backup.exe" 'not an executable'
  $inventory = Inventory "$backup\entry-000000"
  Put "$backup\payload-inventory.json" ($inventory | ConvertTo-Json -Depth 5 -Compress)
  $records = @(
    @{ status = 'start'; installDir = $install; recoveryDir = $backup },
    @{ status = 'planned'; original = "$install\Nuwax.exe"; backup = "$backup\entry-000000"; directory = $false },
    @{ status = 'planned'; original = "$install\resources"; backup = "$backup\entry-000001"; directory = $true },
    @{ status = 'complete'; moved = 2 },
    @{ status = 'payload-inventory-recorded'; sha256 = (Hash "$backup\payload-inventory.json"); uninstallerSha256 = (Hash "$backup\uninstaller-backup.exe") },
    @{ status = 'restore-complete'; conflicts = 0; completedAtUtc = $date.ToString('o') }
  )
  if ($mode -eq 'legacy') { $records = @($records | Where-Object { $_.status -ne 'payload-inventory-recorded' }); [IO.File]::Delete("$backup\payload-inventory.json") }
  if ($mode -eq 'unfinished') { $records[$records.Count - 1].status = 'restore-incomplete' }
  if ($mode -in @('registration', 'modified-registration', 'unproven-registration')) {
    Put "$backup\registration.json" '{"keys":[]}'
    if ($mode -ne 'unproven-registration') {
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $digest = [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes("$backup\registration.json"))) }
      finally { $sha.Dispose() }
      $records = @($records[0..($records.Count - 2)]) + @(@{ status = 'registration-snapshot-recorded'; sha256 = $digest }, $records[-1])
    }
    if ($mode -eq 'modified-registration') { [IO.File]::AppendAllText("$backup\registration.json", 'changed') }
  }
  if ($mode -eq 'wrong-install') { $records[0].installDir = "$parent\other-install" }
  Put "$backup\manifest.jsonl" (($records | ForEach-Object { $_ | ConvertTo-Json -Compress }) -join [Environment]::NewLine)
  if ($mode -eq 'unknown') { Put "$backup\entry-000001\user-collision.txt" 'PERSONAL DATA' }
  if ($mode -eq 'modified-exe') { Put "$backup\entry-000000" 'EXE AFTER RCEDIT OR USER MODIFICATION' }
  if ($mode -eq 'modified') { Put "$backup\entry-000001\app.asar" 'USER MODIFIED OWNED FILE' }
  if ($mode -eq 'modified-uninstaller') { Put "$backup\uninstaller-backup.exe" 'USER MODIFIED UNINSTALLER' }
  if ($mode -eq 'tampered-inventory') { [IO.File]::AppendAllText("$backup\payload-inventory.json", ' ') }
  if ($mode -eq 'corrupt') { [IO.File]::AppendAllText("$backup\manifest.jsonl", "`nnot-json") }
  if ($mode -eq 'link') {
    Put "$parent\outside\sentinel.txt" 'OUTSIDE'
    [IO.File]::Delete("$backup\entry-000001\app.asar"); [IO.Directory]::Delete("$backup\entry-000001")
    $null = & cmd.exe /d /c mklink /J "$backup\entry-000001" "$parent\outside"
    Assert ($LASTEXITCODE -eq 0) 'Could not create owned junction fixture'
  }
  return @{ install = $install; backup = $backup; state = "$parent\state.txt"; parent = $parent }
}
$script:commonPayload = Join-Path $fixture 'common-payload.txt'
Put $script:commonPayload 'old owned payload'
function Preserved($f) { return $f.backup.Replace('Nuwax-installer-recovery-', 'Nuwax-preserved-install-files-') }
$rows = @()
$old = Seed 'window' 20; $recent = Seed 'window' 3; $newest = Seed 'window' 0
$result = Run 'Cleanup' $old.install $old.state
Assert ($result.code -eq 0) $result.output
foreach ($f in @($old, $recent, $newest)) { Assert (![IO.Directory]::Exists($f.backup)) ('Completed backup retained: ' + $result.output) }
Assert ([IO.File]::ReadAllText("$($old.install)\Nuwax.exe") -eq 'CURRENT MUST STAY') 'Current install changed'
$rows += @{ case = 'all-completed-backups-including-latest-and-recent'; passed = $true }
$latestOnly = Seed 'latest-only' 20
$result = Run 'Cleanup' $latestOnly.install $latestOnly.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($latestOnly.backup)) ('Only backup was retained: ' + $result.output)
$rows += @{ case = 'single-latest-backup-deleted'; passed = $true }
foreach ($mode in @('unfinished', 'wrong-install', 'corrupt', 'link')) {
  $protected = Seed $mode 30 $mode
  $before = Hash "$($protected.backup)\entry-000000"
  $result = Run 'Cleanup' $protected.install $protected.state
  Assert ($result.code -eq 0) $result.output
  Assert ([IO.Directory]::Exists($protected.backup)) "$mode backup removed"
  Assert ((Hash "$($protected.backup)\entry-000000") -eq $before) "$mode backup partly changed"
  if ($mode -eq 'link') { Assert ([IO.File]::ReadAllText("$($protected.parent)\outside\sentinel.txt") -eq 'OUTSIDE') 'Link destination changed' }
  $rows += @{ case = $mode; passed = $true }
}
foreach ($mode in @('legacy', 'unknown', 'modified', 'modified-exe', 'modified-uninstaller', 'tampered-inventory', 'modified-registration', 'unproven-registration')) {
  $f = Seed $mode 0 $mode
  $result = Run 'Cleanup' $f.install $f.state
  Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($f.backup) -and ![IO.Directory]::Exists((Preserved $f))) ("$mode left a completed archive: " + $result.output)
  Assert ([IO.File]::ReadAllText("$($f.install)\Nuwax.exe") -eq 'CURRENT MUST STAY') "$mode changed current installation"
  $rows += @{ case = ('clean-completed-archive-' + $mode); passed = $true }
}
function Archive-LegacyBackup($f) {
  $archive = Preserved $f
  $metadata = Join-Path $archive 'transaction'
  [IO.Directory]::CreateDirectory($metadata) | Out-Null
  foreach ($name in @('manifest.jsonl', 'payload-inventory.json', 'uninstaller-backup.exe')) {
    $source = Join-Path $f.backup $name
    if (![IO.File]::Exists($source)) { continue }
    [IO.File]::Copy($source, (Join-Path $metadata $name))
    if ($name -ne 'uninstaller-backup.exe') { [IO.File]::Delete($source) }
  }
  [IO.Directory]::Move($f.backup, (Join-Path $archive 'files'))
  return $archive
}
$archived = Seed 'historical-preserved' 30 'legacy'
Put "$($archived.backup)\entry-000001\installer\installer-monitor.ps1" 'OLD GENERATED MONITOR'
$archive = Archive-LegacyBackup $archived
$oldExe = "$archive\files\entry-000000"
$handle = [IO.File]::Open($oldExe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $result = Run 'Cleanup' $archived.install $archived.state
  Assert ($result.code -eq 0 -and [IO.File]::Exists($oldExe)) ('Locked archived executable disappeared: ' + $result.output)
  Assert (![IO.File]::Exists("$archive\files\entry-000001\installer\installer-monitor.ps1")) 'Locked executable blocked other program cleanup'
  $manifest = Join-Path $archive 'transaction\manifest.jsonl'
  Assert ([IO.File]::Exists($manifest)) 'Locked archive lost its transaction manifest'
  $bytesLeft = [IO.FileInfo]::new($oldExe).Length + [IO.FileInfo]::new($manifest).Length
  Assert ($result.output -match "Preserved cleanup: .*measuredRemainingBytes=$bytesLeft inaccessibleEntries=[1-9]") 'Missing incomplete cleanup report'
} finally { $handle.Dispose() }
$result = Run 'Cleanup' $archived.install $archived.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($archive)) ('Historical archive cleanup did not resume: ' + $result.output)
$rows += @{ case = 'historical-preserved-lock-and-retry'; passed = $true }

$mixed = Seed 'historical-mixed' 30 'legacy'
Put "$($mixed.backup)\entry-000001\nuwax-file-server\node_modules\.modules.yaml" 'GENERATED PNPM METADATA'
Put "$($mixed.backup)\entry-000001\unknown\collision.bin" 'UNCLASSIFIED ARCHIVED FILE'
[IO.File]::SetAttributes("$($mixed.backup)\entry-000001\unknown\collision.bin", [IO.FileAttributes]::ReadOnly)
Put "$($mixed.install)\resources\unknown\collision.bin" 'LIVE INSTALL FILE'
$mixedArchive = Archive-LegacyBackup $mixed
$wrongRoot = Seed 'historical-mixed' 31 'wrong-install'
$unrelatedArchive = Archive-LegacyBackup $wrongRoot
$unfinished = Seed 'historical-mixed' 32 'unfinished'
$unfinishedArchive = Archive-LegacyBackup $unfinished
$unverifiedArchive = Join-Path $mixed.parent ('Nuwax-preserved-install-files-20261001T000000Z-' + [Guid]::NewGuid().ToString('N'))
Put "$unverifiedArchive\sentinel.txt" 'UNVERIFIED DIRECTORY'
$result = Run 'Cleanup' $mixed.install $mixed.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($mixedArchive)) ('Historical archive with unclassified files retained: ' + $result.output)
Assert ([IO.File]::ReadAllText("$($mixed.install)\resources\unknown\collision.bin") -eq 'LIVE INSTALL FILE') 'Cleanup changed the active installation'
Assert ([IO.File]::Exists("$unrelatedArchive\files\entry-000000")) 'Historical archive of another installation changed'
Assert ([IO.File]::Exists("$unfinishedArchive\files\entry-000000")) 'Unfinished historical archive changed'
Assert ([IO.File]::Exists("$unverifiedArchive\sentinel.txt")) 'Archive was deleted based on its name alone'
$rows += @{ case = 'historical-unclassified-archive-and-installation-isolation'; passed = $true }

$archiveWithLink = Seed 'historical-nested-junction' 30 'legacy'
$linkedArchive = Archive-LegacyBackup $archiveWithLink
$outside = Join-Path $archiveWithLink.parent 'outside'
Put "$outside\sentinel.txt" 'OUTSIDE'
$null = & cmd.exe /d /c mklink /J "$linkedArchive\files\entry-000001\external" "$outside"
Assert ($LASTEXITCODE -eq 0) 'Could not create historical archive junction'
$result = Run 'Cleanup' $archiveWithLink.install $archiveWithLink.state
Assert ($result.code -eq 0 -and [IO.File]::Exists("$linkedArchive\transaction\manifest.jsonl")) ('Redirected historical archive lost its manifest: ' + $result.output)
Assert ([IO.File]::ReadAllText("$outside\sentinel.txt") -eq 'OUTSIDE') 'Archive cleanup followed a junction'
Assert (![IO.File]::Exists("$linkedArchive\files\entry-000000")) 'A junction blocked cleanup of ordinary files in the archive'
$rows += @{ case = 'historical-archive-junction-not-followed'; passed = $true }

$locked = Seed 'locked-user-file' 0 'unknown'
$handle = [IO.File]::Open("$($locked.backup)\entry-000001\user-collision.txt", [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
try {
  $result = Run 'Cleanup' $locked.install $locked.state
  Assert ($result.code -eq 0 -and [IO.File]::Exists("$($locked.backup)\entry-000001\user-collision.txt")) 'Locked user file was lost'
  Assert ([IO.File]::Exists("$($locked.backup)\entry-000000")) 'Cleanup deleted payload before user file preservation finished'
} finally { $handle.Dispose() }
$result = Run 'Cleanup' $locked.install $locked.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($locked.backup)) ('Retry failed: ' + $result.output)
Assert (![IO.Directory]::Exists((Preserved $locked))) 'Retry left a completed archive'
$rows += @{ case = 'locked-user-file-and-safe-retry'; passed = $true }
$readonly = Seed 'readonly-owned' 0
[IO.File]::SetAttributes("$($readonly.backup)\entry-000001\app.asar", [IO.FileAttributes]::ReadOnly)
$result = Run 'Cleanup' $readonly.install $readonly.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($readonly.backup)) ('Readonly verified payload retained: ' + $result.output)
$rows += @{ case = 'readonly-owned-payload'; passed = $true }
$redirect = Seed 'preservation-reparse' 0 'unknown'
Put "$($redirect.parent)\outside\sentinel.txt" 'OUTSIDE'
$null = & cmd.exe /d /c mklink /J (Preserved $redirect) "$($redirect.parent)\outside"
Assert ($LASTEXITCODE -eq 0) 'Could not create preservation junction fixture'
$result = Run 'Cleanup' $redirect.install $redirect.state
Assert ($result.code -eq 0 -and [IO.Directory]::Exists($redirect.backup)) 'Redirected preservation path was accepted'
Assert ([IO.File]::ReadAllText("$($redirect.parent)\outside\sentinel.txt") -eq 'OUTSIDE') 'Preservation link target changed'
Assert (@([IO.Directory]::GetFileSystemEntries("$($redirect.parent)\outside")).Count -eq 1) 'Preservation wrote outside its directory'
$rows += @{ case = 'preservation-reparse-rejected'; passed = $true }
foreach ($entry in @('transaction', 'files\entry-000001')) {
  $dangling = Seed ('dangling-' + $entry.Replace('\', '-')) 0 'unknown'
  $link = Join-Path (Preserved $dangling) $entry
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($link)) | Out-Null
  $outside = Join-Path $dangling.parent 'not-created-outside'
  $null = & cmd.exe /d /c mklink /J $link $outside
  Assert ($LASTEXITCODE -eq 0) 'Could not create dangling preservation junction'
  $result = Run 'Cleanup' $dangling.install $dangling.state
  Assert ($result.code -eq 0 -and [IO.File]::Exists("$($dangling.backup)\entry-000001\user-collision.txt")) 'Dangling preservation path lost user file'
  Assert (![IO.Directory]::Exists($outside)) 'Cleanup created a dangling link target outside preservation'
  $rows += @{ case = ('dangling-preservation-' + $entry); passed = $true }
}
$empty = Seed 'empty-archived-directory' 0
[IO.Directory]::CreateDirectory("$($empty.backup)\entry-000001\empty-folder") | Out-Null
$result = Run 'Cleanup' $empty.install $empty.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($empty.backup) -and ![IO.Directory]::Exists((Preserved $empty))) ('Empty archived directory remained: ' + $result.output)
$rows += @{ case = 'empty-archived-directory-removed'; passed = $true }
$collision = Seed 'preservation-conflict' 0 'unknown'
Put (Join-Path (Preserved $collision) 'files\entry-000001\user-collision.txt') 'EARLIER PRESERVED DATA'
$result = Run 'Cleanup' $collision.install $collision.state
Assert ($result.code -eq 0 -and [IO.File]::ReadAllText("$($collision.backup)\entry-000001\user-collision.txt") -eq 'PERSONAL DATA') 'Conflicting original user file was lost'
Assert ([IO.File]::ReadAllText((Join-Path (Preserved $collision) 'files\entry-000001\user-collision.txt')) -eq 'EARLIER PRESERVED DATA') 'Earlier preservation was overwritten'
$rows += @{ case = 'preservation-conflict-keeps-both-files'; passed = $true }
$invalidMove = Seed 'invalid-move' 0
$manifest = "$($invalidMove.backup)\manifest.jsonl"
$history = @([IO.File]::ReadAllLines($manifest) | ForEach-Object { $_ | ConvertFrom-Json })
$history[1].original = "$($invalidMove.parent)\other-install\Nuwax.exe"
Put $manifest (($history | ForEach-Object { $_ | ConvertTo-Json -Compress }) -join [Environment]::NewLine)
$result = Run 'Cleanup' $invalidMove.install $invalidMove.state
Assert ($result.code -eq 0 -and [IO.File]::Exists("$($invalidMove.backup)\entry-000000")) 'Cross-installation move was accepted'
$rows += @{ case = 'invalid-move-keeps-transaction'; passed = $true }
$registered = Seed 'registration' 30 'registration'; $latest = Seed 'registration' 1
$result = Run 'Cleanup' $registered.install $registered.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($registered.backup)) ('Verified expired registry snapshot retained: ' + $result.output)
$rows += @{ case = 'verified-registration-snapshot'; passed = $true }
$active = Seed 'active' 30; $latest = Seed 'active' 1
$sha = [Security.Cryptography.SHA256]::Create()
try { $rootHash = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($active.install.ToUpperInvariant())), 0, 12).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
Put "$($active.parent)\Nuwax-installer-recovery-active-$rootHash.txt" $active.backup
Put "$($active.install)\Uninstall Nuwax.exe" 'current uninstaller'
$result = Run 'Complete' $active.install $active.state
Assert ($result.code -ne 0 -and [IO.Directory]::Exists($active.backup)) 'Unfinished recovery authorized successful-install cleanup'
$rows += @{ case = 'complete-rejects-active-recovery'; passed = $true }
$result = Run 'Cleanup' $active.install $active.state
Assert ($result.code -eq 0 -and [IO.Directory]::Exists($active.backup)) 'Active recovery removed'
$rows += @{ case = 'active-recovery'; passed = $true }
$busy = Seed 'foreground-priority' 30; $latest = Seed 'foreground-priority' 1
$manifest = "$($busy.backup)\manifest.jsonl"
$originalManifest = [IO.File]::ReadAllText($manifest)
# Keep a real cleanup busy parsing synthetic history until Inspect requests
# the same installation. No production paths, processes or registry are used.
$lines = $originalManifest -split [Environment]::NewLine
Put $manifest (($lines[0..($lines.Count - 2)] -join [Environment]::NewLine) + [Environment]::NewLine +
  ((('{"status":"fixture-history"}' + [Environment]::NewLine) * 20000)) + $lines[-1])
$sha = [Security.Cryptography.SHA256]::Create()
try { $rootHash = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($busy.install.ToUpperInvariant())), 0, 12).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$mutex = [Threading.Mutex]::new($false, ('Global\NuwaxInstallerRecovery-Nuwax-installer-recovery-active-' + $rootHash))
$worker = Run 'Cleanup' $busy.install $busy.state '' -NoWait
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(10); $observedBusy = $false
  do {
    $held = $mutex.WaitOne(0)
    if ($held) { $mutex.ReleaseMutex(); Start-Sleep -Milliseconds 10 } else { $observedBusy = $true }
  } while (!$observedBusy -and !$worker.process.HasExited -and [DateTime]::UtcNow -lt $deadline)
  Assert $observedBusy 'Cleanup never acquired the fixture recovery lock'
  $elapsed = [Diagnostics.Stopwatch]::StartNew()
  $result = Run 'Inspect' $busy.install $busy.state
  Assert ($result.code -eq 0 -and $elapsed.Elapsed.TotalSeconds -lt 10) ('Cleanup blocked foreground inspection: ' + $result.output)
  Assert ($worker.process.WaitForExit(5000)) 'Cleanup did not release its lock after yielding'
  $cleanupOutput = $worker.stdout.Result + $worker.stderr.Result
  Assert ($worker.process.ExitCode -eq 0 -and $cleanupOutput.Contains('yielded to an installation operation')) $cleanupOutput
  Assert ([IO.File]::Exists("$($busy.backup)\entry-000000")) 'Yielding cleanup changed preserved payload'
  Assert ([IO.File]::ReadAllText("$($busy.install)\Nuwax.exe") -eq 'CURRENT MUST STAY') 'Yielding cleanup changed current install'
} finally {
  if (!$worker.process.HasExited) { $worker.process.Kill(); $worker.process.WaitForExit() }
  $worker.process.Dispose(); $mutex.Dispose()
}
$rows += @{ case = 'foreground-inspection-preempts-cleanup'; passed = $true }
Put $manifest $originalManifest
$result = Run 'Cleanup' $busy.install $busy.state
Assert ($result.code -eq 0 -and ![IO.Directory]::Exists($busy.backup)) ('Cleanup did not resume after foreground work: ' + $result.output)
$rows += @{ case = 'cleanup-resumes-after-foreground'; passed = $true }
function Start-LegacyCleanupFixture([string]$install, [switch]$InvalidOwner) {
  $runtime = Join-Path ([IO.Path]::GetTempPath()) ('Nuwax-backup-cleanup-' + [Guid]::NewGuid().ToString('N'))
  Assert (![IO.Directory]::Exists($runtime)) 'Legacy fixture runtime already exists'
  [IO.Directory]::CreateDirectory($runtime) | Out-Null
  $owner = @{ kind = $(if ($InvalidOwner) { 'Unrelated task' } else { 'Nuwax backup cleanup' }); installDir = $install }
  [IO.File]::WriteAllText("$runtime\owner.json", ($owner | ConvertTo-Json -Compress), $utf8)
  [IO.File]::WriteAllText("$runtime\normalize-old-install.ps1", @'
param([string]$Action, [switch]$CleanupRuntime, [string]$StatePath, [string]$InstallDir)
if (([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'owner.json')) | ConvertFrom-Json).kind -ne 'Nuwax backup cleanup') {
  [IO.File]::WriteAllText(($StatePath + '.ready'), 'ready')
  while ($true) { Start-Sleep -Milliseconds 100 }
}
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($InstallDir.ToUpperInvariant())), 0, 12).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$mutex = [Threading.Mutex]::new($false, ('Global\NuwaxInstallerRecovery-Nuwax-installer-recovery-active-' + $hash))
if (!$mutex.WaitOne(0)) { exit 2 }
try {
  [IO.File]::WriteAllText(($StatePath + '.ready'), 'ready')
  while ($true) { Start-Sleep -Milliseconds 100 }
} finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
'@, $utf8)
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $runtime + '\normalize-old-install.ps1" -Action Cleanup -CleanupRuntime -StatePath "' + $runtime + '\state.txt" -InstallDir "' + $install + '"'
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  return @{ process = [Diagnostics.Process]::Start($psi); runtime = $runtime; ready = "$runtime\state.txt.ready" }
}
$legacy = Seed 'legacy-cleanup' 30; $other = Seed 'other-installation' 30
Put "$($legacy.install)\workspace\sentinel.txt" 'PERSONAL DATA MUST STAY'
$legacyWorker = Start-LegacyCleanupFixture $legacy.install
$otherWorker = Start-LegacyCleanupFixture $other.install
$unownedWorker = Start-LegacyCleanupFixture $legacy.install -InvalidOwner
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while ((!([IO.File]::Exists($legacyWorker.ready)) -or !([IO.File]::Exists($otherWorker.ready)) -or !([IO.File]::Exists($unownedWorker.ready))) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 20 }
  Assert ([IO.File]::Exists($legacyWorker.ready) -and [IO.File]::Exists($otherWorker.ready) -and [IO.File]::Exists($unownedWorker.ready)) 'Legacy fixture workers were not ready'
  $elapsed = [Diagnostics.Stopwatch]::StartNew()
  $result = Run 'Inspect' $legacy.install $legacy.state
  Assert ($result.code -eq 0 -and $result.output.Trim() -eq 'NO_PENDING_RECOVERY' -and $elapsed.Elapsed.TotalSeconds -lt 15) ('Legacy cleanup blocked upgrade or altered installer protocol: ' + $result.output)
  Assert ($legacyWorker.process.WaitForExit(5000)) 'Owned legacy cleanup did not stop'
  Assert (!$otherWorker.process.HasExited) 'Another installation cleanup was stopped'
  Assert (!$unownedWorker.process.HasExited) 'A process without verified cleanup ownership was stopped'
  Assert ([IO.File]::ReadAllText("$($legacy.install)\workspace\sentinel.txt") -eq 'PERSONAL DATA MUST STAY') 'Legacy handoff modified workspace data'
  Assert ([IO.Directory]::Exists($legacy.backup)) 'Legacy handoff removed a backup'
} finally {
  foreach ($worker in @($legacyWorker, $otherWorker, $unownedWorker)) {
    if (!$worker.process.HasExited) { $worker.process.Kill(); $worker.process.WaitForExit() }
    $worker.process.Dispose()
    foreach ($file in @('normalize-old-install.ps1', 'owner.json', 'state.txt.ready')) { [IO.File]::Delete((Join-Path $worker.runtime $file)) }
    [IO.Directory]::Delete($worker.runtime, $false)
  }
}
$rows += @{ case = 'legacy-cleanup-handoff-and-installation-isolation'; passed = $true }
$expiredTransactionBackup = Seed 'transaction' 30
$transaction = Join-Path $fixture 'transaction'
$install = "$transaction\installation"; $state = "$transaction\state.txt"
Put "$install\Nuwax.exe" 'old owned payload'; Put "$install\resources\app.asar" 'old owned payload'
Put "$install\Uninstall Nuwax.exe" 'not an executable'
$inventory = "$transaction\embedded.json"
Put $inventory ((Inventory "$install\Nuwax.exe") | ConvertTo-Json -Depth 5)
foreach ($action in @('Prepare', 'RecordPayload')) {
  $result = Run $action $install $state $inventory
  Assert ($result.code -eq 0) ($action + ': ' + $result.output)
}
$recovery = [IO.File]::ReadAllText($state).Trim()
Put "$install\Nuwax.exe" 'new owned payload'; Put "$install\resources\app.asar" 'new owned payload'
$result = Run 'Restore' $install $state
Assert ($result.code -eq 0) $result.output
Assert ([IO.File]::Exists("$recovery\payload-inventory.json")) 'Old embedded inventory was not recorded'
Assert ([IO.File]::ReadAllText("$recovery\entry-000000") -eq 'old owned payload') 'Latest backup removed after Restore'
$rows += @{ case = 'prepare-record-restore'; passed = $true }
Assert (!$result.output.Contains('Backup retention scheduled in background.')) 'Restore prematurely scheduled successful-install cleanup'
Assert ([IO.Directory]::Exists($expiredTransactionBackup.backup)) 'Restore removed old backups before installation success'
[IO.File]::Delete("$install\Uninstall Nuwax.exe")
$result = Run 'Complete' $install $state $inventory
Assert ($result.code -ne 0 -and [IO.Directory]::Exists($recovery)) 'Incomplete installation authorized backup cleanup'
Put "$install\Uninstall Nuwax.exe" 'current uninstall entry must stay'
$rows += @{ case = 'restore-and-incomplete-install-do-not-clean'; passed = $true }
$sha = [Security.Cryptography.SHA256]::Create()
try { $rootHash = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($install.ToUpperInvariant())), 0, 12).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$busyCleanup = [Threading.Mutex]::new($false, ('Global\NuwaxInstallerRecovery-Nuwax-installer-recovery-active-' + $rootHash))
Assert ($busyCleanup.WaitOne(0)) 'Could not hold own fixture cleanup lock'
try {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $result = Run 'Complete' $install $state $inventory
  Assert ($result.code -eq 0 -and $result.output.Contains('Backup retention scheduled in background.')) ('Complete did not schedule background cleanup: ' + $result.output)
  Assert ($watch.Elapsed.TotalSeconds -lt 10) 'Successful installer waited for background cleanup lock'
} finally { $busyCleanup.ReleaseMutex(); $busyCleanup.Dispose() }
$rows += @{ case = 'successful-install-dispatch-does-not-wait-for-cleanup-lock'; passed = $true }
$log = Join-Path ([IO.Path]::GetTempPath()) "Nuwax-installer-recovery-active-$rootHash-cleanup.log"
$deadline = [DateTime]::UtcNow.AddSeconds(15); $finished = $false
do {
  try { $finished = [IO.File]::ReadAllText($log).Contains('Backup retention:') } catch { }
  if (!$finished) { Start-Sleep -Milliseconds 100 }
} while (!$finished -and [DateTime]::UtcNow -lt $deadline)
Assert $finished 'Detached cleanup did not complete after Restore returned'
Assert (![IO.Directory]::Exists($expiredTransactionBackup.backup)) 'Detached cleanup did not remove expired owned backup'
Assert (![IO.Directory]::Exists($recovery)) 'Background cleanup retained latest backup'
Assert ([IO.File]::ReadAllText("$install\Uninstall Nuwax.exe") -eq 'current uninstall entry must stay') 'Cleanup changed current uninstaller'
$rows += @{ case = 'detached-cleanup-completes'; passed = $true }

$retry = Seed 'detached-sharing-retry' 0
Put "$($retry.install)\Uninstall Nuwax.exe" 'current uninstall entry must stay'
$sha = [Security.Cryptography.SHA256]::Create()
try { $retryHash = [BitConverter]::ToString($sha.ComputeHash($utf8.GetBytes($retry.install.ToUpperInvariant())), 0, 12).Replace('-', '').ToLowerInvariant() }
finally { $sha.Dispose() }
$retryLog = Join-Path ([IO.Path]::GetTempPath()) "Nuwax-installer-recovery-active-$retryHash-cleanup.log"
$locked = [IO.File]::Open("$($retry.backup)\entry-000000", [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
  $result = Run 'Complete' $retry.install $retry.state
  Assert ($result.code -eq 0) ('Sharing retry dispatch failed: ' + $result.output)
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  $scheduled = $false
  do {
    try { $scheduled = [IO.File]::ReadAllText($retryLog).Contains('retry after a sharing violation') } catch { }
    if (!$scheduled) { Start-Sleep -Milliseconds 100 }
  } while (!$scheduled -and [DateTime]::UtcNow -lt $deadline)
  Assert $scheduled 'Detached cleanup did not schedule a sharing-violation retry'
  $retryMutex = [Threading.Mutex]::new($false, ('Global\NuwaxInstallerRecovery-Nuwax-installer-recovery-active-' + $retryHash))
  try {
    Assert ($retryMutex.WaitOne(2000)) 'Retry sleep held the installer recovery lock'
    $retryMutex.ReleaseMutex()
  } finally { $retryMutex.Dispose() }
} finally { $locked.Dispose() }
$deadline = [DateTime]::UtcNow.AddSeconds(15)
while ([IO.Directory]::Exists($retry.backup) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
Assert (![IO.Directory]::Exists($retry.backup)) 'Backup survived after the sharing violation ended'
$rows += @{ case = 'detached-cleanup-retries-transient-file-lock'; passed = $true }
@{ passed = $true; cases = $rows; fixtureRoot = $fixture; realUserDataTouched = $false; fixtureRetained = $true } | ConvertTo-Json -Depth 5
