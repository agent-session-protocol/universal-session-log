//! Pushdown query planner for SessionQL -> parameterized SQLite queries.
//!
//! Translates common SessionQL filters (`provider`, `sessionId`, `project`,
//! `event.type`, `timestampMs` ranges, `globalSeq` ranges, FTS5 `unicode61`
//! and CJK `trigram` search predicates), sorts, and limits into parameterized
//! SQLite statements while preserving exact residual stages for anything
//! SQLite cannot evaluate natively.

use crate::{Expression, QueryPlan, SortKey, Stage, Value as QueryValue};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum SqlParam {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FtsStrategy {
    Cjk2,
    Mixed,
    Unicode61,
    Trigram,
    SubstringFallback,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushedStageInfo {
    pub ordinal: usize,
    pub op: String,
    pub fully_pushed: bool,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushdownPlan {
    pub source: String,
    pub sql: String,
    pub params: Vec<SqlParam>,
    pub pushed_stages: Vec<PushedStageInfo>,
    pub residual_stage_ordinals: Vec<usize>,
    /// Residual predicates for `Stage::Where` ordinals that were only partially pushed.
    pub residual_where: BTreeMap<usize, Expression>,
    pub used_indexes: Vec<String>,
    pub fts_strategy: Option<FtsStrategy>,
    pub terms: Vec<(String, FtsStrategy)>,
    pub pushed_sort: Vec<SortKey>,
    pub pushed_limit: Option<u64>,
    pub is_fully_pushed: bool,
    pub joins_sessions: bool,
    pub includes_fts_score: bool,
}

/// Detect whether a string contains CJK (Han, Hiragana, Katakana, Hangul) characters.
pub fn contains_cjk(text: &str) -> bool {
    text.chars().any(|c| {
        let cp = c as u32;
        matches!(
            cp,
            0x3040..=0x309F   // Hiragana
            | 0x30A0..=0x30FF // Katakana
            | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0x20000..=0x2A6DF // CJK Extension B
        )
    })
}

/// Choose the optimal FTS5 strategy for a text search query.
///
/// - CJK queries with >= 3 Unicode scalar values use `events_fts_trigram` (trigram tokenizer).
/// - Pure ASCII word queries (`[A-Za-z0-9 ]+`) use `events_fts` (`unicode61` tokenizer).
/// - Queries with path/symbol punctuation and >= 3 chars use `events_fts_trigram`.
/// - Very short (< 3 chars) CJK or symbol queries fall back to bounded substring matching.
pub fn choose_fts_strategy(query: &str) -> FtsStrategy {
    let trimmed = query.trim();
    let char_count = trimmed.chars().count();
    if trimmed.is_empty() {
        return FtsStrategy::SubstringFallback;
    }
    if contains_cjk(trimmed) {
        return if char_count >= 3 {
            FtsStrategy::Trigram
        } else {
            FtsStrategy::SubstringFallback
        };
    }
    let is_ascii_words = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c.is_ascii_whitespace());
    if is_ascii_words {
        // Every non-empty whitespace-delimited token can be indexed by unicode61.
        let has_tokens = trimmed.split_whitespace().next().is_some();
        if has_tokens {
            return FtsStrategy::Unicode61;
        }
    }
    if char_count >= 3 {
        FtsStrategy::Trigram
    } else {
        FtsStrategy::SubstringFallback
    }
}

fn fts_phrase(query: &str) -> String {
    format!("\"{}\"", query.replace('"', "\"\""))
}

fn bind_param(params: &mut Vec<SqlParam>, param: SqlParam) -> String {
    params.push(param);
    format!("?{}", params.len())
}

fn resolve_constant(
    value: &QueryValue,
    parameters: &BTreeMap<String, JsonValue>,
) -> Option<JsonValue> {
    match value {
        QueryValue::Literal { value, .. } => Some(value.clone()),
        QueryValue::Parameter { name } => parameters.get(name).cloned(),
        QueryValue::Field { .. } => None,
    }
}

fn json_to_sql_param(value: &JsonValue, is_timestamp_ms: bool) -> Option<SqlParam> {
    match value {
        JsonValue::Null => Some(SqlParam::Null),
        JsonValue::Bool(b) => Some(SqlParam::Int(if *b { 1 } else { 0 })),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Some(SqlParam::Int(i))
            } else if let Some(u) = n.as_u64() {
                i64::try_from(u).ok().map(SqlParam::Int)
            } else {
                n.as_f64().map(SqlParam::Float)
            }
        }
        JsonValue::String(s) => {
            if is_timestamp_ms {
                parse_rfc3339_ms(s).map(SqlParam::Int)
            } else {
                Some(SqlParam::Text(s.clone()))
            }
        }
        JsonValue::Array(_) | JsonValue::Object(_) => None,
    }
}

