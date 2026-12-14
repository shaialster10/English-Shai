#Requires -Version 5.1
<#
.SYNOPSIS
  Lists what to move from this PC to a new one, and can copy it to one folder.

.DESCRIPTION
  Without -Copy the script only reads. It prints a report and saves it as
  migration-report.txt next to this script.

  With -Copy it also copies what is needed into one folder (default:
  Desktop\migration-export) that you can move on a USB drive or OneDrive.

  Never copied: .credentials.json, the .ssh folder, .env files, login and
  token files. Secret-looking values in MCP settings and settings.json are
  replaced with REDACTED-re-enter-on-new-PC. Repositories that are clean and
  pushed are not copied: git\clone-repos.ps1 clones them again.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\migration-check.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\migration-check.ps1 -Copy
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\migration-check.ps1 -Copy -Destination E:\migration-export
#>
[CmdletBinding()]
param(
    [switch]$Copy,
    [string]$Destination,
    [switch]$SkipRepos,
    [string[]]$SearchRoots,
    [int]$MaxDepth = 7,
    [string]$HomeDir = $HOME,
    [string]$AppDataDir = $env:APPDATA,
    [string]$LocalAppDataDir = $env:LOCALAPPDATA
)

$ErrorActionPreference = 'Continue'
$Sep = [IO.Path]::DirectorySeparatorChar

$Placeholder = 'REDACTED-re-enter-on-new-PC'
$SecretNameRx = '(?i)(key|token|secret|passw|pwd|auth|credential|cookie|session|bearer|private|cert)'
$KnownTokenRx = '(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_\-]{20,}|sk-[A-Za-z0-9_\-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|xox[abprs]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_\-]{30,}|glpat-[A-Za-z0-9_\-]{20,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)'
$GenericSecretRx = '(?i)(?:password|passwd|secret|api[_\-]?key|access[_\-]?token|auth[_\-]?token)["'']?\s*[:=]\s*["'']?(?!REDACTED)[^\s"'',]{8,}'
$SensitiveNameRx = '(?i)^(\.env(rc|\..+)?|\.?credentials\.json|id_(rsa|dsa|ecdsa|ed25519)(_sk)?|.+\.(pem|key|pfx|p12|ppk)|\.git-credentials|_?\.?netrc|\.npmrc|\.pypirc)$'
$EnvExampleRx = '(?i)^\.env\.(example|sample|template|dist|defaults)$'

# Folders never searched for repositories or .env files.
$SkipDirNames = @('node_modules', '.git', '.venv', 'venv', '__pycache__', '.cache', '.npm', '.nuget',
    '.gradle', '.m2', '.cargo', '.rustup', '.vscode', '.vscode-insiders', '.cursor', '.claude',
    'AppData', '$Recycle.Bin', 'System Volume Information', 'Windows', 'Program Files',
    'Program Files (x86)', 'ProgramData', '.next', 'site-packages', '.pyenv', '.conda',
    'anaconda3', 'miniconda3', '.android', '.dotnet', '.local', 'scoop', 'migration-export')

# ---------------------------------------------------------------- helpers

$script:Report = New-Object System.Collections.Generic.List[string]
$script:Plan = New-Object System.Collections.Generic.List[string]
$script:CopyErrors = New-Object System.Collections.Generic.List[string]
$script:SkippedSensitive = New-Object System.Collections.Generic.List[string]
$script:CopiedFiles = 0
$script:CopiedBytes = [int64]0

function Say([string]$Text = '') { $script:Report.Add($Text); Write-Host $Text }
function Section([string]$Title) { Say ''; Say ('=' * 72); Say $Title; Say ('=' * 72) }

function Join-P { [IO.Path]::Combine([string[]]$args) }

function Format-Size([double]$Bytes) {
    if ($Bytes -ge 1GB) { return ('{0:N1} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N1} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N0} KB' -f ($Bytes / 1KB)) }
    return ('{0} bytes' -f [int64]$Bytes)
}

function Get-FileLine([string]$Path) {
    $fi = New-Object IO.FileInfo $Path
    return ('{0}, changed {1:yyyy-MM-dd}' -f (Format-Size $fi.Length), $fi.LastWriteTime)
}

function Test-IsLink([string]$Dir) {
    try {
        $attr = [IO.File]::GetAttributes($Dir)
        if (($attr -band [IO.FileAttributes]::ReparsePoint) -eq 0) { return $false }
        # OneDrive folders are reparse points too; only skip real links.
        $item = Get-Item -LiteralPath $Dir -Force -ErrorAction Stop
        return ($item.LinkType -eq 'Junction' -or $item.LinkType -eq 'SymbolicLink')
    } catch { return $true }
}

function Get-TreeStats([string]$Dir) {
    $count = 0; $bytes = [int64]0
    $stack = New-Object System.Collections.Stack
    $stack.Push($Dir)
    while ($stack.Count -gt 0) {
        $d = $stack.Pop()
        try { foreach ($f in [IO.Directory]::GetFiles($d)) { $count++; try { $bytes += (New-Object IO.FileInfo $f).Length } catch {} } } catch {}
        try { foreach ($s in [IO.Directory]::GetDirectories($d)) { if (-not (Test-IsLink $s)) { $stack.Push($s) } } } catch {}
    }
    return @{ Files = $count; Bytes = $bytes }
}

function Test-SensitiveName([string]$Name) {
    return (($Name -match $SensitiveNameRx) -and -not ($Name -match $EnvExampleRx))
}

function Test-TokenLike([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) { return $false }
    if ($Value.StartsWith($Placeholder)) { return $false }
    if ($Value -cmatch ('^' + $KnownTokenRx)) { return $true }
    if ($Value.Length -ge 32 -and $Value -cmatch '^[A-Za-z0-9_\-\.\+=]+$' -and $Value -cmatch '[0-9]' -and
        $Value -cmatch '[a-z]' -and $Value -cmatch '[A-Z]') { return $true }
    if ($Value -cmatch '^[0-9a-f]{32,}$') { return $true }
    return $false
}

function Test-FileLooksSecret([string]$Path) {
    try { $text = [IO.File]::ReadAllText($Path) } catch { return $false }
    return (($text -cmatch $KnownTokenRx) -or ($text -match $GenericSecretRx))
}

