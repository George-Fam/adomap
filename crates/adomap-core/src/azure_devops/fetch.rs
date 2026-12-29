use std::collections::{HashMap, HashSet};

use futures_util::stream::{self, StreamExt};
use serde_json::Value;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};
use crate::domain::work_item::{
    DayRange, Dependency, ForecastTeam, Iteration, Snapshot, StateCategory, TeamCalendar, TeamLane,
    Weekday, WorkItem,
};
use crate::presets;

use super::discovery;
use super::linked::{keep_open_links, linked_items, unread_warning};
use super::transport::{Scope, Transport};
use super::unknown::unknown_use;
use super::wiql::{self, decode, field as wiql_field, quote as wiql_quote};
use super::wire::WorkItem as WireItem;
use super::wire::{
    BatchRequest, ClassificationNode, List, NodeAttributes, TeamDaysOff, TeamFieldValues,
    TeamIteration, TeamSetting,
};

const ITERATION_TREE: &str = "wit/classificationnodes/Iterations";
const ITERATION_DEPTH: &str = "10";
const TEAM_SETTINGS: &str = "work/teamsettings";
const TEAM_ITERATIONS: &str = "work/teamsettings/iterations";
const TEAM_FIELD_VALUES: &str = "work/teamsettings/teamfieldvalues";
const TEAM_DAYS_OFF: &str = "work/teamsettings/iterations/teamdaysoff";
/// Cap on sprints queried for team days off (~1 year of two-week sprints, one request each).
const MAX_DAYS_OFF_SPRINTS: usize = 26;
/// Future sprints kept in that window after the current one.
const DAYS_OFF_FUTURE: usize = 4;
/// Margin in days around sprint edges: the page picks the sprint in the viewer's time zone
/// while this code compares UTC days, so near a boundary both neighbours are read.
const SHOWN_SPRINT_MARGIN: i64 = 2;
const DAYS_OFF_CONCURRENCY: usize = 4;
const FORECAST_TEAMS_CONCURRENCY: usize = 4;

/// What a caller needs from a snapshot. `Burndown` and `Cards` serve dashboard widgets in
/// sandboxed frames that cannot cache, so they skip forecast teams and unread calendar data
/// (`Burndown` reads days off for the shown sprint only; `Cards` reads no calendar).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotParts {
    All,
    Burndown {
        now: u64,
    },
    Cards,
    /// What `Cards` reads plus linked unshown items: used by the Held up widget, whose
    /// "holds up" count follows links (`Cards` serves the sprint summary widget, which shows
    /// no links).
    LinkedCards,
}

impl SnapshotParts {
    fn judges_links(self) -> bool {
        matches!(self, SnapshotParts::All | SnapshotParts::LinkedCards)
    }
}

pub async fn fetch_teams<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
) -> Result<Snapshot, AppError> {
    fetch_parts(transport, target, profile, overlay, SnapshotParts::All).await
}

/// A lane team uses the overlay's hidden types, states and WIQL filter, but not its area path
/// (which narrows the primary team only).
pub async fn fetch_parts<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    parts: SnapshotParts,
) -> Result<Snapshot, AppError> {
    let primary = TeamScope::of(target);
    let lanes: Vec<TeamScope> = target
        .lane_teams
        .iter()
        .filter_map(|t| TeamScope::named(t))
        .collect();
    let mut warnings = Vec::new();
    let base = build_wiql(profile, overlay, None)?;
    check_query_len(base.as_ref().map_or(0, |q| q.chars().count()))?;
    let mut members: HashMap<u32, Vec<String>> = HashMap::new();
    let (query, mut scoped) = team_query(
        transport,
        primary.as_ref(),
        profile,
        overlay,
        base,
        &mut warnings,
    )
    .await?;
    let mut ids = query_ids(transport, query).await?;
    if let Some(p) = &primary {
        for id in &ids {
            members.entry(*id).or_default().push(p.name.clone());
        }
    }
    if !lanes.is_empty() {
        let lane_overlay = ProjectOverlay {
            area_path: String::new(),
            ..overlay.clone()
        };
        let mut known: HashSet<u32> = ids.iter().copied().collect();
        for lane in &lanes {
            let lane_base = build_wiql(profile, &lane_overlay, None)?;
            let (query, lane_scoped) = team_query(
                transport,
                Some(lane),
                profile,
                &lane_overlay,
                lane_base,
                &mut warnings,
            )
            .await?;
            scoped |= lane_scoped;
            for id in query_ids(transport, query).await? {
                let teams = members.entry(id).or_default();
                if !teams.contains(&lane.name) {
                    teams.push(lane.name.clone());
                }
                if known.insert(id) {
                    ids.push(id);
                }
            }
        }
    }
    let mut wire_items = fetch_batches(transport, &ids).await?;
    if scoped {
        add_ancestors(transport, target, profile, overlay, &mut wire_items).await?;
    }
    let mut linked = HashSet::new();
    // Optional step: any error becomes a warning and the refresh continues.
    if parts.judges_links() {
        match linked_items(transport, target, profile, overlay, &wire_items).await {
            Ok(found) => {
                linked.extend(found.iter().map(|w| w.id));
                wire_items.extend(found);
            }
            Err(e) => warnings.push(unread_warning(&e)),
        }
    }
    let (mut items, mut dependencies, mut outside_dependencies) =
        map_items(target, profile, overlay, &wire_items);
    let unknown =
        (parts == SnapshotParts::All).then(|| unknown_use(profile, overlay, &items, &wire_items));
    keep_open_links(
        &linked,
        &items,
        &mut dependencies,
        &mut outside_dependencies,
    );
    for item in &mut items {
        if let Some(teams) = members.remove(&item.id) {
            item.teams = teams;
        }
    }
    // Items are the point of a refresh: the project's iterations, or a refused team settings
    // call, degrade the columns, not the fetch. Network, TLS and allowlist errors still stop it.
    let mut project_cache = None;
    let (iterations, sprints) = match &primary {
        None => (
            project_iterations_once(transport, &mut project_cache, &mut warnings).await,
            Vec::new(),
        ),
        Some(t) => team_columns(transport, t, &mut project_cache, &mut warnings).await?,
    };
    let mut teams = Vec::new();
    if let Some(p) = &primary {
        teams.push(TeamLane {
            project: target.project.clone(),
            team: p.name.clone(),
            iterations: iterations.clone(),
        });
    }
    for lane in &lanes {
        let (lane_iterations, _) =
            team_columns(transport, lane, &mut project_cache, &mut warnings).await?;
        teams.push(TeamLane {
            project: target.project.clone(),
            team: lane.name.clone(),
            iterations: lane_iterations,
        });
    }
    let calendar = match parts {
        SnapshotParts::Cards | SnapshotParts::LinkedCards => None,
        SnapshotParts::All | SnapshotParts::Burndown { .. } => {
            let mut days_off = days_off_window(&sprints);
            if let SnapshotParts::Burndown { now } = parts {
                // The page's as-of date is the later of the fetch time and the newest item change.
                let changed = items.iter().filter_map(|it| it.changed.as_deref());
                let latest = changed.filter_map(day_number).max();
                let today = latest.max(Some((now / 86_400) as i64)).unwrap_or_default();
                let shown = shown_sprints(&sprints, today);
                days_off.retain(|id| shown.contains(&id.as_str()));
            }
            team_calendar(transport, primary.as_ref(), days_off, &mut warnings).await?
        }
    };
    let project_iterations = match &primary {
        Some(_) if parts == SnapshotParts::All => {
            other_sprints(transport, project_cache, &mut warnings).await?
        }
        _ => Vec::new(),
    };
    let (default_team, forecast_teams) = match &primary {
        None if parts == SnapshotParts::All => {
            whole_project_teams(transport, target, profile, overlay, &items, &mut warnings).await?
        }
        _ => (None, Vec::new()),
    };
    Ok(Snapshot {
        items,
        dependencies,
        iterations,
        warnings,
        calendar,
        teams,
        outside_dependencies,
        default_team,
        forecast_teams,
        project_iterations,
        unknown,
    })
}

async fn whole_project_teams<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    items: &[WorkItem],
    warnings: &mut Vec<String>,
) -> Result<(Option<String>, Vec<ForecastTeam>), AppError> {
    let listed = match discovery::list_teams(transport, &target.project).await {
        Ok(teams) => teams,
        Err(e) if falls_back(&e) => {
            warnings.push(format!(
                "The project's teams are unavailable ({}); the forecast uses the project's iterations.",
                e.message
            ));
            return Ok((None, Vec::new()));
        }
        Err(e) => return Err(e),
    };
    if listed.is_empty() {
        return Ok((None, Vec::new()));
    }
    let Some(default) = listed.iter().find(|t| t.is_default).map(|t| t.name.clone()) else {
        warnings.push(
            "The project's default team is unknown; the forecast uses the project's iterations."
                .into(),
        );
        return Ok((None, Vec::new()));
    };
    // As a lane: the overlay's hidden types, states and WIQL filter, not its area path.
    let team_overlay = ProjectOverlay {
        area_path: String::new(),
        ..overlay.clone()
    };
    let base = build_wiql(profile, &team_overlay, None)?;
    let base_len = base.as_ref().map_or(0, |q| q.chars().count());
    let known: HashSet<u32> = items.iter().map(|it| it.id).collect();
    let (team_overlay, known) = (&team_overlay, &known);
    let scopes: Vec<TeamScope> = listed
        .iter()
        .filter_map(|t| TeamScope::named(&t.name))
        .collect();
    let answers: Vec<Result<(ForecastTeam, bool), AppError>> = stream::iter(scopes)
        .map(|t| async move {
            let members = match read_team_areas(transport, &t, profile).await? {
                Ok(areas)
                    if areas.terms.len() <= MAX_TEAM_AREAS
                        && base_len + " AND ".len() + areas.clause.chars().count()
                            <= MAX_WIQL_CHARS =>
                {
                    let query = build_wiql(profile, team_overlay, Some(&areas.clause))?;
                    let mut ids = query_ids(transport, query).await?;
                    ids.retain(|id| known.contains(id));
                    Some(ids)
                }
                _ => None,
            };
            let (iterations, refused) = match team_iterations(transport, &t.scope).await {
                Ok(found) => (found.into_iter().map(|s| s.iteration).collect(), false),
                Err(e) if falls_back(&e) => (Vec::new(), true),
                Err(e) => return Err(e),
            };
            let missing = members.is_none() || refused;
            Ok((
                ForecastTeam {
                    team: t.name,
                    iterations,
                    members,
                },
                missing,
            ))
        })
        .buffered(FORECAST_TEAMS_CONCURRENCY)
        .collect()
        .await;
    let mut teams = Vec::new();
    let mut missing = Vec::new();
    for answer in answers {
        let (team, gap) = answer?;
        if gap {
            missing.push(team.team.clone());
        }
        teams.push(team);
    }
    if !missing.is_empty() {
        warnings.push(format!(
            "The area paths or sprints of {} are unavailable; the forecast counts cards it cannot match to a team at the pace of {default}.",
            missing.join(", ")
        ));
    }
    Ok((Some(default), teams))
}

/// The overlay's area path replaces the team's areas, so team areas are not read when it is set.
async fn team_query<T: Transport>(
    transport: &T,
    team: Option<&TeamScope>,
    profile: &Profile,
    overlay: &ProjectOverlay,
    base: Option<String>,
    warnings: &mut Vec<String>,
) -> Result<(Option<String>, bool), AppError> {
    let base_len = base.as_ref().map_or(0, |q| q.chars().count());
    let areas = match team {
        Some(t) if overlay.area_path.trim().is_empty() => {
            team_areas(transport, t, profile, base_len, warnings).await?
        }
        _ => None,
    };
    Ok(match &areas {
        Some(areas) => (build_wiql(profile, overlay, Some(&areas.clause))?, true),
        None => (base, false),
    })
}

