<#
.SYNOPSIS
  Seeds a TEST Azure DevOps Server with the scenario's edit history by stepping the clock.

.DESCRIPTION
  WRITES to the server AND SETS THE SYSTEM CLOCK. Run it inside the server's own Windows
  guest, elevated, with time sync turned off (seed-history.sh does all of that from the host).

  A server stamps each revision with its own clock (SQL Server's GETUTCDATE(); the script waits
  for it to follow each step, -SqlInstance): a past System.ChangedDate set with
  bypassRules does not move WIQL ASOF or workitemsbatch asOf. So this script replays
  tools/scenario/scenario.json's `revisions` in date order, setting the clock to each
  revision's date first:
  1. Copies the scenario with the project renamed (-Project, default Meridian; paths, team
     days off included, and team names that start with the scenario project's name follow),
     every date shifted by
     -ShiftDays, and no other projects, then sets the clock to one day before the first
     revision and runs Seed-Scenario.ps1 -SetupOnly on it (project, teams, iterations, areas,
     team settings).
  2. For each revision, in date order: the item's first revision creates it, with the values
     the item keeps throughout (title, area, tags, priority, ...); later ones set what they
     name (state, points, remainingWork, iteration, parent, blockedReason, blocked, assignee).
     A state change also sets StateChangeDate, ActivatedDate (first move into an InProgress or
     Resolved state) and ClosedDate (a move into a Completed state; cleared on leaving it) to
     the revision's date, because bypassRules skips the rules that would.
  3. An item whose changedDate is later than its last revision gets a comment at that date.
  4. Parent and dependency links are added as soon as both items exist, and not before the
     dependency's `added` date.
  The clock is left at the last date: the caller restores real time and time sync.

  Progress (shift, ids, values, links) is saved to -StatePath after every step; a re-run
  with the same state file resumes where it stopped and never creates an item twice.
  A create whose answer was lost (a transport error after the server made the item, or a stop
  before the state was saved) leaves an item with no saved id. So before each create, and again
  when a create fails, the item is looked up by its marker: its work item type and title in the
  project, unique in the scenario (checked at the start), with one read-only WIQL query. One match
  is adopted as the item instead of creating it; more than one stops the script.
  Authentication is the Windows sign-in of the current user (-UseDefaultCredentials): a PAT
  made at real time is not yet valid at a past server time.

  At a past date the server's TLS certificate may not be valid yet. -PinnedCertThumbprint
  accepts that one certificate when its only chain errors are time validity errors; any other
  error still fails. Without it, TLS is checked as usual.

  Run once against Azure DevOps Server 25H2 with api-version 7.1 (see README.md).

.EXAMPLE
  ./Seed-History.ps1 -ServerUrl https://ado-test.example.com/tfs/DefaultCollection `
    -ConfirmTestServer -ConfirmClockSteps -ShiftDays 243
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [string] $ServerUrl,
  [switch] $ConfirmTestServer,
  [switch] $ConfirmClockSteps,
  [string] $ScenarioPath = (Join-Path (Join-Path (Join-Path $PSScriptRoot '..') 'scenario') 'scenario.json'),
  [string] $Project = 'Meridian',
  [Nullable[int]] $ShiftDays = $null,
  [string] $StatePath = (Join-Path (Get-Location) 'history-state.json'),
  [string] $PinnedCertThumbprint = '',
  [string] $SqlInstance = '.\SQLEXPRESS',
  [string] $ApiVersion = '7.1'
)

$ErrorActionPreference = 'Stop'

if (-not $ConfirmTestServer -or -not $ConfirmClockSteps) {
  throw 'Refusing to run: this script writes to a server and sets the system clock. Pass -ConfirmTestServer and -ConfirmClockSteps on a disposable test server only.'
}
if ($ServerUrl -notmatch '^https?://[^/@\s]+(/.*)?$') {
  throw 'ServerUrl must be http(s)://host[/collection] with no credentials.'
}
if ($env:OS -ne 'Windows_NT') { throw 'Run this inside the Windows guest that hosts the server.' }
$w32 = Get-Service w32time -ErrorAction SilentlyContinue
if ($w32 -and $w32.Status -ne 'Stopped') {
  throw 'The Windows Time service is running: it would undo the clock steps. Stop and disable it first (seed-history.sh does).'
}
if (-not (Test-Path $ScenarioPath)) { throw "Scenario file not found: $ScenarioPath" }

