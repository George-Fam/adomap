use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::civil::{civil_from_days, days_from_civil};

use super::error::{AppError, ErrorCode};
use super::settings::Target;
use super::work_item::{Iteration, StateCategory};

const FORMAT: u32 = 1;
/// More than the 20,000 items the server's query limit allows, with room for their parents.
const MAX_ITEMS: usize = 50_000;
const MAX_SPRINTS: usize = 10_000;
const MAX_TEXT: usize = 4_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_TEAMS: usize = 10;

/// What stays on the computer about an item. No field for a title or a person: the page reads those from the loaded data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct KeptItem {
    pub id: u32,
    pub item_type: String,
    pub state: String,
    pub state_category: StateCategory,
    pub points: Option<f64>,
    pub iteration: String,
    pub blocked: bool,
    /// Whose pace the forecast uses for it; absent for the default team or without several teams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub team: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum KeptOutcome {
    Date { day: String },
    Beyond,
    Done,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct KeptForecast {
    pub outcome: KeptOutcome,
    /// Fingerprint of the level and units it was measured in: days from another measure are not split.
    pub measure: String,
}

/// The state of a project when the person last selected "Mark as read".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ReadMark {
    #[ts(type = "1")]
    pub format: u32,
    pub read_at: String,
    /// Age of the data that was read; older data must not be compared with it.
    pub as_of: String,
    /// Fingerprint of the rules that decide which items are listed.
    pub rules: String,
    pub forecast: KeptForecast,
    pub items: Vec<KeptItem>,
    pub sprints: Vec<Iteration>,
}

fn is_hash(s: &str) -> bool {
    (1..=16).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `YYYY-MM-DD` with a real month and day.
fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    let shape = b.len() == 10
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            _ => c.is_ascii_digit(),
        });
    if !shape {
        return false;
    }
    let n = |from: usize, to: usize| s[from..to].parse::<u32>().unwrap_or(0);
    let (year, month, day) = (i64::from(n(0, 4)), n(5, 7), n(8, 10));
    (1..=12).contains(&month)
        && civil_from_days(days_from_civil(year, month, day))
            == (year, i64::from(month), i64::from(day))
}

/// `HH:MM`, at most 23:59.
fn is_clock(b: &[u8]) -> bool {
    matches!(b, [h1, h2, b':', m1, m2]
        if [h1, h2, m1, m2].iter().all(|c| c.is_ascii_digit()) && [*h1, *h2] < *b"24" && *m1 < b'6')
}

/// A day, or a day and a time with seconds and `Z` or an offset: what the page can parse, and no room for other text.
fn is_time(s: &str) -> bool {
    let Some((day, rest)) = s.split_once('T') else {
        return is_day(s);
    };
    let b = rest.as_bytes();
    let (Some(clock), Some(seconds), Some(mut tail)) = (b.get(..5), b.get(5..8), b.get(8..)) else {
        return false;
    };
    if let [b'.', fraction @ ..] = tail {
        let digits = fraction.iter().take_while(|c| c.is_ascii_digit()).count();
        if !(1..=9).contains(&digits) {
            return false;
        }
        tail = &fraction[digits..];
    }
    let zone = match tail {
        [b'Z'] => true,
        [b'+' | b'-', offset @ ..] => is_clock(offset),
        _ => false,
    };
    is_day(day)
        && is_clock(clock)
        && matches!(seconds, [b':', s1, s2] if *s1 < b'6' && s1.is_ascii_digit() && s2.is_ascii_digit())
        && zone
}

