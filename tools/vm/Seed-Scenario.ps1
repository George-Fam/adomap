<#
.SYNOPSIS
  Seeds a TEST Azure DevOps Server collection from tools/scenario/scenario.json.

.DESCRIPTION
  WRITES to the server: creates inherited processes, projects (the scenario's one and
  its optional otherProjects, with their extra teams), the project's other teams, iterations,
  areas, team settings (sprints, area paths and days off) and work items. Use it only on a throw-away
  test server (see README.md).
  It also refuses to run when the key -> id map file (-MapPath) already exists,
  because a re-run would create every work item again; pass -Force to run anyway
  (the map is then overwritten) or revert the VM snapshot instead.
  -SkipItems sets up only processes, types, states, levels, fields, projects and teams,
  each created if missing, and skips team backlog settings, iterations, work items and
  the map file. Use it to add the scenario's other projects to a seeded server; the map
  guard does not apply.
  -TeamSettingsOnly is for a server seeded before the scenario had areas and teams: it
  creates what is missing up to the team settings, sets them, moves the items of the map
  file to their area, and creates no work item. It needs the map file.
  -SetupOnly creates what is missing up to the team settings (iterations and areas
  included), sets the team settings, and stops before the work items; the map guard does
  not apply. Seed-History.ps1 uses it to set up a project before replaying the items.
  It refuses to run unless -ServerUrl is given and -ConfirmTestServer is set.
  The PAT is read from the environment variable named by -PatEnvVar (default
  ADO_SEED_PAT). It is never printed or written to disk. -UseDefaultCredentials uses the
  Windows sign-in of the current user instead (inside the server's guest), and needs no PAT.

  Run once against Azure DevOps Server 25H2 with api-version 7.1 (see README.md,
  section 8). Check the REST shapes again on another release.

.PARAMETER ServerUrl
  Collection URL, e.g. https://ado-test.example.com/DefaultCollection

.EXAMPLE
  $env:ADO_SEED_PAT = '<test pat>'
  ./Seed-Scenario.ps1 -ServerUrl https://ado-test.example.com/DefaultCollection -ConfirmTestServer

.EXAMPLE
  ./Seed-Scenario.ps1 -ServerUrl https://ado-test.example.com/DefaultCollection -ConfirmTestServer -SkipItems
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [string] $ServerUrl,
  [switch] $ConfirmTestServer,
  [string] $ScenarioPath = (Join-Path (Join-Path (Join-Path $PSScriptRoot '..') 'scenario') 'scenario.json'),
  [string] $MapPath = (Join-Path (Get-Location) 'key-id-map.json'),
  [string] $PatEnvVar = 'ADO_SEED_PAT',
  [string] $ApiVersion = '7.1',
  [switch] $SkipAssignee,
  [switch] $SkipItems,
  [switch] $TeamSettingsOnly,
  [switch] $SetupOnly,
  [switch] $UseDefaultCredentials,
  [switch] $Force
)

$ErrorActionPreference = 'Stop'

if (-not $ConfirmTestServer) {
  throw 'Refusing to run: this script writes to a server. Pass -ConfirmTestServer to confirm that -ServerUrl is a disposable test server.'
}
if ($ServerUrl -notmatch '^https?://[^/@\s]+(/.*)?$') {
  throw 'ServerUrl must be http(s)://host[/collection] with no credentials.'
}
$pat = [Environment]::GetEnvironmentVariable($PatEnvVar)
if (-not $UseDefaultCredentials -and [string]::IsNullOrWhiteSpace($pat)) {
  throw "Environment variable $PatEnvVar is empty. Set it to a PAT for the test server."
}
if (-not (Test-Path $ScenarioPath)) { throw "Scenario file not found: $ScenarioPath" }
if ($TeamSettingsOnly -and -not (Test-Path $MapPath)) {
  throw "-TeamSettingsOnly needs the map file $MapPath of the earlier seed."
}
if ((Test-Path $MapPath) -and -not $Force -and -not $SkipItems -and -not $TeamSettingsOnly -and -not $SetupOnly) {
  throw "Map file $MapPath exists: this scenario was probably seeded already. Revert the VM snapshot, or pass -Force to create all work items again."
}