async fn team_columns<T: Transport>(
    transport: &T,
    t: &TeamScope,
    cache: &mut Option<Vec<Iteration>>,
    warnings: &mut Vec<String>,
) -> Result<(Vec<Iteration>, Vec<TeamSprint>), AppError> {
    let why = match team_iterations(transport, &t.scope).await {
        Ok(found) if !found.is_empty() => {
            let iterations = found.iter().map(|s| s.iteration.clone()).collect();
            return Ok((iterations, found));
        }
        Ok(_) => format!(
            "{} has no sprints selected; showing the project's iterations.",
            capitalized(&t.label)
        ),
        Err(e) if falls_back(&e) => format!(
            "The sprints of {} are unavailable ({}); showing the project's iterations.",
            t.label, e.message
        ),
        Err(e) => return Err(e),
    };
    warnings.push(why);
    let iterations = project_iterations_once(transport, cache, warnings).await;
    Ok((iterations, Vec::new()))
}

async fn project_iterations_once<T: Transport>(
    transport: &T,
    cache: &mut Option<Vec<Iteration>>,
    warnings: &mut Vec<String>,
) -> Vec<Iteration> {
    if let Some(found) = cache {
        return found.clone();
    }
    let found = project_iterations(transport, warnings).await;
    *cache = Some(found.clone());
    found
}

/// A chosen team waits for work in the sprints of other teams, which its own settings do not list.
async fn other_sprints<T: Transport>(
    transport: &T,
    known: Option<Vec<Iteration>>,
    warnings: &mut Vec<String>,
) -> Result<Vec<Iteration>, AppError> {
    if let Some(found) = known {
        return Ok(found);
    }
    match fetch_iterations(transport).await {
        Ok(found) => Ok(found),
        // The items were read with the same sign-in and the same right, so a refusal here means that it has ended.
        Err(e) if falls_back(&e) && e.code != ErrorCode::Auth => {
            warnings.push(format!(
                "The sprints of other teams are unavailable ({}); items in them have no sprint dates.",
                e.message
            ));
            Ok(Vec::new())
        }
        Err(e) => Err(e),
    }
}

async fn team_calendar<T: Transport>(
    transport: &T,
    team: Option<&TeamScope>,
    days_off: Vec<String>,
    warnings: &mut Vec<String>,
) -> Result<Option<TeamCalendar>, AppError> {
    let project = Scope::Project;
    let (scope, label) = match team {
        Some(t) => (&t.scope, t.label.as_str()),
        None => (&project, "the project's default team"),
    };
    let read = async {
        let bytes = transport.get(scope, TEAM_SETTINGS, &[]).await?;
        decode::<TeamSetting>(&bytes, TEAM_SETTINGS)
    };
    let settings = match read.await {
        Ok(s) => s,
        Err(e) if falls_back(&e) => {
            warnings.push(format!(
                "The working days of {label} are unavailable ({}); every day counts as a working day.",
                e.message
            ));
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    let working_days = working_days(&settings.working_days);
    if working_days.is_empty() {
        return Ok(None);
    }
    let days_off = match team {
        Some(t) => team_days_off(transport, t, days_off, warnings).await?,
        None => Vec::new(),
    };
    Ok(Some(TeamCalendar {
        working_days,
        days_off,
    }))
}

/// Accepts English day names or .NET `DayOfWeek` numbers (0 = Sunday); skips unknown values.
/// Accepts English day names (any case) or .NET `DayOfWeek` numbers (0 = Sunday), matching the server's wire format.
fn working_days(values: &[Value]) -> Vec<Weekday> {
    let mut days: Vec<Weekday> = values.iter().filter_map(weekday).collect();
    days.sort();
    days.dedup();
    days
}

fn weekday(v: &Value) -> Option<Weekday> {
    if let Some(n) = v.as_u64() {
        return usize::try_from(n)
            .ok()
            .and_then(|n| Weekday::ALL.get(n).copied());
    }
    let name = v.as_str()?.trim().to_ascii_lowercase();
    Weekday::ALL.into_iter().find(|d| d.name() == name)
}

async fn team_days_off<T: Transport>(
    transport: &T,
    team: &TeamScope,
    sprint_ids: Vec<String>,
    warnings: &mut Vec<String>,
) -> Result<Vec<DayRange>, AppError> {
    let scope = &team.scope;
    let answers: Vec<Result<TeamDaysOff, AppError>> = stream::iter(sprint_ids)
        .map(|id| async move {
            // Owned, so the future is `Send` for any lifetime (a `&str` item is not).
            let resource = format!("{TEAM_ITERATIONS}/{id}/teamdaysoff");
            let bytes = transport.get(scope, &resource, &[]).await?;
            decode::<TeamDaysOff>(&bytes, TEAM_DAYS_OFF)
        })
        .buffered(DAYS_OFF_CONCURRENCY)
        .collect()
        .await;
    let mut out = Vec::new();
    let mut refused = None;
    for answer in answers {
        match answer {
            Ok(d) => out.extend(d.days_off.iter().filter_map(|r| {
                let start = r.start.as_deref().and_then(date_part)?;
                let end = r.end.as_deref().and_then(date_part).unwrap_or(start);
                (start <= end).then(|| DayRange {
                    start: start.to_string(),
                    end: end.to_string(),
                })
            })),
            Err(e) if falls_back(&e) => {
                refused.get_or_insert(e);
            }
            Err(e) => return Err(e),
        }
    }
    if let Some(e) = refused {
        warnings.push(format!(
            "The team days off of {} are unavailable ({}); only its working days of the week count.",
            team.label, e.message
        ));
    }
    out.sort_by(|a, b| (&a.start, &a.end).cmp(&(&b.start, &b.end)));
    out.dedup();
    Ok(out)
}

/// Keeps dated sprints with safe GUID path segments, windowed around the current (or last past) sprint.
fn days_off_window(sprints: &[TeamSprint]) -> Vec<String> {
    let dated: Vec<&TeamSprint> = sprints
        .iter()
        .filter(|s| s.iteration.start.is_some() && s.iteration.finish.is_some())
        .filter(|s| {
            s.id.as_deref().is_some_and(|id| {
                !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            })
        })
        .collect();
    let frame = |s: &TeamSprint, f: &str| {
        s.time_frame
            .as_deref()
            .is_some_and(|t| t.eq_ignore_ascii_case(f))
    };
    let anchor = dated
        .iter()
        .position(|s| frame(s, "current"))
        .or_else(|| dated.iter().rposition(|s| frame(s, "past")));
    let end = anchor.map_or(dated.len(), |a| (a + 1 + DAYS_OFF_FUTURE).min(dated.len()));
    let start = end.saturating_sub(MAX_DAYS_OFF_SPRINTS);
    dated[start..end]
        .iter()
        .filter_map(|s| s.id.clone())
        .collect()
}

/// Covers the sprint `shownSprint` in `src/domain/currentSprint.ts` picks (earliest running today,
/// else last started, else first), plus any sprints overlapping its dates because their days off
/// apply to the same days.
fn shown_sprints(sprints: &[TeamSprint], today: i64) -> Vec<&str> {
    let span = |s: &TeamSprint| {
        let start = day_number(s.iteration.start.as_deref()?)?;
        let finish = s.iteration.finish.as_deref().and_then(day_number);
        Some((start, finish.unwrap_or(i64::MAX - SHOWN_SPRINT_MARGIN)))
    };
    let mut spans: Vec<(i64, i64)> = sprints.iter().filter_map(span).collect();
    spans.sort_unstable();
    let started = |s: &(i64, i64), margin: i64| s.0 + margin <= today;
    let current = |s: &(i64, i64), margin: i64| started(s, margin) && today <= s.1 - margin;
    let mut shown: Vec<(i64, i64)> = Vec::new();
    match spans.iter().position(|s| current(s, SHOWN_SPRINT_MARGIN)) {
        Some(n) => shown.extend(
            spans[..=n]
                .iter()
                .filter(|s| current(s, -SHOWN_SPRINT_MARGIN)),
        ),
        None => {
            let last = spans.iter().rposition(|s| started(s, SHOWN_SPRINT_MARGIN));
            shown.extend(spans.iter().enumerate().filter_map(|(n, s)| {
                let latest = n >= last.unwrap_or(0) && started(s, -SHOWN_SPRINT_MARGIN);
                let first = last.is_none() && n == 0;
                (latest || first || current(s, -SHOWN_SPRINT_MARGIN)).then_some(*s)
            }));
        }
    }
    sprints
        .iter()
        .filter(|s| span(s).is_some_and(|s| shown.iter().any(|o| s.0 <= o.1 && o.0 <= s.1)))
        .filter_map(|s| s.id.as_deref())
        .collect()
}

fn day_number(iso: &str) -> Option<i64> {
    let d = date_part(iso)?;
    let month = d[5..7].parse().ok()?;
    let day = d[8..].parse().ok()?;
    Some(crate::civil::days_from_civil(
        d[..4].parse().ok()?,
        month,
        day,
    ))
}

/// `YYYY-MM-DD` at the start of an ISO 8601 date, never converted to a time zone.
fn date_part(iso: &str) -> Option<&str> {
    let d = iso.get(..10)?;
    let b = d.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    (digits(0..4) && b[4] == b'-' && digits(5..7) && b[7] == b'-' && digits(8..10)).then_some(d)
}

async fn project_iterations<T: Transport>(
    transport: &T,
    warnings: &mut Vec<String>,
) -> Vec<Iteration> {
    fetch_iterations(transport).await.unwrap_or_else(|e| {
        warnings.push(format!("Iterations are unavailable: {}", e.message));
        Vec::new()
    })
}

pub(crate) struct TeamScope {
    pub(crate) name: String,
    pub(crate) scope: Scope,
    pub(crate) label: String,
}

impl TeamScope {
    pub(crate) fn of(target: &Target) -> Option<Self> {
        Self::named(&target.team)
    }

    pub(crate) fn named(team: &str) -> Option<Self> {
        match team.trim() {
            "" => None,
            t => Some(TeamScope {
                name: t.to_string(),
                scope: Scope::Team(t.to_string()),
                label: format!("team {t}"),
            }),
        }
    }
}

/// Team settings errors worth falling back from: the server answered, but would not or could
/// not serve them (401, 403, 404, another refusal, a body that does not fit, a 5xx). Network,
/// TLS and allowlist errors stop the fetch: the WIQL query would fail the same way.
pub(crate) fn falls_back(e: &AppError) -> bool {
    matches!(
        e.code,
        ErrorCode::Auth
            | ErrorCode::Forbidden
            | ErrorCode::NotFound
            | ErrorCode::Server
            | ErrorCode::Unexpected
            | ErrorCode::InvalidInput
    )
}

/// Microsoft documents a 32K-character limit on WIQL text; stay under it (counted in characters).
pub(crate) const MAX_WIQL_CHARS: usize = 32_000;

pub(crate) fn check_query_len(len: usize) -> Result<(), AppError> {
    if len > MAX_WIQL_CHARS {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            format!(
                "The query is too long ({len} characters, limit {MAX_WIQL_CHARS}): shorten \
                 the project's WIQL filter or hide types in the profile editor."
            ),
        ));
    }
    Ok(())
}
/// More team field values than this are not sent as a filter (a query of hundreds of `OR`s
/// is slow on the server even under the length limit).
const MAX_TEAM_AREAS: usize = 500;

fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().chain(c).collect())
        .unwrap_or_default()
}

pub(crate) async fn team_areas<T: Transport>(
    transport: &T,
    team: &TeamScope,
    profile: &Profile,
    base_len: usize,
    warnings: &mut Vec<String>,
) -> Result<Option<TeamAreas>, AppError> {
    let read = read_team_areas(transport, team, profile).await?;
    Ok(team_area_filter(team, read, base_len, warnings))
}

#[derive(Clone)]
pub(crate) struct PathTerm {
    pub(crate) field: String,
    pub(crate) under: bool,
    pub(crate) value: String,
}

impl PathTerm {
    pub(crate) fn wiql(&self) -> Result<String, AppError> {
        let op = if self.under { "UNDER" } else { "=" };
        let field = wiql_field(&self.field)?;
        Ok(format!("{field} {op} {}", wiql_quote(&self.value)))
    }

    fn matches(&self, value: &str) -> bool {
        match value.strip_prefix(&self.value) {
            Some("") => true,
            Some(rest) => self.under && rest.starts_with('\\'),
            None => false,
        }
    }
}

#[derive(Clone)]
pub(crate) struct TeamAreas {
    pub(crate) clause: String,
    pub(crate) terms: Vec<PathTerm>,
}

pub(crate) type TeamRead = Result<TeamAreas, String>;

pub(crate) async fn read_team_areas<T: Transport>(
    transport: &T,
    team: &TeamScope,
    profile: &Profile,
) -> Result<TeamRead, AppError> {
    let read = async {
        let bytes = transport.get(&team.scope, TEAM_FIELD_VALUES, &[]).await?;
        let values: TeamFieldValues = decode(&bytes, TEAM_FIELD_VALUES)?;
        team_area_clause(&values, area_field(profile).as_deref())
    };
    match read.await {
        Ok(found) => Ok(Ok(found)),
        Err(e) if falls_back(&e) => Ok(Err(e.message)),
        Err(e) => Err(e),
    }
}

pub(crate) fn team_area_filter(
    team: &TeamScope,
    read: TeamRead,
    base_len: usize,
    warnings: &mut Vec<String>,
) -> Option<TeamAreas> {
    let areas = match read {
        Ok(found) => found,
        Err(message) => {
            warnings.push(format!(
                "The area paths of {} are unavailable ({message}); showing the whole project's work items.",
                team.label
            ));
            return None;
        }
    };
    if areas.terms.len() > MAX_TEAM_AREAS
        || base_len + " AND ".len() + areas.clause.chars().count() > MAX_WIQL_CHARS
    {
        warnings.push(format!(
            "{} has too many area paths to filter by; showing the whole project's work items.",
            capitalized(&team.label)
        ));
        return None;
    }
    Some(areas)
}

/// `UNDER` works only on tree paths (the area field); custom team fields must use `=`.
/// The server-supplied field name is validated by `wiql_field` against bracket injection.
fn team_area_clause(
    team: &TeamFieldValues,
    area_field: Option<&str>,
) -> Result<TeamAreas, AppError> {
    let server = |m: &str| AppError::new(ErrorCode::Server, m);
    let name = team
        .field
        .as_ref()
        .ok_or_else(|| server("the team settings name no team field"))?;
    wiql_field(&name.reference_name)
        .map_err(|_| server("the team field is not a valid field reference"))?;
    if team.values.is_empty() {
        return Err(server("the team has no area paths"));
    }
    let is_tree = area_field.is_some_and(|a| a.eq_ignore_ascii_case(&name.reference_name));
    let terms: Vec<PathTerm> = team
        .values
        .iter()
        .map(|v| PathTerm {
            field: name.reference_name.clone(),
            under: v.include_children && is_tree,
            value: v.value.clone(),
        })
        .collect();
    let clause: Vec<String> = terms.iter().map(PathTerm::wiql).collect::<Result<_, _>>()?;
    let clause = format!("({})", clause.join(" OR "));
    Ok(TeamAreas { clause, terms })
}

struct TeamSprint {
    iteration: Iteration,
    id: Option<String>,
    time_frame: Option<String>,
}

async fn team_iterations<T: Transport>(
    transport: &T,
    scope: &Scope,
) -> Result<Vec<TeamSprint>, AppError> {
    let bytes = transport.get(scope, TEAM_ITERATIONS, &[]).await?;
    let list: List<TeamIteration> = decode(&bytes, TEAM_ITERATIONS)?;
    Ok(list
        .value
        .into_iter()
        .map(|i| {
            // Item form expected; a node path (`\Atlas\Iteration\Sprint 1`) is converted.
            let path = item_path(&i.path).filter(|_| i.path.starts_with('\\'));
            let time_frame = i.attributes.as_ref().and_then(|a| a.time_frame.clone());
            TeamSprint {
                iteration: iteration(path.unwrap_or(i.path), i.name, i.attributes.as_ref()),
                id: i.id,
                time_frame,
            }
        })
        .collect())
}

fn iteration(path: String, name: String, attributes: Option<&NodeAttributes>) -> Iteration {
    Iteration {
        path,
        name,
        start: attributes.and_then(|a| a.start_date.clone()),
        finish: attributes.and_then(|a| a.finish_date.clone()),
    }
}

/// Checks that the extra WIQL filter stays inside the `AND ( ... )` it is wrapped in:
/// parentheses balanced and never closed below zero, outside closed string literals.
/// Otherwise an imported profile could write `) OR (` and lift the `@project` scope.
fn check_wiql_filter(filter: &str) -> Result<(), AppError> {
    let refused = |why: &str| {
        AppError::new(
            ErrorCode::InvalidInput,
            format!("The project's WIQL filter is refused: {why}. Fix it in the profile editor."),
        )
    };
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for c in filter.chars() {
        match quote {
            // A doubled quote ('') closes and reopens the literal, which this handles too.
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None => match c {
                '\'' | '"' => quote = Some(c),
                '(' => depth += 1,
                ')' => {
                    depth = depth
                        .checked_sub(1)
                        .ok_or_else(|| refused("a ')' closes more than it opens"))?;
                }
                ';' => return Err(refused("it holds a ';'")),
                _ => {}
            },
        }
    }
    if quote.is_some() {
        return Err(refused("a string literal is not closed"));
    }
    if depth != 0 {
        return Err(refused("a '(' is not closed"));
    }
    Ok(())
}

/// Falls back to built-in presets for 0.3 profiles that omit `area_path`, without hard-coding a field name.
pub(crate) fn area_field(profile: &Profile) -> Option<String> {
    if let Some(field) = &profile.fields.area_path {
        return Some(field.clone());
    }
    let presets = presets::builtin();
    let own = presets.iter().filter(|p| p.origin == profile.origin);
    own.chain(presets.iter())
        .find_map(|p| p.fields.area_path.clone())
}

pub(crate) fn hidden_type(profile: &Profile, overlay: &ProjectOverlay, t: &str) -> bool {
    let has = |list: &[String]| list.iter().any(|h| h == t);
    has(&profile.hidden_types) || has(&overlay.hidden_types)
}

pub(super) fn visible_types<'a>(profile: &'a Profile, overlay: &ProjectOverlay) -> Vec<&'a str> {
    let mut types: Vec<&str> = Vec::new();
    // Dependency types may sit outside every level; Held up in Attention,
    // the Held up widget and get_blockers still list them.
    let level_types = profile.levels.iter().flat_map(|l| l.types.iter());
    for t in level_types.chain(profile.dependency_types.iter()) {
        if !hidden_type(profile, overlay, t) && !types.contains(&t.as_str()) {
            types.push(t);
        }
    }
    types
}

fn overlay_area(profile: &Profile, overlay: &ProjectOverlay) -> Result<Option<PathTerm>, AppError> {
    let area = overlay.area_path.trim();
    if area.is_empty() {
        return Ok(None);
    }
    let Some(field) = area_field(profile) else {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "The project has an area path, but the profile names no area path field. Set \
             it in the profile editor.",
        ));
    };
    Ok(Some(PathTerm {
        field,
        under: true,
        value: area.to_string(),
    }))
}

pub(crate) struct Selection {
    /// Conjunction of disjunctions (all terms in an inner list share one field); values are lowercased to match WIQL's case-insensitive comparison.
    all: Vec<Vec<PathTerm>>,
}

impl Selection {
    pub(crate) fn new(
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        team_areas: Option<TeamAreas>,
        iteration: Option<PathTerm>,
    ) -> Result<Option<Self>, AppError> {
        if !overlay.wiql_filter.trim().is_empty() {
            return Ok(None);
        }
        let equals = |field: &str, value: &str| PathTerm {
            field: field.to_string(),
            under: false,
            value: value.to_string(),
        };
        let types = visible_types(profile, overlay);
        let f = &profile.fields;
        let mut all = vec![
            vec![equals(&f.project, target.project.trim())],
            types.iter().map(|t| equals(&f.item_type, t)).collect(),
        ];
        match overlay_area(profile, overlay)? {
            Some(area) => all.push(vec![area]),
            None => all.extend(team_areas.map(|a| a.terms)),
        }
        all.extend(iteration.map(|i| vec![i]));
        for t in all.iter_mut().flatten() {
            t.value = t.value.to_lowercase();
        }
        Ok(Some(Selection { all }))
    }

    pub(crate) fn fields(&self) -> impl Iterator<Item = &str> {
        self.all.iter().flatten().map(|t| t.field.as_str())
    }

    pub(crate) fn matches<'a>(&self, value: impl Fn(&str) -> Option<&'a str>) -> bool {
        self.all.iter().all(|any| {
            let value = any.first().and_then(|t| value(&t.field));
            value.is_some_and(|v| {
                let v = v.to_lowercase();
                any.iter().any(|t| t.matches(&v))
            })
        })
    }
}

/// The overlay's area path, when set, replaces `team_areas`; the two are never ANDed.
pub(crate) fn build_wiql(
    profile: &Profile,
    overlay: &ProjectOverlay,
    team_areas: Option<&str>,
) -> Result<Option<String>, AppError> {
    let types = visible_types(profile, overlay);
    if types.is_empty() {
        return Ok(None);
    }
    let list = types
        .iter()
        .map(|t| wiql_quote(t))
        .collect::<Vec<_>>()
        .join(", ");
    let f = &profile.fields;
    let mut q = format!(
        "SELECT {} FROM WorkItems WHERE {} = @project AND {} IN ({})",
        wiql_field(&f.id)?,
        wiql_field(&f.project)?,
        wiql_field(&f.item_type)?,
        list
    );
    match (overlay_area(profile, overlay)?, team_areas) {
        (Some(area), _) => q.push_str(&format!(" AND {}", area.wiql()?)),
        (None, Some(clause)) => q.push_str(&format!(" AND {clause}")),
        (None, None) => {}
    }
    let filter = overlay.wiql_filter.trim();
    if !filter.is_empty() {
        check_wiql_filter(filter)?;
        q.push_str(&format!(" AND ({filter})"));
    }
    Ok(Some(q))
}

/// Server error code for "WIQL result exceeds the size limit" (typeKey
/// `WorkItemTrackingQueryResultSizeLimitExceededException`). The HTTP layer keeps the body's
/// `message` (which starts with this code) in the error text of a 400, so match on that.
const QUERY_TOO_LARGE_CODE: &str = "VS402337";
const QUERY_TOO_LARGE_TYPE_KEY: &str = "WorkItemTrackingQueryResultSizeLimitExceededException";

