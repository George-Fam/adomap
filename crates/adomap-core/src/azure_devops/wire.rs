//! Request and response bodies of the Azure DevOps REST API, as the adapter reads them.
//!
//! Written from Microsoft's REST reference and memory; NOT verified against a running
//! Azure DevOps Server 25H2. Everything that might be missing on some server or version is
//! `Option` or `#[serde(default)]`. Unknown fields are ignored. Confirm on the VM, then tighten.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Most list endpoints wrap results as `{ "count": n, "value": [...] }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct List<T> {
    #[serde(default)]
    pub count: Option<u32>,
    pub value: Vec<T>,
}

/// A `{ "name": ... }` reference (types inside categories and backlog levels).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NamedRef {
    pub name: String,
}

// ---- Query and fetch -------------------------------------------------------------------------

/// `POST {project}/_apis/wit/wiql`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WiqlRequest {
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WiqlResponse {
    /// Flat queries (`FROM WorkItems`).
    #[serde(default)]
    pub work_items: Vec<WorkItemRef>,
    /// Link queries (`FROM WorkItemLinks`). The root rows have no `source` and no `rel`.
    #[serde(default)]
    pub work_item_relations: Vec<WiqlLink>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WiqlLink {
    #[serde(default)]
    pub rel: Option<String>,
    #[serde(default)]
    pub source: Option<WorkItemRef>,
    #[serde(default)]
    pub target: Option<WorkItemRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WorkItemRef {
    pub id: u32,
}

/// `POST {project}/_apis/wit/workitemsbatch`. At most 200 IDs. `$expand` and `fields` must not
/// be combined (server error, unverified): set one of them, and with `$expand` all fields come
/// back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRequest {
    pub ids: Vec<u32>,
    /// `"Relations"` to get parent and dependency links.
    #[serde(rename = "$expand", skip_serializing_if = "Option::is_none")]
    pub expand: Option<String>,
    /// Only these fields (reference names).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<String>>,
    /// `"Omit"`: skip deleted or forbidden IDs instead of failing the whole batch.
    pub error_policy: String,
    /// The field values (and, with `$expand`, the relations) at this UTC instant, ISO 8601
    /// (history, `domain::history`). Absent: now. Verified as a Reader on Server 25H2 (#95).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
}

/// One item of the batch response (`List<WorkItem>`). Field values are keyed by reference name.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct WorkItem {
    pub id: u32,
    #[serde(default)]
    pub rev: Option<u32>,
    #[serde(default)]
    pub fields: Map<String, Value>,
    #[serde(default)]
    pub relations: Vec<Relation>,
}

/// `rel` is a link type reference name; `url` ends with the target work item ID.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Relation {
    pub rel: String,
    pub url: String,
    #[serde(default)]
    pub attributes: Map<String, Value>,
}

/// `System.AssignedTo` and other identity fields, when the server returns an object.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityRef {
    #[serde(default)]
    pub display_name: Option<String>,
}

// ---- Discovery -------------------------------------------------------------------------------

/// `GET {project}/_apis/wit/workitemtypes`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemType {
    pub name: String,
    #[serde(default)]
    pub reference_name: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub is_disabled: bool,
    /// Present in recent versions; otherwise use `wit/workitemtypes/{type}/states`.
    #[serde(default)]
    pub states: Vec<WorkItemStateColor>,
    /// The fields the type uses. UNVERIFIED that every server version fills it in the list:
    /// empty when absent. Each entry is a
    /// `WorkItemTypeFieldInstance`; only its reference name is read.
    #[serde(default)]
    pub fields: Vec<FieldRef>,
}

/// `category` is one of `Proposed`, `InProgress`, `Resolved`, `Completed`, `Removed`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WorkItemStateColor {
    pub name: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
}

/// `GET {project}/_apis/wit/workitemtypecategories`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemTypeCategory {
    pub name: String,
    pub reference_name: String,
    #[serde(default)]
    pub default_work_item_type: Option<NamedRef>,
    #[serde(default)]
    pub work_item_types: Vec<NamedRef>,
}

/// `GET {project}/{team}/_apis/work/backlogconfiguration`. Not a `List`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogConfiguration {
    #[serde(default)]
    pub portfolio_backlogs: Vec<BacklogLevel>,
    #[serde(default)]
    pub requirement_backlog: Option<BacklogLevel>,
    #[serde(default)]
    pub task_backlog: Option<BacklogLevel>,
    #[serde(default)]
    pub work_item_type_mapped_states: Vec<TypeMappedStates>,
    #[serde(default)]
    pub backlog_fields: Option<BacklogFields>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogLevel {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    /// Higher is further up the hierarchy.
    #[serde(default)]
    pub rank: i32,
    #[serde(default)]
    pub work_item_types: Vec<NamedRef>,
    #[serde(default)]
    pub default_work_item_type: Option<NamedRef>,
    #[serde(default)]
    pub is_hidden: bool,
}

