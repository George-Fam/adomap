//! Provider-neutral work item model. Nothing here knows about Azure DevOps field names:
//! the code in `azure_devops` maps the server's fields into these types.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Coarse state, taken from the process definition's state categories rather than state names,
/// so custom states ("Ready for Work", "Completed"...) still land in the right bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StateCategory {
    #[default]
    Proposed,
    InProgress,
    Resolved,
    Completed,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkItem {
    pub id: u32,
    pub title: String,
    /// Process-specific type name, e.g. "Epic", "User Story", "External Dependency".
    pub item_type: String,
    pub state: String,
    pub state_category: StateCategory,
    pub parent: Option<u32>,
    /// Iteration path, e.g. "Project\\Sprint 1". Empty when unplanned.
    pub iteration: String,
    pub tags: Vec<String>,
    pub points: Option<f64>,
    pub priority: Option<u8>,
    pub assignee: Option<String>,
    pub url: String,
    /// Why the item is blocked, from the profile's `blocked_reason` field. `None` when the
    /// profile names no such field or the item has no value.
    #[serde(default)]
    pub blocked_reason: Option<String>,
    /// The profile's `blocked_flag` field says Yes. `false` when the profile names no such
    /// field or the item has no value. Added in 0.7.
    #[serde(default)]
    pub blocked_flag: bool,
    /// Display name (identity) or text of the owner outside the team, from `external_owner`.
    #[serde(default)]
    pub external_owner: Option<String>,
    /// Last change, ISO 8601 as the server gives it.
    #[serde(default)]
    pub changed: Option<String>,
    /// Last state change, ISO 8601 as the server gives it.
    #[serde(default)]
    pub state_changed: Option<String>,
    /// Activated date (from the profile's `activated_date`), ISO 8601 as the server gives it.
    #[serde(default)]
    pub activated: Option<String>,
    /// Closed (completed) date, ISO 8601 as the server gives it.
    #[serde(default)]
    pub closed: Option<String>,
    /// Target (planned delivery) date, ISO 8601 as the server gives it.
    #[serde(default)]
    pub target: Option<String>,
    /// Backlog order from the profile's `backlog_rank` field; lower comes first.
    #[serde(default)]
    pub rank: Option<f64>,
    /// The selected teams (`Snapshot::teams`) whose scope matched the item: their WIQL query
    /// returned it. Empty for a whole-project fetch without lanes and for parents fetched only
    /// as context.
    #[serde(default)]
    pub teams: Vec<String>,
}

/// A dependency link: `predecessor` must finish before `successor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Dependency {
    pub predecessor: u32,
    pub successor: u32,
}

/// An iteration (sprint) of the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Iteration {
    /// Same form as `WorkItem::iteration`, e.g. "Project\\Sprint 1".
    pub path: String,
    pub name: String,
    /// ISO 8601 as the server gives it; `None` when the iteration has no dates.
    pub start: Option<String>,
    pub finish: Option<String>,
}

/// Everything fetched in one refresh.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct Snapshot {
    pub items: Vec<WorkItem>,
    pub dependencies: Vec<Dependency>,
    /// In server order (tree order, depth first). Empty if the server gave none.
    #[serde(default)]
    pub iterations: Vec<Iteration>,
    /// Problems that did not stop the refresh (e.g. iterations unavailable), for display.
    #[serde(default)]
    pub warnings: Vec<String>,
    /// The team's working days and days off. `None` when the server gave none (or refused
    /// them): then every day counts as a working day.
    #[serde(default)]
    pub calendar: Option<TeamCalendar>,
    /// The named teams fetched, the primary team first, then the lane teams
    /// (`ProjectEntry::lane_teams`) in their order. Empty for a whole-project fetch without lanes.
    /// `iterations` and `calendar` stay the primary team's (or the project's).
    #[serde(default)]
    pub teams: Vec<TeamLane>,
    /// Dependency links with exactly one end in `items`: the other end is in an unselected team,
    /// another project, or left out by the filters (hidden type or state, WIQL filter). Ids only.
    #[serde(default)]
    pub outside_dependencies: Vec<Dependency>,
    /// Whole project only (an empty `Target::team`): the project's default team, by name. The
    /// forecasts give it the cards no single team owns. `None` for a named team, when the server
    /// would not say, and in a snapshot cached before this field existed.
    #[serde(default)]
    pub default_team: Option<String>,
    /// Whole project only: every team of the project with its sprints and the items its query
    /// returned, so the forecasts run each team at its own pace. Not lanes: the Roadmap never
    /// draws them (`teams` holds the lanes). Empty for a named team, without `default_team`, and in
    /// a snapshot cached before this field existed: then the forecasts use `iterations`.
    #[serde(default)]
    pub forecast_teams: Vec<ForecastTeam>,
}

/// A team of the project as the whole-project forecasts read it (`Snapshot::forecast_teams`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct ForecastTeam {
    pub team: String,
    /// The team's sprints, in the server's order. Empty when it has none or they were refused:
    /// never the project's iterations.
    pub iterations: Vec<Iteration>,
    /// Ids of `Snapshot::items` that the team's query (its area paths, as a lane's) returned.
    /// `None` when its area paths could not be read or are too many to filter by.
    pub members: Option<Vec<u32>>,
}

/// One team's lane on the Roadmap: the team and its sprints. `project` is always filled, so lanes
/// of several projects can sit side by side.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct TeamLane {
    pub project: String,
    pub team: String,
    /// The team's sprints, in the server's order; the project's iterations when the team has none
    /// or they were refused (`Snapshot::warnings` says so).
    pub iterations: Vec<Iteration>,
}

/// A day of the week, as Azure DevOps team settings name it (`workingDays`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Weekday {
    Sunday,
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
}

impl Weekday {
    /// Sunday first, as JavaScript's `Date.getDay()` and .NET's `DayOfWeek` number them.
    pub const ALL: [Weekday; 7] = [
        Weekday::Sunday,
        Weekday::Monday,
        Weekday::Tuesday,
        Weekday::Wednesday,
        Weekday::Thursday,
        Weekday::Friday,
        Weekday::Saturday,
    ];

    /// Lower-case English name, as serialized.
    pub fn name(self) -> &'static str {
        match self {
            Weekday::Sunday => "sunday",
            Weekday::Monday => "monday",
            Weekday::Tuesday => "tuesday",
            Weekday::Wednesday => "wednesday",
            Weekday::Thursday => "thursday",
            Weekday::Friday => "friday",
            Weekday::Saturday => "saturday",
        }
    }
}

/// Whole calendar days, both ends included, as `YYYY-MM-DD` (the date part the server gives,
/// never converted to a time zone).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DayRange {
    pub start: String,
    pub end: String,
}

/// When the team works: its working days of the week (team settings) and the team days off of
/// its sprints. Read from the server, never assumed.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct TeamCalendar {
    /// Days of the week the team works, Sunday first, never empty.
    pub working_days: Vec<Weekday>,
    /// Team days off of the team's sprints (not each member's). Empty when there are none or
    /// they could not be read (`Snapshot::warnings` says which).
    #[serde(default)]
    pub days_off: Vec<DayRange>,
}