pub(crate) fn is_query_limit(e: &AppError) -> bool {
    e.code == ErrorCode::Unexpected
        && e.message.contains("HTTP 400")
        && (e.message.contains(QUERY_TOO_LARGE_CODE)
            || e.message.contains(QUERY_TOO_LARGE_TYPE_KEY))
}

fn query_too_large(e: AppError) -> AppError {
    if !is_query_limit(&e) {
        return e;
    }
    AppError::new(
        ErrorCode::QueryTooLarge,
        "The project has more work items than the server's query limit (20,000). Narrow the \
         scope with the project's area path or WIQL filter, for example [System.AreaPath] UNDER '...', a \
         state filter or a changed-date filter.",
    )
}

pub(crate) async fn query_ids<T: Transport>(
    transport: &T,
    query: Option<String>,
) -> Result<Vec<u32>, AppError> {
    let Some(query) = query else {
        return Ok(Vec::new());
    };
    let resp = wiql::query(transport, query)
        .await
        .map_err(query_too_large)?;
    let mut seen = HashSet::new();
    Ok(resp
        .work_items
        .iter()
        .map(|r| r.id)
        .filter(|id| seen.insert(*id))
        .collect())
}

pub(crate) async fn fetch_batches<T: Transport>(
    transport: &T,
    ids: &[u32],
) -> Result<Vec<WireItem>, AppError> {
    wiql::work_items(transport, ids, |ids| BatchRequest {
        ids,
        expand: Some("Relations".into()),
        fields: None,
        error_policy: "Omit".into(),
        as_of: None,
    })
    .await
}

pub(crate) fn str_field(item: &WireItem, name: &str) -> Option<String> {
    item.fields.get(name)?.as_str().map(str::to_string)
}

fn opt_field<'a>(item: &'a WireItem, name: Option<&String>) -> Option<&'a Value> {
    item.fields.get(name?)
}

fn opt_str(item: &WireItem, name: Option<&String>) -> Option<String> {
    opt_field(item, name)?
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
}

fn opt_f64(item: &WireItem, name: Option<&String>) -> Option<f64> {
    match opt_field(item, name)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|v: &f64| v.is_finite())
}

/// A Yes/No field says yes: the stock "Blocked" field is a string holding `Yes` or `No`
/// (Microsoft's field reference); a boolean field (`true`) counts too. Anything else is no.
fn opt_flag(item: &WireItem, name: Option<&String>) -> bool {
    match opt_field(item, name) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => {
            let s = s.trim();
            s.eq_ignore_ascii_case("yes") || s.eq_ignore_ascii_case("true")
        }
        _ => false,
    }
}