$base = $ServerUrl.TrimEnd('/')
$headers = @{}
if (-not $UseDefaultCredentials) {
  $basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(':' + $pat))
  $headers = @{ Authorization = "Basic $basic" }
}
$pat = $null; $basic = $null

$s = Get-Content $ScenarioPath -Raw | ConvertFrom-Json
if ($s.format -ne 1) { throw "Unsupported scenario format $($s.format); this script handles 1." }

function Invoke-Ado {
  param([string] $Method, [string] $Url, $Body = $null, [string] $ContentType = 'application/json')
  $sep = if ($Url.Contains('?')) { '&' } else { '?' }
  $uri = "$Url${sep}api-version=$ApiVersion"
  $call = @{ Method = $Method; Uri = $uri; Headers = $headers; ContentType = $ContentType }
  if ($UseDefaultCredentials) { $call.UseDefaultCredentials = $true }
  if ($null -ne $Body) { $call.Body = (ConvertTo-Json -InputObject $Body -Depth 20 -Compress) }
  try { Invoke-RestMethod @call }
  catch {
    # Status and server message only; never the headers.
    $code = $_.Exception.Response.StatusCode.value__
    throw "$Method $Url failed (HTTP $code): $($_.ErrorDetails.Message)"
  }
}

# Processes. An inherited process named $Name, from the system process $Parent; created if missing.
function Resolve-ScenarioProcess([string] $Name, [string] $Parent) {
  $list = Invoke-Ado GET "$base/_apis/work/processes"
  $found = $list.value | Where-Object { $_.name -eq $Name }
  if ($found) { Write-Host "Process exists: $Name"; return $found }
  $par = $list.value | Where-Object { $_.name -eq $Parent }
  if (-not $par) { throw "Parent process '$Parent' not found." }
  Write-Host "Creating process $Name"
  Invoke-Ado POST "$base/_apis/work/processes" @{
    name = $Name; parentProcessTypeId = $par.typeId; description = 'Synthetic test process'
  }
}
$process = Resolve-ScenarioProcess $s.process.name $s.process.parent
$processId = $process.typeId
$pbase = "$base/_apis/work/processes/$processId"

# Work item types and states.
# A system type (customization "system") cannot take new states or fields: the process needs an
# inherited copy first (POST workitemtypes with inheritsFrom). Verified on Azure DevOps Server 25H2.
function Find-Type($types, [string] $name) {
  $m = @($types | Where-Object { $_.name -eq $name })
  $own = @($m | Where-Object { $_.customization -ne 'system' })
  if ($own.Count) { return $own[0] }
  if ($m.Count) { return $m[0] }
  return $null
}
$existingTypes = (Invoke-Ado GET "$pbase/workitemtypes").value
foreach ($t in $s.process.types) {
  $found = Find-Type $existingTypes $t.name
  if ($t.custom) {
    if ($found) { $ref = $found.referenceName }
    else {
      Write-Host "Creating type $($t.name)"
      $created = Invoke-Ado POST "$pbase/workitemtypes" @{
        name = $t.name; color = $t.color; icon = 'icon_clipboard'; description = 'Synthetic'; isDisabled = $false
      }
      $ref = $created.referenceName
    }
  }
  elseif ($found -and $found.customization -ne 'system') { $ref = $found.referenceName }
  else {
    Write-Host "Inheriting type $($t.name)"
    $created = Invoke-Ado POST "$pbase/workitemtypes" @{
      inheritsFrom = $t.referenceName; color = $t.color; isDisabled = $false
      icon = $(if ($found -and $found.icon) { $found.icon } else { 'icon_clipboard' })
    }
    $ref = $created.referenceName
  }
  $states = (Invoke-Ado GET "$pbase/workitemtypes/$ref/states").value
  foreach ($st in $t.states) {
    # Add only states the type does not already have (system states are inherited).
    if (-not ($states | Where-Object { $_.name -eq $st.name })) {
      Write-Host "  Adding state $($st.name) to $($t.name)"
      [void](Invoke-Ado POST "$pbase/workitemtypes/$ref/states" @{
        # No order: the scenario index can break the server's rule that states follow the
        # category order (VS403085) once inherited states are counted. The server places it.
        name = $st.name; color = $st.color; stateCategory = $st.category
      })
    }
  }
}