function Remove-UrlSecrets([string]$Url) {
    if ([string]::IsNullOrEmpty($Url)) { return $Url }
    $u = $Url -replace '^([a-zA-Z][a-zA-Z0-9+.\-]*://)[^/@\s]+@', '$1'
    $u = [regex]::Replace($u, '([?&])([^=&#]+)=([^&#]*)', {
            param($m)
            if ($m.Groups[2].Value -match $SecretNameRx -or (Test-TokenLike $m.Groups[3].Value)) {
                return $m.Groups[1].Value + $m.Groups[2].Value + '=' + $Placeholder
            }
            return $m.Value
        })
    return $u
}

# JSON -> ordered dictionaries and arrays, the same on Windows PowerShell 5.1 and PowerShell 7.
function ConvertTo-Plain($o) {
    if ($null -eq $o) { return $null }
    if ($o -is [string]) { return $o }
    if ($o -is [System.Collections.IDictionary]) {
        $h = New-Object System.Collections.Specialized.OrderedDictionary
        foreach ($k in @($o.Keys)) { $h.Add([string]$k, (ConvertTo-Plain $o[$k])) }
        return $h
    }
    if ($o -is [System.Management.Automation.PSCustomObject]) {
        $h = New-Object System.Collections.Specialized.OrderedDictionary
        foreach ($p in $o.PSObject.Properties) { $h.Add([string]$p.Name, (ConvertTo-Plain $p.Value)) }
        return $h
    }
    if ($o -is [System.Collections.IEnumerable]) {
        $list = New-Object System.Collections.ArrayList
        foreach ($i in $o) { [void]$list.Add((ConvertTo-Plain $i)) }
        return , ($list.ToArray())
    }
    return $o
}

function Read-JsonFile([string]$Path) {
    $text = [IO.File]::ReadAllText($Path)
    if ($PSVersionTable.PSVersion.Major -ge 6) {
        return (ConvertTo-Plain ($text | ConvertFrom-Json -AsHashtable -ErrorAction Stop))
    }
    try {
        return (ConvertTo-Plain ($text | ConvertFrom-Json -ErrorAction Stop))
    } catch {
        # Windows PowerShell 5.1 fails on keys that differ only in case; this reader does not.
        Add-Type -AssemblyName System.Web.Extensions
        $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
        $ser.MaxJsonLength = [int]::MaxValue
        $ser.RecursionLimit = 1000
        return (ConvertTo-Plain ($ser.DeserializeObject($text)))
    }
}

function Write-TextFile([string]$Path, [string]$Text, [switch]$Bom) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($Bom.IsPresent)))
    $script:CopiedFiles++
    $script:CopiedBytes += (New-Object IO.FileInfo $Path).Length
}

function Copy-OneFile([string]$Src, [string]$Dst) {
    try {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Dst))
        [IO.File]::Copy($Src, $Dst, $true)
        $script:CopiedFiles++
        $script:CopiedBytes += (New-Object IO.FileInfo $Dst).Length
    } catch { $script:CopyErrors.Add("$Src : $($_.Exception.Message)") }
}