/// Identity fields: an object with `displayName` (recent servers) or a plain string.
fn assignee(item: &WireItem, name: &str) -> Option<String> {
    match item.fields.get(name)? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(o) => o
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn tags(item: &WireItem, name: &str) -> Vec<String> {
    str_field(item, name)
        .map(|s| {
            s.split(';')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub(crate) fn target_id(url: &str) -> Option<u32> {
    url.trim_end_matches('/').rsplit('/').next()?.parse().ok()
}

pub(crate) fn parent_of(profile: &Profile, w: &WireItem) -> Option<u32> {
    w.relations
        .iter()
        .find(|r| r.rel == profile.links.parent)
        .and_then(|r| target_id(&r.url))
}

/// Fetches parents outside the team's areas up to one round per profile level, keeping only
/// items in the same project on a visible level.
async fn add_ancestors<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    items: &mut Vec<WireItem>,
) -> Result<(), AppError> {
    let f = &profile.fields;
    let mut known: HashSet<u32> = items.iter().map(|w| w.id).collect();
    let missing = |batch: &[WireItem], known: &mut HashSet<u32>| -> Vec<u32> {
        let parents = batch.iter().filter_map(|w| parent_of(profile, w));
        parents.filter(|p| known.insert(*p)).collect()
    };
    let mut wanted = missing(items, &mut known);
    for _ in &profile.levels {
        if wanted.is_empty() {
            break;
        }
        let parents: Vec<WireItem> = fetch_batches(transport, &wanted)
            .await?
            .into_iter()
            .filter(|w| {
                let project = str_field(w, &f.project).unwrap_or_default();
                let item_type = str_field(w, &f.item_type).unwrap_or_default();
                project.eq_ignore_ascii_case(target.project.trim())
                    && profile.level_of(&item_type).is_some()
                    && !hidden_type(profile, overlay, &item_type)
            })
            .collect();
        wanted = missing(&parents, &mut known);
        items.extend(parents);
    }
    Ok(())
}

pub(crate) fn map_items(
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    wire: &[WireItem],
) -> (Vec<WorkItem>, Vec<Dependency>, Vec<Dependency>) {
    let f = &profile.fields;
    let mut items = Vec::new();
    let mut kept: Vec<&WireItem> = Vec::new();
    for w in wire {
        let state = str_field(w, &f.state).unwrap_or_default();
        if profile.hidden_states.contains(&state) || overlay.hidden_states.contains(&state) {
            continue;
        }
        let item_type = str_field(w, &f.item_type).unwrap_or_default();
        let state_category = profile
            .category_of(&item_type, &state)
            .unwrap_or(StateCategory::Proposed);
        let parent = parent_of(profile, w);
        items.push(WorkItem {
            id: w.id,
            title: str_field(w, &f.title).unwrap_or_default(),
            item_type,
            state,
            state_category,
            parent,
            iteration: str_field(w, &f.iteration).unwrap_or_default(),
            tags: tags(w, &f.tags),
            points: opt_f64(w, f.points.as_ref()),
            priority: f
                .priority
                .as_ref()
                .and_then(|n| w.fields.get(n))
                .and_then(Value::as_u64)
                .and_then(|p| u8::try_from(p).ok()),
            assignee: assignee(w, &f.assignee),
            url: target.item_url(w.id),
            blocked_reason: opt_str(w, f.blocked_reason.as_ref()),
            blocked_flag: opt_flag(w, f.blocked_flag.as_ref()),
            external_owner: f.external_owner.as_ref().and_then(|n| assignee(w, n)),
            changed: opt_str(w, f.changed_date.as_ref()),
            state_changed: opt_str(w, f.state_change_date.as_ref()),
            activated: opt_str(w, f.activated_date.as_ref()),
            closed: opt_str(w, f.closed_date.as_ref()),
            target: opt_str(w, f.target_date.as_ref()),
            rank: opt_f64(w, f.backlog_rank.as_ref()),
            teams: Vec::new(),
        });
        kept.push(w);
    }

    let ids: HashSet<u32> = items.iter().map(|i| i.id).collect();
    let mut seen = HashSet::new();
    let mut deps = Vec::new();
    let mut outside = Vec::new();
    for w in kept {
        for r in &w.relations {
            let Some(other) = target_id(&r.url) else {
                continue;
            };
            let inside = ids.contains(&other);
            for link in &profile.links.dependencies {
                let dep = if r.rel == link.forward {
                    Dependency {
                        predecessor: w.id,
                        successor: other,
                    }
                } else if r.rel == link.reverse {
                    Dependency {
                        predecessor: other,
                        successor: w.id,
                    }
                } else {
                    continue;
                };
                if seen.insert((dep.predecessor, dep.successor)) {
                    if inside {
                        deps.push(dep);
                    } else {
                        outside.push(dep);
                    }
                }
            }
        }
    }
    (items, deps, outside)
}

async fn fetch_iterations<T: Transport>(transport: &T) -> Result<Vec<Iteration>, AppError> {
    let bytes = transport
        .get(
            &Scope::Project,
            ITERATION_TREE,
            &[("$depth", ITERATION_DEPTH)],
        )
        .await?;
    let root: ClassificationNode = decode(&bytes, ITERATION_TREE)?;
    let mut out = Vec::new();
    for child in &root.children {
        flatten(child, &root.name, &mut out);
    }
    Ok(out)
}

fn flatten(node: &ClassificationNode, parent_path: &str, out: &mut Vec<Iteration>) {
    let path = match node.path.as_deref().and_then(item_path) {
        Some(p) => p,
        None => format!("{parent_path}\\{}", node.name),
    };
    out.push(iteration(
        path.clone(),
        node.name.clone(),
        node.attributes.as_ref(),
    ));
    for c in &node.children {
        flatten(c, &path, out);
    }
}

/// `\Atlas\Iteration\Sprint 1` -> `Atlas\Sprint 1`.
fn item_path(node_path: &str) -> Option<String> {
    let segs: Vec<&str> = node_path.split('\\').filter(|s| !s.is_empty()).collect();
    if segs.len() < 3 {
        return None;
    }
    let mut parts = vec![segs[0]];
    parts.extend(&segs[2..]);
    Some(parts.join("\\"))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;
    use crate::azure_devops::linked::link_only_types;
    use crate::azure_devops::transport::PostEndpoint;
    use crate::azure_devops::wire::{FieldRef, TeamFieldValue};
    use crate::domain::profile::{DependencyLink, Level, LinkMap, StateDef, TypeDef};
    use crate::domain::settings::Connection;
    use crate::presets;

    type GetCall = (Scope, String, Vec<(String, String)>);
    type BatchFn = Box<dyn Fn(&[u32]) -> Value + Send + Sync>;
    type Body = Result<Vec<u8>, AppError>;

    struct Fake {
        wiql: Vec<u8>,
        wiql_error: Option<AppError>,
        links_error: Option<AppError>,
        iterations_error: Option<AppError>,
        batches: BatchFn,
        iterations: Vec<u8>,
        team_iterations: Body,
        team_fields: Body,
        team_settings: Body,
        days_off: Box<dyn Fn(&str) -> Body + Send + Sync>,
        posts: Mutex<Vec<(PostEndpoint, Value)>>,
        gets: Mutex<Vec<GetCall>>,
    }

    fn not_found() -> Body {
        Err(AppError::new(ErrorCode::NotFound, "Not found."))
    }

    fn body(v: Value) -> Body {
        Ok(v.to_string().into_bytes())
    }

    impl Fake {
        fn new(ids: &[u32], batches: impl Fn(&[u32]) -> Value + Send + Sync + 'static) -> Self {
            let refs: Vec<Value> = ids.iter().map(|i| json!({ "id": i })).collect();
            Fake {
                wiql: json!({ "workItems": refs }).to_string().into_bytes(),
                wiql_error: None,
                links_error: None,
                iterations_error: None,
                batches: Box::new(batches),
                iterations:
                    json!({ "name": "Atlas", "path": "\\Atlas\\Iteration", "children": [] })
                        .to_string()
                        .into_bytes(),
                team_iterations: not_found(),
                team_fields: not_found(),
                team_settings: body(json!({})),
                days_off: Box::new(|_| body(json!({ "daysOff": [] }))),
                posts: Mutex::new(vec![]),
                gets: Mutex::new(vec![]),
            }
        }

        fn wiql_text(&self) -> String {
            let posts = self.posts.lock().unwrap();
            posts[0].1["query"].as_str().unwrap().to_string()
        }

        fn get_targets(&self) -> Vec<(Scope, String)> {
            let gets = self.gets.lock().unwrap();
            gets.iter()
                .map(|(s, r, _)| (s.clone(), r.clone()))
                .collect()
        }
    }

    impl Transport for Fake {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            self.gets.lock().unwrap().push((
                scope.clone(),
                resource.to_string(),
                query
                    .iter()
                    .map(|(a, b)| (a.to_string(), b.to_string()))
                    .collect(),
            ));
            match resource {
                TEAM_ITERATIONS => self.team_iterations.clone(),
                TEAM_FIELD_VALUES => self.team_fields.clone(),
                TEAM_SETTINGS => self.team_settings.clone(),
                r if r.starts_with("work/teamsettings/iterations/") => {
                    let id = r.split('/').nth(3).unwrap();
                    assert_eq!(r, format!("{TEAM_ITERATIONS}/{id}/teamdaysoff"));
                    (self.days_off)(id)
                }
                r if r.starts_with("projects/") => {
                    assert_eq!(*scope, Scope::Collection);
                    body(json!({ "count": 0, "value": [] }))
                }
                _ => {
                    assert_eq!(*scope, Scope::Project);
                    match &self.iterations_error {
                        Some(e) => Err(e.clone()),
                        None => Ok(self.iterations.clone()),
                    }
                }
            }
        }

        async fn post(&self, endpoint: PostEndpoint, body: &Value) -> Result<Vec<u8>, AppError> {
            self.posts.lock().unwrap().push((endpoint, body.clone()));
            match endpoint {
                PostEndpoint::Wiql => match self
                    .links_error
                    .as_ref()
                    .filter(|_| {
                        let q = body["query"].as_str().unwrap();
                        q.contains(" FROM WorkItemLinks ")
                    })
                    .or(self.wiql_error.as_ref())
                {
                    Some(e) => Err(e.clone()),
                    None => Ok(self.wiql.clone()),
                },
                PostEndpoint::WorkItemsBatch => {
                    let ids: Vec<u32> = serde_json::from_value(body["ids"].clone()).unwrap();
                    Ok((self.batches)(&ids).to_string().into_bytes())
                }
            }
        }
    }

    fn state(name: &str, category: StateCategory) -> StateDef {
        StateDef {
            name: name.into(),
            category,
            color: String::new(),
        }
    }

    fn profile() -> Profile {
        let mut p = presets::builtin().remove(0);
        p.levels = vec![
            Level {
                name: "Top".into(),
                types: vec!["Big".into(), "Secret".into()],
                id: None,
            },
            Level {
                name: "Mid".into(),
                types: vec!["O'Neil".into()],
                id: None,
            },
        ];
        p.types = vec![
            TypeDef {
                name: "Big".into(),
                color: String::new(),
                states: vec![
                    state("New", StateCategory::Proposed),
                    state("Doing", StateCategory::InProgress),
                ],
            },
            TypeDef {
                name: "O'Neil".into(),
                color: String::new(),
                states: vec![state("Doing", StateCategory::InProgress)],
            },
        ];
        p.hidden_types = vec!["Secret".into()];
        p.hidden_states = vec!["Gone".into()];
        p.links = LinkMap {
            parent: "Rel.Parent".into(),
            dependencies: vec![DependencyLink {
                forward: "Rel.Succ".into(),
                reverse: "Rel.Pred".into(),
            }],
        };
        p.blocked_states.clear();
        p.dependency_types.clear();
        let f = &mut p.fields;
        f.id = "F.Id".into();
        f.project = "F.Project".into();
        f.title = "F.Title".into();
        f.item_type = "F.Type".into();
        f.state = "F.State".into();
        f.iteration = "F.Iter".into();
        f.tags = "F.Tags".into();
        f.assignee = "F.Who".into();
        f.priority = Some("F.Prio".into());
        f.points = Some("F.Pts".into());
        f.blocked_reason = Some("F.Why".into());
        f.external_owner = Some("F.Owner".into());
        f.changed_date = Some("F.Changed".into());
        f.state_change_date = Some("F.StateChanged".into());
        f.closed_date = Some("F.Closed".into());
        f.target_date = Some("F.Target".into());
        f.backlog_rank = None;
        f.area_path = Some("F.Area".into());
        p
    }

    fn target() -> Target {
        let connection = Connection {
            server_url: "https://devops.example.com/tfs".into(),
            collection: "My Coll".into(),
            ..Connection::default()
        };
        Target::new(connection, "Atlas & Co")
    }

    fn rel(rel: &str, id: u32) -> Value {
        json!({ "rel": rel, "url": format!("https://devops.example.com/_apis/wit/workItems/{id}") })
    }

    fn try_run(f: &Fake, t: &Target, p: &Profile) -> Result<Snapshot, AppError> {
        try_run_with(f, t, p, &ProjectOverlay::default())
    }

    fn try_run_with(
        f: &Fake,
        t: &Target,
        p: &Profile,
        o: &ProjectOverlay,
    ) -> Result<Snapshot, AppError> {
        read_parts(f, t, p, o, SnapshotParts::All)
    }

    fn read_parts(
        f: &Fake,
        t: &Target,
        p: &Profile,
        o: &ProjectOverlay,
        parts: SnapshotParts,
    ) -> Result<Snapshot, AppError> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(fetch_parts(f, t, p, o, parts))
    }

    fn run(f: &Fake, p: &Profile) -> Snapshot {
        try_run(f, &target(), p).unwrap()
    }

    fn team_a() -> Target {
        Target {
            team: " Team A ".into(),
            ..target()
        }
    }

    fn run_team(f: &Fake, p: &Profile) -> Snapshot {
        try_run(f, &team_a(), p).unwrap()
    }

    #[test]
    fn wiql_text_from_profile_and_overlay() {
        let mut p = profile();
        let mut o = ProjectOverlay::default();
        assert_eq!(
            build_wiql(&p, &o, None).unwrap().unwrap(),
            "SELECT [F.Id] FROM WorkItems WHERE [F.Project] = @project AND [F.Type] IN ('Big', 'O''Neil')"
        );
        o.wiql_filter = " [F.Tags] CONTAINS 'x' ".into();
        o.area_path = r"Atlas\O'Neil".into();
        assert!(build_wiql(&p, &o, None).unwrap().unwrap().ends_with(
            r"IN ('Big', 'O''Neil') AND [F.Area] UNDER 'Atlas\O''Neil' AND ([F.Tags] CONTAINS 'x')"
        ));
        // The overlay's area path replaces the team's area condition; without it, the team's
        // condition takes its place.
        let team = "([T.Area] UNDER 'Atlas\\Web')";
        assert_eq!(
            build_wiql(&p, &o, Some(team)).unwrap(),
            build_wiql(&p, &o, None).unwrap()
        );
        let no_area = ProjectOverlay {
            area_path: String::new(),
            ..o.clone()
        };
        assert!(build_wiql(&p, &no_area, Some(team))
            .unwrap()
            .unwrap()
            .ends_with(&format!(
                r"IN ('Big', 'O''Neil') AND {team} AND ([F.Tags] CONTAINS 'x')"
            )));
        p.fields.area_path = None;
        let preset_field = presets::builtin()[0].fields.area_path.clone().unwrap();
        assert!(build_wiql(&p, &o, None)
            .unwrap()
            .unwrap()
            .contains(&format!(r"AND [{preset_field}] UNDER 'Atlas\O''Neil'")));
        assert_eq!(p.fields.area_path, None);
        o.area_path.clear();
        o.wiql_filter = "([F.Title] CONTAINS ')' OR [F.Title] = 'it''s (\"x')".into();
        assert!(build_wiql(&p, &o, None).is_ok());
        for bad in [
            "[F.Id] > 0) OR ([F.Id] > 0",
            "[F.Id] > 0) OR [F.Id] > 0 OR (1 = 1",
            "([F.Id] > 0",
            "[F.Title] = 'open",
            "[F.Id] > 0; SELECT",
        ] {
            o.wiql_filter = bad.into();
            let err = build_wiql(&p, &o, None).unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{bad}");
        }
        o.wiql_filter.clear();
        p.fields.project = "F.Project] = 1 OR [F.Id".into();
        assert_eq!(
            build_wiql(&p, &o, None).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        p.fields.project = "F.Project".into();
        p.hidden_types = vec!["Big".into(), "Secret".into()];
        o.hidden_types = vec!["O'Neil".into()];
        assert!(build_wiql(&p, &o, None).unwrap().is_none());
    }

    #[test]
    fn wiql_includes_dependency_types_outside_levels() {
        let mut p = profile();
        p.dependency_types = vec!["Vendor".into(), "Big".into(), "Secret".into()];
        assert!(build_wiql(&p, &ProjectOverlay::default(), None)
            .unwrap()
            .unwrap()
            .ends_with("IN ('Big', 'O''Neil', 'Vendor')"));
    }

    #[test]
    fn null_batch_entries_are_skipped() {
        let f = Fake::new(&[1, 2, 3], |_| {
            json!({ "count": 3, "value": [
                { "id": 1, "fields": { "F.Type": "Big", "F.State": "New" } },
                null,
                { "id": 3, "fields": { "F.Type": "Big", "F.State": "New" } }
            ]})
        });
        let snap = run(&f, &profile());
        assert_eq!(
            snap.items.iter().map(|i| i.id).collect::<Vec<_>>(),
            vec![1, 3]
        );
    }

    #[test]
    fn chunks_of_200() {
        let ids: Vec<u32> = (1..=450).collect();
        let f = Fake::new(&ids, |ids| {
            let v: Vec<Value> = ids
                .iter()
                .map(|i| json!({ "id": i, "fields": { "F.Type": "Big", "F.State": "New", "F.Title": "t" } }))
                .collect();
            json!({ "count": v.len(), "value": v })
        });
        let snap = run(&f, &profile());
        assert_eq!(snap.items.len(), 450);
        let posts = f.posts.lock().unwrap();
        let sizes: Vec<usize> = posts
            .iter()
            .filter(|(e, _)| *e == PostEndpoint::WorkItemsBatch)
            .map(|(_, b)| b["ids"].as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, vec![200, 200, 50]);
        assert_eq!(posts.len(), 4);
        let (_, b) = &posts[1];
        assert_eq!(b["$expand"], "Relations");
        assert_eq!(b["errorPolicy"], "Omit");
        assert!(posts[0].1["query"].as_str().unwrap().contains("@project"));
    }

    #[test]
    fn maps_fields_parent_and_dependencies() {
        let f = Fake::new(&[1, 2, 3, 4], |_| {
            json!({ "value": [
                { "id": 1, "fields": {
                    "F.Type": "Big", "F.State": "Doing", "F.Title": "One",
                    "F.Iter": "Atlas\\Sprint 1", "F.Tags": " a; b ;;c ",
                    "F.Who": { "displayName": "Ann Example", "uniqueName": "x" },
                    "F.Prio": 2, "F.Pts": 3.5 },
                  "relations": [ rel("Rel.Succ", 2), rel("Rel.Pred", 3), rel("Rel.Succ", 99), rel("Rel.Succ", 4) ] },
                { "id": 2, "fields": { "F.Type": "O'Neil", "F.State": "Doing", "F.Who": "Bob" },
                  "relations": [ rel("Rel.Parent", 1), rel("Rel.Pred", 1) ] },
                { "id": 3, "fields": { "F.Type": "Big", "F.State": "Weird" } },
                { "id": 4, "fields": { "F.Type": "Big", "F.State": "Gone" } }
            ]})
        });
        let snap = run(&f, &profile());
        assert_eq!(
            snap.items.iter().map(|i| i.id).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        let one = &snap.items[0];
        assert_eq!(one.title, "One");
        assert_eq!(one.state_category, StateCategory::InProgress);
        assert_eq!(one.tags, vec!["a", "b", "c"]);
        assert_eq!(one.assignee.as_deref(), Some("Ann Example"));
        assert_eq!(one.priority, Some(2));
        assert_eq!(one.points, Some(3.5));
        assert_eq!(one.iteration, "Atlas\\Sprint 1");
        assert_eq!(
            one.url,
            "https://devops.example.com/tfs/My%20Coll/Atlas%20%26%20Co/_workitems/edit/1"
        );
        assert_eq!(snap.items[1].parent, Some(1));
        assert_eq!(snap.items[1].assignee.as_deref(), Some("Bob"));
        assert_eq!(snap.items[2].state_category, StateCategory::Proposed);
        assert_eq!(
            snap.dependencies,
            vec![
                Dependency {
                    predecessor: 1,
                    successor: 2
                },
                Dependency {
                    predecessor: 3,
                    successor: 1
                },
            ]
        );
    }

    #[test]
    fn optional_fields_mapped_only_when_named_and_tolerant() {
        let f = Fake::new(&[1, 2], |_| {
            json!({ "value": [
                { "id": 1, "fields": {
                    "F.Type": "Big", "F.State": "Doing",
                    "F.Why": "Waiting on a partner", "F.Owner": { "displayName": "Partner Team" },
                    "F.Changed": "2026-01-02T10:00:00Z", "F.StateChanged": "2026-01-01T09:00:00Z",
                    "F.Closed": "2026-01-03T00:00:00Z", "F.Target": "2026-03-01T00:00:00Z",
                    "F.Rank": 1500.5, "F.Stuck": "Yes" } },
                { "id": 2, "fields": {
                    "F.Type": "Big", "F.State": "Doing",
                    "F.Why": 42, "F.Owner": "Vendor Desk", "F.Changed": "  ",
                    "F.Closed": { "x": 1 }, "F.Rank": "7", "F.Stuck": "No" } }
            ]})
        });
        let mut p = profile();
        let snap = run(&f, &p);
        let (one, two) = (&snap.items[0], &snap.items[1]);
        assert_eq!(one.blocked_reason.as_deref(), Some("Waiting on a partner"));
        assert_eq!(one.external_owner.as_deref(), Some("Partner Team"));
        assert_eq!(one.changed.as_deref(), Some("2026-01-02T10:00:00Z"));
        assert_eq!(one.state_changed.as_deref(), Some("2026-01-01T09:00:00Z"));
        assert_eq!(one.closed.as_deref(), Some("2026-01-03T00:00:00Z"));
        assert_eq!(one.target.as_deref(), Some("2026-03-01T00:00:00Z"));
        assert_eq!(one.rank, None);
        assert!(!one.blocked_flag);
        assert_eq!(two.blocked_reason, None);
        assert_eq!(two.external_owner.as_deref(), Some("Vendor Desk"));
        assert_eq!(two.changed, None);
        assert_eq!(two.closed, None);
        assert_eq!(two.target, None);

        p.fields.backlog_rank = Some("F.Rank".into());
        p.fields.blocked_flag = Some("F.Stuck".into());
        let snap = run(&f, &p);
        assert_eq!(snap.items[0].rank, Some(1500.5));
        assert_eq!(snap.items[1].rank, Some(7.0));
        // The stock Yes/No field holds text.
        assert!(snap.items[0].blocked_flag);
        assert!(!snap.items[1].blocked_flag);
    }

    #[test]
    fn iterations_flattened_and_converted() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.iterations = json!({
            "name": "Atlas", "path": "\\Atlas\\Iteration",
            "children": [
                { "name": "Release 1", "path": "\\Atlas\\Iteration\\Release 1",
                  "children": [
                    { "name": "Sprint 1", "path": "\\Atlas\\Iteration\\Release 1\\Sprint 1",
                      "attributes": { "startDate": "2025-01-06T00:00:00Z", "finishDate": "2025-01-17T00:00:00Z" } }
                  ] },
                { "name": "Sprint 2", "path": "\\Atlas\\Iteration\\Sprint 2" }
            ]
        })
        .to_string()
        .into_bytes();
        let snap = run(&f, &profile());
        let paths: Vec<&str> = snap.iterations.iter().map(|i| i.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "Atlas\\Release 1",
                "Atlas\\Release 1\\Sprint 1",
                "Atlas\\Sprint 2"
            ]
        );
        assert_eq!(
            snap.iterations[1].start.as_deref(),
            Some("2025-01-06T00:00:00Z")
        );
        assert_eq!(snap.iterations[2].start, None);
        assert!(snap.project_iterations.is_empty());
        let gets = f.gets.lock().unwrap();
        assert_eq!(gets.len(), 4);
        assert!(gets[2..].iter().all(|g| g.0 == Scope::Collection));
        assert_eq!(gets[0].1, ITERATION_TREE);
        assert_eq!(gets[0].2, vec![("$depth".to_string(), "10".to_string())]);
        assert_eq!(
            (&gets[1].0, gets[1].1.as_str()),
            (&Scope::Project, TEAM_SETTINGS)
        );
        assert_eq!(f.posts.lock().unwrap().len(), 1);
    }

    #[test]
    fn team_areas_and_sprints_scope_the_fetch() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_fields = body(json!({
            "field": { "referenceName": "F.Area" },
            "defaultValue": "Atlas\\Web",
            "values": [
                { "value": "Atlas\\Web", "includeChildren": true },
                { "value": "Atlas\\O'Neil", "includeChildren": false }
            ]
        }));
        f.team_iterations = body(json!({ "count": 2, "value": [
            { "id": "i2", "name": "Sprint 2", "path": "Atlas\\Sprint 2",
              "attributes": { "startDate": "2025-01-20T00:00:00Z", "finishDate": null, "timeFrame": "future" } },
            { "id": "i1", "name": "Sprint 1", "path": "\\Atlas\\Iteration\\Sprint 1" }
        ]}));
        let snap = run_team(&f, &profile());
        assert!(snap.warnings.is_empty(), "{:?}", snap.warnings);
        assert!(f.wiql_text().ends_with(
            r"IN ('Big', 'O''Neil') AND ([F.Area] UNDER 'Atlas\Web' OR [F.Area] = 'Atlas\O''Neil')"
        ));
        let got: Vec<(&str, &str, Option<&str>)> = snap
            .iterations
            .iter()
            .map(|i| (i.path.as_str(), i.name.as_str(), i.start.as_deref()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("Atlas\\Sprint 2", "Sprint 2", Some("2025-01-20T00:00:00Z")),
                ("Atlas\\Sprint 1", "Sprint 1", None),
            ]
        );
        let team = Scope::Team("Team A".into());
        assert_eq!(
            f.get_targets(),
            vec![
                (team.clone(), TEAM_FIELD_VALUES.to_string()),
                (team.clone(), TEAM_ITERATIONS.to_string()),
                (team.clone(), TEAM_SETTINGS.to_string()),
                (Scope::Project, ITERATION_TREE.to_string()),
            ]
        );

        f.gets.lock().unwrap().clear();
        f.posts.lock().unwrap().clear();
        let o = ProjectOverlay {
            area_path: "Atlas\\Ops".into(),
            ..ProjectOverlay::default()
        };
        try_run_with(&f, &team_a(), &profile(), &o).unwrap();
        assert!(f
            .wiql_text()
            .ends_with(r"IN ('Big', 'O''Neil') AND [F.Area] UNDER 'Atlas\Ops'"));
        assert_eq!(
            f.get_targets(),
            vec![
                (team.clone(), TEAM_ITERATIONS.to_string()),
                (team, TEAM_SETTINGS.to_string()),
                (Scope::Project, ITERATION_TREE.to_string()),
            ]
        );
    }

    #[test]
    fn parents_outside_the_team_areas_are_fetched_as_context() {
        let mut f = Fake::new(&[2], |ids| {
            let item = |id: u32| match id {
                2 => json!({ "id": 2, "fields": { "F.Type": "O'Neil", "F.State": "Doing",
                    "F.Project": "Atlas & Co" }, "relations": [rel("Rel.Parent", 1)] }),
                1 => json!({ "id": 1, "fields": { "F.Type": "Big", "F.State": "New",
                    "F.Project": "atlas & co" },
                    "relations": [rel("Rel.Parent", 9), rel("Rel.Succ", 2)] }),
                _ => json!({ "id": id, "fields": { "F.Type": "Big", "F.State": "New",
                    "F.Project": "Other" } }),
            };
            json!({ "value": ids.iter().map(|i| item(*i)).collect::<Vec<_>>() })
        });
        f.team_fields = body(json!({ "field": { "referenceName": "F.Area" },
            "values": [{ "value": "Atlas\\Web", "includeChildren": true }] }));
        f.team_iterations = body(json!({ "value": [{ "name": "S", "path": "Atlas\\S" }] }));
        let snap = run_team(&f, &profile());
        let ids: Vec<u32> = snap.items.iter().map(|i| i.id).collect();
        assert_eq!(ids, vec![2, 1]);
        assert_eq!(snap.items[0].parent, Some(1));
        assert_eq!(
            snap.dependencies,
            vec![Dependency {
                predecessor: 1,
                successor: 2
            }]
        );
        let batches: Vec<Value> = f.posts.lock().unwrap()[1..]
            .iter()
            .map(|(_, b)| b["ids"].clone())
            .collect();
        assert_eq!(batches, vec![json!([2]), json!([1]), json!([9])]);

        f.posts.lock().unwrap().clear();
        let snap = run(&f, &profile());
        assert_eq!(snap.items.len(), 1);
        assert_eq!(f.posts.lock().unwrap().len(), 2);
    }

    #[test]
    fn team_field_other_than_the_area_path_is_matched_exactly() {
        let team = |field: &str| TeamFieldValues {
            field: Some(FieldRef {
                reference_name: field.into(),
            }),
            values: vec![
                TeamFieldValue {
                    value: "Web".into(),
                    include_children: true,
                },
                TeamFieldValue {
                    value: "Ops".into(),
                    include_children: false,
                },
            ],
        };
        assert_eq!(
            team_area_clause(&team("C.Team"), Some("F.Area"))
                .unwrap()
                .clause,
            "([C.Team] = 'Web' OR [C.Team] = 'Ops')"
        );
        assert_eq!(
            team_area_clause(&team("f.area"), Some("F.Area"))
                .unwrap()
                .clause,
            "([f.area] UNDER 'Web' OR [f.area] = 'Ops')"
        );
        assert_eq!(
            team_area_clause(&team("F.Area"), None).unwrap().clause,
            "([F.Area] = 'Web' OR [F.Area] = 'Ops')"
        );
    }

    #[test]
    fn too_many_team_areas_are_not_sent() {
        let values = |n: usize, len: usize| -> Vec<Value> {
            (0..n)
                .map(|i| json!({ "value": format!("Atlas\\{i:0len$}"), "includeChildren": true }))
                .collect()
        };
        for vs in [values(MAX_TEAM_AREAS + 1, 1), values(4, MAX_WIQL_CHARS / 4)] {
            let mut f = Fake::new(&[], |_| json!({ "value": [] }));
            f.team_fields = body(json!({ "field": { "referenceName": "F.Area" }, "values": vs }));
            f.team_iterations = body(json!({ "value": [] }));
            let snap = run_team(&f, &profile());
            assert_eq!(
                snap.warnings[0],
                "Team Team A has too many area paths to filter by; showing the whole project's \
                 work items."
            );
            assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"));
        }
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        let vs = values(MAX_TEAM_AREAS, 1);
        f.team_fields = body(json!({ "field": { "referenceName": "F.Area" }, "values": vs }));
        f.team_iterations = body(json!({ "value": [{ "name": "S", "path": "Atlas\\S" }] }));
        assert!(run_team(&f, &profile()).warnings.is_empty());
        assert!(f.wiql_text().contains("[F.Area] UNDER 'Atlas\\499'"));

        let o = ProjectOverlay {
            wiql_filter: format!("[F.Title] = '{}'", "x".repeat(MAX_WIQL_CHARS)),
            ..ProjectOverlay::default()
        };
        let err = try_run_with(&f, &team_a(), &profile(), &o).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(err.message.contains("WIQL filter"), "{}", err.message);
    }

    #[test]
    fn refused_team_settings_fall_back_to_the_project() {
        let f = Fake::new(&[], |_| json!({ "value": [] }));
        let snap = run_team(&f, &profile());
        assert_eq!(snap.warnings.len(), 2, "{:?}", snap.warnings);
        assert!(snap.warnings[0].contains("area paths of team Team A"));
        assert!(snap.warnings[1].contains("sprints of team Team A"));
        assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"));
        let team = Scope::Team("Team A".into());
        assert_eq!(
            f.get_targets(),
            vec![
                (team.clone(), TEAM_FIELD_VALUES.to_string()),
                (team.clone(), TEAM_ITERATIONS.to_string()),
                (Scope::Project, ITERATION_TREE.to_string()),
                (team, TEAM_SETTINGS.to_string()),
            ]
        );

        for fields in [
            json!({ "field": { "referenceName": "A] OR [B" }, "values": [{ "value": "x" }] }),
            json!({ "field": { "referenceName": "T.Area" }, "values": [] }),
            json!({ "values": [{ "value": "x" }] }),
        ] {
            let mut f = Fake::new(&[], |_| json!({ "value": [] }));
            f.team_fields = body(fields.clone());
            f.team_iterations = body(json!({ "value": [] }));
            let snap = run_team(&f, &profile());
            assert_eq!(snap.warnings.len(), 2, "{fields}: {:?}", snap.warnings);
            assert_eq!(
                snap.warnings[1],
                "Team Team A has no sprints selected; showing the project's iterations."
            );
            assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"), "{fields}");
            assert_eq!(f.get_targets().len(), 4);
        }

        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_fields = Err(AppError::new(ErrorCode::Network, "unreachable"));
        let err = try_run(&f, &team_a(), &profile()).unwrap_err();
        assert_eq!(err.code, ErrorCode::Network);
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_iterations = Err(AppError::new(ErrorCode::Tls, "untrusted"));
        let err = try_run(&f, &team_a(), &profile()).unwrap_err();
        assert_eq!(err.code, ErrorCode::Tls);
    }

    #[test]
    fn team_calendar_reads_working_days_and_days_off() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_fields = body(json!({ "field": { "referenceName": "F.Area" },
            "values": [{ "value": "Atlas", "includeChildren": true }] }));
        let dates =
            json!({ "startDate": "2026-04-13T00:00:00Z", "finishDate": "2026-04-24T00:00:00Z" });
        f.team_iterations = body(json!({ "value": [
            { "id": "a-1", "name": "S1", "path": "Atlas\\S1", "attributes": dates },
            { "id": "b-2", "name": "Later", "path": "Atlas\\Later" },
            { "id": "../x", "name": "S2", "path": "Atlas\\S2", "attributes": dates },
            { "id": "c-3", "name": "S3", "path": "Atlas\\S3", "attributes": dates },
        ]}));
        f.team_settings =
            body(json!({ "workingDays": ["friday", "Monday", 2, "noday", 9, "monday"] }));
        f.days_off = Box::new(|id| match id {
            "a-1" => body(json!({ "daysOff": [
                { "start": "2026-04-17T00:00:00Z", "end": "2026-04-17T00:00:00Z" },
                { "start": "not a date", "end": "2026-04-18T00:00:00Z" },
            ]})),
            _ => body(json!({ "daysOff": [
                { "start": "2026-04-20T00:00:00Z" },
                { "start": "2026-04-17T00:00:00Z", "end": "2026-04-17T00:00:00Z" },
            ]})),
        });
        let snap = run_team(&f, &profile());
        assert!(snap.warnings.is_empty(), "{:?}", snap.warnings);
        let range = |a: &str, b: &str| DayRange {
            start: a.into(),
            end: b.into(),
        };
        assert_eq!(
            snap.calendar,
            Some(TeamCalendar {
                working_days: vec![Weekday::Monday, Weekday::Tuesday, Weekday::Friday],
                days_off: vec![
                    range("2026-04-17", "2026-04-17"),
                    range("2026-04-20", "2026-04-20")
                ],
            })
        );
        let team = Scope::Team("Team A".into());
        let days_off = |id: &str| (team.clone(), format!("{TEAM_ITERATIONS}/{id}/teamdaysoff"));
        assert_eq!(
            f.get_targets()[2..],
            [
                (team.clone(), TEAM_SETTINGS.to_string()),
                days_off("a-1"),
                days_off("c-3"),
                (Scope::Project, ITERATION_TREE.to_string()),
            ]
        );

        f.days_off = Box::new(|id| match id {
            "a-1" => not_found(),
            _ => body(
                json!({ "daysOff": [{ "start": "2026-04-20T00:00:00Z", "end": "2026-04-21T00:00:00Z" }] }),
            ),
        });
        let snap = run_team(&f, &profile());
        assert_eq!(snap.warnings.len(), 1, "{:?}", snap.warnings);
        assert!(snap.warnings[0].contains("team days off of team Team A"));
        let cal = snap.calendar.unwrap();
        assert_eq!(cal.days_off, vec![range("2026-04-20", "2026-04-21")]);
        f.days_off = Box::new(|_| Err(AppError::new(ErrorCode::Network, "unreachable")));
        assert_eq!(
            try_run(&f, &team_a(), &profile()).unwrap_err().code,
            ErrorCode::Network
        );

        f.days_off = Box::new(|_| panic!("days off read without working days"));
        f.team_settings = Err(AppError::new(ErrorCode::Forbidden, "Forbidden."));
        let snap = run_team(&f, &profile());
        assert_eq!(snap.calendar, None);
        assert!(snap.warnings[0].contains("working days of team Team A"));
        for days in [
            json!({ "workingDays": [] }),
            json!({ "workingDays": ["holiday"] }),
        ] {
            f.team_settings = body(days);
            let snap = run_team(&f, &profile());
            assert_eq!((snap.calendar, snap.warnings.len()), (None, 0));
        }

        f.team_settings = body(json!({ "workingDays": ["saturday"] }));
        let snap = run(&f, &profile());
        assert_eq!(
            snap.calendar,
            Some(TeamCalendar {
                working_days: vec![Weekday::Saturday],
                days_off: vec![],
            })
        );
    }

    #[test]
    fn days_off_window_ends_after_the_current_sprint() {
        let sprint = |n: usize, frame: Option<&str>| TeamSprint {
            iteration: iteration(
                format!("A\\S{n}"),
                format!("S{n}"),
                Some(&NodeAttributes {
                    start_date: Some("2026-01-01T00:00:00Z".into()),
                    finish_date: Some("2026-01-02T00:00:00Z".into()),
                    time_frame: None,
                }),
            ),
            id: Some(format!("s{n}")),
            time_frame: frame.map(String::from),
        };
        let frame = |n: usize, current: usize| match n.cmp(&current) {
            std::cmp::Ordering::Less => "past",
            std::cmp::Ordering::Equal => "current",
            std::cmp::Ordering::Greater => "future",
        };
        let ids = |list: &[TeamSprint]| -> Vec<String> { days_off_window(list) };
        let names = |r: std::ops::Range<usize>| r.map(|n| format!("s{n}")).collect::<Vec<_>>();
        let all: Vec<TeamSprint> = (0..40).map(|n| sprint(n, Some(frame(n, 30)))).collect();
        assert_eq!(ids(&all), names(9..35));
        assert_eq!(ids(&all[..5]), names(0..5));
        let past: Vec<TeamSprint> = (0..40)
            .map(|n| sprint(n, Some(if n < 20 { "past" } else { "future" })))
            .collect();
        assert_eq!(ids(&past), names(0..24));
        let bare: Vec<TeamSprint> = (0..40).map(|n| sprint(n, None)).collect();
        assert_eq!(ids(&bare), names(14..40));
    }

    #[test]
    fn burndown_and_cards_read_only_what_they_draw() {
        const NOW: u64 = 1_776_643_200;
        let sprints = |dates: &[(&str, &str, &str)]| {
            let list = dates.iter().map(|(id, start, finish)| {
                json!({ "id": id, "name": id, "path": format!("Atlas\\{id}"), "attributes": {
                    "startDate": format!("{start}T00:00:00Z"), "finishDate": format!("{finish}T00:00:00Z") } })
            });
            body(json!({ "value": list.collect::<Vec<_>>() }))
        };
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_settings = body(json!({ "workingDays": ["monday"] }));
        let mut read = |dates: &[(&str, &str, &str)], team: Target, parts| {
            f.team_iterations = sprints(dates);
            f.gets.lock().unwrap().clear();
            let overlay = ProjectOverlay::default();
            let snap = read_parts(&f, &team, &profile(), &overlay, parts).unwrap();
            let gets = f.get_targets().into_iter().map(|(_, r)| r);
            (snap, gets.collect::<Vec<_>>())
        };
        let days_off = |gets: &[String]| -> Vec<String> {
            let ids = gets.iter().filter(|r| r.ends_with("/teamdaysoff"));
            ids.map(|r| r.split('/').nth(3).unwrap().to_string())
                .collect()
        };
        let burndown = SnapshotParts::Burndown { now: NOW };
        let row = [
            ("a", "2026-03-30", "2026-04-10"),
            ("b", "2026-04-13", "2026-04-24"),
            ("c", "2026-04-27", "2026-05-08"),
        ];
        assert_eq!(
            days_off(&read(&row, team_a(), SnapshotParts::All).1),
            ["a", "b", "c"]
        );
        let (snap, gets) = read(&row, team_a(), burndown);
        assert_eq!(days_off(&gets), ["b"]);
        assert!(snap.calendar.is_some());
        let (snap, gets) = read(&row, team_a(), SnapshotParts::Cards);
        assert_eq!(snap.calendar, None);
        assert!(!gets.iter().any(|r| r == TEAM_SETTINGS), "{gets:?}");
        for parts in [burndown, SnapshotParts::Cards] {
            let gets = read(&row, target(), parts).1;
            assert!(!gets.iter().any(|r| r.starts_with("projects/")), "{gets:?}");
        }

        for (dates, want) in [
            (
                [
                    ("a", "2026-03-30", "2026-04-20"),
                    ("b", "2026-04-20", "2026-05-01"),
                    ("c", "2026-05-04", "2026-05-15"),
                ],
                vec!["a", "b"],
            ),
            (
                [
                    ("a", "2026-03-02", "2026-03-13"),
                    ("b", "2026-03-16", "2026-03-27"),
                    ("c", "2026-05-04", "2026-05-15"),
                ],
                vec!["b"],
            ),
            (
                [
                    ("a", "2026-05-04", "2026-05-15"),
                    ("b", "2026-05-18", "2026-05-29"),
                    ("c", "2026-05-11", "2026-05-22"),
                ],
                vec!["a", "c"],
            ),
            (
                [
                    ("a", "2026-04-13", "2026-04-24"),
                    ("b", "2026-04-06", "2026-05-01"),
                    ("c", "2026-04-27", "2026-05-08"),
                ],
                vec!["a", "b", "c"],
            ),
        ] {
            assert_eq!(days_off(&read(&dates, team_a(), burndown).1), want);
        }
    }

    #[test]
    fn a_chosen_team_reads_the_sprints_of_the_whole_project_once() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_iterations = body(json!({ "value": [{ "name": "S1", "path": "Atlas\\S1" }] }));
        f.iterations = br#"{ "name": "Atlas", "path": "\\Atlas\\Iteration", "children": [
            { "name": "S1", "path": "\\Atlas\\Iteration\\S1" },
            { "name": "Other", "path": "\\Atlas\\Iteration\\Other",
              "attributes": { "startDate": "2026-04-13T00:00:00Z", "finishDate": "2026-04-24T00:00:00Z" } }] }"#
            .to_vec();
        let trees = |f: &Fake| {
            let gets = f.get_targets();
            gets.iter().filter(|(_, r)| r == ITERATION_TREE).count()
        };
        let paths = |list: &[Iteration]| list.iter().map(|i| i.path.clone()).collect::<Vec<_>>();
        let snap = run_team(&f, &profile());
        assert_eq!(paths(&snap.iterations), ["Atlas\\S1"]);
        assert_eq!(
            paths(&snap.project_iterations),
            ["Atlas\\S1", "Atlas\\Other"]
        );
        assert_eq!(trees(&f), 1);

        // The widgets show no dates of other teams' sprints.
        let overlay = ProjectOverlay::default();
        for parts in [
            SnapshotParts::Burndown { now: 0 },
            SnapshotParts::Cards,
            SnapshotParts::LinkedCards,
        ] {
            let snap = read_parts(&f, &team_a(), &profile(), &overlay, parts).unwrap();
            assert!(snap.project_iterations.is_empty());
        }
        assert_eq!(trees(&f), 1);

        // A team without sprints of its own already has them.
        f.team_iterations = body(json!({ "value": [] }));
        let snap = run_team(&f, &profile());
        assert_eq!(snap.project_iterations, snap.iterations);
        assert_eq!(trees(&f), 2);
    }

    #[test]
    fn refused_project_sprints_are_a_warning_but_a_refused_sign_in_stops_the_fetch() {
        let mut f = Fake::new(&[1], |_| {
            json!({ "value": [{ "id": 1, "fields": {
            "F.Type": "Big", "F.State": "New", "F.Project": "Atlas & Co", "F.Title": "t1" } }] })
        });
        f.team_iterations = body(json!({ "value": [{ "name": "S1", "path": "Atlas\\S1" }] }));
        let full = run_team(&f, &profile());
        assert_eq!(full.items.len(), 1);
        for code in [ErrorCode::Server, ErrorCode::Forbidden, ErrorCode::NotFound] {
            f.iterations_error = Some(AppError::new(code, "Refused."));
            let mut snap = run_team(&f, &profile());
            assert_eq!(
                snap.warnings.pop().as_deref(),
                Some("The sprints of other teams are unavailable (Refused.); items in them have no sprint dates.")
            );
            assert_eq!(snap, full);
        }
        for code in [ErrorCode::Auth, ErrorCode::Network] {
            f.iterations_error = Some(AppError::new(code, "Refused."));
            let err = try_run(&f, &team_a(), &profile()).unwrap_err();
            assert_eq!(err.code, code);
        }
    }

    #[test]
    fn wiql_size_limit_becomes_query_too_large() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.wiql_error = Some(AppError::new(
            ErrorCode::Unexpected,
            "The server refused the request (HTTP 400): VS402337: The number of work items \
             returned exceeds the size limit of 20000.",
        ));
        let err = try_run(&f, &target(), &profile()).unwrap_err();
        assert_eq!(err.code, ErrorCode::QueryTooLarge);
        assert!(err.message.contains("20,000") && err.message.contains("WIQL filter"));

        let other = AppError::new(
            ErrorCode::Unexpected,
            "The server refused the request (HTTP 400): VS403000: bad query",
        );
        assert_eq!(query_too_large(other.clone()), other);
        let server = AppError::new(ErrorCode::Server, "HTTP 400 VS402337");
        assert_eq!(query_too_large(server.clone()), server);
    }

    /// Stories 1 and 2 are loaded. Each row: id, type, state, parent, successors.
    type Row = (u32, &'static str, &'static str, u32, &'static [u32]);

    fn linked(rows: &'static [Row]) -> (Fake, Profile) {
        let mut p = profile();
        p.types.push(TypeDef {
            name: "Leaf".into(),
            color: String::new(),
            states: vec![
                state("Todo", StateCategory::Proposed),
                state("Fin", StateCategory::Completed),
            ],
        });
        let mut f = Fake::new(&[], move |ids| {
            let one = |&(id, kind, st, parent, next): &Row| {
                let mut rels: Vec<Value> = next.iter().map(|n| rel("Rel.Succ", *n)).collect();
                rels.push(rel("Rel.Parent", parent));
                for (other, _, _, up, links) in rows {
                    if links.contains(&id) {
                        rels.push(rel("Rel.Pred", *other));
                    }
                    if *up == id {
                        rels.push(rel("Rel.Child", *other));
                    }
                }
                json!({ "id": id, "relations": rels, "fields": {
                    "F.Type": kind, "F.State": st, "F.Project": "Atlas & Co", "F.Title": format!("t{id}") } })
            };
            let found: Vec<Value> = rows
                .iter()
                .filter(|r| ids.contains(&r.0))
                .map(one)
                .collect();
            json!({ "value": found })
        });
        let pairs: Vec<Value> = rows
            .iter()
            .flat_map(|r| r.4.iter().map(|n| json!({ "rel": "Rel.Succ", "source": { "id": r.0 }, "target": { "id": n } })))
            .collect();
        f.wiql = json!({ "workItems": [{ "id": 1 }, { "id": 2 }], "workItemRelations": pairs })
            .to_string()
            .into_bytes();
        (f, p)
    }

    type Ends = Vec<(u32, u32)>;

    fn links_of(rows: &'static [Row]) -> (Vec<u32>, Ends, Ends) {
        let (f, p) = linked(rows);
        let snap = run(&f, &p);
        assert!(snap.warnings.is_empty(), "{:?}", snap.warnings);
        let ends =
            |d: &[Dependency]| -> Ends { d.iter().map(|d| (d.predecessor, d.successor)).collect() };
        (
            snap.items.iter().map(|i| i.id).collect(),
            ends(&snap.dependencies),
            ends(&snap.outside_dependencies),
        )
    }

    const STORY: &str = "O'Neil";

    #[test]
    fn a_story_waits_on_an_open_item_outside_the_levels() {
        let open = links_of(&[
            (1, STORY, "Doing", 0, &[]),
            (2, STORY, "Doing", 0, &[]),
            (11, "Leaf", "Todo", 1, &[2]),
        ]);
        assert_eq!(open, (vec![1, 2, 11], vec![(11, 2)], vec![]));
        let done = links_of(&[
            (1, STORY, "Doing", 0, &[]),
            (2, STORY, "Doing", 0, &[]),
            (11, "Leaf", "Fin", 1, &[2]),
        ]);
        assert_eq!(done, (vec![1, 2], vec![], vec![(11, 2)]));
    }

    #[test]
    fn two_linked_items_outside_the_levels_and_a_nested_one() {
        let found = links_of(&[
            (1, STORY, "Doing", 0, &[]),
            (2, STORY, "Doing", 0, &[]),
            (11, "Leaf", "Todo", 1, &[]),
            (12, "Leaf", "Todo", 2, &[]),
            (13, "Leaf", "Todo", 11, &[12]),
        ]);
        assert_eq!(found, (vec![1, 2, 11, 12, 13], vec![(13, 12)], vec![]));
    }

    #[test]
    fn a_link_to_an_item_whose_parent_is_not_loaded_stays_outside() {
        let found = links_of(&[
            (1, STORY, "Doing", 0, &[]),
            (2, STORY, "Doing", 0, &[]),
            (50, STORY, "Doing", 0, &[]),
            (51, "Leaf", "Todo", 50, &[2]),
        ]);
        assert_eq!(found, (vec![1, 2], vec![], vec![(51, 2)]));
    }

    #[test]
    fn the_link_query_is_sent_only_when_it_can_find_something() {
        const ROWS: &[Row] = &[(1, STORY, "Doing", 0, &[]), (11, "Leaf", "Todo", 1, &[1])];
        let queries = |p: &Profile, o: &ProjectOverlay, parts: SnapshotParts| -> Vec<String> {
            let (f, _) = linked(ROWS);
            read_parts(&f, &target(), p, o, parts).unwrap();
            let posts = f.posts.lock().unwrap();
            let texts = posts.iter().filter_map(|(_, b)| b["query"].as_str());
            texts.skip(1).map(str::to_string).collect()
        };
        let all = SnapshotParts::All;
        let none = ProjectOverlay::default();
        let (_, p) = linked(ROWS);
        let sent = queries(&p, &none, all);
        assert_eq!(
            sent,
            ["SELECT [F.Id] FROM WorkItemLinks \
            WHERE ([Source].[F.Project] = @project AND [Source].[F.State] <> 'Fin') \
            AND ([System.Links.LinkType] = 'Rel.Succ') \
            AND ([Target].[F.Project] = @project AND [Target].[F.State] <> 'Fin') \
            MODE (MustContain)"]
        );
        let mut hidden_level = p.clone();
        hidden_level.levels[1].types.push("Leaf".into());
        assert!(queries(&hidden_level, &none, all).is_empty());
        hidden_level.hidden_types.push("Leaf".into());
        assert_eq!(queries(&hidden_level, &none, all), sent);
        assert_eq!(queries(&p, &none, SnapshotParts::LinkedCards), sent);
        assert!(queries(&p, &none, SnapshotParts::Cards).is_empty());
        let mut no_links = p.clone();
        no_links.links.dependencies.clear();
        assert!(queries(&no_links, &none, all).is_empty());
        let mut on_level = p.clone();
        on_level.levels[1].types.push("Leaf".into());
        let project = ProjectOverlay {
            hidden_types: vec!["Leaf".into()],
            ..none
        };
        assert_eq!(queries(&on_level, &project, all), sent);
    }

    #[test]
    fn a_project_hides_a_level_as_the_page_does() {
        let all: Value =
            serde_json::from_str(include_str!("../../testdata/hidden-levels.json")).unwrap();
        for case in all["cases"].as_array().unwrap() {
            let mut p = presets::builtin().remove(0);
            p.levels = serde_json::from_value(all["levels"].clone()).unwrap();
            p.types = serde_json::from_value(all["types"].clone()).unwrap();
            p.dependency_types = strings(&all["dependency_types"]);
            p.hidden_types = strings(&case["profile"]);
            let overlay = ProjectOverlay {
                hidden_types: strings(&case["project"]),
                ..ProjectOverlay::default()
            };
            let shown = visible_types(&p, &overlay);
            assert_eq!(json!(shown), case["shown"], "{}", case["name"]);
            let for_links = link_only_types(&p, &overlay);
            assert_eq!(json!(for_links), case["links_only"], "{}", case["name"]);
        }
    }

    fn strings(v: &Value) -> Vec<String> {
        serde_json::from_value(v.clone()).unwrap()
    }

    #[test]
    fn a_refused_link_query_is_a_warning() {
        let read = |message: &str| {
            let (mut f, p) = linked(&[(1, STORY, "Doing", 0, &[]), (11, "Leaf", "Todo", 1, &[])]);
            f.links_error = Some(AppError::new(ErrorCode::Unexpected, message));
            let snap = run(&f, &p);
            assert_eq!(snap.items.len(), 1);
            assert_eq!(snap.warnings.len(), 1, "{:?}", snap.warnings);
            snap.warnings[0].clone()
        };
        assert!(read("HTTP 400: refused").contains("(HTTP 400: refused)"));
        assert!(read("HTTP 400: VS402337: too many").contains("20,000"));
    }
}
