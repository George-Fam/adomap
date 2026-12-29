//! Written from Microsoft's REST reference and memory; NOT verified against a running
//! Azure DevOps Server 25H2. Everything that might be missing on some server or version is
//! `Option` or `#[serde(default)]`. Unknown fields are ignored. Confirm on the VM, then tighten.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct List<T> {
    #[serde(default)]
    pub count: Option<u32>,
    pub value: Vec<T>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NamedRef {
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WiqlRequest {
    pub query: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WiqlResponse {
    #[serde(default)]
    pub work_items: Vec<WorkItemRef>,
    /// From `WorkItemLinks`; root rows have no `source` and no `rel`.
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

/// `$expand` and `fields` must not be combined (server error, unverified); with `$expand` all fields come back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRequest {
    pub ids: Vec<u32>,
    #[serde(rename = "$expand", skip_serializing_if = "Option::is_none")]
    pub expand: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<String>>,
    /// `"Omit"`: skip deleted or forbidden IDs instead of failing the whole batch.
    pub error_policy: String,
    /// UTC ISO 8601 instant; verified as a Reader on Server 25H2 (#95).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub as_of: Option<String>,
}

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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedPage<T> {
    pub values: Vec<T>,
    #[serde(default)]
    pub continuation_token: Option<String>,
    pub is_last_batch: bool,
}

#[derive(Debug, Deserialize)]
pub struct Revision {
    pub id: u32,
    pub rev: u32,
    #[serde(default)]
    pub fields: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
pub struct Update {
    pub id: u32,
    pub rev: u32,
    #[serde(default)]
    pub fields: BTreeMap<String, FieldChange>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldChange {
    #[serde(default)]
    pub new_value: Option<Value>,
}

#[derive(Debug, Deserialize)]
pub struct LinkEvent {
    pub attributes: LinkEventAttributes,
}

/// Intentionally omits `changedBy` from the feed payload.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkEventAttributes {
    pub link_type: String,
    pub source_id: u32,
    pub target_id: u32,
    pub is_active: bool,
    pub changed_date: String,
    #[serde(default)]
    pub source_project_id: Option<String>,
    #[serde(default)]
    pub target_project_id: Option<String>,
}

/// `rel` is a link type reference name; `url` ends with the target work item ID.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Relation {
    pub rel: String,
    pub url: String,
    #[serde(default)]
    pub attributes: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityRef {
    #[serde(default)]
    pub display_name: Option<String>,
}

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
    /// Fields the type uses (UNVERIFIED across server versions; empty when absent).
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

/// A type as the process has it (checked on Server 25H2). `states` and `behaviors` come only with
/// `$expand` and are required, so that a server that ignores it does not pass for an empty process.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessWorkItemType {
    pub name: String,
    #[serde(default)]
    pub is_disabled: bool,
    pub states: Vec<ProcessWorkItemState>,
    pub behaviors: Vec<TypeBehavior>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessWorkItemState {
    pub name: String,
    pub state_category: String,
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TypeBehavior {
    pub behavior: BehaviorRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BehaviorRef {
    pub id: String,
}

/// A level of a process, or one of the abstract behaviors that levels build on.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Behavior {
    pub name: String,
    pub reference_name: String,
    /// Higher is further up the hierarchy.
    pub rank: i32,
}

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
    #[serde(default)]
    pub usage: Option<String>,
    #[serde(default)]
    pub topology: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    /// Which end of a directed pair this is.
    #[serde(default)]
    pub is_forward: Option<bool>,
    #[serde(default)]
    pub opposite_end_reference_name: Option<String>,
    /// A link to a work item in another organization (Azure DevOps Services lists these, e.g.
    /// remote dependency links; WIQL link queries reject them). Absent on Server.
    #[serde(default)]
    pub remote: Option<bool>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TeamIteration {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    /// Item form, e.g. `Atlas\Sprint 1` (no structure segment, unlike classification nodes).
    pub path: String,
    #[serde(default)]
    pub attributes: Option<NodeAttributes>,
}

/// Kept as raw JSON values so an unknown working-day form is skipped instead of failing deserialization.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSetting {
    #[serde(default)]
    pub working_days: Vec<Value>,
}

/// Each range is whole days at UTC midnight, both ends inclusive.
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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamFieldValues {
    #[serde(default)]
    pub field: Option<FieldRef>,
    #[serde(default)]
    pub values: Vec<TeamFieldValue>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub name: String,
    pub reference_name: String,
    #[serde(default, rename = "type")]
    pub field_type: Option<String>,
}

/// `value` is a string or a number.
#[derive(Debug, Deserialize)]
pub struct ProjectProperty {
    pub name: String,
    #[serde(default)]
    pub value: serde_json::Value,
}

/// Reused for both single-project and list endpoints; list entries omit `default_team` and `capabilities`.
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

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Team {
    pub id: String,
    pub name: String,
}