# Windows PowerShell 5.1 serialises some arrays as {"value":[...],"Count":n}; drop that type data.
if ($PSVersionTable.PSVersion.Major -lt 6) { Remove-TypeData System.Array -ErrorAction SilentlyContinue }

if ($PinnedCertThumbprint) {
  Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
public static class SeedHistoryTls {
  static string pin;
  public static void Install(string thumbprint) {
    pin = thumbprint;
    ServicePointManager.ServerCertificateValidationCallback = Check;
  }
  // Accepts the pinned certificate when the clock is before its validity; nothing else.
  static bool Check(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
    if (errors == SslPolicyErrors.None) return true;
    if (errors != SslPolicyErrors.RemoteCertificateChainErrors || cert == null || chain == null) return false;
    if (!string.Equals(new X509Certificate2(cert).Thumbprint, pin, StringComparison.OrdinalIgnoreCase)) return false;
    foreach (X509ChainStatus st in chain.ChainStatus) {
      if (st.Status != X509ChainStatusFlags.NotTimeValid && st.Status != X509ChainStatusFlags.NotTimeNested) return false;
    }
    return true;
  }
}
'@
  [SeedHistoryTls]::Install($PinnedCertThumbprint)
}

$base = $ServerUrl.TrimEnd('/')
$inv = [Globalization.CultureInfo]::InvariantCulture

