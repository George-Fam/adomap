//! Provider-neutral work item model; Azure DevOps field mapping belongs in `azure_devops`.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::profile::DependencyLink;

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
    pub item_type: String,
    pub state: String,
    pub state_category: StateCategory,
    pub parent: Option<u32>,
    pub iteration: String,
    pub tags: Vec<String>,
    pub points: Option<f64>,
    pub priority: Option<u8>,
    pub assignee: Option<String>,
    pub url: String,
    #[serde(default)]
    pub blocked_reason: Option<String>,
    #[serde(default)]
    pub blocked_flag: bool,
    #[serde(default)]
    pub external_owner: Option<String>,
    #[serde(default)]
    pub changed: Option<String>,
    #[serde(default)]
    pub state_changed: Option<String>,
    #[serde(default)]
    pub activated: Option<String>,
    #[serde(default)]
    pub closed: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
    /// Lower comes first.
    #[serde(default)]
    pub rank: Option<f64>,
    #[serde(default)]
    pub teams: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Dependency {
    pub predecessor: u32,
    pub successor: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Iteration {
    pub path: String,
    pub name: String,
    pub start: Option<String>,
    pub finish: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct Snapshot {
    pub items: Vec<WorkItem>,
    pub dependencies: Vec<Dependency>,
    #[serde(default)]
    pub iterations: Vec<Iteration>,
    #[serde(default)]
    pub warnings: Vec<String>,
    /// `None` means every day counts as a working day.
    #[serde(default)]
    pub calendar: Option<TeamCalendar>,
    #[serde(default)]
    pub teams: Vec<TeamLane>,
    /// Links with exactly one end in `items` (other end is outside the selection).
    #[serde(default)]
    pub outside_dependencies: Vec<Dependency>,
    #[serde(default)]
    pub default_team: Option<String>,
    /// Whole-project forecast data only; never drawn as Roadmap lanes (those are in `teams`).
    #[serde(default)]
    pub forecast_teams: Vec<ForecastTeam>,
    /// Every sprint of the project when one team is chosen, for the dates of items in other teams'
    /// sprints; never drawn as columns. Absent from a snapshot cached by an older version.
    #[serde(default)]
    #[ts(as = "Option<Vec<Iteration>>", optional)]
    pub project_iterations: Vec<Iteration>,
    /// Absent when nobody looked: in a widget, and in a snapshot cached by an older version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unknown: Option<UnknownUse>,
}

/// What the shown items use and the profile does not know, most used first.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct UnknownUse {
    pub links: Vec<UnknownLink>,
    pub states: Vec<UnknownState>,
}

/// A dependency link type. Its links are not in `Snapshot::dependencies`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct UnknownLink {
    pub link: DependencyLink,
    /// Shown items with such a link to another shown item.
    pub items: u32,
    /// In the starting point, so somebody was asked about it or took it out.
    pub reviewed: bool,
}

/// Items in this state count as not started.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct UnknownState {
    pub item_type: String,
    pub state: String,
    pub items: u32,
    /// In the starting point, so somebody was asked about it or took it out.
    pub reviewed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct ForecastTeam {
    pub team: String,
    /// Never falls back to project iterations.
    pub iterations: Vec<Iteration>,
    /// `None` when the team's area paths could not be read or were too many to filter.
    pub members: Option<Vec<u32>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct TeamLane {
    pub project: String,
    pub team: String,
    pub iterations: Vec<Iteration>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct TeamCalendar {
    /// Sunday first, never empty.
    pub working_days: Vec<Weekday>,
    #[serde(default)]
    pub days_off: Vec<DayRange>,
}
