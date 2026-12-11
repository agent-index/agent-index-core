# clone-repos.ps1 -- committed, parameterized repo clone/pin tool (agent-index-core lib/clone)
# Level-3 tooling: the agent emits ONLY a data manifest; ALL clone/ref logic lives here,
# written once and version-controlled. Replaces the per-run agent-transcribed clone script
# (retires clonescripttagassumption + ps1nonascii -- this file is committed ASCII).
#
# Which ref each repo gets is decided by resolve-refs.js (core 3.32.0), shared with the bash twin
# so the two platforms cannot disagree about "the highest tag". Distribution channels: a manifest
# "channel" makes every repo that has a "channel/<channel>" branch come from that branch head; the
# rest fall back to the normal rule (infra: highest v* tag; collections: tag v<version> when the
# entry has a "version", fail loud if that tag is missing -- else default-branch head).
# Every run records its decisions in <install_root>/.agent-index/clone-resolution.json.
# Holds (core 4.3.0, CI-037): an infra entry may carry "pin" (a release version): channel branch, else
# tag v<pin> (must exist), else the normal rule. Without Node (or with AGENT_INDEX_CLONE_NO_NODE=1, tests
# only) the built-in resolver below applies the same precedence, channels and holds included.
# CLONE_FEATURES: catalog pin nonode-channel record-mode
#
# Usage:  powershell -ExecutionPolicy Bypass -File clone-repos.ps1 -Manifest <path-to-manifest.json>
#
# Manifest shape (all data, no logic):
# {
#   "mode": "infra" | "collections" | "catalog",
#   "channel": null | "dev-1",
#   "host_os": "windows",
#   "host_arch": "amd64" | "arm64",
#   "install_root": "C:/Users/.../agent-index",
#   "backend": "gdrive" | "onedrive",
#   "repos": [ { "name": "agent-index-core", "git_url": "https://github.com/.../x.git", "version": "3.32.0", "pin": "4.2.0" } ]
# }
# "pin" is optional and valid in infra mode only.
param(
  [Parameter(Mandatory=$true)][string]$Manifest
)

$ErrorActionPreference = "Continue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Fail-Hard([string]$msg) { Write-Host "FATAL: $msg"; exit 2 }

if (-not (Test-Path $Manifest)) { Fail-Hard "manifest not found: $Manifest" }
try { $m = Get-Content -Raw -Path $Manifest | ConvertFrom-Json } catch { Fail-Hard "manifest is not valid JSON: $Manifest" }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail-Hard "git is required" }

$mode        = "$($m.mode)"
$hostArch    = "$($m.host_arch)"
$installRoot = "$($m.install_root)"
$backend     = "$($m.backend)"
$channel     = if ($m.channel) { "$($m.channel)" } else { "" }
if ($mode -ne "infra" -and $mode -ne "collections" -and $mode -ne "catalog") { Fail-Hard "mode must be infra, collections or catalog (got: $mode)" }
if (-not $installRoot) { Fail-Hard "install_root is required" }
if ($mode -eq "infra" -and -not $backend) { Fail-Hard "backend is required in infra mode" }
if (-not (Test-Path $installRoot)) { Fail-Hard "install_root does not exist: $installRoot" }