function ConvertTo-Utc($v) {
  if ($v -is [datetime]) { return $v.ToUniversalTime() }
  return [datetime]::Parse([string]$v, $inv, [Globalization.DateTimeStyles]'AdjustToUniversal,AssumeUniversal')
}
function Format-Utc([datetime] $d) { $d.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", $inv) }

function Invoke-Ado {
  param([string] $Method, [string] $Url, $Body = $null, [string] $ContentType = 'application/json')
  $sep = if ($Url.Contains('?')) { '&' } else { '?' }
  $call = @{ Method = $Method; Uri = "$Url${sep}api-version=$ApiVersion"; ContentType = $ContentType; UseDefaultCredentials = $true }
  if ($null -ne $Body) { $call.Body = (ConvertTo-Json -InputObject $Body -Depth 20 -Compress) }
  try { Invoke-RestMethod @call }
  catch {
    $code = $_.Exception.Response.StatusCode.value__
    throw "$Method $Url failed (HTTP $code): $($_.ErrorDetails.Message) $($_.Exception.Message)"
  }
}

# The server stamps revisions with SQL Server's GETUTCDATE(), which takes up to a few seconds to
# follow a clock step (SYSUTCDATETIME() follows at once; checked on SQL Server 2025 Express).
# Waits until GETUTCDATE() is within a second of the OS clock.
function Wait-SqlClock {
  $deadline = [datetime]::UtcNow.AddMinutes(3)
  while ($true) {
    $c = New-Object System.Data.SqlClient.SqlConnection "Server=$SqlInstance;Integrated Security=SSPI;Database=master"
    try {
      $c.Open(); $cmd = $c.CreateCommand(); $cmd.CommandText = 'SELECT GETUTCDATE()'
      $sql = [datetime]$cmd.ExecuteScalar()
    } finally { $c.Close() }
    $os = [datetime]::UtcNow
    if ([math]::Abs(($os - $sql).TotalSeconds) -lt 1) { return }
    if ($os -gt $deadline) { throw "SQL Server's clock ($($sql.ToString('o'))) did not follow the OS clock ($($os.ToString('o')))." }
    Start-Sleep -Milliseconds 500
  }
}

# Sets the clock to $utc (a UTC instant), waits for SQL Server to follow, then checks the server
# still answers and signs us in.
function Set-ServerClock([datetime] $utc) {
  [void](Set-Date -Date $utc.ToLocalTime())
  Wait-SqlClock
  # connectionData is preview at 7.1: called without an api-version.
  try { $who = Invoke-RestMethod -Uri "$base/_apis/connectionData" -UseDefaultCredentials }
  catch { throw "Server check at $(Format-Utc $utc) failed (HTTP $($_.Exception.Response.StatusCode.value__)): $($_.Exception.Message)" }
  if (-not $who.authenticatedUser) { throw "No signed-in user at $(Format-Utc $utc)." }
}

# --- Scenario, renamed and shifted -----------------------------------------------------------
$s = Get-Content $ScenarioPath -Raw | ConvertFrom-Json
if ($s.format -ne 1) { throw "Unsupported scenario format $($s.format); this script handles 1." }
$old = $s.project
function Rename-Path($p) {
  if ($null -eq $p) { return $null }
  if ($p -eq $old) { return $Project }
  if ($p.StartsWith("$old\")) { return $Project + $p.Substring($old.Length) }
  return $p
}
function Rename-Team([string] $n) {
  if ($n.StartsWith("$old ")) { return $Project + $n.Substring($old.Length) }
  return $n
}

$state = $null
if (Test-Path $StatePath) {
  $state = Get-Content $StatePath -Raw | ConvertFrom-Json
  if ($state.project -ne $Project) { throw "State file $StatePath is for project $($state.project), not $Project." }
  if ($null -ne $ShiftDays -and $ShiftDays -ne $state.shiftDays) {
    throw "State file $StatePath was made with -ShiftDays $($state.shiftDays), not $ShiftDays."
  }
  $ShiftDays = [int]$state.shiftDays
  Write-Host "Resuming from $StatePath (shift $ShiftDays days, $($state.done) steps done)."
}
if ($null -eq $ShiftDays) {
  # As the mock does: the newest changedDate falls on now or less than a day before it.
  $anchor = ($s.items | Where-Object { $_.changedDate } | ForEach-Object { ConvertTo-Utc $_.changedDate } |
    Sort-Object | Select-Object -Last 1)
  $ShiftDays = [int][math]::Floor(([datetime]::UtcNow - $anchor).TotalDays)
  Write-Host "Shift: $ShiftDays days (from this machine's clock)."
}
function Get-Shifted($d) { (ConvertTo-Utc $d).AddDays($ShiftDays) }

if (-not $state) {
  $state = [pscustomobject]@{
    project = $Project; shiftDays = $ShiftDays; setupDone = $false; done = 0
    map = [pscustomobject]@{}; cur = [pscustomobject]@{}; links = @()
  }
}
function Save-State { $state | ConvertTo-Json -Depth 10 | Set-Content -Path $StatePath -Encoding UTF8 }

$items = @{}
foreach ($i in $s.items) { $items[$i.key] = $i }
# The marker an item is found by when its create answer was lost (Find-ScenarioItem): type and title.
$markers = @{}
foreach ($i in $s.items) {
  $m = "$($i.type)|$($i.title)"
  if ($markers.ContainsKey($m)) { throw "Items $($markers[$m]) and $($i.key) share type and title '$m': a lost create could not be told apart." }
  $markers[$m] = $i.key
}
$category = @{}
foreach ($t in $s.process.types) { foreach ($st in $t.states) { $category["$($t.name)|$($st.name)"] = $st.category } }

# --- Events in date order --------------------------------------------------------------------
$events = New-Object System.Collections.Generic.List[object]
$seq = 0
$lastRev = @{}
foreach ($r in $s.revisions) {
  $at = Get-Shifted $r.date
  $events.Add([pscustomobject]@{ at = $at; seq = $seq++; kind = 'rev'; rev = $r })
  if (-not $lastRev.ContainsKey($r.item) -or $lastRev[$r.item] -lt $at) { $lastRev[$r.item] = $at }
}
foreach ($i in $s.items) {
  if (-not $i.changedDate -or -not $lastRev.ContainsKey($i.key)) { continue }
  $at = Get-Shifted $i.changedDate
  if ($at -gt $lastRev[$i.key]) { $events.Add([pscustomobject]@{ at = $at; seq = $seq++; kind = 'touch'; key = $i.key }) }
}
foreach ($d in @($s.dependencies | Where-Object { $_.added })) {
  $events.Add([pscustomobject]@{ at = (Get-Shifted $d.added); seq = $seq++; kind = 'link'; dep = $d })
}
$events = @($events | Sort-Object at, seq)
if (-not $events.Count) { throw 'The scenario has no revisions.' }
$newest = $events[-1].at
if ($newest -gt [datetime]::UtcNow.AddDays(1) -and -not $state.setupDone) {
  Write-Warning "The last revision lands at $(Format-Utc $newest), in this machine's future."
}

# --- 1. Project setup at the day before the first revision ----------------------------------
if (-not $state.setupDone) {
  $setupAt = $events[0].at.AddDays(-1)
  Write-Host "Clock -> $(Format-Utc $setupAt): project setup"
  Set-ServerClock $setupAt
  $copy = $s | ConvertTo-Json -Depth 30 | ConvertFrom-Json
  $copy.project = $Project
  $copy.team = Rename-Team $s.team
  $copy.otherProjects = @()
  $copy.items = @(); $copy.dependencies = @(); $copy.revisions = @()
  foreach ($it in $copy.iterations) {
    $it.path = Rename-Path $it.path
    if ($it.start) { $it.start = Format-Utc (Get-Shifted $it.start) }
    if ($it.finish) { $it.finish = Format-Utc (Get-Shifted $it.finish) }
  }
  $copy.areas = @($s.areas | ForEach-Object { Rename-Path $_ })
  foreach ($t in @($copy.teams | Where-Object { $_ })) {
    $t.name = Rename-Team $t.name
    $t.iterations = @($t.iterations | ForEach-Object { Rename-Path $_ })
    foreach ($a in $t.areas) { $a.path = Rename-Path $a.path }
    # Days off name a sprint of the renamed project and fall on shifted dates, as the sprints do.
    foreach ($d in @($t.daysOff | Where-Object { $_ })) {
      $d.iteration = Rename-Path $d.iteration
      $d.start = (Get-Shifted $d.start).ToString('yyyy-MM-dd', $inv)
      $d.end = (Get-Shifted $d.end).ToString('yyyy-MM-dd', $inv)
    }
  }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) "scenario-$Project.json"
  $copy | ConvertTo-Json -Depth 30 | Set-Content -Path $tmp -Encoding UTF8
  & (Join-Path $PSScriptRoot 'Seed-Scenario.ps1') -ServerUrl $ServerUrl -ConfirmTestServer -UseDefaultCredentials `
    -SetupOnly -ScenarioPath $tmp -ApiVersion $ApiVersion
  $state.setupDone = $true
  Save-State
}

# --- 2-4. Items, revisions, comments and links ---------------------------------------------
$pjBase = "$base/$([uri]::EscapeDataString($Project))"
$fieldOf = @{
  state = 'System.State'; points = 'Microsoft.VSTS.Scheduling.StoryPoints'; iteration = 'System.IterationPath'
  remainingWork = 'Microsoft.VSTS.Scheduling.RemainingWork'
  blockedReason = 'Custom.BlockingReason'; blocked = 'Microsoft.VSTS.CMMI.Blocked'; assignee = 'System.AssignedTo'
}
$tracked = @('state', 'points', 'remainingWork', 'iteration', 'parent', 'blockedReason', 'blocked', 'assignee')

function Get-Prop($o, [string] $name) { if ($o.PSObject.Properties[$name]) { return , $o.$name }; return $null }
function Test-Prop($o, [string] $name) { [bool]$o.PSObject.Properties[$name] }
function Set-Prop($o, [string] $name, $v) {
  if ($o.PSObject.Properties[$name]) { $o.$name = $v } else { $o | Add-Member -NotePropertyName $name -NotePropertyValue $v }
}

function Add-FieldOp($ops, [string] $ref, $v, [bool] $hadValue) {
  if ($null -ne $v) { $ops.Add(@{ op = 'add'; path = "/fields/$ref"; value = $v }) }
  elseif ($hadValue) { $ops.Add(@{ op = 'remove'; path = "/fields/$ref" }) }
}

# State dates for a move of item $key (type $type) into $newState at $at; $cur holds what is set.
function Add-StateDateOps($ops, $cur, [string] $type, [string] $newState, [string] $at) {
  $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.StateChangeDate'; value = $at })
  $cat = $category["$type|$newState"]
  if (-not $cat) { throw "State $newState is not in the scenario's type $type." }
  if ($cat -in 'InProgress', 'Resolved' -and -not (Get-Prop $cur 'activated')) {
    $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.ActivatedDate'; value = $at })
    Set-Prop $cur 'activated' $at
  }
  if ($cat -eq 'Completed') {
    $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.ClosedDate'; value = $at })
    Set-Prop $cur 'closed' $at
  }
  elseif (Get-Prop $cur 'closed') {
    $ops.Add(@{ op = 'remove'; path = '/fields/Microsoft.VSTS.Common.ClosedDate' })
    Set-Prop $cur 'closed' $null
  }
}

function Invoke-Patch([int] $id, $ops) {
  # @() of a List fails in ConvertTo-Json on PowerShell 7 ("Argument types do not match").
  if ($ops -is [System.Collections.Generic.List[object]]) { $ops = $ops.ToArray() }
  Invoke-Ado PATCH "$base/_apis/wit/workitems/$($id)?bypassRules=true" ([object[]]$ops) 'application/json-patch+json'
}

# The id of the project's work item of scenario item $i (by type and title, unique in the
# scenario), or $null when there is none. A read-only WIQL query; two matches or more stop the script.
function Find-ScenarioItem($i) {
  $q = "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project" +
    " AND [System.WorkItemType] = '$($i.type -replace "'", "''")' AND [System.Title] = '$($i.title -replace "'", "''")'"
  $found = @((Invoke-Ado POST "$pjBase/_apis/wit/wiql" @{ query = $q }).workItems | Where-Object { $_ })
  if ($found.Count -gt 1) { throw "$($i.key): $($found.Count) work items match its type and title ($(($found | ForEach-Object { $_.id }) -join ', ')); keep one and retry." }
  if ($found.Count -eq 1) { return [int]$found[0].id }
  return $null
}

function New-ScenarioItem($r, [string] $at) {
  $i = $items[$r.item]
  $cur = [pscustomobject]@{}
  foreach ($k in $tracked) {
    $v = if (Test-Prop $r $k) { Get-Prop $r $k } else { Get-Prop $i $k }
    if ($k -eq 'iteration') { $v = Rename-Path $v }
    Set-Prop $cur $k $v
  }
  $ops = New-Object System.Collections.Generic.List[object]
  $ops.Add(@{ op = 'add'; path = '/fields/System.Title'; value = $i.title })
  foreach ($k in 'state', 'iteration', 'points', 'remainingWork', 'blockedReason', 'blocked', 'assignee') { Add-FieldOp $ops $fieldOf[$k] (Get-Prop $cur $k) $false }
  if ($i.area) { $ops.Add(@{ op = 'add'; path = '/fields/System.AreaPath'; value = (Rename-Path $i.area) }) }
  if ($i.tags -and @($i.tags).Count) { $ops.Add(@{ op = 'add'; path = '/fields/System.Tags'; value = (@($i.tags) -join '; ') }) }
  if ($null -ne $i.priority) { $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.Priority'; value = $i.priority }) }
  if ($i.externalOwner) { $ops.Add(@{ op = 'add'; path = '/fields/Custom.ExternalOwner'; value = $i.externalOwner }) }
  if ($i.targetDate) { $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Scheduling.TargetDate'; value = (Format-Utc (Get-Shifted $i.targetDate)) }) }
  if ($null -ne $i.rank) { $ops.Add(@{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.StackRank'; value = $i.rank }) }
  Add-StateDateOps $ops $cur $i.type $cur.state $at
  # Made by an earlier run whose answer was lost: adopted, with the values this create sets.
  $id = Find-ScenarioItem $i
  $how = 'adopted'
  if ($null -eq $id) {
    $type = [uri]::EscapeDataString($i.type)
    try {
      $id = [int](Invoke-Ado POST "$pjBase/_apis/wit/workitems/`$${type}?bypassRules=true" $ops.ToArray() 'application/json-patch+json').id
      $how = 'created'
    }
    catch {
      # The server may have made it before the connection failed ("connection that was expected
      # to be kept alive was closed"): adopt it if so, else stop with the error (a re-run resumes).
      $err = $_
      $id = Find-ScenarioItem $i
      if ($null -eq $id) { throw $err }
      Write-Warning "$($r.item): the create failed ($($err.Exception.Message)) but the server made the item; adopting it."
    }
  }
  Set-Prop $state.map $r.item $id
  Set-Prop $state.cur $r.item $cur
  Write-Host "  $how $($r.item) -> $id ($($cur.state))"
}

