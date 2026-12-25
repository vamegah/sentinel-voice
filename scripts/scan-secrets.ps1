# Secret scan over every tracked file (T-025). ASCII only; runs on Windows PowerShell 5.1 and PowerShell 7
# (Linux CI). Patterns come from .kiro/policies/release-policy.json secretContentPatterns, so the local
# release check and CI use the same list. Exit 0 when clean, 1 when a pattern matches, 2 on error.
# Prints file paths and pattern reasons only, never the matched text.
$ErrorActionPreference = 'Stop'
try {
  $root = Split-Path -Parent $PSScriptRoot
  Set-Location -LiteralPath $root
  $policy = Get-Content -Raw -LiteralPath (Join-Path $root '.kiro/policies/release-policy.json') | ConvertFrom-Json
  $files = @(& git -c core.quotepath=false ls-files)
  if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }
  $findings = @()
  foreach ($file in $files) {
    if ($file -eq '.kiro/policies/release-policy.json') { continue }
    $full = Join-Path $root $file
    if (!(Test-Path -LiteralPath $full -PathType Leaf)) { continue }
    # FileInfo, not Get-Item: on Linux, Get-Item hides dotfiles such as .env.example unless -Force is given.
    if (([IO.FileInfo]::new($full)).Length -gt 5242880) { continue }
    $text = [IO.File]::ReadAllText($full)
    foreach ($rule in @($policy.secretContentPatterns)) {
      if ($text -match $rule.pattern) { $findings += "$file : $($rule.reason)" }
    }
  }
  if ($findings.Count -gt 0) {
    [Console]::Error.WriteLine("[secrets] FOUND possible secrets:`n" + ($findings -join "`n"))
    if ($env:GITHUB_ACTIONS -eq 'true') {
      # Annotations are visible on the run page; they carry the file path and reason only.
      foreach ($finding in $findings) { Write-Output "::error title=secret scan::$finding" }
    }
    exit 1
  }
  Write-Output "[secrets] $($files.Count) tracked files scanned, no matches"
  exit 0
} catch {
  [Console]::Error.WriteLine("[secrets] ERROR: $($_.Exception.Message)")
  if ($env:GITHUB_ACTIONS -eq 'true') { Write-Output "::error title=secret scan error::$($_.Exception.Message)" }
  exit 2
}