if (($env:AGENT_INDEX_CLONE_NO_NODE -ne "1") -and (Get-Command node -ErrorAction SilentlyContinue)) {
  $planText = & node (Join-Path $PSScriptRoot "resolve-refs.js") $Manifest
  if ($LASTEXITCODE -ne 0) { Fail-Hard "ref resolution failed: $planText" }
  try { $plan = ($planText -join "`n") | ConvertFrom-Json } catch { Fail-Hard "could not parse resolve-refs output" }
} else {
  # No Node on this host (or AGENT_INDEX_CLONE_NO_NODE=1, tests only): the built-in resolver, with the
  # same precedence as resolve-refs.js (channel branch, pin, highest release tag, default-branch head).
  # Known difference: pre-release tags (v1.2.0-rc1) are not considered here; resolve-refs.js ranks them.
  # Case-sensitive matching (-cmatch, -creplace) as in resolve-refs.js.
  if ($channel -and -not ($channel -cmatch '^[a-z0-9][a-z0-9-]{0,39}\z')) {
    $chj = ($channel -replace '\\','\\') -replace '"','\"'
    Fail-Hard ('ref resolution failed: {"ok":false,"errors":[{"error":"invalid channel name \"' + $chj + '\" -- use lowercase letters, digits and hyphens (max 40), e.g. dev-1"}]}')
  }
  $planRepos = @(); $planErrors = @()
  foreach ($repo in $m.repos) {
    $n = "$($repo.name)"; $u = "$($repo.git_url)"
    if (-not $n -or -not $u) { $planErrors += [pscustomobject]@{ name = $n; error = "manifest entry missing name/git_url" }; continue }
    $pinRaw = "$($repo.pin)"
    $pin = if ($pinRaw) { $pinRaw -creplace '^v','' } else { "" }
    if ($pin -and $mode -ne "infra") { $planErrors += [pscustomobject]@{ name = $n; error = ("pin is only valid in infra mode (this manifest is " + $mode + ")") }; continue }
    if ($pin -and -not ($pin -cmatch '^\d+(\.\d+)*(-[0-9A-Za-z.-]+)?\z')) { $planErrors += [pscustomobject]@{ name = $n; error = ('invalid pin "' + $pinRaw + '" -- use a release version such as 4.2.0') }; continue }
    $raw = & git ls-remote --symref $u HEAD "refs/heads/*" "refs/tags/*" 2>$null
    if ($LASTEXITCODE -ne 0) { $planErrors += [pscustomobject]@{ name = $n; error = "git ls-remote failed" }; continue }
    # Ordinal (case-sensitive) tables: @{} ignores case, resolve-refs.js does not (works on PowerShell 5.1).
    $dflt = $null; $heads = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal); $tags = New-Object System.Collections.Hashtable ([StringComparer]::Ordinal)
    foreach ($line in $raw) {
      if ($line -match '^ref: refs/heads/(\S+)\s+HEAD$') { $dflt = $Matches[1]; continue }
      if ($line -match '^([0-9a-f]+)\s+refs/heads/(.+)$') { $heads[$Matches[2]] = $Matches[1]; continue }
      if ($line -match '^([0-9a-f]+)\s+refs/tags/(.+?)(\^\{\})?$') { if ($Matches[3]) { $tags[$Matches[2]] = $Matches[1] } elseif (-not $tags.ContainsKey($Matches[2])) { $tags[$Matches[2]] = $Matches[1] } }
    }
    $wv = "$($repo.version)"
    if ($channel -and $heads.ContainsKey("channel/" + $channel)) {
      $b = "channel/" + $channel; $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="channel"; ref=$b; commit=$heads[$b]; want_version=$wv; pin=$pin }; continue
    }
    if ($mode -eq "infra" -and $pin) {
      # a hold: this release or nothing (CI-037)
      $t = "v" + $pin
      if ($tags.ContainsKey($t)) { $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="tag"; ref=$t; commit=$tags[$t]; want_version=$wv; pin=$pin }; continue }
      $planErrors += [pscustomobject]@{ name = $n; error = ("release tag " + $t + " not found on the remote (held at " + $pin + "); not taking another release") }; continue
    }
    $rel = @($tags.Keys | Where-Object { $_ -cmatch '^v\d+(\.\d+)*$' } | Sort-Object { [version](($_ -replace '^v','') + $(if (($_ -split '\.').Count -lt 2) { '.0' } else { '' })) })
    if (($mode -eq "infra" -or $mode -eq "catalog") -and $rel.Count -gt 0) {
      $t = $rel[-1]; $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="tag"; ref=$t; commit=$tags[$t]; want_version=$wv; pin=$pin }; continue
    }
    if ($mode -eq "collections" -and $wv) {
      # bug 20260926-8d20ea22-133903-0ddf: pin to the manifest release, no default-branch fallback (tagnofallback)
      $t = "v" + ($wv -replace '^v','')
      if ($tags.ContainsKey($t)) { $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="tag"; ref=$t; commit=$tags[$t]; want_version=$wv; pin=$pin }; continue }
      if ($rel.Count -eq 0) {
        # zero release tags: branch-HEAD distribution, phantom-checked below against want_version
        if (-not $dflt) { if ($heads.ContainsKey("main")) { $dflt = "main" } elseif ($heads.ContainsKey("master")) { $dflt = "master" } }
        if ($dflt) { $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="branch_head"; ref=$dflt; commit=$heads[$dflt]; want_version=$wv; pin=$pin }; continue }
        $planErrors += [pscustomobject]@{ name = $n; error = "remote has no default branch and no usable tag" }; continue
      }
      $planErrors += [pscustomobject]@{ name = $n; error = ("release tag " + $t + " not found on the remote (manifest version " + $repo.version + "); refusing to fall back to the default branch (tagnofallback)") }
      continue
    }
    if (-not $dflt) { if ($heads.ContainsKey("main")) { $dflt = "main" } elseif ($heads.ContainsKey("master")) { $dflt = "master" } }
    if (-not $dflt) { $planErrors += [pscustomobject]@{ name = $n; error = "remote has no default branch and no usable tag" }; continue }
    $planRepos += [pscustomobject]@{ name=$n; git_url=$u; mode=$mode; ref_type="branch_head"; ref=$dflt; commit=$heads[$dflt]; want_version=$wv; pin=$pin }
  }
  $plan = [pscustomobject]@{ ok = $true; channel = $(if ($channel) { $channel } else { $null }); mode = $mode; repos = $planRepos; errors = $planErrors }
  Write-Host "note: Node.js not found on this host -- using the built-in resolver (release tags, channels and holds; pre-release tags are not considered)"
}
if ($channel) { Write-Host ("distribution channel: " + $channel + " (repos with a channel/" + $channel + " branch come from it; the rest from the normal rule)") }