function Update-ScenarioItem($r, [string] $at) {
  $i = $items[$r.item]
  $id = [int](Get-Prop $state.map $r.item)
  $cur = Get-Prop $state.cur $r.item
  $ops = New-Object System.Collections.Generic.List[object]
  $said = @()
  foreach ($k in 'state', 'iteration', 'points', 'remainingWork', 'blockedReason', 'blocked', 'assignee') {
    if (-not (Test-Prop $r $k)) { continue }
    $v = Get-Prop $r $k
    if ($k -eq 'iteration') { $v = Rename-Path $v }
    $was = Get-Prop $cur $k
    if ($v -eq $was) { continue }
    Add-FieldOp $ops $fieldOf[$k] $v ($null -ne $was)
    if ($k -eq 'state') { Add-StateDateOps $ops $cur $i.type $v $at }
    Set-Prop $cur $k $v
    $said += "$k=$v"
  }
  if ((Test-Prop $r 'parent') -and $r.parent -ne $cur.parent) {
    if ($cur.parent -and ($state.links -contains "parent:$($r.item)")) {
      $wi = Invoke-Ado GET "$base/_apis/wit/workitems/$($id)?`$expand=relations"
      $rels = @($wi.relations)
      for ($n = 0; $n -lt $rels.Count; $n++) {
        if ($rels[$n].rel -eq 'System.LinkTypes.Hierarchy-Reverse') { $ops.Add(@{ op = 'remove'; path = "/relations/$n" }) }
      }
      $state.links = @($state.links | Where-Object { $_ -ne "parent:$($r.item)" })
    }
    Set-Prop $cur 'parent' $r.parent
    $said += "parent=$($r.parent)"
  }
  if ($ops.Count) { [void](Invoke-Patch $id $ops) }
  Write-Host "  updated $($r.item) ($id): $($said -join ', ')"
}