# Portfolio level (custom backlog behavior) and requirement-level membership. On 25H2 the
# custom level inherits System.PortfolioBacklogBehavior and lands above Epics (rank 50); the
# requirement level is System.RequirementBacklogBehavior.
$behaviors = (Invoke-Ado GET "$pbase/behaviors").value
# Adding a type to a level is a POST (PUT answers 405), and fails if it is already there.
function Add-TypeBehavior([string] $typeRef, [string] $behaviorRef, [bool] $isDefault) {
  $have = (Invoke-Ado GET "$pbase/workitemtypesbehaviors/$typeRef/behaviors").value
  if ($have | Where-Object { $_.behavior.id -eq $behaviorRef }) { return }
  [void](Invoke-Ado POST "$pbase/workitemtypesbehaviors/$typeRef/behaviors" @{
    behavior = @{ id = $behaviorRef }; isDefault = $isDefault; isLegacyDefault = $false
  })
}
$allTypes = (Invoke-Ado GET "$pbase/workitemtypes").value
$customNames = @($s.process.types | Where-Object { $_.custom } | ForEach-Object { $_.name })
foreach ($level in $s.process.backlogs.portfolio) {
  $customHere = @($level.types | Where-Object { $customNames -contains $_ })
  if (-not $customHere.Count) { continue }
  $b = $behaviors | Where-Object { $_.name -eq $level.name }
  if (-not $b) {
    Write-Host "Creating backlog level $($level.name)"
    $first = $s.process.types | Where-Object { $_.name -eq $customHere[0] }
    $b = Invoke-Ado POST "$pbase/behaviors" @{
      name = $level.name; color = $first.color; inherits = 'System.PortfolioBacklogBehavior'
    }
  }
  foreach ($tn in $customHere) {
    $ty = Find-Type $allTypes $tn
    Add-TypeBehavior $ty.referenceName $b.referenceName $true
  }
}
foreach ($tn in $s.process.backlogs.requirement.types) {
  if ($customNames -notcontains $tn) { continue }
  $ty = Find-Type $allTypes $tn
  if ($ty) {
    Add-TypeBehavior $ty.referenceName 'System.RequirementBacklogBehavior' $false
  }
}

# Optional item values (tools/scenario/README.md) and the fields that hold them. The system
# dates (changedDate, stateChangeDate, closedDate) are set by the server on every save, so
# they are NOT seeded; see README.md.
$optionalFields = [ordered]@{
  blockedReason = 'Custom.BlockingReason'
  blocked       = 'Microsoft.VSTS.CMMI.Blocked'
  externalOwner = 'Custom.ExternalOwner'
  targetDate    = 'Microsoft.VSTS.Scheduling.TargetDate'
  rank          = 'Microsoft.VSTS.Common.StackRank'
  remainingWork = 'Microsoft.VSTS.Scheduling.RemainingWork'
}

