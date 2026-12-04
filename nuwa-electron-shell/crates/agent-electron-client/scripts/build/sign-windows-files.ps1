param(
  [Parameter(Mandatory=$true)][string]$FilesJson,
  [Parameter(Mandatory=$true)][string]$SignTool,
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$plan = Get-Content -LiteralPath $FilesJson -Raw -Encoding UTF8 | ConvertFrom-Json
$timestamp = if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.sectigo.com' }
$sha1 = if ($env:WINDOWS_CERTIFICATE_SHA1) { $env:WINDOWS_CERTIFICATE_SHA1 } else { $env:CS_CERT_SHA1 }
$certPath = if ($env:WINDOWS_CERTIFICATE_PATH) { $env:WINDOWS_CERTIFICATE_PATH } else { $env:CS_CERT_PATH }
$password = if ($env:WINDOWS_CERTIFICATE_PASSWORD) { $env:WINDOWS_CERTIFICATE_PASSWORD } else { $env:CS_CERT_PASSWORD }
$scratch = Split-Path -Parent $FilesJson

function Write-SignedFile([string]$file, [bool]$requireProductSigner) {
  $arguments = @('sign', '/fd', 'sha256', '/tr', $timestamp, '/td', 'sha256')
  if ($sha1) { $arguments += @('/sha1', $sha1) }
  elseif ($certPath) {
    $arguments += @('/f', $certPath)
    if ($password) { $arguments += @('/p', $password) }
  } else { throw 'A Windows signing certificate is required' }
  $staged = Join-Path $scratch ('candidate' + [System.IO.Path]::GetExtension($file))
  $backup = Join-Path $scratch 'original.bak'
  try {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
      # SignTool can write a signature before its timestamp request fails.
      # Keep the original intact until the new signature has passed verification.
      Copy-Item -LiteralPath $file -Destination $staged -Force
      $ErrorActionPreference = 'Continue'
      try {
        $messages = & $SignTool @arguments $staged 2>&1
        $exitCode = $LASTEXITCODE
      } finally { $ErrorActionPreference = 'Stop' }
      if ($exitCode -eq 0) {
        $signature = Get-AuthenticodeSignature -LiteralPath $staged
        if ($signature.Status -ne 'Valid') { throw "Invalid new signature ($($signature.Status)): $file" }
        if (!$signature.TimeStamperCertificate) { throw "Missing signing timestamp: $file" }
        if ($requireProductSigner -and $sha1 -and $signature.SignerCertificate.Thumbprint -ne $sha1) {
          throw "Unexpected product signer: $file"
        }
        [System.IO.File]::Replace($staged, $file, $backup)
        return $signature
      }
      if ($attempt -eq 3 -or ($messages -join "`n") -notmatch '(?i)timestamp server|0x80072ee2|0x80072efd') {
        $messages | Out-Host
        throw "Signing failed: $file"
      }
      Write-Host "[sign] Timestamp request failed for $file. Retrying ($attempt/2)."
      Start-Sleep -Seconds (2 * $attempt)
    }
  } finally {
    Remove-Item -LiteralPath $staged,$backup -Force -ErrorAction SilentlyContinue
  }
}

$count = 0
foreach ($file in $plan.files) {
  if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing code file: $file" }
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $requireProductSigner = $plan.force -contains $file
  $alreadyProductSigned = $sha1 -and $signature.Status -eq 'Valid' -and
    $signature.SignerCertificate.Thumbprint -eq $sha1 -and $signature.TimeStamperCertificate
  if (!$VerifyOnly -and ($signature.Status -eq 'NotSigned' -or ($requireProductSigner -and !$alreadyProductSigned))) {
    $signature = Write-SignedFile $file $requireProductSigner
  }
  # Preserve trusted vendor signatures; never replace a corrupt/untrusted one
  # simply to hide a verification failure.
  if ($signature.Status -ne 'Valid') { throw "Invalid signature ($($signature.Status)): $file" }
  if ($requireProductSigner) {
    if (!$signature.TimeStamperCertificate) { throw "Missing signing timestamp: $file" }
    if ($sha1 -and $signature.SignerCertificate.Thumbprint -ne $sha1) { throw "Unexpected product signer: $file" }
    & $SignTool verify /pa /all $file | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "signtool verification failed: $file" }
  }
  $count++
  if (!$VerifyOnly -and $count % 25 -eq 0) { Write-Host "[sign] Batch checked $count/$($plan.files.Count)" }
}
Write-Host "Verified $count packaged code signatures."