# Parent and dependency links whose two items exist (and, for a dated dependency, from its date).
function Add-ReadyLinks([datetime] $now) {
  $want = @()
  foreach ($k in $items.Keys) {
    $cur = Get-Prop $state.cur $k
    if ($cur -and $cur.parent) { $want += , @("parent:$k", $k, 'System.LinkTypes.Hierarchy-Reverse', $cur.parent) }
  }
  foreach ($d in $s.dependencies) {
    if ($d.added -and (Get-Shifted $d.added) -gt $now) { continue }
    $want += , @("dep:$($d.predecessor)>$($d.successor)", $d.predecessor, 'System.LinkTypes.Dependency-Forward', $d.successor)
  }
  foreach ($w in $want) {
    if ($state.links -contains $w[0]) { continue }
    $from = Get-Prop $state.map $w[1]; $to = Get-Prop $state.map $w[3]
    if (-not $from -or -not $to) { continue }
    $ops = @(, @{ op = 'add'; path = '/relations/-'; value = @{ rel = $w[2]; url = "$base/_apis/wit/workItems/$to" } })
    [void](Invoke-Patch ([int]$from) $ops)
    $state.links = @($state.links) + $w[0]
    Write-Host "  link $($w[0])"
  }
}

$clock = $null
for ($n = [int]$state.done; $n -lt $events.Count; $n++) {
  $e = $events[$n]
  if ($clock -ne $e.at) {
    Write-Host "Clock -> $(Format-Utc $e.at)"
    Set-ServerClock $e.at
    $clock = $e.at
  }
  $at = Format-Utc $e.at
  switch ($e.kind) {
    'rev' {
      if (Get-Prop $state.map $e.rev.item) { Update-ScenarioItem $e.rev $at } else { New-ScenarioItem $e.rev $at }
    }
    'touch' {
      $id = [int](Get-Prop $state.map $e.key)
      [void](Invoke-Patch $id @(, @{ op = 'add'; path = '/fields/System.History'; value = 'Synthetic edit (replayed history).' }))
      Write-Host "  comment on $($e.key) ($id)"
    }
    'link' { }
  }
  Add-ReadyLinks $e.at
  $state.done = $n + 1
  Save-State
}
Write-Host "Done: $($events.Count) steps; the clock is at $(Format-Utc $clock). Restore real time and time sync now."