# Custom fields (reference names starting with Custom.), created if missing, then added to
# the types of the scenario, as are the system fields holding optional values: the types the
# scenario field's `types` names, else every type. A system field is never created: one the
# collection does not list is skipped with a warning. The stock Blocked field
# (Microsoft.VSTS.CMMI.Blocked) belongs to the CMMI and Scrum processes; an Agile process has it
# on no type, so it is added to the inherited types as an existing field. UNVERIFIED on a server:
# that the collection lists it and that an Agile-inherited type takes it.
$serverFields = (Invoke-Ado GET "$base/_apis/wit/fields").value
$typeFields = @{}   # type name -> field reference names, read before adding (and again below)
$customFields = @($s.process.fields | Where-Object { $_.referenceName -like 'Custom.*' })
$systemOptional = @($optionalFields.Values | Where-Object { $_ -notlike 'Custom.*' } | ForEach-Object {
  $ref = $_
  $def = @($s.process.fields | Where-Object { $_.referenceName -eq $ref })
  if ($def.Count) { $def[0] } else { [pscustomobject]@{ referenceName = $ref } }
})
foreach ($f in ($customFields + $systemOptional)) {
  $listed = [bool]($serverFields | Where-Object { $_.referenceName -eq $f.referenceName })
  if ($f.referenceName -like 'Custom.*' -and -not $listed) {
    Write-Host "Creating field $($f.referenceName)"
    [void](Invoke-Ado POST "$base/_apis/wit/fields" @{
      name = $f.name; referenceName = $f.referenceName; type = $f.type; usage = 'workItem'
    })
  }
  elseif (-not $listed) {
    Write-Warning "Field $($f.referenceName) is not on the server; not added to any type."
    continue
  }
  $onTypes = if ($f.PSObject.Properties['types'] -and $null -ne $f.types) { @($f.types) } else { $null }
  foreach ($t in $s.process.types) {
    if ($null -ne $onTypes -and $onTypes -notcontains $t.name) { continue }
    $ty = Find-Type $allTypes $t.name
    if (-not $ty) { continue }
    if (-not $typeFields.ContainsKey($t.name)) {
      $typeFields[$t.name] = @((Invoke-Ado GET "$pbase/workitemtypes/$($ty.referenceName)/fields").value |
        ForEach-Object { $_.referenceName })
    }
    if ($typeFields[$t.name] -contains $f.referenceName) { continue }
    Write-Host "  Adding field $($f.referenceName) to $($t.name)"
    try {
      [void](Invoke-Ado POST "$pbase/workitemtypes/$($ty.referenceName)/fields" @{
        referenceName = $f.referenceName; required = $false; allowGroups = $false
      })
    }
    catch { Write-Warning "Field $($f.referenceName) on $($t.name): $($_.Exception.Message)" }
  }
}

# Fields each type has after the above, so an optional value is set only where it can be.
foreach ($t in $s.process.types) {
  $ty = Find-Type $allTypes $t.name
  if (-not $ty) { continue }
  $typeFields[$t.name] = @((Invoke-Ado GET "$pbase/workitemtypes/$($ty.referenceName)/fields").value |
    ForEach-Object { $_.referenceName })
}

# Projects. Project $Name on process $ProcessTypeId, created if missing; waits for creation.
function New-ProjectIfMissing([string] $Name, [string] $ProcessTypeId) {
  $proj = (Invoke-Ado GET "$base/_apis/projects?`$top=500").value | Where-Object { $_.name -eq $Name }
  if ($proj) { Write-Host "Project exists: $Name"; return }
  Write-Host "Creating project $Name"
  $op = Invoke-Ado POST "$base/_apis/projects" @{
    name = $Name; description = 'Synthetic test project'; visibility = 0
    capabilities = @{
      versioncontrol = @{ sourceControlType = 'Git' }
      processTemplate = @{ templateTypeId = $ProcessTypeId }
    }
  }
  for ($n = 0; $n -lt 90; $n++) {
    Start-Sleep -Seconds 3
    $st = Invoke-Ado GET "$base/_apis/operations/$($op.id)"
    if ($st.status -eq 'succeeded') { return }
    if ($st.status -in 'failed', 'cancelled') { throw "Project creation $($st.status)." }
  }
  throw "Project creation of $Name did not finish in time."
}
New-ProjectIfMissing $s.project $processId

