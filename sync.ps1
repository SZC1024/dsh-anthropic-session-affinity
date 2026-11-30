<#
.SYNOPSIS
    Commit, tag, and push the Anthropic session affinity DSH plugin.

.DESCRIPTION
    Runs the release flow for this repository:
      1. Verify the working tree has something to commit (or --AllowEmpty).
      2. Run the test suite before anything is pushed.
      3. Bump the version in package.json and commit.
      4. Create an annotated tag and push both main and the tag.
      5. Print the install spec for the other machine.

    Nothing is pushed unless the tests pass.

.PARAMETER Version
    New version, for example 1.0.1. When omitted, the patch number is bumped
    from the current package.json version.

.PARAMETER Message
    Commit message. Defaults to "Release v<version>".

.PARAMETER AllowEmpty
    Allow releasing without any file changes.

.PARAMETER NoTag
    Commit and push only; skip the version bump and tag.

.PARAMETER DryRun
    Show what would happen and change nothing.

.EXAMPLE
    .\sync.ps1
    Bump to the next patch version, test, commit, tag, and push.

.EXAMPLE
    .\sync.ps1 -Version 1.2.0 -Message "Add retry handling"

.EXAMPLE
    .\sync.ps1 -NoTag -Message "Fix typo in README"
#>
[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string] $Version,

    [string] $Message,

    [switch] $AllowEmpty,

    [switch] $NoTag,

    [switch] $DryRun
)

$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
$packageJson = Join-Path $repoRoot 'package.json'

function Write-Step([string] $text) {
    Write-Host ''
    Write-Host "==> $text" -ForegroundColor Cyan
}

function Write-Ok([string] $text) {
    Write-Host "    $text" -ForegroundColor Green
}

function Write-Warn([string] $text) {
    Write-Host "    $text" -ForegroundColor Yellow
}

function Invoke-Git {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]] $GitArgs)

    # Merge stderr into stdout, and treat only the exit code as failure:
    # native tools write harmless warnings (for example CRLF notices) to stderr,
    # and $ErrorActionPreference='Stop' would otherwise turn them into fatal errors.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & git -C $repoRoot @GitArgs 2>&1
        $exit = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previous
    }

    if ($exit -ne 0) {
        $joined = $GitArgs -join ' '
        $text = ($output | ForEach-Object { "$_" }) -join "`n"
        throw "git $joined failed (exit $exit):`n$text"
    }
    return $output
}

# Run git and return its combined output plus exit code without ever throwing.
# Used for read-only probes where a non-zero exit is a normal answer.
# Warnings are filtered out: native tools write them to stderr, and a merged
# stream would otherwise make them look like results.
function Invoke-GitProbe {
    param([Parameter(ValueFromRemainingArguments = $true)][string[]] $GitArgs)

    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & git -C $repoRoot @GitArgs 2>&1
        $exit = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previous
    }

    $clean = @($output |
        ForEach-Object { "$_" } |
        Where-Object { $_ -notmatch '^(warning|hint):' })
    return [pscustomobject]@{
        ExitCode = $exit
        Output   = $clean
    }
}

# ---------------------------------------------------------------- preconditions
if (-not (Test-Path $packageJson)) {
    throw "package.json not found at $packageJson"
}