function Copy-Tree([string]$Src, [string]$Dst, [bool]$SkipSensitive = $true) {
    $stack = New-Object System.Collections.Stack
    $stack.Push($Src)
    while ($stack.Count -gt 0) {
        $d = $stack.Pop()
        $rel = $d.Substring($Src.Length).TrimStart('\', '/')
        $target = if ($rel) { Join-P $Dst $rel } else { $Dst }
        [void][IO.Directory]::CreateDirectory($target)
        try { $files = [IO.Directory]::GetFiles($d) } catch { $script:CopyErrors.Add("$d : $($_.Exception.Message)"); continue }
        foreach ($f in $files) {
            $name = [IO.Path]::GetFileName($f)
            if ($SkipSensitive -and (Test-SensitiveName $name)) { $script:SkippedSensitive.Add($f); continue }
            Copy-OneFile $f (Join-P $target $name)
        }
        try { foreach ($s in [IO.Directory]::GetDirectories($d)) { if (-not (Test-IsLink $s)) { $stack.Push($s) } } } catch {}
    }
}

function Get-RelPath([string]$Rel) { return $Rel.Replace('/', $Sep) }

# Each Add-* call lists an item in the plan; with -Copy it also copies it.
function Add-CopyFile([string]$Src, [string]$Rel) {
    $Rel = Get-RelPath $Rel
    $script:Plan.Add($Rel)
    if ($Copy) { Copy-OneFile $Src (Join-P $script:Dest $Rel) }
}
function Add-CopyDir([string]$Src, [string]$Rel) {
    $Rel = Get-RelPath $Rel
    $script:Plan.Add($Rel + $Sep)
    if ($Copy) { Copy-Tree $Src (Join-P $script:Dest $Rel) $true }
}
function Add-CopyText([string]$Text, [string]$Rel, [switch]$Bom) {
    $Rel = Get-RelPath $Rel
    $script:Plan.Add($Rel)
    if ($Copy) { Write-TextFile (Join-P $script:Dest $Rel) $Text -Bom:$Bom }
}

function ConvertTo-JsonText($Obj) { return (ConvertTo-Json -InputObject $Obj -Depth 50) }

# ---------------------------------------------------------------- MCP redaction

function Protect-Args($ArgList, $Notes) {
    $out = New-Object System.Collections.ArrayList
    $afterSecretFlag = $null
    $i = -1
    foreach ($a in @($ArgList)) {
        $i++
        $s = [string]$a
        if ($afterSecretFlag -and -not $s.StartsWith('-')) {
            [void]$out.Add($Placeholder); $Notes.Add("args[$i] (after $afterSecretFlag)"); $afterSecretFlag = $null; continue
        }
        $afterSecretFlag = $null
        $m = [regex]::Match($s, '^(--?[A-Za-z0-9_\-]+|[A-Za-z_][A-Za-z0-9_]*)=(.+)$')
        if ($m.Success -and $m.Groups[1].Value -match $SecretNameRx) {
            [void]$out.Add($m.Groups[1].Value + '=' + $Placeholder); $Notes.Add("args[$i] ($($m.Groups[1].Value))"); continue
        }
        if ($s -match '^--?[A-Za-z0-9_\-]+$' -and $s -match $SecretNameRx) { $afterSecretFlag = $s; [void]$out.Add($s); continue }
        if ($s -match '^[a-zA-Z][a-zA-Z0-9+.\-]*://') {
            $clean = Remove-UrlSecrets $s
            if ($clean -ne $s) { $Notes.Add("args[$i] (URL)") }
            [void]$out.Add($clean); continue
        }
        if (Test-TokenLike $s) { [void]$out.Add($Placeholder); $Notes.Add("args[$i]"); continue }
        [void]$out.Add($s)
    }
    return , ($out.ToArray())
}

function Protect-McpServer($Srv, $Notes) {
    if (-not ($Srv -is [System.Collections.IDictionary])) { return }
    foreach ($field in @('env', 'headers')) {
        if ($Srv.Contains($field) -and $Srv[$field] -is [System.Collections.IDictionary]) {
            $d = $Srv[$field]
            foreach ($k in @($d.Keys)) {
                $v = [string]$d[$k]
                if ($v -eq '' -or $v -match '^\s*(Bearer\s+)?\$\{[^}]+\}\s*$') { continue }  # ${VAR} references are not secrets
                if ($field -eq 'headers' -or $k -match $SecretNameRx -or (Test-TokenLike $v)) {
                    $d[$k] = $Placeholder; $Notes.Add("$field.$k")
                }
            }
        }
    }
    if ($Srv.Contains('args') -and $null -ne $Srv['args']) { $Srv['args'] = Protect-Args $Srv['args'] $Notes }
    if ($Srv.Contains('url')) {
        $clean = Remove-UrlSecrets ([string]$Srv['url'])
        if ($clean -ne [string]$Srv['url']) { $Srv['url'] = $clean; $Notes.Add('url') }
    }
}

# Hides secrets in every server of $Servers and prints one line per server. Returns how many servers.
function Show-McpServers($Servers, [string]$Indent) {
    $n = 0
    foreach ($name in @($Servers.Keys)) {
        $n++
        $srv = $Servers[$name]
        $notes = New-Object System.Collections.Generic.List[string]
        Protect-McpServer $srv $notes
        $desc = ''
        if ($srv -is [System.Collections.IDictionary]) {
            if ($srv.Contains('url')) {
                $hostName = [string]$srv['url']
                try { $hostName = ([Uri]$hostName).Host } catch {}
                $desc = "url: $hostName"
            } elseif ($srv.Contains('command')) {
                $parts = @([string]$srv['command'])
                if ($srv.Contains('args') -and $null -ne $srv['args']) { $parts += @($srv['args'] | ForEach-Object { [string]$_ }) }
                $desc = 'command: ' + ($parts -join ' ')
            }
            if ($srv.Contains('type')) { $desc = "[$($srv['type'])] $desc" }
        }
        if ($desc.Length -gt 140) { $desc = $desc.Substring(0, 137) + '...' }
        Say "$Indent- $name   $desc"
        if ($notes.Count -gt 0) { Say "$Indent    secret values hidden in the copy: $($notes -join ', ')" }
    }
    return $n
}

# ---------------------------------------------------------------- git

function Invoke-Git([string]$Repo, [string[]]$GitArgs) {
    $out = & git -c core.quotepath=off -c 'safe.directory=*' -C $Repo @GitArgs 2>$null
    $script:GitExit = $LASTEXITCODE
    $lines = @($out | Where-Object { $null -ne $_ -and "$_" -ne '' } | ForEach-Object { "$_" })
    return , $lines
}

function Get-RepoInfo([string]$Repo) {
    $info = [pscustomobject]@{
        Path = $Repo; Branch = ''; Changed = 0; Untracked = 0; Unpushed = 0; UnpushedBranches = @()
        Stashes = 0; Remotes = @(); Error = ''; Reasons = @(); TokenInUrl = $false
    }
    $status = Invoke-Git $Repo @('status', '--porcelain=v1', '--untracked-files=normal')
    if ($script:GitExit -ne 0) { $info.Error = 'git could not read this repository'; $info.Reasons = @($info.Error); return $info }
    $info.Changed = @($status | Where-Object { -not $_.StartsWith('??') }).Count
    $info.Untracked = @($status | Where-Object { $_.StartsWith('??') }).Count
    $b = Invoke-Git $Repo @('rev-parse', '--abbrev-ref', 'HEAD')
    $info.Branch = if ($script:GitExit -eq 0 -and $b.Count -gt 0) { $b[0] } else { '(no commits yet)' }

    $remotes = @()
    foreach ($r in (Invoke-Git $Repo @('remote'))) {
        $url = @(Invoke-Git $Repo @('remote', 'get-url', $r))
        $raw = if ($url.Count -gt 0) { $url[0] } else { '' }
        $clean = Remove-UrlSecrets $raw
        if ($clean -ne $raw) { $info.TokenInUrl = $true }
        $remotes += [pscustomobject]@{ Name = $r; Url = $clean }
    }
    $info.Remotes = $remotes

    $refs = Invoke-Git $Repo @('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    $branches = @()
    $total = 0
    if ($remotes.Count -gt 0) {
        foreach ($ref in $refs) {
            $c = Invoke-Git $Repo @('rev-list', '--count', $ref, '--not', '--remotes')
            $n = 0
            if ($c.Count -gt 0) { [void][int]::TryParse($c[0], [ref]$n) }
            if ($n -gt 0) { $branches += "$ref`: $n" }
        }
        $c = Invoke-Git $Repo @('rev-list', '--count', '--branches', '--not', '--remotes')
        if ($c.Count -gt 0) { [void][int]::TryParse($c[0], [ref]$total) }
    }
    $info.Unpushed = $total
    $info.UnpushedBranches = $branches
    $info.Stashes = (Invoke-Git $Repo @('stash', 'list')).Count

    $reasons = @()
    if ($remotes.Count -eq 0) { $reasons += 'no remote: this repository exists only on this PC' }
    if ($info.Changed -gt 0) { $reasons += "$($info.Changed) changed files not committed" }
    if ($info.Untracked -gt 0) { $reasons += "$($info.Untracked) new files not added to git (untracked)" }
    if ($info.Unpushed -gt 0) { $reasons += "$($info.Unpushed) commits not pushed ($($branches -join ', '))" }
    if ($info.Stashes -gt 0) { $reasons += "$($info.Stashes) stash entries (git stash list)" }
    if ($info.Branch -eq 'HEAD') { $reasons += 'detached HEAD: you are not on a branch' }
    $info.Reasons = $reasons
    return $info
}

function Get-SafeName([string]$Path) {
    $p = $Path
    if ($p.StartsWith($HomeDir, [StringComparison]::OrdinalIgnoreCase)) { $p = $p.Substring($HomeDir.Length) }
    $p = ($p -replace '[\\/:]+', '__').Trim('_')
    if (-not $p) { $p = 'repo' }
    if ($p.Length -gt 80) { $p = $p.Substring($p.Length - 80) }
    return $p
}

function Copy-Repo($Info) {
    $dst = Join-P $script:Dest 'repos' (Get-SafeName $Info.Path)
    $gitPath = Join-P $Info.Path '.git'
    if ([IO.Directory]::Exists($gitPath)) {
        Copy-Tree $gitPath (Join-P $dst '.git') $false
    } else {
        Copy-OneFile $gitPath (Join-P $dst '.git')
        Say "       [i] .git here is a file (worktree or submodule); the copy may need its main repository."
    }
    $raw = (& git -c core.quotepath=off -c 'safe.directory=*' -C $Info.Path ls-files -co --exclude-standard -z 2>$null) -join "`n"
    foreach ($rel in $raw.Split([char]0)) {
        if (-not $rel -or $rel.EndsWith('/')) { continue }
        $src = Join-P $Info.Path (Get-RelPath $rel)
        if (-not [IO.File]::Exists($src)) { continue }
        if (Test-SensitiveName ([IO.Path]::GetFileName($src))) { $script:SkippedSensitive.Add($src); continue }
        Copy-OneFile $src (Join-P $dst (Get-RelPath $rel))
    }
    if ($Info.TokenInUrl) {
        foreach ($r in $Info.Remotes) { & git -C $dst remote set-url $r.Name $r.Url 2>$null }
    }
    return $dst
}

# ---------------------------------------------------------------- start

$prevOutEnc = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

try {
    if (-not $Destination) {
        $desk = [Environment]::GetFolderPath('Desktop')
        if (-not $desk) { $desk = $HomeDir }
        $Destination = Join-P $desk 'migration-export'
    }
    $script:Dest = [IO.Path]::GetFullPath($Destination)

    if ($Copy) {
        if ([IO.Directory]::Exists($script:Dest) -and @([IO.Directory]::GetFileSystemEntries($script:Dest)).Count -gt 0) {
            Write-Host "The folder $($script:Dest) already has files in it. Choose a new or empty folder with -Destination." -ForegroundColor Red
            exit 1
        }
        [void][IO.Directory]::CreateDirectory($script:Dest)
    }

    Say "Migration check - $env:COMPUTERNAME - $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
    Say "User folder: $HomeDir"
    if ($Copy) { Say "Mode: COPY to $($script:Dest)" } else { Say 'Mode: check only (nothing is copied or changed)' }
    Say 'Legend: [OK] found   [--] not found   [!!] needs your attention   [i] note'

    # ============================================================ 1. ~/.claude
    Section '1. Claude Code settings (~/.claude)'
    $ClaudeDir = Join-P $HomeDir '.claude'
    if ($env:CLAUDE_CONFIG_DIR) {
        Say "[i] CLAUDE_CONFIG_DIR is set, so Claude Code keeps its settings in: $($env:CLAUDE_CONFIG_DIR)"
        $ClaudeDir = $env:CLAUDE_CONFIG_DIR
    }
    $referenced = @()
    if (-not [IO.Directory]::Exists($ClaudeDir)) {
        Say "[--] $ClaudeDir - folder not found"
    } else {
        Say "Folder: $ClaudeDir"

        $f = Join-P $ClaudeDir 'settings.json'
        if ([IO.File]::Exists($f)) {
            Say "[OK] settings.json  ($(Get-FileLine $f))"
            $settings = $null
            try { $settings = Read-JsonFile $f } catch { Say '     [!!] could not be read as JSON' }
            $redacted = $false
            if ($settings -is [System.Collections.IDictionary]) {
                Say "     sections: $(@($settings.Keys) -join ', ')"
                if ($settings.Contains('env') -and $settings['env'] -is [System.Collections.IDictionary]) {
                    $envObj = $settings['env']
                    Say "     env variables: $(@($envObj.Keys) -join ', ')"
                    $hidden = @()
                    foreach ($k in @($envObj.Keys)) {
                        if ($k -match $SecretNameRx -or (Test-TokenLike ([string]$envObj[$k]))) { $envObj[$k] = $Placeholder; $hidden += $k }
                    }
                    if ($hidden.Count -gt 0) {
                        $redacted = $true
                        Say "     [!!] secret-looking env values: $($hidden -join ', ') - hidden in the copy, enter them again"
                    }
                }
            }
            if ($redacted) { Add-CopyText (ConvertTo-JsonText $settings) '.claude/settings.json' }
            elseif ($null -eq $settings -and (Test-FileLooksSecret $f)) { Say '     [!!] looks like it holds a secret - not copied; move it yourself' }
            else { Add-CopyFile $f '.claude/settings.json' }
            # Files under ~/.claude that settings.json uses (hook scripts, status line).
            $rawSettings = [IO.File]::ReadAllText($f)
            foreach ($m in [regex]::Matches($rawSettings, '\.claude[\\/]+([^\\/"''\s]+)')) { $referenced += $m.Groups[1].Value }
            $referenced = @($referenced | Select-Object -Unique)
        } else { Say '[--] settings.json - not found' }

        foreach ($name in @('CLAUDE.md', 'keybindings.json')) {
            $f = Join-P $ClaudeDir $name
            if ([IO.File]::Exists($f)) { Say "[OK] $name  ($(Get-FileLine $f))"; Add-CopyFile $f ".claude/$name" }
            else { Say "[--] $name - not found" }
        }

        foreach ($name in @('skills', 'agents', 'commands')) {
            $d = Join-P $ClaudeDir $name
            if (-not [IO.Directory]::Exists($d)) { Say "[--] $name\ - not found"; continue }
            $st = Get-TreeStats $d
            if ($st.Files -eq 0) { Say "[--] $name\ - folder exists but is empty"; continue }
            Say "[OK] $name\  ($($st.Files) files, $(Format-Size $st.Bytes))"
            foreach ($e in [IO.Directory]::GetFileSystemEntries($d)) { Say "       - $([IO.Path]::GetFileName($e))" }
            Add-CopyDir $d ".claude/$name"
        }

        $projDir = Join-P $ClaudeDir 'projects'
        $memCount = 0
        if ([IO.Directory]::Exists($projDir)) {
            foreach ($p in [IO.Directory]::GetDirectories($projDir)) {
                $mem = Join-P $p 'memory'
                if (-not [IO.Directory]::Exists($mem)) { continue }
                $st = Get-TreeStats $mem
                if ($st.Files -eq 0) { continue }
                if ($memCount -eq 0) { Say '[OK] memory folders in projects\:' }
                $memCount++
                $pname = [IO.Path]::GetFileName($p)
                Say "       - $pname\memory  ($($st.Files) files, $(Format-Size $st.Bytes))"
                Add-CopyDir $mem ".claude/projects/$pname/memory"
            }
        }
        if ($memCount -eq 0) { Say '[--] memory folders in projects\ - none found' }

        if ([IO.File]::Exists((Join-P $ClaudeDir '.credentials.json'))) {
            Say '[i]  .credentials.json found - NOT copied (sign in again on the new PC)'
        }

        $known = @('settings.json', 'CLAUDE.md', 'keybindings.json', 'skills', 'agents', 'commands', 'projects', '.credentials.json')
        $others = @()
        foreach ($e in [IO.Directory]::GetFileSystemEntries($ClaudeDir)) {
            $n = [IO.Path]::GetFileName($e)
            if ($known -contains $n) { continue }
            if ($referenced -contains $n -and -not (Test-SensitiveName $n)) {
                Say "[OK] $n - used by settings.json (hook or status line), will be copied"
                if ([IO.Directory]::Exists($e)) { Add-CopyDir $e ".claude/$n" } else { Add-CopyFile $e ".claude/$n" }
            } else { $others += $n }
        }
        if ($others.Count -gt 0) {
            Say "[i]  also in this folder, not copied (history, caches, plugins): $($others -join ', ')"
            if ($others -contains 'plugins') { Say '     plugins: install them again from Claude Code with /plugin' }
        }
    }

    # ============================================================ 2. MCP
    Section '2. MCP servers'
    $cjCandidates = @(Join-P $HomeDir '.claude.json')
    if ($env:CLAUDE_CONFIG_DIR) { $cjCandidates += (Join-P $env:CLAUDE_CONFIG_DIR '.claude.json') }
    $idx = 0
    foreach ($cj in $cjCandidates) {
        if (-not [IO.File]::Exists($cj)) { Say "[--] $cj - not found"; continue }
        $idx++
        Say "[OK] $cj"
        $j = $null
        try { $j = Read-JsonFile $cj } catch {}
        if (-not ($j -is [System.Collections.IDictionary])) { Say '     [!!] could not be read as JSON'; continue }
        $export = New-Object System.Collections.Specialized.OrderedDictionary
        $total = 0
        if ($j.Contains('mcpServers') -and $j['mcpServers'] -is [System.Collections.IDictionary] -and $j['mcpServers'].Count -gt 0) {
            Say '     mcpServers for all projects (user scope):'
            $total += Show-McpServers $j['mcpServers'] '       '
            $export['mcpServers'] = $j['mcpServers']
        } else { Say '     mcpServers for all projects: none' }
        $projExport = New-Object System.Collections.Specialized.OrderedDictionary
        if ($j.Contains('projects') -and $j['projects'] -is [System.Collections.IDictionary]) {
            foreach ($pk in @($j['projects'].Keys)) {
                $pv = $j['projects'][$pk]
                if (-not ($pv -is [System.Collections.IDictionary]) -or -not $pv.Contains('mcpServers')) { continue }
                $ms = $pv['mcpServers']
                if (-not ($ms -is [System.Collections.IDictionary]) -or $ms.Count -eq 0) { continue }
                Say "     mcpServers for project $pk :"
                $total += Show-McpServers $ms '       '
                $pe = New-Object System.Collections.Specialized.OrderedDictionary
                $pe['mcpServers'] = $ms
                $projExport[$pk] = $pe
            }
        }
        if ($projExport.Count -gt 0) { $export['projects'] = $projExport }
        if ($total -eq 0) { Say '     no MCP servers in this file' }
        else {
            $suffix = if ($idx -gt 1) { "-$idx" } else { '' }
            Add-CopyText (ConvertTo-JsonText $export) "mcp/claude-code-mcp-servers$suffix.json"
        }
    }

    $dcCandidates = @()
    if ($AppDataDir) { $dcCandidates += (Join-P $AppDataDir 'Claude' 'claude_desktop_config.json') }
    if ($LocalAppDataDir -and [IO.Directory]::Exists((Join-P $LocalAppDataDir 'Packages'))) {
        foreach ($pkg in [IO.Directory]::GetDirectories((Join-P $LocalAppDataDir 'Packages'), 'Claude_*')) {
            $dcCandidates += (Join-P $pkg 'LocalCache' 'Roaming' 'Claude' 'claude_desktop_config.json')
        }
    }
    $idx = 0
    foreach ($dc in $dcCandidates) {
        if (-not [IO.File]::Exists($dc)) { continue }
        $idx++
        Say "[OK] $dc"
        $suffix = if ($idx -gt 1) { "-$idx" } else { '' }
        $j = $null
        try { $j = Read-JsonFile $dc } catch {}
        if (-not ($j -is [System.Collections.IDictionary])) { Say '     [!!] could not be read as JSON - not copied'; continue }
        if ($j.Contains('mcpServers') -and $j['mcpServers'] -is [System.Collections.IDictionary] -and $j['mcpServers'].Count -gt 0) {
            Say '     mcpServers:'
            [void](Show-McpServers $j['mcpServers'] '       ')
            Add-CopyText (ConvertTo-JsonText $j) "mcp/claude_desktop_config$suffix.json"
        } else {
            Say '     mcpServers: none'
            Add-CopyFile $dc "mcp/claude_desktop_config$suffix.json"
        }
    }
    if ($idx -eq 0) {
        Say '[--] claude_desktop_config.json - not found. Looked in:'
        foreach ($dc in $dcCandidates) { Say "       $dc" }
    }

    # ============================================================ 3. repositories
    Section '3. Code folders and git repositories'
    $roots = @()
    $skipFull = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
    [void]$skipFull.Add($script:Dest)
    if ($SearchRoots) {
        foreach ($r in $SearchRoots) { $roots += , @([IO.Path]::GetFullPath($r), $MaxDepth) }
    } else {
        $roots += , @($HomeDir, $MaxDepth)
        $homeParent = [IO.Path]::GetDirectoryName($HomeDir.TrimEnd('\', '/'))
        if ($homeParent) { [void]$skipFull.Add($homeParent) }
        foreach ($drv in [IO.DriveInfo]::GetDrives()) {
            if ($drv.DriveType -eq 'Fixed' -and $drv.IsReady -and $drv.Name -match '^[A-Za-z]:\\$') { $roots += , @($drv.RootDirectory.FullName, 4) }
        }
    }

    $repos = New-Object System.Collections.Generic.List[string]
    $envFiles = New-Object System.Collections.Generic.List[string]
    $seen = New-Object 'System.Collections.Generic.HashSet[string]' -ArgumentList ([StringComparer]::OrdinalIgnoreCase)
    $visited = 0
    foreach ($root in $roots) {
        $rootPath = $root[0]; $rootDepth = $root[1]
        if (-not [IO.Directory]::Exists($rootPath)) { continue }
        Say "Searched: $rootPath (up to $rootDepth folders deep)"
        $queue = New-Object System.Collections.Queue
        $queue.Enqueue(@($rootPath, 0))
        while ($queue.Count -gt 0) {
            $item = $queue.Dequeue(); $dir = $item[0]; $depth = $item[1]
            if (-not $seen.Add($dir)) { continue }
            $visited++
            if ($visited % 500 -eq 0) { Write-Progress -Activity 'Searching for repositories and .env files' -Status "$visited folders - $dir" }
            $gitPath = Join-P $dir '.git'
            if ([IO.Directory]::Exists($gitPath) -or [IO.File]::Exists($gitPath)) { $repos.Add($dir) }
            try {
                foreach ($ef in [IO.Directory]::GetFiles($dir, '.env*')) {
                    if ([IO.Path]::GetFileName($ef) -match '^\.env(rc|\..+)?$') { $envFiles.Add($ef) }
                }
            } catch {}
            if ($depth -ge $rootDepth) { continue }
            try { $subs = [IO.Directory]::GetDirectories($dir) } catch { continue }
            foreach ($sd in $subs) {
                if ($SkipDirNames -contains [IO.Path]::GetFileName($sd)) { continue }
                if ($skipFull.Contains($sd)) { continue }
                if (Test-IsLink $sd) { continue }
                $queue.Enqueue(@($sd, ($depth + 1)))
            }
        }
    }
    Write-Progress -Activity 'Searching for repositories and .env files' -Completed

    $hasGit = [bool](Get-Command git -CommandType Application -ErrorAction SilentlyContinue)
    $attention = @(); $clean = @()
    if ($repos.Count -eq 0) {
        Say '[--] no git repositories found'
    } elseif (-not $hasGit) {
        Say "[!!] found $($repos.Count) repositories, but git is not installed here, so they could not be checked:"
        foreach ($r in $repos) { Say "       $r" }
    } else {
        $n = 0
        foreach ($r in $repos) {
            $n++
            Write-Progress -Activity 'Checking repositories' -Status $r -PercentComplete ([int](100 * $n / $repos.Count))
            $info = Get-RepoInfo $r
            if ($info.Reasons.Count -gt 0) { $attention += $info } else { $clean += $info }
        }
        Write-Progress -Activity 'Checking repositories' -Completed
        Say "Found $($repos.Count) repositories: $($attention.Count) need attention, $($clean.Count) clean and pushed."
        Say ''
        foreach ($info in $attention) {
            Say "[!!] $($info.Path)   (branch: $($info.Branch))"
            foreach ($rm in $info.Remotes) { Say "       remote $($rm.Name): $($rm.Url)" }
            foreach ($reason in $info.Reasons) { Say "       - $reason" }
            if ($info.TokenInUrl) { Say '       [i] the remote URL had a password or token in it (hidden here and removed in the copy)' }
        }
        foreach ($info in $clean) {
            $url = if ($info.Remotes.Count -gt 0) { $info.Remotes[0].Url } else { '' }
            Say "[OK] $($info.Path)   (branch: $($info.Branch))  clean and pushed: $url"
            if ($info.TokenInUrl) { Say '       [i] the remote URL had a password or token in it (hidden here and removed in the clone list)' }
        }
        Say ''
        Say "[i] 'Not pushed' compares with what this PC last saw on GitHub (its last fetch or push)."

        if ($clean.Count -gt 0) {
            $lines = New-Object System.Collections.Generic.List[string]
            $lines.Add('# Clones again the repositories that were clean and pushed on the old PC.')
            $lines.Add('# Before running: install git and sign in to GitHub (for example: gh auth login).')
            $lines.Add('# Folders keep the same layout under your user folder. Edit the paths if you want.')
            foreach ($info in $clean) {
                $origin = @($info.Remotes | Where-Object { $_.Name -eq 'origin' })
                $rm = if ($origin.Count -gt 0) { $origin[0] } else { $info.Remotes[0] }
                $target = $info.Path
                if ($target.StartsWith($HomeDir, [StringComparison]::OrdinalIgnoreCase)) {
                    $target = '$HOME' + $target.Substring($HomeDir.Length).Replace('`', '``').Replace('$', '`$')
                }
                if ($rm.Url -match '^[^/]+@[^/]+:') { $lines.Add('# this one uses SSH: it needs an SSH key added to GitHub on the new PC') }
                $lines.Add("git clone `"$($rm.Url)`" `"$target`"")
            }
            Add-CopyText (($lines -join "`r`n") + "`r`n") 'git/clone-repos.ps1' -Bom
        }

        if ($attention.Count -gt 0 -and -not $SkipRepos) {
            foreach ($info in $attention) {
                $script:Plan.Add((Get-RelPath "repos/$(Get-SafeName $info.Path)/") + '   (working files and full git history)')
            }
            if ($Copy) {
                Say ''
                Say 'Copying repositories that need attention:'
                foreach ($info in $attention) {
                    $before = $script:CopiedBytes
                    $dst = Copy-Repo $info
                    Say "       $($info.Path) -> $dst  ($(Format-Size ($script:CopiedBytes - $before)))"
                }
            }
        }
    }

    # ============================================================ 4. sensitive files
    Section '4. Sensitive files (locations only - contents not shown, not copied)'
    if ($envFiles.Count -eq 0) { Say '[--] .env files - none found in the searched folders' }
    else {
        Say "[!!] .env files ($($envFiles.Count)) - not copied; move their values yourself (password manager, etc.):"
        foreach ($ef in $envFiles) {
            $note = if ([IO.Path]::GetFileName($ef) -match $EnvExampleRx) { '   (example file, probably no secrets)' } else { '' }
            Say "       $ef$note"
        }
    }

    $sshDir = Join-P $HomeDir '.ssh'
    if ([IO.Directory]::Exists($sshDir)) {
        Say "[!!] $sshDir - not copied. Files:"
        foreach ($sf in [IO.Directory]::GetFiles($sshDir)) {
            $n = [IO.Path]::GetFileName($sf)
            $kind = if ($n -like '*.pub') { 'public key' }
            elseif ($n -match '^id_') { 'PRIVATE key' }
            elseif ($n -eq 'config') { 'ssh settings' }
            elseif ($n -like 'known_hosts*') { 'known servers list' }
            elseif ($n -eq 'authorized_keys') { 'keys allowed to log in here' }
            else { 'other' }
            Say "       - $n   ($kind)"
        }
        Say '     Best: on the new PC run  ssh-keygen -t ed25519  and add the new public key to GitHub.'
    } else { Say "[--] $sshDir - not found" }

    $gc = Join-P $HomeDir '.gitconfig'
    if ([IO.File]::Exists($gc)) {
        if (Test-FileLooksSecret $gc) {
            Say "[!!] $gc - looks like it holds a password or token; not copied, move it yourself"
        } else {
            Say "[OK] $gc  ($(Get-FileLine $gc)) - no passwords found in it, will be copied"
            Add-CopyFile $gc 'git/.gitconfig'
        }
    } else { Say "[--] $gc - not found" }

    $loginFiles = @(
        (Join-P $HomeDir '.git-credentials'), (Join-P $HomeDir '.npmrc'), (Join-P $HomeDir '.pypirc'),
        (Join-P $HomeDir '.netrc'), (Join-P $HomeDir '_netrc'), (Join-P $HomeDir '.docker' 'config.json'),
        (Join-P $HomeDir '.aws'), (Join-P $HomeDir '.azure'), (Join-P $HomeDir '.kube'),
        (Join-P $HomeDir '.config' 'gh' 'hosts.yml')
    )
    if ($AppDataDir) { $loginFiles += (Join-P $AppDataDir 'GitHub CLI' 'hosts.yml') }
    $foundLogins = @($loginFiles | Where-Object { [IO.File]::Exists($_) -or [IO.Directory]::Exists($_) })
    if ($foundLogins.Count -gt 0) {
        Say '[i]  other login/token files found - not copied; sign in again on the new PC:'
        foreach ($lf in $foundLogins) { Say "       $lf" }
    }

    # ============================================================ 5. tools
    Section '5. Development tools installed here'
    $tools = @(
        @('git', 'git', '--version'), @('GitHub CLI', 'gh', '--version'), @('Node.js', 'node', '--version'),
        @('npm', 'npm', '--version'), @('pnpm', 'pnpm', '--version'), @('yarn', 'yarn', '--version'),
        @('nvm', 'nvm', 'version'), @('bun', 'bun', '--version'), @('deno', 'deno', '--version'),
        @('Python', 'python', '--version'), @('Python launcher', 'py', '--version'), @('uv', 'uv', '--version'),
        @('conda', 'conda', '--version'), @('VS Code', 'code', '--version'), @('Cursor', 'cursor', '--version'),
        @('Claude Code', 'claude', '--version'), @('Docker', 'docker', '--version'), @('Java', 'java', '-version'),
        @('.NET SDK', 'dotnet', '--version'), @('Go', 'go', 'version'), @('Rust', 'rustc', '--version'),
        @('PowerShell 7', 'pwsh', '--version'), @('winget', 'winget', '--version')
    )
    $found = @{}
    foreach ($t in $tools) {
        $label = $t[0]; $cmdName = $t[1]; $verArg = $t[2]
        $cmd = Get-Command $cmdName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $cmd) { Say ('[--] {0,-16} not installed (or not on PATH)' -f $label); continue }
        $ver = ''
        try {
            $out = & $cmd.Source $verArg 2>&1 | Select-Object -First 4
            $ver = @($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ -and $_ -notmatch '^Picked up ' })[0]
        } catch { $ver = '(could not run it)' }
        if ($ver -match 'was not found|Microsoft Store') {
            Say ('[--] {0,-16} not installed (only the Microsoft Store shortcut)' -f $label); continue
        }
        if ($ver.Length -gt 60) { $ver = $ver.Substring(0, 57) + '...' }
        $found[$cmdName] = $cmd.Source
        Say ('[OK] {0,-16} {1,-34} {2}' -f $label, $ver, $cmd.Source)
    }

    # VS Code settings and extensions
    $codeCli = $found['code']
    if (-not $codeCli -and $LocalAppDataDir) {
        $exe = Join-P $LocalAppDataDir 'Programs' 'Microsoft VS Code' 'bin' 'code.cmd'
        if ([IO.File]::Exists($exe)) { $codeCli = $exe; Say "[OK] VS Code is installed but not on PATH: $exe" }
    }
    if ($codeCli) {
        $ext = @(& $codeCli --list-extensions 2>$null | Where-Object { "$_" -match '^[\w\-]+\.[\w\-\.]+$' })
        Say "     VS Code extensions: $($ext.Count)"
        if ($ext.Count -gt 0) { Add-CopyText (($ext -join "`r`n") + "`r`n") 'vscode/extensions.txt' }
    }
    if ($AppDataDir) {
        $codeUser = Join-P $AppDataDir 'Code' 'User'
        foreach ($n in @('settings.json', 'keybindings.json')) {
            $f = Join-P $codeUser $n
            if (-not [IO.File]::Exists($f)) { continue }
            if (Test-FileLooksSecret $f) { Say "     [!!] VS Code $n looks like it holds a token - not copied" }
            else { Say "     VS Code $n found"; Add-CopyFile $f "vscode/$n" }
        }
        $snip = Join-P $codeUser 'snippets'
        if ([IO.Directory]::Exists($snip) -and (Get-TreeStats $snip).Files -gt 0) { Say '     VS Code snippets found'; Add-CopyDir $snip 'vscode/snippets' }
    }

    if ($found['npm']) {
        $npmList = @(& $found['npm'] ls -g --depth=0 2>$null | ForEach-Object { "$_" })
        if ($npmList.Count -gt 1) {
            Say "     global npm packages: $($npmList.Count - 1)"
            Add-CopyText (($npmList -join "`r`n") + "`r`n") 'apps/npm-global.txt'
        }
    }
    if ($found['winget']) {
        $script:Plan.Add((Get-RelPath 'apps/winget-apps.json') + '   (list of installed apps, for winget import)')
        if ($Copy) {
            $wf = Join-P $script:Dest 'apps' 'winget-apps.json'
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($wf))
            & $found['winget'] export -o $wf --accept-source-agreements 2>&1 | Out-Null
            if ([IO.File]::Exists($wf)) { $script:CopiedFiles++ } else { $script:CopyErrors.Add('winget export did not create a file') }
        }
    }

    # ============================================================ summary
    Section 'Summary'
    if (-not $Copy) {
        Say "With -Copy these would be copied to $($script:Dest):"
        foreach ($p in $script:Plan) { Say "  $p" }
        Say ''
        Say 'Never copied: .credentials.json, .ssh, .env files, login/token files.'
        Say ''
        Say 'To copy, run:'
        $self = if ($PSCommandPath) { $PSCommandPath } else { '.\migration-check.ps1' }
        Say "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$self`" -Copy"
        Say 'Add  -Destination E:\migration-export  to copy straight to a USB drive.'
        $reportPath = if ($PSScriptRoot) { Join-P $PSScriptRoot 'migration-report.txt' } else { Join-P $HomeDir 'migration-report.txt' }
    } else {
        $readme = @"
Migration export - made $(Get-Date -Format 'yyyy-MM-dd HH:mm') on $env:COMPUTERNAME
===================================================================

What is here and where it goes on the new PC
--------------------------------------------
.claude\            Claude Code settings. Copy the contents into C:\Users\<you>\.claude
                    projects\<name>\memory: the folder name is the project path
                    (for example C--Users-me-code-app). If the path is different on the
                    new PC, open the project once in Claude Code and rename the folder
                    to the new name that appears in .claude\projects.
mcp\                MCP server settings. Every REDACTED-re-enter-on-new-PC value must be
                    filled in again.
  claude-code-mcp-servers.json   add each server with:
                                 claude mcp add-json <name> '<that server's JSON>' --scope user
                                 (servers listed under "projects": run the command inside
                                 that project folder with --scope local)
  claude_desktop_config.json     close Claude Desktop, put it in %APPDATA%\Claude\ ,
                                 fill in the hidden values, open Claude Desktop.
git\.gitconfig      copy to C:\Users\<you>\.gitconfig
git\clone-repos.ps1 clones the repositories that were clean and pushed:
                    powershell -ExecutionPolicy Bypass -File .\git\clone-repos.ps1
repos\              repositories that had work not committed or not pushed, or no remote.
                    Each one is a full working copy with its history: move it where you
                    want it, then commit and push.
vscode\             settings.json, keybindings.json, snippets -> %APPDATA%\Code\User\
                    extensions: Get-Content .\vscode\extensions.txt | ForEach-Object { code --install-extension `$_ }
apps\winget-apps.json   install the same apps: winget import -i .\apps\winget-apps.json
apps\npm-global.txt     global npm packages that were installed

Not copied, on purpose
----------------------
- Claude login (.credentials.json): run claude and sign in again.
- .ssh keys: on the new PC run  ssh-keygen -t ed25519  and add the new key to GitHub.
- .env files and other login files: their locations are in migration-report.txt.
- GitHub CLI and other sign-ins: gh auth login, etc.
"@
        Write-TextFile (Join-P $script:Dest 'README.txt') ($readme -replace "`r?`n", "`r`n") -Bom

        Say "Copied $($script:CopiedFiles) files ($(Format-Size $script:CopiedBytes)) to $($script:Dest)"
        if ($script:SkippedSensitive.Count -gt 0) {
            Say "[i]  skipped $($script:SkippedSensitive.Count) sensitive files on purpose (.env, keys):"
            foreach ($s in $script:SkippedSensitive) { Say "       $s" }
        }
        if ($script:CopyErrors.Count -gt 0) {
            Say "[!!] $($script:CopyErrors.Count) items could not be copied:"
            foreach ($e in ($script:CopyErrors | Select-Object -First 30)) { Say "       $e" }
        }

        # Last check: look for anything that still looks like a token in the export.
        $hits = @()
        $stack = New-Object System.Collections.Stack
        $stack.Push($script:Dest)
        while ($stack.Count -gt 0) {
            $d = $stack.Pop()
            foreach ($f in [IO.Directory]::GetFiles($d)) {
                $fi = New-Object IO.FileInfo $f
                if ($fi.Length -gt 2MB -or $fi.Name -eq 'README.txt') { continue }
                try { $text = [IO.File]::ReadAllText($f) } catch { continue }
                if ($text.IndexOf([char]0) -ge 0) { continue }
                $rel = $f.Substring($script:Dest.Length).TrimStart('\', '/')
                $inRepo = $rel.StartsWith('repos')
                if ($text -cmatch $KnownTokenRx) { $hits += "$rel   (looks like an API token or private key)" }
                elseif (-not $inRepo -and $text -match $GenericSecretRx) { $hits += "$rel   (looks like a password or key value)" }
            }
            foreach ($s in [IO.Directory]::GetDirectories($d)) {
                if ([IO.Path]::GetFileName($s) -eq '.git') {
                    $cfg = Join-P $s 'config'
                    if ([IO.File]::Exists($cfg) -and ([IO.File]::ReadAllText($cfg) -cmatch $KnownTokenRx)) {
                        $hits += "$($cfg.Substring($script:Dest.Length).TrimStart('\', '/'))   (git settings with a token)"
                    }
                    continue
                }
                $stack.Push($s)
            }
        }
        if ($hits.Count -gt 0) {
            Say '[!!] Check these files before you upload the folder to OneDrive - they may hold a secret:'
            foreach ($h in $hits) { Say "       $h" }
        } else { Say '[OK] Final check: no token-like text found in the copied files.' }
        Say ''
        Say 'README.txt in the folder says where each item goes on the new PC.'
        $reportPath = Join-P $script:Dest 'migration-report.txt'
    }

    [IO.File]::WriteAllText($reportPath, (($script:Report -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($true)))
    Write-Host ''
    Write-Host "Report saved: $reportPath" -ForegroundColor Green
} finally {
    try { [Console]::OutputEncoding = $prevOutEnc } catch {}
}
