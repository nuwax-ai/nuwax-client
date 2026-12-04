# Run the production probe without installing anything or touching registration.
param([string]$RuntimeScript = (Join-Path $PSScriptRoot '../nuwa-electron-shell/crates/agent-electron-client/build/installer-runtime.ps1'))
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows runtime verification requires Windows.' }
$source = [IO.Path]::GetFullPath($RuntimeScript)
$root = Join-Path ([IO.Path]::GetTempPath()) ('nuwax-runtime-test-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($root) | Out-Null
try {
  # NSIS's native plugin must not be resolved as the C# framework reference.
  [IO.File]::WriteAllText((Join-Path $root 'System.dll'), 'Synthetic native-plugin name collision; never loaded.')
  $longTemp = Join-Path $root ('x' * (210 - $root.Length - 1))
  [IO.Directory]::CreateDirectory($longTemp) | Out-Null
  $scenarios = @(
    @{ name = 'normal'; temp = $root; constrained = $false; legacyPaths = $false; simulatedVersion = ''; unsupported = $false },
    @{ name = 'windows-1511-version'; temp = $root; constrained = $false; legacyPaths = $false; simulatedVersion = '5.0.10586.122'; unsupported = $false },
    @{ name = 'unsupported-version'; temp = $root; constrained = $false; legacyPaths = $false; simulatedVersion = '4.0'; unsupported = $true },
    @{ name = 'constrained'; temp = $root; constrained = $true; legacyPaths = $false; simulatedVersion = ''; unsupported = $false },
    @{ name = 'long-temp'; temp = $longTemp; constrained = $false; legacyPaths = $true; simulatedVersion = ''; unsupported = $false }
  )
  foreach ($hostDirectory in @('SysWOW64', 'System32')) {
    $hostExe = Join-Path $env:SystemRoot ($hostDirectory + '\WindowsPowerShell\v1.0\powershell.exe')
    if (-not [IO.File]::Exists($hostExe)) { continue }
    foreach ($scenario in $scenarios) {
      $start = [Diagnostics.ProcessStartInfo]::new()
      $start.FileName = $hostExe
      # Run normal probes with the same arguments as the NSIS installer.
      $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $source + '"'
      if ($scenario.constrained) {
        # Only inline the body for this deliberately constrained language scope.
        $command = '$ExecutionContext.SessionState.LanguageMode = "ConstrainedLanguage"; ' + [IO.File]::ReadAllText($source)
        $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
      } elseif ($scenario.simulatedVersion) {
        # Substitute only the version read in the production probe; the host
        # and underlying .NET runtime are not simulated.
        $body = [IO.File]::ReadAllText($source)
        $versionReference = '$PSVersionTable.PSVersion'
        if (-not $body.Contains($versionReference)) { throw 'Runtime probe no longer reads its PowerShell version.' }
        $command = $body.Replace($versionReference, ("[version]'" + $scenario.simulatedVersion + "'"))
        $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
      }
      $start.UseShellExecute = $false
      $start.CreateNoWindow = $true
      $start.RedirectStandardOutput = $true
      $start.RedirectStandardError = $true
      $start.WorkingDirectory = $root
      $start.EnvironmentVariables['TEMP'] = $scenario.temp
      $start.EnvironmentVariables['TMP'] = $scenario.temp
      $watcher = $null
      $process = $null
      try {
        if ($scenario.legacyPaths) {
          # The CI runner may allow long paths. Observe the actual names so a
          # successful write beyond MAX_PATH still fails this regression test.
          $watcher = [IO.FileSystemWatcher]::new($longTemp)
          $watchId = 'NuwaxRuntimeTemp-' + [Guid]::NewGuid().ToString('N')
          Register-ObjectEvent $watcher Created -SourceIdentifier $watchId
          $watcher.EnableRaisingEvents = $true
        }
        $process = [Diagnostics.Process]::Start($start)
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(45000)) { $process.Kill(); throw 'Runtime probe timed out.' }
        $output = $stdout.Result.Trim()
        $detail = $stderr.Result.Trim()
        if ($scenario.unsupported) {
          if ($process.ExitCode -ne 2 -or $detail -notmatch 'Windows PowerShell 5\.0 or later is required') { throw 'Unsupported PowerShell version was not rejected by the version gate.' }
        } elseif ($scenario.constrained) {
          if ($process.ExitCode -eq 0 -or $output -eq 'NUWAX_INSTALL_RUNTIME_OK') { throw 'Constrained runtime was incorrectly accepted.' }
        } elseif ($process.ExitCode -ne 0 -or $output -ne 'NUWAX_INSTALL_RUNTIME_OK') {
          throw ('Runtime failed for ' + $hostDirectory + '/' + $scenario.name + ' exit=' + $process.ExitCode + ' stdout=' + $output + ' stderr=' + $detail)
        }
        if ($watcher) {
          $events = @(Get-Event -SourceIdentifier $watchId -ErrorAction SilentlyContinue)
          if ($events.Count -eq 0) { throw 'No temporary file creations observed.' }
          foreach ($event in $events) {
            if ($event.SourceEventArgs.FullPath.Length -ge 260) { throw 'Runtime probe exceeds legacy MAX_PATH.' }
          }
        }
        $leftovers = @([IO.Directory]::GetFiles($scenario.temp) | Where-Object { [IO.Path]::GetFileName($_) -ne 'System.dll' })
        if ($leftovers.Count -ne 0) { throw 'Runtime probe leaked temporary files.' }
        Write-Output ('PASS host=' + $hostDirectory + ' scenario=' + $scenario.name)
      } finally {
        if ($process) { $process.Dispose() }
        if ($watcher) {
          Unregister-Event -SourceIdentifier $watchId
          Remove-Event -SourceIdentifier $watchId -ErrorAction SilentlyContinue
          $watcher.Dispose()
        }
      }
    }
  }
} finally {
  [IO.Directory]::Delete($root, $true)
}