Push-Location $repoRoot
try {
    Write-Step 'Checking repository state'

    $insideRepo = & git rev-parse --is-inside-work-tree 2>$null
    if ($LASTEXITCODE -ne 0 -or $insideRepo.Trim() -ne 'true') {
        throw "Not a Git repository: $repoRoot"
    }

    $branchProbe = Invoke-GitProbe rev-parse --abbrev-ref HEAD
    if ($branchProbe.ExitCode -ne 0) {
        throw "Cannot read the current branch:`n$($branchProbe.Output -join "`n")"
    }
    $branch = $branchProbe.Output[0].Trim()
    if ($branch -eq 'HEAD') {
        throw 'Detached HEAD; check out a branch first.'
    }
    Write-Ok "branch: $branch"

    $remoteProbe = Invoke-GitProbe remote get-url origin
    if ($remoteProbe.ExitCode -ne 0) {
        throw 'No "origin" remote configured. Add one with: git remote add origin <url>'
    }
    $remoteUrl = $remoteProbe.Output[0].Trim()
    Write-Ok "remote: $remoteUrl"

    # Unmerged changes would be silently left behind by a plain commit.
    $conflictProbe = Invoke-GitProbe diff --name-only --diff-filter=U
    $conflicted = @($conflictProbe.Output | Where-Object { $_ -ne '' })
    if ($conflicted.Count -gt 0) {
        throw "Resolve merge conflicts first:`n$($conflicted -join "`n")"
    }

    $statusProbe = Invoke-GitProbe status --porcelain
    if ($statusProbe.ExitCode -ne 0) {
        throw "Cannot read the working tree status:`n$($statusProbe.Output -join "`n")"
    }
    $dirty = @($statusProbe.Output | Where-Object { $_ -ne '' })
    $hasChanges = $dirty.Count -gt 0

    if (-not $hasChanges -and -not $AllowEmpty) {
        throw 'Nothing to commit. Use -AllowEmpty to release without file changes.'
    }

    if ($hasChanges) {
        Write-Ok "$($dirty.Count) path(s) changed"
    }

    # ------------------------------------------------------------- tests
    Write-Step 'Running tests (nothing is pushed if these fail)'
    $testFile = Join-Path $repoRoot 'index.test.mjs'
    if (Test-Path $testFile) {
        $previous = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $testOutput = & node --test $testFile 2>&1
            $testExit = $LASTEXITCODE
        }
        finally {
            $ErrorActionPreference = $previous
        }
        # node --test prefixes its summary lines with a non-ASCII info marker.
        $summary = @($testOutput | Where-Object { $_ -match '\b(pass|fail)\s+(\d+)' })
        foreach ($line in $summary) { Write-Ok $line.Trim() }
        if ($testExit -ne 0) {
            $testOutput | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
            throw 'Tests failed; aborting the release.'
        }
        if ($summary.Count -eq 0) {
            Write-Warn 'Tests exited 0 but printed no summary; review the output above.'
        }
    } else {
        Write-Warn "No index.test.mjs found; skipping tests."
    }

    # ------------------------------------------------------- version choice
    $manifest = Get-Content $packageJson -Raw | ConvertFrom-Json
    $currentVersion = [string] $manifest.version
    if ([string]::IsNullOrWhiteSpace($currentVersion)) {
        throw 'package.json declares no version.'
    }

    $targetVersion = $null
    if (-not $NoTag) {
        if ($Version) {
            $targetVersion = $Version
        } else {
            $parts = $currentVersion.Split('.')
            $targetVersion = "$($parts[0]).$($parts[1]).$([int]$parts[2] + 1)"
        }
        Write-Ok "version: $currentVersion -> $targetVersion"
    }

    # ------------------------------------------------------------ dry run
    if ($DryRun) {
        Write-Step 'Dry run; stopping before any write or push'
        if ($targetVersion) { Write-Ok "would commit, tag v$targetVersion, and push" }
        else { Write-Ok 'would commit and push' }
        return
    }

    # ------------------------------------------------------------- commit
    Write-Step 'Committing'
    if ($targetVersion) {
        # Rewrite only the version line so formatting and key order survive.
        $raw = Get-Content $packageJson -Raw
        $pattern = '("version"\s*:\s*")' + [regex]::Escape($currentVersion) + '(")'
        $updated = [regex]::Replace($raw, $pattern, ('${1}' + $targetVersion + '${2}'), 1)
        if ($updated -eq $raw) {
            throw "Could not rewrite the version field in package.json."
        }
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($packageJson, $updated, $utf8NoBom)
        Write-Ok "package.json version is now $targetVersion"
    }

    if (-not $Message) {
        if ($targetVersion) { $Message = "Release v$targetVersion" } else { $Message = 'Update plugin' }
    }

    Invoke-Git add -A | Out-Null
    Invoke-Git commit -m $Message | Out-Null
    $headProbe = Invoke-GitProbe rev-parse --short HEAD
    $shortSha = $headProbe.Output[0].Trim()
    Write-Ok "commit $shortSha"

    # --------------------------------------------------------------- tag
    if ($targetVersion) {
        Write-Step "Tagging v$targetVersion"
        $tagName = "v$targetVersion"
        $existing = Invoke-GitProbe tag -l $tagName
        if (@($existing.Output | Where-Object { $_ -ne '' }).Count -gt 0) {
            throw "Tag $tagName already exists locally. Pick another version or delete it."
        }
        Invoke-Git tag -a $tagName -m "Release $tagName" | Out-Null
        Write-Ok "tag $tagName"
    }

    # -------------------------------------------------------------- push
    Write-Step 'Pushing'
    if ($targetVersion) {
        Invoke-Git push origin $branch --tags | Out-Null
    } else {
        Invoke-Git push origin $branch | Out-Null
    }
    Write-Ok 'pushed'

    # ------------------------------------------------------------- report
    $fullShaProbe = Invoke-GitProbe rev-parse HEAD
    $fullSha = $fullShaProbe.Output[0].Trim()
    Write-Step 'Done'
    if ($targetVersion) {
        Write-Host ''
        Write-Host '  Install on the other machine:' -ForegroundColor White
        Write-Host ''
        Write-Host "    github:SZC1024/dsh-anthropic-session-affinity#v$targetVersion" -ForegroundColor Yellow
        Write-Host ''
        Write-Host '  Pin to the exact commit instead:' -ForegroundColor White
        Write-Host ''
        Write-Host "    github:SZC1024/dsh-anthropic-session-affinity#$fullSha" -ForegroundColor Gray
        Write-Host ''
    } else {
        Write-Host "  Pushed $shortSha to $branch" -ForegroundColor White
    }
}
finally {
    Pop-Location
}