# Other projects (optional `otherProjects`, `otherProcesses`): no work items, for the project
# list. Each is on `process` or on one of `otherProcesses` (created if missing). The server
# names the default team `<project> Team`; a scenario team with another name is only warned
# about. `otherTeams` are created if missing.
foreach ($other in @($s.otherProjects | Where-Object { $_ })) {
  if ($other.process -eq $s.process.name) { $otherProcessId = $processId }
  else {
    $def = @($s.otherProcesses | Where-Object { $_.name -eq $other.process })
    if (-not $def.Count) { throw "otherProjects: $($other.name) names an unknown process '$($other.process)'." }
    $otherProcessId = (Resolve-ScenarioProcess $def[0].name $def[0].parent).typeId
  }
  New-ProjectIfMissing $other.name $otherProcessId
  $otherEnc = [uri]::EscapeDataString($other.name)
  $detail = Invoke-Ado GET "$base/_apis/projects/$otherEnc"
  if ($detail.defaultTeam.name -ne $other.team) {
    Write-Warning "$($other.name): default team is '$($detail.defaultTeam.name)', the scenario says '$($other.team)'."
  }
  $teams = (Invoke-Ado GET "$base/_apis/projects/$otherEnc/teams?`$top=500").value
  foreach ($tn in @($other.otherTeams | Where-Object { $_ })) {
    if ($teams | Where-Object { $_.name -eq $tn }) { Write-Host "Team exists: $tn"; continue }
    Write-Host "Creating team $tn in $($other.name)"
    [void](Invoke-Ado POST "$base/_apis/projects/$otherEnc/teams" @{ name = $tn; description = 'Synthetic test team' })
  }
}
# The scenario project's other teams (optional `teams`), created if missing.
$pjEnc = [uri]::EscapeDataString($s.project)
$pjTeams = (Invoke-Ado GET "$base/_apis/projects/$pjEnc/teams?`$top=500").value
$otherTeams = @($s.teams | Where-Object { $_ -and $_.name -ne $s.team })
foreach ($t in $otherTeams) {
  if ($pjTeams | Where-Object { $_.name -eq $t.name }) { Write-Host "Team exists: $($t.name)"; continue }
  Write-Host "Creating team $($t.name) in $($s.project)"
  [void](Invoke-Ado POST "$base/_apis/projects/$pjEnc/teams" @{ name = $t.name; description = 'Synthetic test team' })
}
if ($SkipItems) {
  Write-Host 'SkipItems: no team settings, iterations, areas or work items; map file not written.'
  return
}
$pjBase = "$base/$pjEnc"

# Iterations (direct children of the project root).
foreach ($it in $s.iterations) {
  $name = ($it.path -split '\\')[-1]
  $body = @{ name = $name }
  $attr = @{}
  if ($it.start) { $attr.startDate = $it.start }
  if ($it.finish) { $attr.finishDate = $it.finish }
  if ($attr.Count) { $body.attributes = $attr }
  try { [void](Invoke-Ado POST "$pjBase/_apis/wit/classificationnodes/iterations" $body) }
  catch {
    if ($_.Exception.Message -match 'already exists|VS402371') { Write-Host "Iteration exists: $name" }
    else { throw }
  }
}

# Areas (optional `areas`, parents before children), created if missing.
foreach ($a in @($s.areas | Where-Object { $_ })) {
  $parts = $a -split '\\'
  $parent = ''
  if ($parts.Count -gt 2) {
    $parent = '/' + (($parts[1..($parts.Count - 2)] | ForEach-Object { [uri]::EscapeDataString($_) }) -join '/')
  }
  try { [void](Invoke-Ado POST "$pjBase/_apis/wit/classificationnodes/areas$parent" @{ name = $parts[-1] }) }
  catch {
    if ($_.Exception.Message -match 'already exists|VS402371') { Write-Host "Area exists: $a" }
    else { throw }
  }
}