function Read-JsonVersion([string]$dir) {
  foreach ($f in @("collection.json","adapter.json")) {
    $p = Join-Path $dir $f
    if (Test-Path $p) {
      try { $j = Get-Content -Raw -Path $p | ConvertFrom-Json; if ($j.version) { return "$($j.version)" } } catch {}
    }
  }
  return ""
}

function Clear-Lock([string]$dir) {
  $lock = Join-Path $dir ".git/index.lock"
  if (Test-Path $lock) { Remove-Item -Force $lock -ErrorAction SilentlyContinue }
}

# Run git; return "" on success, else "git <subcommand> failed: <git's own output>" (one line).
function Invoke-Git([string[]]$GitArgs) {
  $out = & git @GitArgs 2>&1 | ForEach-Object { "$_" }
  if ($LASTEXITCODE -eq 0) { return "" }
  $sub = if ($GitArgs[0] -eq "-C") { $GitArgs[2] } else { $GitArgs[0] }
  $txt = (@($out) | Where-Object { $_ -and $_.Trim() } | ForEach-Object { $_.Trim() }) -join " "
  if (-not $txt) { $txt = "exit code $LASTEXITCODE" }
  return ("git " + $sub + " failed: " + $txt)
}

# Bug 20261010-8d20ea22-145943-72ef: a target folder that exists but has no .git used to be treated
# as a clone (fetch/reset against a non-repo, errors discarded). Now: empty -> clone into it;
# not empty -> refuse. Returns "clone" | "repo" | an error string.
function Get-CloneTarget([string]$dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return "clone" }
  if (Test-Path -LiteralPath (Join-Path $dir ".git")) { return "repo" }
  if (@(Get-ChildItem -Force -LiteralPath $dir).Count -eq 0) { return "clone" }
  return ("exists but is not a git repo: " + $dir + " (move or delete it, then re-run)")
}

# Both checkouts return "" on success, else the failure detail.
function Checkout-Branch([string]$dir, [string]$url, [string]$branch) {
  # clone or refresh to the branch head; the explicit refspec also fixes stale detached shallow clones
  $tgt = Get-CloneTarget $dir
  if ($tgt -eq "clone") { return (Invoke-Git @("clone", "--depth=1", "--branch", $branch, $url, $dir)) }
  if ($tgt -ne "repo") { return $tgt }
  Clear-Lock $dir
  $e = Invoke-Git @("-C", $dir, "fetch", "--depth=1", "origin", ("+refs/heads/" + $branch + ":refs/remotes/origin/" + $branch))
  if ($e) { return $e }
  & git -C $dir reset --hard 2>$null | Out-Null
  $e = Invoke-Git @("-C", $dir, "checkout", "-f", "-B", $branch, ("origin/" + $branch))
  if ($e) { return $e }
  return (Invoke-Git @("-C", $dir, "reset", "--hard", ("origin/" + $branch)))
}

function Checkout-Tag([string]$dir, [string]$url, [string]$tag) {
  $tgt = Get-CloneTarget $dir
  if ($tgt -eq "clone") { return (Invoke-Git @("clone", "--depth=1", "--branch", $tag, $url, $dir)) }
  if ($tgt -ne "repo") { return $tgt }
  Clear-Lock $dir
  $e = Invoke-Git @("-C", $dir, "fetch", "--depth=1", "origin", ("+refs/tags/" + $tag + ":refs/tags/" + $tag))
  if ($e) { return $e }
  & git -C $dir reset --hard 2>$null | Out-Null
  return (Invoke-Git @("-C", $dir, "checkout", "-f", $tag))
}