impl ReadMark {
    pub fn check(&self) -> Result<(), AppError> {
        let day = match &self.forecast.outcome {
            KeptOutcome::Date { day } => is_day(day),
            _ => true,
        };
        let short = |s: &str| s.len() <= MAX_TEXT;
        let fine = self.format == FORMAT
            && is_time(&self.read_at)
            && is_time(&self.as_of)
            && is_hash(&self.rules)
            && is_hash(&self.forecast.measure)
            && day
            && self.items.len() <= MAX_ITEMS
            && self.sprints.len() <= MAX_SPRINTS
            && self.items.iter().all(|i| {
                [&i.item_type, &i.state, &i.iteration]
                    .into_iter()
                    .chain(&i.team)
                    .all(|s| short(s))
            })
            && self.sprints.iter().all(|s| {
                [&s.path, &s.name].into_iter().all(|t| short(t))
                    && [&s.start, &s.finish]
                        .into_iter()
                        .flatten()
                        .all(|t| is_time(t))
            });
        if fine {
            Ok(())
        } else {
            Err(AppError::new(
                ErrorCode::InvalidInput,
                "This reading cannot be saved.",
            ))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct TeamMark {
    team: String,
    mark: ReadMark,
}

/// The readings of one project, one per team, the newest last. Belongs to one connection and one sign-in, like `Cache`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Marks {
    server_url: String,
    collection: String,
    pub sign_in: u64,
    teams: Vec<TeamMark>,
}

impl Marks {
    pub fn new(target: &Target, sign_in: u64) -> Self {
        Marks {
            server_url: target.connection.server_url.clone(),
            collection: target.connection.collection.clone(),
            sign_in,
            teams: Vec::new(),
        }
    }

    pub fn is_for(&self, target: &Target) -> bool {
        self.server_url == target.connection.server_url
            && self.collection == target.connection.collection
    }

    /// A reading that no longer passes the checks counts as none.
    pub fn take(self, team: &str) -> Option<ReadMark> {
        let found = self.teams.into_iter().find(|t| t.team == team.trim())?;
        found.mark.check().ok().map(|()| found.mark)
    }

    pub fn put(&mut self, team: &str, mark: ReadMark) {
        let team = team.trim().to_string();
        self.teams.retain(|t| t.team != team);
        self.teams.push(TeamMark { team, mark });
        let extra = self.teams.len().saturating_sub(MAX_TEAMS);
        self.teams.drain(..extra);
    }

    /// The file's content, without the oldest readings when all of them are too large together.
    pub fn to_json(&mut self) -> Result<Vec<u8>, AppError> {
        loop {
            let bytes = serde_json::to_vec(self)
                .map_err(|e| AppError::new(ErrorCode::Storage, e.to_string()))?;
            if bytes.len() <= MAX_BYTES {
                return Ok(bytes);
            }
            if self.teams.len() <= 1 {
                return Err(AppError::new(
                    ErrorCode::InvalidInput,
                    "This reading is too large to save.",
                ));
            }
            self.teams.remove(0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn json_mark() -> serde_json::Value {
        json!({
            "format": 1, "read_at": "2026-12-21T09:10:00.000Z", "as_of": "2026-12-21T09:00:00.000Z",
            "rules": "86401dc768cbf10f",
            "forecast": { "outcome": { "kind": "date", "day": "2027-04-17" }, "measure": "a8325c79" },
            "items": [{ "id": 1, "item_type": "Story", "state": "New", "state_category": "proposed",
                "points": 3.0, "iteration": "Atlas\\Sprint 1", "blocked": false }],
            "sprints": [{ "path": "Atlas\\Sprint 1", "name": "Sprint 1", "start": "2026-12-14T00:00:00Z", "finish": null }],
        })
    }

    fn with(at: &str, value: serde_json::Value) -> Result<(), AppError> {
        let mut m = json_mark();
        *m.pointer_mut(at).unwrap() = value;
        serde_json::from_value::<ReadMark>(m)
            .map_err(|e| AppError::new(ErrorCode::InvalidInput, e.to_string()))?
            .check()
    }

    #[test]
    fn titles_and_people_sent_along_are_not_kept() {
        let mut m = json_mark();
        m["items"][0]["title"] = json!("Secret title");
        m["items"][0]["assignee"] = json!("Some One");
        m["forecast"]["outcome"] = json!({ "kind": "none", "why": "Some One" });
        let mark: ReadMark = serde_json::from_value(m).unwrap();
        mark.check().unwrap();
        let kept = serde_json::to_string(&mark).unwrap();
        assert!(!kept.contains("title") && !kept.contains("Some One"));
    }

    #[test]
    fn refuses_what_is_not_a_reading() {
        assert!(with("/format", json!(1)).is_ok());
        for (at, value) in [
            ("/format", json!(2)),
            ("/read_at", json!("yesterday")),
            ("/as_of", json!("2026-12-21 by Some One")),
            ("/rules", json!("a filter with a name")),
            ("/rules", json!("")),
            ("/forecast/measure", json!("points")),
            ("/forecast/outcome/day", json!("2027")),
            ("/items/0", json!(null)),
            ("/items/0/state_category", json!("other")),
            ("/items/0/state", json!("x".repeat(MAX_TEXT + 1))),
            ("/sprints/0/start", json!("soon")),
        ] {
            assert!(with(at, value.clone()).is_err(), "{at} {value}");
        }
    }

    #[test]
    fn takes_real_dates_only() {
        for good in [
            "2026-12-21",
            "2028-02-29",
            "2026-12-21T09:10:00Z",
            "2026-12-21T09:10:00.123Z",
            "2026-12-21T23:59:59-05:00",
        ] {
            assert!(is_time(good), "{good}");
        }
        for bad in [
            "",
            "2026-13-99",
            "2026-13-99T99:99",
            "2026-02-30",
            "2027-02-29",
            "2026-00-10",
            "2026-12-00",
            "2026-1-1",
            "+026-12-21",
            "2026-12-21T",
            "2026-12-21T09:10",
            "2026-12-21T09:10:00",
            "2026-12-21T24:00:00Z",
            "2026-12-21T09:60:00Z",
            "2026-12-21T09:10:60Z",
            "2026-12-21T09:10:00.Z",
            "2026-12-21T09:10:00.1234567890Z",
            "2026-12-21T09:10:00+25:00",
            "2026-12-21T09:10:00ZZ",
            "2026-12-21T09:10:0\u{e9}Z",
            "2026-12-2\u{e9}",
        ] {
            assert!(!is_time(bad), "{bad}");
        }
        assert!(!is_day("2026-12-21T09:10:00Z"));
    }

    #[test]
    fn keeps_one_reading_per_team_and_drops_the_oldest() {
        let mark: ReadMark = serde_json::from_value(json_mark()).unwrap();
        let mut marks = Marks::default();
        for n in 0..=MAX_TEAMS {
            marks.put(&format!("T{n}"), mark.clone());
        }
        marks.put(" T5 ", mark.clone());
        assert_eq!(marks.teams.len(), MAX_TEAMS);
        assert!(marks.clone().take("T0").is_none());
        assert!(marks.clone().take("T5").is_some());

        let long = "x".repeat(MAX_TEXT);
        let mut large = mark.clone();
        large.items = vec![
            KeptItem {
                state: long,
                ..mark.items[0].clone()
            };
            MAX_BYTES / MAX_TEXT / 2
        ];
        let mut marks = Marks::default();
        for team in ["A", "B", "C"] {
            marks.put(team, large.clone());
        }
        assert!(marks.to_json().unwrap().len() <= MAX_BYTES);
        assert!(marks.clone().take("A").is_none() && marks.take("C").is_some());
        large.items.extend(large.items.clone());
        large.items.extend(large.items.clone());
        let mut marks = Marks::default();
        marks.put("A", large);
        assert_eq!(marks.to_json().unwrap_err().code, ErrorCode::InvalidInput);
    }
}