# Team settings, per team (the default one and the other teams of `teams`), in this order:
# 1. Backlog iteration: the project root. A team created through REST has none, and until it
#    is set the server answers its backlog configuration with HTTP 500 TF400497
#    (InvalidTeamSettingsException). Sprints must also sit under it.
# 2. Area paths (team field values), when the scenario lists the team in `teams`.
# 3. Backlogs: a new team shows only Features and Stories (Epics and a new custom portfolio
#    level start hidden), and the app leaves hidden levels out. Show every level.
# 4. Sprints, when the scenario lists the team in `teams`. Sprints a team has that the
#    scenario does not list (e.g. the process's default iterations) are removed from the team,
#    not from the project.
# 5. Days off (`daysOff`), per sprint: the scenario's ranges replace the team's days off in
#    that sprint (teamdaysoff, PATCH).
# Every step sets a value or skips what exists, so a re-run changes nothing.
$tree = Invoke-Ado GET "$pjBase/_apis/wit/classificationnodes/iterations?`$depth=1"
$iterationIds = @{}
foreach ($c in @($tree.children | Where-Object { $_ })) { $iterationIds["$($s.project)\$($c.name)"] = $c.identifier }
foreach ($tn in @($s.team) + @($otherTeams | ForEach-Object { $_.name })) {
  $tb = "$pjBase/$([uri]::EscapeDataString($tn))/_apis/work/teamsettings"
  [void](Invoke-Ado PATCH $tb @{ backlogIteration = $tree.identifier })
  $t = @($s.teams | Where-Object { $_ -and $_.name -eq $tn })[0]
  if ($t) {
    $values = @($t.areas | ForEach-Object { @{ value = $_.path; includeChildren = [bool]$_.includeChildren } })
    [void](Invoke-Ado PATCH "$tb/teamfieldvalues" @{ defaultValue = $t.areas[0].path; values = $values })
  }
  $cfg = Invoke-Ado GET "$pjBase/$([uri]::EscapeDataString($tn))/_apis/work/backlogconfiguration"
  $vis = @{}
  foreach ($pb in $cfg.portfolioBacklogs) { $vis[$pb.id] = $true }
  $vis[$cfg.requirementBacklog.id] = $true
  Write-Host "$($tn): showing team backlogs $(($cfg.portfolioBacklogs | ForEach-Object { $_.name }) -join ', ')"
  [void](Invoke-Ado PATCH $tb @{ backlogVisibilities = $vis })
  if (-not $t) { continue }
  $have = @((Invoke-Ado GET "$tb/iterations").value | Where-Object { $_ })
  foreach ($h in $have) {
    if ($t.iterations -notcontains $h.path) {
      Write-Host "$($t.name): removing sprint $($h.path) from the team"
      [void](Invoke-Ado DELETE "$tb/iterations/$($h.id)")
    }
  }
  foreach ($p in $t.iterations) {
    if ($have | Where-Object { $_.path -eq $p }) { continue }
    if (-not $iterationIds.ContainsKey($p)) { throw "$($t.name): iteration $p not found." }
    [void](Invoke-Ado POST "$tb/iterations" @{ id = $iterationIds[$p] })
  }
  Write-Host "$($t.name): sprints $($t.iterations -join ', '); areas $(($t.areas | ForEach-Object { $_.path }) -join ', ')"
  $daysOff = @($t.daysOff | Where-Object { $_ })
  foreach ($p in @($daysOff | ForEach-Object { $_.iteration } | Select-Object -Unique)) {
    if (-not $iterationIds.ContainsKey($p)) { throw "$($t.name): days off: iteration $p not found." }
    $ranges = @($daysOff | Where-Object { $_.iteration -eq $p } |
      ForEach-Object { @{ start = "$($_.start)T00:00:00Z"; end = "$($_.end)T00:00:00Z" } })
    [void](Invoke-Ado PATCH "$tb/iterations/$($iterationIds[$p])/teamdaysoff" @{ daysOff = $ranges })
    Write-Host "$($t.name): days off in $($p): $(($ranges | ForEach-Object { $_.start.Substring(0, 10) + '..' + $_.end.Substring(0, 10) }) -join ', ')"
  }
}