$results = @()   # each: @{ name; ok; detail }
$records = @{}
foreach ($e in @($plan.errors)) { if ($e) { $results += @{ name = "$($e.name)"; ok = $false; detail = "$($e.error)" } } }

foreach ($r in @($plan.repos)) {
  if (-not $r) { continue }
  $name = "$($r.name)"; $url = "$($r.git_url)"; $type = "$($r.ref_type)"; $ref = "$($r.ref)"; $want = "$($r.want_version)"; $rpin = "$($r.pin)"
  $dir = Join-Path $installRoot $name
  try {
    $coErr = if ($type -eq "tag") { Checkout-Tag $dir $url $ref } else { Checkout-Branch $dir $url $ref }
    if ($coErr) { $results += @{ name=$name; ok=$false; detail=("could not check out " + $ref + " -- " + $coErr) }; continue }
    if ($mode -eq "collections" -and -not (Test-Path (Join-Path $dir "collection.json"))) { $results += @{ name=$name; ok=$false; detail="collection.json missing after clone" }; continue }
    $ver = Read-JsonVersion $dir
    $sha = "$(& git -C $dir rev-parse HEAD 2>$null)".Trim()
    # catalog mode: a catalog carries no version, so no phantom check (CI-030, bug 7f2e)
    if ($mode -ne "catalog" -and $type -eq "branch_head" -and ($mode -eq "infra" -or $want) -and ((-not $ver) -or ($want -and ($ver -ne $want)))) {
      $results += @{ name=$name; ok=$false; detail="ERROR: no release tag found for $name and version does not match (want=$want got=$ver) -- phantom/never-released (tagnofallback)" }
      continue
    }
    $label = switch ($type) {
      "channel" { "(channel)" }
      "tag"     { if ($mode -eq "collections") { "(collection, release tag from manifest version)" } elseif ($rpin) { "(release tag, held at " + $rpin + ")" } else { "(release tag)" } }
      default   { if ($mode -eq "catalog") { "(catalog, default-branch head -- the catalog has no release tag)" } elseif ($mode -eq "collections" -and -not $want) { "(collection, default-branch head -- no version in manifest)" } else { "(branch-HEAD distribution, no release tags)" } }
    }
    $short = if ($sha.Length -ge 7) { $sha.Substring(0,7) } else { $sha }
    $results += @{ name=$name; ok=$true; detail="$ref@$short $label" }
    # mode and pin say how the repo was resolved (core 4.3.0); readers ignore fields they do not know
    $records[$name] = [ordered]@{ ref_type = $type; ref = $ref; commit = $sha; version = $ver; channel = $(if ($channel) { $channel } else { $null }); mode = $mode; pin = $(if ($rpin) { $rpin } else { $null }) }
  } catch {
    $results += @{ name=$name; ok=$false; detail="exception: $($_.Exception.Message)" }
  }
}

# ---- resolution record (merged: infra and collections runs touch different repos) ----
$stateDir = Join-Path $installRoot ".agent-index"
if (-not (Test-Path $stateDir)) { New-Item -ItemType Directory -Force -Path $stateDir | Out-Null }
$recPath = Join-Path $stateDir "clone-resolution.json"
$rec = [ordered]@{ schema = "clone-resolution/1"; channel = $null; resolved_at = ""; repos = [ordered]@{} }
if (Test-Path $recPath) {
  try {
    $old = Get-Content -Raw -Path $recPath | ConvertFrom-Json
    foreach ($p in $old.repos.PSObject.Properties) { $rec.repos[$p.Name] = $p.Value }
  } catch {}
}
$rec.channel = if ($channel) { $channel } else { $null }
$rec.resolved_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
foreach ($k in $records.Keys) { $rec.repos[$k] = $records[$k] }
$tmp = $recPath + ".tmp"
($rec | ConvertTo-Json -Depth 6) | Set-Content -Path $tmp -Encoding ascii
Move-Item -Force $tmp $recPath

# ---- report ----
$okCount = 0; $failNames = @()
Write-Host ""
foreach ($x in $results) {
  if ($x.ok) { $okCount++; Write-Host ("OK    " + $x.name + " -- " + $x.detail) }
  else { $failNames += $x.name; Write-Host ("FAILED " + $x.name + " -- " + $x.detail) }
}
Write-Host ""
Write-Host ("clone summary: " + $okCount + " ok, " + $failNames.Count + " failed" + $(if ($failNames.Count) { ": " + ($failNames -join ", ") } else { "" }) + "  (record: .agent-index/clone-resolution.json)")

if ($failNames.Count -gt 0) { exit 1 } else { exit 0 }
# AIFS:FILE-END