/// Minimal zero-dependency RFC3339 timestamp parser to epoch milliseconds.
/// Supports `YYYY-MM-DDTHH:MM:SS[.sss](Z|±HH:MM)`.
pub fn parse_rfc3339_ms(input: &str) -> Option<i64> {
    let b = input.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't') {
        return None;
    }
    let year: i64 = input.get(0..4)?.parse().ok()?;
    let month: i64 = input.get(5..7)?.parse().ok()?;
    let day: i64 = input.get(8..10)?.parse().ok()?;
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let hour: i64 = input.get(11..13)?.parse().ok()?;
    let minute: i64 = input.get(14..16)?.parse().ok()?;
    let second: i64 = input.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    let mut idx = 19;
    let mut millis: i64 = 0;
    if b.get(idx) == Some(&b'.') {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &input[frac_start..idx];
        if frac.is_empty() {
            return None;
        }
        let padded = format!("{frac:0<3}");
        millis = padded[..3].parse().ok()?;
    }
    let tz_offset_secs: i64 = match b.get(idx)? {
        b'Z' | b'z' if idx + 1 == b.len() => 0,
        sign @ (b'+' | b'-') if idx + 6 == b.len() && b[idx + 3] == b':' => {
            let oh: i64 = input.get(idx + 1..idx + 3)?.parse().ok()?;
            let om: i64 = input.get(idx + 4..idx + 6)?.parse().ok()?;
            let total = oh * 3600 + om * 60;
            if *sign == b'+' {
                total
            } else {
                -total
            }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second - tz_offset_secs;
    Some(secs * 1_000 + millis)
}

/// Howard Hinnant's civil-from-days inverse (days since 1970-01-01).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[derive(Clone, Copy)]
struct ColumnMapping {
    sql_expr: &'static str,
    is_timestamp_ms: bool,
    needs_sessions_join: bool,
}

fn map_column(source: &str, field: &str) -> Option<ColumnMapping> {
    match source {
        "sessions" => match field {
            "sessionId" => Some(ColumnMapping {
                sql_expr: "s.session_id",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "nativeSessionId" => Some(ColumnMapping {
                sql_expr: "s.native_session_id",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "provider" => Some(ColumnMapping {
                sql_expr: "s.provider",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "project" => Some(ColumnMapping {
                sql_expr: "s.project",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "title" => Some(ColumnMapping {
                sql_expr: "s.title",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "eventCount" => Some(ColumnMapping {
                sql_expr: "s.event_count",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "firstSeenAt" | "firstSeenAtMs" => Some(ColumnMapping {
                sql_expr: "s.first_seen_at",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "lastUpdatedAt" | "lastUpdatedAtMs" => Some(ColumnMapping {
                sql_expr: "s.last_updated_at",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            _ => None,
        },
        "insights" => match field {
            "insightId" => Some(ColumnMapping {
                sql_expr: "m.memory_id",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "state" => Some(ColumnMapping {
                sql_expr: "m.status",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "revision" => Some(ColumnMapping {
                sql_expr: "m.revision",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "updatedAt" => Some(ColumnMapping {
                sql_expr: "m.updated_at_ms",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            "content" => Some(ColumnMapping {
                sql_expr: "m.content",
                is_timestamp_ms: false,
                needs_sessions_join: false,
            }),
            _ => None,
        },
        "events" | "turns" | "messages" | "tools" | "approvals" | "artifacts" | "lineage" => {
            match field {
                "globalSeq" | "seq" | "event.globalSeq" => Some(ColumnMapping {
                    sql_expr: "e.seq",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "eventId" | "event.eventId" => Some(ColumnMapping {
                    sql_expr: "e.event_id",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "sessionId" | "event.sessionId" => Some(ColumnMapping {
                    sql_expr: "e.session_id",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "provider" => Some(ColumnMapping {
                    sql_expr: "e.provider",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "project" => Some(ColumnMapping {
                    sql_expr: "s.project",
                    is_timestamp_ms: false,
                    needs_sessions_join: true,
                }),
                "type" | "event.type" => Some(ColumnMapping {
                    sql_expr: "e.event_type",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "timestampMs" => Some(ColumnMapping {
                    sql_expr: "e.ts_ms",
                    is_timestamp_ms: false,
                    needs_sessions_join: false,
                }),
                "timestamp" | "event.timestamp" | "event.time" => Some(ColumnMapping {
                    sql_expr: "e.ts_ms",
                    is_timestamp_ms: true,
                    needs_sessions_join: false,
                }),
                _ => None,
            }
        }
        _ => None,
    }
}

fn flip_op(op: &str) -> Option<&'static str> {
    match op {
        "=" => Some("="),
        "!=" => Some("!="),
        "<" => Some(">"),
        "<=" => Some(">="),
        ">" => Some("<"),
        ">=" => Some("<="),
        _ => None,
    }
}

fn try_compile_expr(
    source: &str,
    expr: &Expression,
    parameters: &BTreeMap<String, JsonValue>,
    sql_params: &mut Vec<SqlParam>,
    joins_sessions: &mut bool,
) -> Option<String> {
    match expr {
        Expression::Compare {
            operator,
            left,
            right,
        } => {
            let (col_field, op, val_node) = match (left, right) {
                (QueryValue::Field { path }, other) => (path.as_str(), operator.as_str(), other),
                (other, QueryValue::Field { path }) => (path.as_str(), flip_op(operator)?, other),
                _ => return None,
            };
            let mapping = map_column(source, col_field)?;
            let val = resolve_constant(val_node, parameters)?;
            if val.is_null() {
                // Match Rust compare() null semantics only for = / !=
                return match op {
                    "=" => {
                        *joins_sessions |= mapping.needs_sessions_join;
                        Some(format!("{} IS NULL", mapping.sql_expr))
                    }
                    "!=" => {
                        *joins_sessions |= mapping.needs_sessions_join;
                        Some(format!("{} IS NOT NULL", mapping.sql_expr))
                    }
                    _ => None,
                };
            }
            let param = json_to_sql_param(&val, mapping.is_timestamp_ms)?;
            if !matches!(op, "=" | "!=" | "<" | "<=" | ">" | ">=") {
                return None;
            }
            *joins_sessions |= mapping.needs_sessions_join;
            let ph = bind_param(sql_params, param);
            Some(format!("{} {op} {ph}", mapping.sql_expr))
        }
        Expression::Null { negated, value } => {
            let QueryValue::Field { path } = value else {
                return None;
            };
            let mapping = map_column(source, path)?;
            *joins_sessions |= mapping.needs_sessions_join;
            if *negated {
                Some(format!("{} IS NOT NULL", mapping.sql_expr))
            } else {
                Some(format!("{} IS NULL", mapping.sql_expr))
            }
        }
        Expression::Between { value, start, end } => {
            let QueryValue::Field { path } = value else {
                return None;
            };
            let mapping = map_column(source, path)?;
            let start_val = resolve_constant(start, parameters)?;
            let end_val = resolve_constant(end, parameters)?;
            let p_start = json_to_sql_param(&start_val, mapping.is_timestamp_ms)?;
            let p_end = json_to_sql_param(&end_val, mapping.is_timestamp_ms)?;
            *joins_sessions |= mapping.needs_sessions_join;
            let ph_start = bind_param(sql_params, p_start);
            let ph_end = bind_param(sql_params, p_end);
            // SessionQL between is half-open: [start, end)
            Some(format!(
                "({col} >= {ph_start} AND {col} < {ph_end})",
                col = mapping.sql_expr
            ))
        }
        Expression::In {
            negated,
            left,
            right,
        } => {
            let QueryValue::Field { path } = left else {
                return None;
            };
            let mapping = map_column(source, path)?;
            let JsonValue::Array(items) = resolve_constant(right, parameters)? else {
                return None;
            };
            if items.is_empty() {
                return Some(if *negated {
                    "1 = 1".into()
                } else {
                    "1 = 0".into()
                });
            }
            let mut compiled_params = Vec::with_capacity(items.len());
            for item in &items {
                if item.is_null() {
                    return None;
                }
                compiled_params.push(json_to_sql_param(item, mapping.is_timestamp_ms)?);
            }
            *joins_sessions |= mapping.needs_sessions_join;
            let placeholders = compiled_params
                .into_iter()
                .map(|p| bind_param(sql_params, p))
                .collect::<Vec<_>>()
                .join(", ");
            let op = if *negated { "NOT IN" } else { "IN" };
            Some(format!("{} {op} ({placeholders})", mapping.sql_expr))
        }
        Expression::And { items } => {
            let checkpoint_params = sql_params.len();
            let checkpoint_join = *joins_sessions;
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                if let Some(clause) =
                    try_compile_expr(source, item, parameters, sql_params, joins_sessions)
                {
                    parts.push(clause);
                } else {
                    sql_params.truncate(checkpoint_params);
                    *joins_sessions = checkpoint_join;
                    return None;
                }
            }
            Some(format!("({})", parts.join(" AND ")))
        }
        Expression::Or { items } => {
            let checkpoint_params = sql_params.len();
            let checkpoint_join = *joins_sessions;
            let mut parts = Vec::with_capacity(items.len());
            for item in items {
                if let Some(clause) =
                    try_compile_expr(source, item, parameters, sql_params, joins_sessions)
                {
                    parts.push(clause);
                } else {
                    sql_params.truncate(checkpoint_params);
                    *joins_sessions = checkpoint_join;
                    return None;
                }
            }
            Some(format!("({})", parts.join(" OR ")))
        }
        Expression::Not { item } => {
            let checkpoint_params = sql_params.len();
            let checkpoint_join = *joins_sessions;
            if let Some(inner) =
                try_compile_expr(source, item, parameters, sql_params, joins_sessions)
            {
                Some(format!("(NOT ({inner}))"))
            } else {
                sql_params.truncate(checkpoint_params);
                *joins_sessions = checkpoint_join;
                None
            }
        }
        Expression::Matches { .. } => None,
    }
}

fn flatten_and(expr: &Expression, out: &mut Vec<Expression>) {
    match expr {
        Expression::And { items } => {
            for item in items {
                flatten_and(item, out);
            }
        }
        other => out.push(other.clone()),
    }
}

/// Compile a validated SessionQL `QueryPlan` into a parameterized SQLite pushdown plan.
///
/// Returns `None` if the source is not SQLite-backed (e.g., `chunks`).
pub fn compile_pushdown(
    plan: &QueryPlan,
    parameters: &BTreeMap<String, JsonValue>,
    as_of_seq: u64,
    page_limit_hint: Option<u64>,
) -> Option<PushdownPlan> {
    compile_for_schema(plan, parameters, as_of_seq, page_limit_hint, false, false)
}

pub fn normalize(s: &str) -> String {
    use caseless::Caseless;
    use unicode_normalization::UnicodeNormalization;
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    s.nfkc().default_case_fold().nfkc().collect()
}

/// Like `normalize`, with the original UTF-16 interval of each output byte.
/// Keep provenance through both normalization passes: a ligature can expand,
/// and a base plus combining marks (or Hangul jamo) can become one scalar.
pub fn normalize_with_offsets(text: &str) -> (String, Vec<(usize, usize)>) {
    use caseless::Caseless;
    use unicode_normalization::char::{
        canonical_combining_class as class, compose, decompose_compatible,
    };

    if text.is_ascii() {
        return (
            normalize(text),
            (0..text.len()).map(|i| (i, i + 1)).collect(),
        );
    }

    type Unit = (char, usize, usize);
    fn nfkc(input: impl Iterator<Item = Unit>) -> Vec<Unit> {
        let mut units = Vec::new();
        let mut marks = 0;
        for (ch, start, end) in input {
            decompose_compatible(ch, |c| {
                if class(c) == 0 {
                    units[marks..].sort_by_key(|&(v, _, _)| class(v));
                    marks = units.len() + 1;
                }
                units.push((c, start, end));
            });
        }
        units[marks..].sort_by_key(|&(v, _, _)| class(v));

        // A non-composed mark blocks composition at its own or a lower class.
        let mut result: Vec<Unit> = Vec::with_capacity(units.len());
        let mut starter: Option<usize> = None;
        let mut last_class = 0;
        for (ch, start, end) in units {
            let cc = class(ch);
            if let Some(i) = starter.filter(|_| last_class == 0 || last_class < cc) {
                let (base, left, right) = result[i];
                if let Some(composed) = compose(base, ch) {
                    result[i] = (composed, left.min(start), right.max(end));
                    continue;
                }
            }
            if cc == 0 {
                starter = Some(result.len());
            }
            last_class = cc;
            result.push((ch, start, end));
        }
        result
    }

    let mut offset = 0;
    let original = text.chars().map(|ch| {
        let start = offset;
        offset += ch.len_utf16();
        (ch, start, offset)
    });
    let folded = nfkc(original).into_iter().flat_map(|(ch, start, end)| {
        std::iter::once(ch)
            .default_case_fold()
            .map(move |c| (c, start, end))
    });
    let mut normalized = String::new();
    let mut offsets = Vec::new();
    for (ch, start, end) in nfkc(folded) {
        normalized.push(ch);
        offsets.resize(normalized.len(), (start, end));
    }
    (normalized, offsets)
}

fn cjk(c: char) -> bool {
    matches!(c as u32,0x3040..=0x30ff | 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xac00..=0xd7af | 0xf900..=0xfaff | 0x20000..=0x323af)
}
pub fn short_tokens(text: &str) -> String {
    let mut prev = None;
    let mut out = String::new();
    for c in text.chars() {
        if cjk(c) {
            out.push(c);
            out.push(' ');
            if let Some(last) = prev {
                out.push(last);
                out.push(c);
                out.push(' ');
            }
            prev = Some(c);
        } else {
            prev = None;
        }
    }
    out
}
pub fn search_terms(needle: &str, exact: bool) -> Vec<(String, FtsStrategy)> {
    let n = normalize(needle);
    let words: Vec<_> = if exact {
        vec![n.trim()]
    } else {
        n.split_whitespace().collect()
    };
    words
        .into_iter()
        .filter(|t| !t.is_empty())
        .map(|t| {
            let strategy = if t.chars().count() <= 2 && t.chars().all(cjk) {
                FtsStrategy::Cjk2
            } else if t.chars().count() >= 3 {
                FtsStrategy::Trigram
            } else {
                FtsStrategy::SubstringFallback
            };
            (t.to_owned(), strategy)
        })
        .collect()
}
impl FtsStrategy {
    pub fn label(self) -> &'static str {
        match self {
            Self::Unicode61 => "unicode61",
            Self::Trigram => "trigram",
            Self::Cjk2 => "events_fts_cjk2",
            Self::Mixed => "mixed",
            Self::SubstringFallback => "substring",
        }
    }
}
pub fn compile_for_schema(
    plan: &QueryPlan,
    parameters: &BTreeMap<String, JsonValue>,
    as_of_seq: u64,
    page_limit_hint: Option<u64>,
    v7: bool,
    exact: bool,
) -> Option<PushdownPlan> {
    let mut terms = Vec::new();
    if plan.source == "chunks" {
        return None;
    }

    let is_event_source = matches!(
        plan.source.as_str(),
        "events" | "turns" | "messages" | "tools" | "approvals" | "artifacts" | "lineage"
    );

    let mut sql_params: Vec<SqlParam> = Vec::new();
    let mut where_clauses: Vec<String> = Vec::new();
    let mut joins_sessions = false;
    let mut fts_join: Option<String> = None;
    let mut fts_strategy: Option<FtsStrategy> = None;
    let mut driving_fts: Option<&str> = None;
    let mut includes_fts_score = false;
    let mut used_indexes = vec!["structured".to_string()];

    // Base visibility / snapshot clauses
    match plan.source.as_str() {
        "sessions" => {
            where_clauses.push("s.active = 1".into());
        }
        "insights" => {}
        s if is_event_source => {
            where_clauses.push("e.active = 1".into());
            let ph = bind_param(&mut sql_params, SqlParam::Int(as_of_seq as i64));
            where_clauses.push(format!("e.seq < {ph}"));
            if let Some(prefix) = match s {
                "turns" => Some("turn."),
                "messages" => Some("message."),
                "tools" => Some("tool."),
                "approvals" => Some("approval."),
                "artifacts" => Some("artifact."),
                "lineage" if v7 => {
                    where_clauses.push("e.event_type IN (\'session.forked\',\'session.resumed\',\'session.handoff\',\'subagent.started\')".into());
                    None
                }
                "lineage" => Some("lineage."),
                _ => None,
            } {
                let ph = bind_param(&mut sql_params, SqlParam::Text(format!("{prefix}%")));
                where_clauses.push(format!("e.event_type LIKE {ph}"));
            }
        }
        _ => return None,
    }

    let mut pushed_stages = Vec::new();
    let mut residual_stage_ordinals = Vec::new();
    let mut residual_where = BTreeMap::new();
    let mut pushed_sort: Vec<SortKey> = Vec::new();
    let mut pushed_limit: Option<u64> = None;
    let mut barrier_hit = false;

    for (ordinal, stage) in plan.stages.iter().enumerate() {
        if barrier_hit {
            residual_stage_ordinals.push(ordinal);
            continue;
        }
        match stage {
            Stage::Where { expression } => {
                let mut conjuncts = Vec::new();
                flatten_and(expression, &mut conjuncts);
                let mut pushed_parts = Vec::new();
                let mut unpushed_exprs = Vec::new();
                for conjunct in conjuncts {
                    if let Some(sql_clause) = try_compile_expr(
                        &plan.source,
                        &conjunct,
                        parameters,
                        &mut sql_params,
                        &mut joins_sessions,
                    ) {
                        pushed_parts.push(sql_clause);
                    } else {
                        unpushed_exprs.push(conjunct);
                    }
                }
                if !pushed_parts.is_empty() {
                    let fully = unpushed_exprs.is_empty();
                    let summary = format!(
                        "pushed {} predicate(s): {}",
                        pushed_parts.len(),
                        pushed_parts.join(" AND ")
                    );
                    where_clauses.extend(pushed_parts);
                    pushed_stages.push(PushedStageInfo {
                        ordinal,
                        op: "where".into(),
                        fully_pushed: fully,
                        summary,
                    });
                }
                if !unpushed_exprs.is_empty() {
                    let residual = if unpushed_exprs.len() == 1 {
                        unpushed_exprs.remove(0)
                    } else {
                        Expression::And {
                            items: unpushed_exprs,
                        }
                    };
                    residual_where.insert(ordinal, residual);
                    residual_stage_ordinals.push(ordinal);
                }
            }
            Stage::Search {
                kind,
                query,
                fields,
                ..
            } if kind == "text" && is_event_source && fields.is_none() && fts_join.is_none() => {
                if let Some(JsonValue::String(needle)) = resolve_constant(query, parameters) {
                    if !needle.is_empty() {
                        if v7 {
                            let words = search_terms(&needle, exact);
                            if words.is_empty() {
                                where_clauses.push("0".into());
                            }
                            for (term, strategy) in words {
                                fts_strategy =
                                    Some(if fts_strategy.is_some_and(|old| old != strategy) {
                                        FtsStrategy::Mixed
                                    } else {
                                        strategy
                                    });
                                let table = match strategy {
                                    FtsStrategy::Trigram => Some("events_fts_trigram"),
                                    FtsStrategy::Cjk2 => Some("events_fts_cjk2"),
                                    _ => None,
                                };
                                if let Some(table) = table {
                                    let ph = bind_param(
                                        &mut sql_params,
                                        SqlParam::Text(fts_phrase(&term)),
                                    );
                                    // Drive from the posting list. Without this join order SQLite
                                    // can walk the entire active/timestamp index to satisfy ORDER BY.
                                    if driving_fts.is_none() {
                                        driving_fts = Some(table);
                                        where_clauses.push(format!("{table} MATCH {ph}"));
                                    } else {
                                        where_clauses.push(format!("e.seq IN (SELECT rowid FROM {table} WHERE {table} MATCH {ph})"));
                                    }
                                    used_indexes.push(format!("fulltext:{}", strategy.label()));
                                } else {
                                    let ph =
                                        bind_param(&mut sql_params, SqlParam::Text(term.clone()));
                                    where_clauses.push(format!("instr(e.search_text,{ph})>0"));
                                }
                                terms.push((term, strategy));
                            }
                            pushed_stages.push(PushedStageInfo {
                                ordinal,
                                op: "search".into(),
                                fully_pushed: true,
                                summary: "normalized search".into(),
                            });
                            continue;
                        }
                        let strategy = choose_fts_strategy(&needle);
                        fts_strategy = Some(strategy);
                        match strategy {
                            FtsStrategy::Mixed | FtsStrategy::Cjk2 => unreachable!(),
                            FtsStrategy::Unicode61 => {
                                let ph = bind_param(
                                    &mut sql_params,
                                    SqlParam::Text(fts_phrase(&needle)),
                                );
                                fts_join = Some("JOIN events_fts fts ON fts.rowid = e.seq".into());
                                where_clauses.push(format!("events_fts MATCH {ph}"));
                                used_indexes.push("fulltext:unicode61".into());
                                includes_fts_score = true;
                            }
                            FtsStrategy::Trigram => {
                                let ph = bind_param(
                                    &mut sql_params,
                                    SqlParam::Text(fts_phrase(&needle)),
                                );
                                fts_join =
                                    Some("JOIN events_fts_trigram fts ON fts.rowid = e.seq".into());
                                where_clauses.push(format!("events_fts_trigram MATCH {ph}"));
                                used_indexes.push("fulltext:trigram".into());
                                includes_fts_score = true;
                            }
                            FtsStrategy::SubstringFallback => {
                                let ph =
                                    bind_param(&mut sql_params, SqlParam::Text(needle.clone()));
                                where_clauses
                                    .push(format!("instr(lower(e.event_json), lower({ph})) > 0"));
                                used_indexes.push("fulltext:substring".into());
                            }
                        }
                        pushed_stages.push(PushedStageInfo {
                            ordinal,
                            op: "search".into(),
                            fully_pushed: true,
                            summary: format!("pushed text search via {strategy:?}"),
                        });
                    } else {
                        residual_stage_ordinals.push(ordinal);
                    }
                } else {
                    residual_stage_ordinals.push(ordinal);
                }
            }
            Stage::Sort { keys } if residual_stage_ordinals.is_empty() => {
                let mut mapped = Vec::with_capacity(keys.len());
                let mut all_mapped = true;
                for key in keys {
                    if let Some(col) = map_column(&plan.source, &key.field) {
                        joins_sessions |= col.needs_sessions_join;
                        mapped.push((col.sql_expr, key.clone()));
                    } else {
                        all_mapped = false;
                        break;
                    }
                }
                if all_mapped && !mapped.is_empty() {
                    pushed_sort = keys.clone();
                    pushed_stages.push(PushedStageInfo {
                        ordinal,
                        op: "sort".into(),
                        fully_pushed: true,
                        summary: format!(
                            "ORDER BY {}",
                            mapped
                                .iter()
                                .map(|(c, k)| format!("{c} {}", k.direction.to_uppercase()))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                    });
                } else {
                    barrier_hit = true;
                    residual_stage_ordinals.push(ordinal);
                }
            }
            Stage::Limit { count } if residual_stage_ordinals.is_empty() => {
                let limit_val = *count as u64;
                pushed_limit = Some(match pushed_limit {
                    Some(prev) => prev.min(limit_val),
                    None => limit_val,
                });
                pushed_stages.push(PushedStageInfo {
                    ordinal,
                    op: "limit".into(),
                    fully_pushed: true,
                    summary: format!("LIMIT {limit_val}"),
                });
            }
            _ => {
                barrier_hit = true;
                residual_stage_ordinals.push(ordinal);
            }
        }
    }

    // If there are no residual filtering/grouping stages, we can also apply the page limit hint.
    let can_apply_page_limit = residual_stage_ordinals.is_empty()
        || residual_stage_ordinals
            .iter()
            .all(|ord| matches!(plan.stages[*ord], Stage::Project { .. }));
    let effective_sql_limit = if can_apply_page_limit {
        match (pushed_limit, page_limit_hint) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    } else {
        pushed_limit
    };

    // Build ORDER BY clause with deterministic identity tie-breaker.
    let order_by_sql = if !pushed_sort.is_empty() {
        let mut parts: Vec<String> = pushed_sort
            .iter()
            .filter_map(|k| {
                let col = map_column(&plan.source, &k.field)?;
                let dir = if k.direction.eq_ignore_ascii_case("desc") {
                    "DESC"
                } else {
                    "ASC"
                };
                Some(format!("{} {dir}", col.sql_expr))
            })
            .collect();
        let tie_breaker = match plan.source.as_str() {
            "sessions" => "s.session_id ASC",
            "insights" => "m.memory_id ASC",
            _ => "e.event_id ASC",
        };
        parts.push(tie_breaker.into());
        format!(" ORDER BY {}", parts.join(", "))
    } else if includes_fts_score {
        let fts_table = match fts_strategy {
            Some(FtsStrategy::Unicode61) => "events_fts",
            _ => "events_fts_trigram",
        };
        format!(" ORDER BY bm25({fts_table}), e.event_id ASC")
    } else {
        match plan.source.as_str() {
            "sessions" => " ORDER BY s.session_id ASC".into(),
            "insights" => " ORDER BY m.memory_id ASC, m.revision ASC".into(),
            _ => " ORDER BY e.event_id ASC".into(),
        }
    };

    let limit_sql = if let Some(limit) = effective_sql_limit {
        let ph = bind_param(&mut sql_params, SqlParam::Int(limit as i64));
        format!(" LIMIT {ph}")
    } else {
        String::new()
    };

    let where_sql = if where_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", where_clauses.join(" AND "))
    };

    // Dimension lookups and FTS narrow candidates before fetching any compressed block.
    let sql = match plan.source.as_str() {
        "lineage"|"events"|"turns"|"tools"|"approvals"|"messages"|"artifacts" if v7 => {
            let physical=|s:&str|s.replace("e.provider","p.name").replace("e.event_type","t.name")
                .replace("e.session_id","lower(hex(s.session_id))")
                .replace("e.native_session_id","s.native_session_id");
            let filters=physical(&where_sql).replace("e.event_id","CASE typeof(e.event_id) WHEN \'blob\' THEN lower(hex(e.event_id)) ELSE e.event_id END");
            let ordering=physical(&order_by_sql);
            let from=driving_fts.map(|table|format!("{table} CROSS JOIN main.events e ON e.seq={table}.rowid")).unwrap_or_else(||"main.events e".into());
            format!("SELECT e.seq, e.event_id, s.session_id, p.name, t.name, e.ts_ms, e.event_json, e.evidence_seqs, s.project,
                NULL, NULL, e.block_id, e.block_slot, e.search_text
                FROM {from} JOIN main.sessions s ON s.session_pk=e.session_pk
                JOIN providers p ON p.provider_id=e.provider_id JOIN event_types t ON t.type_id=e.event_type_id
                {filters}{ordering}{limit_sql}")
        },
        "sessions" => format!(
            "SELECT s.session_id, s.native_session_id, s.provider, s.project, s.title, s.event_count, s.first_seen_at, s.last_updated_at FROM sessions s{where_sql}{order_by_sql}{limit_sql}"
        ),
        "insights" => format!(
            "SELECT m.memory_id, m.content, m.scope_json, m.revision, m.status, m.updated_at_ms, m.evidence_seqs FROM memories m{where_sql}{order_by_sql}{limit_sql}"
        ),
        _ => {
            let score_col = if includes_fts_score {
                let fts_table = match fts_strategy {
                    Some(FtsStrategy::Unicode61) => "events_fts",
                    _ => "events_fts_trigram",
                };
                format!(", bm25({fts_table}) AS fts_score")
            } else {
                ", NULL AS fts_score".into()
            };
            let fts_join_sql = fts_join
                .as_deref()
                .map(|j| format!(" {j}"))
                .unwrap_or_default();
            let sessions_join_sql = " LEFT JOIN sessions s ON s.session_id = e.session_id";
            format!(
                "SELECT e.seq, e.event_id, e.session_id, e.provider, e.event_type, e.ts_ms, e.event_json, e.evidence_seqs, s.project, (SELECT json_object('sessionId', e.session_id, 'eventId', e.event_id, 'sourcePath', v.source_path, 'sourceDigest', v.sha256, 'byteStart', v.byte_start, 'byteEnd', v.byte_end, 'parserVersion', 'sesdb-engine@0.4') FROM event_evidence x JOIN evidence v ON v.seq = x.evidence_seq WHERE x.event_seq = e.seq ORDER BY x.evidence_seq LIMIT 1) AS evidence_json{score_col} FROM events e{fts_join_sql}{sessions_join_sql}{where_sql}{order_by_sql}{limit_sql}"
            )
        }
    };

    let is_fully_pushed = residual_stage_ordinals.is_empty();

    Some(PushdownPlan {
        source: plan.source.clone(),
        sql,
        params: sql_params,
        pushed_stages,
        residual_stage_ordinals,
        residual_where,
        used_indexes,
        fts_strategy,
        terms,
        pushed_sort,
        pushed_limit: effective_sql_limit,
        is_fully_pushed,
        joins_sessions,
        includes_fts_score,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse;
    use serde_json::json;

    #[test]
    fn mapped_normalization_preserves_utf16_source_ranges() {
        let (s, map) = normalize_with_offsets("🪄Ｓßﬁe\u{301}가");
        assert_eq!(s, "🪄sssfié가");
        assert_eq!(map.len(), s.len());
        assert_eq!(map[0], (0, 2));
        assert_eq!(map[4], (2, 3));
        assert_eq!(&map[5..9], &[(3, 4), (3, 4), (4, 5), (4, 5)]);
        assert_eq!(map[9], (5, 7));
        assert_eq!(map[11], (7, 9));
    }

    proptest::proptest! {
        #[test]
        fn mapped_text_matches_the_index(text in ".*") {
            let (mapped, offsets) = normalize_with_offsets(&text);
            proptest::prop_assert_eq!(mapped.len(), offsets.len());
            proptest::prop_assert_eq!(mapped, normalize(&text));
        }
    }

    #[test]
    fn pushes_provider_session_timerange_sort_and_limit() {
        let plan = parse(
            "from events | where provider = \"claude\" and timestampMs >= 1000 and timestampMs < 2000 | sort by timestampMs desc | limit 25",
        )
        .unwrap();
        let compiled = compile_pushdown(&plan, &BTreeMap::new(), 500, None).unwrap();
        assert!(compiled.is_fully_pushed);
        assert!(compiled.sql.contains("e.provider = ?"));
        assert!(compiled.sql.contains("e.ts_ms >= ?"));
        assert!(compiled.sql.contains("e.ts_ms < ?"));
        assert!(compiled
            .sql
            .contains("ORDER BY e.ts_ms DESC, e.event_id ASC"));
        assert!(compiled.sql.contains("LIMIT ?"));
        assert_eq!(compiled.pushed_limit, Some(25));
    }

    #[test]
    fn selects_unicode61_for_ascii_and_trigram_for_cjk() {
        assert_eq!(
            choose_fts_strategy("authentication"),
            FtsStrategy::Unicode61
        );
        assert_eq!(choose_fts_strategy("hello world"), FtsStrategy::Unicode61);
        assert_eq!(choose_fts_strategy("会话检索优化"), FtsStrategy::Trigram);
        assert_eq!(choose_fts_strategy("src/auth.rs"), FtsStrategy::Trigram);
        assert_eq!(choose_fts_strategy("中文"), FtsStrategy::SubstringFallback);

        let plan = parse("from events | search text $q | limit 10").unwrap();
        let ascii = compile_pushdown(
            &plan,
            &BTreeMap::from([("q".into(), json!("deploy"))]),
            100,
            None,
        )
        .unwrap();
        assert_eq!(ascii.fts_strategy, Some(FtsStrategy::Unicode61));
        assert!(ascii.sql.contains("JOIN events_fts fts"));

        let cjk = compile_pushdown(
            &plan,
            &BTreeMap::from([("q".into(), json!("记忆导出"))]),
            100,
            None,
        )
        .unwrap();
        assert_eq!(cjk.fts_strategy, Some(FtsStrategy::Trigram));
        assert!(cjk.sql.contains("JOIN events_fts_trigram fts"));
    }

    #[test]
    fn splits_conjunctive_where_between_pushed_and_residual() {
        let plan = parse(
            "from events | where provider = \"codex\" and event.type matches \"tool.*\" | limit 5",
        )
        .unwrap();
        let compiled = compile_pushdown(&plan, &BTreeMap::new(), 100, None).unwrap();
        assert!(!compiled.is_fully_pushed);
        assert!(compiled.sql.contains("e.provider = ?"));
        assert!(compiled.residual_where.contains_key(&0));
        assert_eq!(compiled.pushed_stages.len(), 1);
    }

    #[test]
    fn parses_rfc3339_timestamps_to_millis() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:01.250Z"), Some(1250));
        assert_eq!(
            parse_rfc3339_ms("1970-01-01T08:00:01.250+08:00"),
            Some(1250)
        );
    }
}