if ($SetupOnly) {
  Write-Host 'SetupOnly: no work items; map file not written.'
  return
}

# -TeamSettingsOnly: a server seeded before areas and teams. Move the mapped items to their
# area, then stop; nothing is created twice.
if ($TeamSettingsOnly) {
  $known = Get-Content $MapPath -Raw | ConvertFrom-Json
  foreach ($i in @($s.items | Where-Object { $_.area })) {
    $id = $known.($i.key)
    if (-not $id) { Write-Warning "$($i.key): not in $MapPath; area not set."; continue }
    $ops = @(, @{ op = 'add'; path = '/fields/System.AreaPath'; value = $i.area })
    [void](Invoke-Ado PATCH "$base/_apis/wit/workitems/$($id)?bypassRules=true" $ops 'application/json-patch+json')
    Write-Host "$($i.key) ($id): area $($i.area)"
  }
  return
}

# Work items, pass 1: create without links. bypassRules lets us set State directly.
$map = [ordered]@{}
foreach ($i in $s.items) {
  $ops = @(
    @{ op = 'add'; path = '/fields/System.Title'; value = $i.title },
    @{ op = 'add'; path = '/fields/System.State'; value = $i.state },
    @{ op = 'add'; path = '/fields/System.IterationPath'; value = $i.iteration }
  )
  if ($i.area) { $ops += @{ op = 'add'; path = '/fields/System.AreaPath'; value = $i.area } }
  if ($i.tags -and $i.tags.Count) { $ops += @{ op = 'add'; path = '/fields/System.Tags'; value = ($i.tags -join '; ') } }
  if ($null -ne $i.points) { $ops += @{ op = 'add'; path = '/fields/Microsoft.VSTS.Scheduling.StoryPoints'; value = $i.points } }
  if ($null -ne $i.priority) { $ops += @{ op = 'add'; path = '/fields/Microsoft.VSTS.Common.Priority'; value = $i.priority } }
  if ($i.assignee -and -not $SkipAssignee) { $ops += @{ op = 'add'; path = '/fields/System.AssignedTo'; value = $i.assignee } }
  foreach ($k in $optionalFields.Keys) {
    $v = $i.$k
    if ($null -eq $v) { continue }
    $ref = $optionalFields[$k]
    if ($typeFields[$i.type] -contains $ref) { $ops += @{ op = 'add'; path = "/fields/$ref"; value = $v } }
    else { Write-Warning "$($i.key): $ref is not on type $($i.type); $k not seeded." }
  }
  $type = [uri]::EscapeDataString($i.type)
  $wi = Invoke-Ado POST "$pjBase/_apis/wit/workitems/`$${type}?bypassRules=true" $ops 'application/json-patch+json'
  $map[$i.key] = $wi.id
  Write-Host "Created $($i.key) -> $($wi.id)"
}

# Pass 2: parent and dependency links.
function Add-Link($fromKey, $rel, $toKey) {
  $url = "$base/_apis/wit/workItems/$($map[$toKey])"
  $ops = @(, @{ op = 'add'; path = '/relations/-'; value = @{ rel = $rel; url = $url } })
  [void](Invoke-Ado PATCH "$base/_apis/wit/workitems/$($map[$fromKey])?bypassRules=true" $ops 'application/json-patch+json')
}
foreach ($i in $s.items) {
  if ($i.parent) { Add-Link $i.key 'System.LinkTypes.Hierarchy-Reverse' $i.parent }
}
foreach ($d in $s.dependencies) {
  Add-Link $d.predecessor 'System.LinkTypes.Dependency-Forward' $d.successor
}

$map | ConvertTo-Json | Set-Content -Path $MapPath -Encoding UTF8
Write-Host "Wrote key -> id map to $MapPath"