/// State name to category name, per type.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeMappedStates {
    pub work_item_type_name: String,
    #[serde(default)]
    pub states: BTreeMap<String, String>,
}

/// `type_fields` maps a role (e.g. `Effort`, `Order`) to a field reference name.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklogFields {
    #[serde(default)]
    pub type_fields: BTreeMap<String, String>,
}

/// `GET {collection}/_apis/wit/workitemrelationtypes`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationType {
    pub name: String,
    pub reference_name: String,
    #[serde(default)]
    pub attributes: RelationAttributes,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationAttributes {
    /// `workItemLink` for links between work items.
    #[serde(default)]
    pub usage: Option<String>,
    /// `tree`, `dependency`, `network`...
    #[serde(default)]
    pub topology: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    /// Which end of a directed pair this is.
    #[serde(default)]
    pub is_forward: Option<bool>,
    /// Reference name of the other end of the pair.
    #[serde(default)]
    pub opposite_end_reference_name: Option<String>,
    /// A link to a work item in another organization (Azure DevOps Services lists these, e.g.
    /// remote dependency links; WIQL link queries reject them). Absent on Server.
    #[serde(default)]
    pub remote: Option<bool>,
}

/// `GET {project}/_apis/wit/classificationnodes/Iterations?$depth=N`. Not a `List`: a tree.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassificationNode {
    pub name: String,
    /// e.g. `\Atlas\Iteration\Sprint 1`: includes the structure name, unlike item paths.
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub attributes: Option<NodeAttributes>,
    #[serde(default)]
    pub children: Vec<ClassificationNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeAttributes {
    #[serde(default)]
    pub start_date: Option<String>,
    #[serde(default)]
    pub finish_date: Option<String>,
    /// `past`, `current` or `future`: team iterations only.
    #[serde(default)]
    pub time_frame: Option<String>,
}

/// One entry of `GET {project}/{team}/_apis/work/teamsettings/iterations` (a `List`): a sprint
/// the team selected (read for a named team only).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TeamIteration {
    /// The iteration's GUID, for `teamdaysoff`.
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    /// Item form, e.g. `Atlas\Sprint 1` (no structure segment, unlike classification nodes).
    pub path: String,
    /// `startDate`, `finishDate` and `timeFrame`; dates may be null.
    #[serde(default)]
    pub attributes: Option<NodeAttributes>,
}

/// `GET {project}/{team}/_apis/work/teamsettings` (the default team's without `{team}`). Not a
/// `List`. Only `workingDays` is read: day names (`"monday"`), kept raw here so an unknown
/// value or form is skipped, not an error (`fetch::weekday`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetting {
    #[serde(default)]
    pub working_days: Vec<Value>,
}

/// `GET {project}/{team}/_apis/work/teamsettings/iterations/{iterationId}/teamdaysoff`. Not a
/// `List`. Each range is whole days at UTC midnight, both ends included (Microsoft's example
/// sets 14 to 15 March for a weekend).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamDaysOff {
    #[serde(default)]
    pub days_off: Vec<DateRange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DateRange {
    #[serde(default)]
    pub start: Option<String>,
    #[serde(default)]
    pub end: Option<String>,
}

/// `GET {project}/{team}/_apis/work/teamsettings/teamfieldvalues`. Not a `List`. The team
/// field is usually `System.AreaPath`; each value selects that path, and with
/// `includeChildren` the paths under it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFieldValues {
    #[serde(default)]
    pub field: Option<FieldRef>,
    #[serde(default)]
    pub values: Vec<TeamFieldValue>,
}

/// A `{ "referenceName": ... }` field reference.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRef {
    pub reference_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFieldValue {
    pub value: String,
    #[serde(default)]
    pub include_children: bool,
}

/// `GET {project}/_apis/wit/fields`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub name: String,
    pub reference_name: String,
    #[serde(default, rename = "type")]
    pub field_type: Option<String>,
}

/// `GET {collection}/_apis/projects/{project}`; `default_team` gives the team for backlog
/// configuration. Also each entry of `GET {collection}/_apis/projects` (no team, no
/// capabilities there).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub default_team: Option<Team>,
    /// Only with `?includeCapabilities=true`.
    #[serde(default)]
    pub capabilities: Option<Capabilities>,
}

/// `capabilities` of a project. Other capabilities (version control, ...) are ignored.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    #[serde(default)]
    pub process_template: Option<ProcessTemplate>,
}

/// `capabilities.processTemplate` (checked on Server 25H2: an inherited process gives its own
/// id and name).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessTemplate {
    #[serde(default)]
    pub template_type_id: Option<String>,
    #[serde(default)]
    pub template_name: Option<String>,
}

/// `GET {collection}/_apis/projects/{project}/teams`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Team {
    pub id: String,
    pub name: String,
}
