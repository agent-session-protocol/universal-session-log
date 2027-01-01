use crate::read_pool::ReadPool;
use base64::Engine;
use hmac::{Hmac, Mac};
use regex::Regex;
use rusqlite::types::Value as RusqliteValue;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Number, Value};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use usl_query::pushdown::{compile_for_schema, FtsStrategy, PushdownPlan, SqlParam};
use usl_query::{Expression, ParameterType, Projection, QueryPlan, Stage, Value as QueryValue};

const MAX_PAGE: usize = 1_000;
const CURSOR_TTL_MS: u64 = 15 * 60 * 1_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryRequest {
    pub api_version: String,
    pub query: QueryInput,
    #[serde(default)]
    pub parameters: BTreeMap<String, Value>,
    #[serde(default)]
    pub page: Option<Page>,
    pub freshness: Freshness,
    #[serde(default)]
    pub include_explain: bool,
    #[serde(default)]
    pub exact: bool,
}
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum QueryInput {
    Text { sessionql: String },
    Ir { plan: QueryPlan },
}
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Page {
    pub size: usize,
    pub cursor: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Freshness {
    Indexed,
    Wait {
        #[serde(rename = "timeoutMs", alias = "timeout_ms")]
        timeout_ms: u64,
    },
}

#[derive(Clone, Debug)]
pub struct ExecutionContext<'a> {
    pub secret: &'a [u8],
    pub authorization_hash: &'a str,
    pub generation: u64,
    pub built_through_seq: u64,
    pub committed_seq: u64,
    pub now_ms: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    #[serde(default)]
    page_offset: Option<usize>,
    query_hash: String,
    authorization_hash: String,
    as_of_seq: u64,
    generation: u64,
    sort_values: Vec<Value>,
    stable_identity: String,
    expires_at: u64,
}

fn error(code: &str, message: impl Into<String>) -> Value {
    json!({"code":code,"message":message.into(),"details":{},"retryable":false})
}
fn stable(value: &Value) -> String {
    match value {
        Value::Array(v) => format!("[{}]", v.iter().map(stable).collect::<Vec<_>>().join(",")),
        Value::Object(v) => format!(
            "{{{}}}",
            v.iter()
                .map(|(k, v)| format!("{}:{}", serde_json::to_string(k).unwrap(), stable(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => value.to_string(),
    }
}
fn hash(value: &Value) -> String {
    hex::encode(Sha256::digest(stable(value)))
}

fn get<'a>(row: &'a Value, path: &str) -> Option<&'a Value> {
    get_direct(row, path).or_else(|| {
        row.get("__sesdbFields")
            .and_then(|value| get_direct(value, path))
    })
}
fn get_direct<'a>(row: &'a Value, path: &str) -> Option<&'a Value> {
    if let Some(v) = row.get(path) {
        return Some(v);
    }
    let normalized = path.strip_prefix("event.").unwrap_or(path);
    let mut current = row;
    for part in normalized.split('.') {
        current = current
            .get(part)
            .or_else(|| current.get("payload").and_then(|p| p.get(part)))?;
    }
    Some(current)
}
fn bound(node: &QueryValue, row: &Value, params: &BTreeMap<String, Value>) -> Result<Value, Value> {
    match node {
        QueryValue::Literal { value, .. } => Ok(value.clone()),
        QueryValue::Parameter { name } => params
            .get(name)
            .cloned()
            .ok_or_else(|| error("invalid_parameter", format!("missing parameter: ${name}"))),
        QueryValue::Field { path } => Ok(get(row, path).cloned().unwrap_or(Value::Null)),
    }
}
fn compare(a: &Value, b: &Value) -> Ordering {
    match (a, b) {
        (Value::Null, Value::Null) => Ordering::Equal,
        (Value::Null, _) => Ordering::Less,
        (_, Value::Null) => Ordering::Greater,
        (Value::Number(a), Value::Number(b)) => a
            .as_f64()
            .partial_cmp(&b.as_f64())
            .unwrap_or(Ordering::Equal),
        (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
        (Value::String(a), Value::String(b)) => a.cmp(b),
        _ => a.to_string().cmp(&b.to_string()),
    }
}
fn evaluate(e: &Expression, row: &Value, p: &BTreeMap<String, Value>) -> Result<bool, Value> {
    Ok(match e {
        Expression::And { items } => {
            for x in items {
                if !evaluate(x, row, p)? {
                    return Ok(false);
                }
            }
            true
        }
        Expression::Or { items } => {
            for x in items {
                if evaluate(x, row, p)? {
                    return Ok(true);
                }
            }
            false
        }
        Expression::Not { item } => !evaluate(item, row, p)?,
        Expression::Null { negated, value } => bound(value, row, p)?.is_null() != *negated,
        Expression::In {
            negated,
            left,
            right,
        } => {
            let needle = bound(left, row, p)?;
            let hay = bound(right, row, p)?;
            let Value::Array(hay) = hay else {
                return Err(error("type_error", "right side of in must be an array"));
            };
            hay.contains(&needle) != *negated
        }
        Expression::Matches { value, pattern } => {
            let v = bound(value, row, p)?;
            let pat = bound(pattern, row, p)?;
            let (Some(v), Some(pat)) = (v.as_str(), pat.as_str()) else {
                return Err(error("type_error", "matches requires strings"));
            };
            if pat.contains("(?") || pat.contains("\\1") {
                return Err(error("type_error", "pattern is not RE2-compatible"));
            }
            Regex::new(pat)
                .map_err(|_| error("invalid_parameter", "invalid regular expression"))?
                .is_match(v)
        }
        Expression::Between { value, start, end } => {
            let v = bound(value, row, p)?;
            compare(&v, &bound(start, row, p)?) != Ordering::Less
                && compare(&v, &bound(end, row, p)?) == Ordering::Less
        }
        Expression::Compare {
            operator,
            left,
            right,
        } => {
            let order = compare(&bound(left, row, p)?, &bound(right, row, p)?);
            match operator.as_str() {
                "=" => order == Ordering::Equal,
                "!=" => order != Ordering::Equal,
                "<" => order == Ordering::Less,
                "<=" => order != Ordering::Greater,
                ">" => order == Ordering::Greater,
                ">=" => order != Ordering::Less,
                _ => return Err(error("parse_error", "unknown comparison operator")),
            }
        }
    })
}
fn identity(row: &Value) -> String {
    if let Some(value) = row.get("__sesdbIdentity").and_then(Value::as_str) {
        return value.into();
    }
    for key in [
        "eventId",
        "sessionId",
        "turnId",
        "messageId",
        "toolCallId",
        "approvalId",
        "artifactId",
        "edgeId",
        "insightId",
        "chunkId",
    ] {
        if let Some(v) = row.get(key).and_then(Value::as_str) {
            return v.into();
        }
    }
    hash(row)
}
fn remember_identity(row: &mut Value) {
    let value = identity(row);
    if let Some(object) = row.as_object_mut() {
        object.insert("__sesdbIdentity".into(), json!(value));
    }
}
fn visible(mut row: Value) -> Value {
    if let Some(object) = row.as_object_mut() {
        object.remove("__sesdbIdentity");
        object.remove("__sesdbSortValues");
        object.remove("__sesdbFields");
    }
    row
}
fn sort_values(row: &Value, keys: &[(String, bool)]) -> Vec<Value> {
    row.get("__sesdbSortValues")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| {
            keys.iter()
                .map(|(key, _)| get(row, key).cloned().unwrap_or(Value::Null))
                .collect()
        })
}
fn after_cursor(row: &Value, cursor: &Cursor, keys: &[(String, bool)]) -> bool {
    let values = sort_values(row, keys);
    for ((_, descending), (left, right)) in keys
        .iter()
        .zip(values.iter().zip(cursor.sort_values.iter()))
    {
        let order = compare(left, right);
        if order != Ordering::Equal {
            return if *descending {
                order == Ordering::Less
            } else {
                order == Ordering::Greater
            };
        }
    }
    identity(row) > cursor.stable_identity
}
fn aggregate(function: &str, field: Option<&str>, rows: &[Value]) -> Value {
    let values = field
        .map(|f| {
            rows.iter()
                .filter_map(|r| get(r, f))
                .filter(|v| !v.is_null())
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    match function {
        "count" => json!(field.map(|_| values.len()).unwrap_or(rows.len())),
        "count_distinct" => json!(values.iter().map(stable).collect::<BTreeSet<_>>().len()),
        "min" => values.into_iter().min_by(compare).unwrap_or(Value::Null),
        "max" => values.into_iter().max_by(compare).unwrap_or(Value::Null),
        "sum" | "avg" | "p50" | "p95" => {
            let mut nums = values.iter().filter_map(Value::as_f64).collect::<Vec<_>>();
            if nums.is_empty() {
                Value::Null
            } else {
                nums.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
                let n = match function {
                    "sum" => nums.iter().sum(),
                    "avg" => nums.iter().sum::<f64>() / nums.len() as f64,
                    "p50" => nums[((nums.len() - 1) as f64 * 0.50).round() as usize],
                    _ => nums[((nums.len() - 1) as f64 * 0.95).round() as usize],
                };
                Value::Number(Number::from_f64(n).unwrap())
            }
        }
        _ => Value::Null,
    }
}
fn sign(secret: &[u8], payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts any key");
    mac.update(payload.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}
fn encode_cursor(cursor: &Cursor, secret: &[u8]) -> String {
    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(cursor).unwrap());
    format!("{payload}.{}", sign(secret, &payload))
}
fn decode_cursor(input: &str, secret: &[u8]) -> Result<Cursor, Value> {
    let (payload, sig) = input
        .rsplit_once('.')
        .ok_or_else(|| error("invalid_cursor", "malformed cursor"))?;
    let expected = sign(secret, payload);
    if !constant_time(sig.as_bytes(), expected.as_bytes()) {
        return Err(error("invalid_cursor", "cursor signature mismatch"));
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| error("invalid_cursor", "malformed cursor"))?;
    serde_json::from_slice(&bytes).map_err(|_| error("invalid_cursor", "malformed cursor"))
}
pub fn requested_snapshot(
    request: &QueryRequest,
    secret: &[u8],
    authorization_hash: &str,
    now_ms: u64,
) -> Result<Option<(u64, u64)>, Value> {
    let Some(encoded) = request
        .page
        .as_ref()
        .and_then(|page| page.cursor.as_deref())
    else {
        return Ok(None);
    };
    let cursor = decode_cursor(encoded, secret)?;
    if cursor.authorization_hash != authorization_hash {
        return Err(error("cursor_mismatch", "cursor authorization changed"));
    }
    if cursor.expires_at <= now_ms {
        return Err(error("cursor_expired", "cursor has expired"));
    }
    Ok(Some((cursor.generation, cursor.as_of_seq)))
}
fn constant_time(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (a, b)| d | (a ^ b)) == 0
}
fn valid_param(value: &Value, kind: &ParameterType) -> bool {
    match kind {
        ParameterType::String | ParameterType::Timestamp | ParameterType::Duration => {
            value.is_string()
        }
        ParameterType::Number => value.is_number(),
        ParameterType::Boolean => value.is_boolean(),
        ParameterType::StringArray => value
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_string)),
        ParameterType::NumberArray => value
            .as_array()
            .is_some_and(|a| a.iter().all(Value::is_number)),
    }
}

pub fn execute(
    request: QueryRequest,
    mut rows: Vec<Value>,
    ctx: ExecutionContext<'_>,
    explain_only: bool,
) -> Result<Value, Value> {
    let started = std::time::Instant::now();
    for row in &mut rows {
        remember_identity(row);
    }
    if request.api_version != "query.usl.dev/v1" {
        return Err(error(
            "unsupported_version",
            "unsupported query API version",
        ));
    }
    if matches!(&request.freshness, Freshness::Wait { timeout_ms } if *timeout_ms > 10_000) {
        return Err(error(
            "invalid_parameter",
            "freshness wait timeout exceeds 10000ms",
        ));
    }
    let plan = match request.query {
        QueryInput::Text { sessionql } => {
            usl_query::parse(&sessionql).map_err(|e| serde_json::to_value(e).unwrap())?
        }
        QueryInput::Ir { plan } => {
            usl_query::validate(&plan).map_err(|e| serde_json::to_value(e).unwrap())?;
            plan
        }
    };
    for decl in &plan.parameters {
        match request.parameters.get(&decl.name) {
            Some(v) if valid_param(v, &decl.parameter_type) => {}
            Some(_) => {
                return Err(error(
                    "type_error",
                    format!("${} has the wrong declared type", decl.name),
                ))
            }
            None if decl.required => {
                return Err(error(
                    "invalid_parameter",
                    format!("missing parameter: ${}", decl.name),
                ))
            }
            None => {}
        }
    }
    for name in request.parameters.keys() {
        if !plan.parameters.iter().any(|decl| &decl.name == name) {
            return Err(error(
                "invalid_parameter",
                format!("undeclared parameter: ${name}"),
            ));
        }
    }
    let uses_fulltext = plan
        .stages
        .iter()
        .any(|stage| matches!(stage, Stage::Search { kind, .. } if kind == "text"));
    let canonical = json!({"exact":request.exact,"plan":plan,"parameters":request.parameters,"authorizationHash":ctx.authorization_hash,"generation":ctx.generation});
    let query_hash = hash(&canonical);
    let page_size = request.page.as_ref().map(|p| p.size).unwrap_or(100);
    if page_size == 0 || page_size > MAX_PAGE {
        return Err(error(
            "invalid_parameter",
            "page size must be between 1 and 1000",
        ));
    }
    let as_of_seq = ctx.built_through_seq.min(ctx.committed_seq);
    let mut notes = vec![];
    let mut group_keys: Vec<String> = vec![];
    let mut explicit_sort: Vec<(String, bool)> = vec![];
    for (ordinal, stage) in plan.stages.iter().enumerate() {
        if started.elapsed() > std::time::Duration::from_secs(10) {
            return Err(error("timeout", "query exceeded 10 second limit"));
        }
        let before = rows.len();
        match stage {
            Stage::Where { expression } => {
                let mut kept = vec![];
                for row in rows {
                    if evaluate(expression, &row, &request.parameters)? {
                        kept.push(row)
                    }
                }
                rows = kept
            }
            Stage::Project { fields } => {
                rows = rows
                    .into_iter()
                    .map(|row| {
                        let mut projected: Map<String, Value> = fields
                            .iter()
                            .map(|f| match f {
                                Projection::Field { path, alias } => (
                                    alias.as_deref().unwrap_or(path).into(),
                                    get(&row, path).cloned().unwrap_or(Value::Null),
                                ),
                                Projection::Aggregate { name, alias } => (
                                    alias.as_deref().unwrap_or(name).into(),
                                    row.get(name).cloned().unwrap_or(Value::Null),
                                ),
                            })
                            .collect();
                        for hidden in ["__sesdbIdentity", "__sesdbSortValues"] {
                            if let Some(value) = row.get(hidden) {
                                projected.insert(hidden.into(), value.clone());
                            }
                        }
                        projected.insert(
                            "__sesdbFields".into(),
                            row.get("__sesdbFields")
                                .cloned()
                                .unwrap_or_else(|| visible(row.clone())),
                        );
                        Value::Object(projected)
                    })
                    .collect()
            }
            Stage::Sort { keys } => {
                explicit_sort = keys
                    .iter()
                    .map(|k| (k.field.clone(), k.direction == "desc"))
                    .collect();
                rows.sort_by(|a, b| {
                    for (k, desc) in &explicit_sort {
                        let o = compare(
                            get(a, k).unwrap_or(&Value::Null),
                            get(b, k).unwrap_or(&Value::Null),
                        );
                        if o != Ordering::Equal {
                            return if *desc { o.reverse() } else { o };
                        }
                    }
                    identity(a).cmp(&identity(b))
                });
                for row in &mut rows {
                    let values = explicit_sort
                        .iter()
                        .map(|(key, _)| get(row, key).cloned().unwrap_or(Value::Null))
                        .collect();
                    if let Some(object) = row.as_object_mut() {
                        object.insert("__sesdbSortValues".into(), Value::Array(values));
                    }
                }
            }
            Stage::Limit { count } => rows.truncate(*count as usize),
            Stage::Group { keys } => group_keys = keys.clone(),
            Stage::Summarize { values } => {
                let mut groups: BTreeMap<Vec<String>, Vec<Value>> = BTreeMap::new();
                if group_keys.is_empty() {
                    groups.insert(vec![], rows);
                } else {
                    for row in rows {
                        groups
                            .entry(
                                group_keys
                                    .iter()
                                    .map(|k| stable(get(&row, k).unwrap_or(&Value::Null)))
                                    .collect(),
                            )
                            .or_default()
                            .push(row)
                    }
                }
                rows = groups
                    .into_values()
                    .map(|members| {
                        let mut out = Map::new();
                        for key in &group_keys {
                            out.insert(
                                key.clone(),
                                get(&members[0], key).cloned().unwrap_or(Value::Null),
                            );
                        }
                        for a in values {
                            out.insert(
                                a.alias.clone(),
                                aggregate(&a.function, a.field.as_deref(), &members),
                            );
                        }
                        Value::Object(out)
                    })
                    .collect();
                rows.sort_by(|a, b| for_order(a, b, &group_keys));
                for row in &mut rows {
                    remember_identity(row);
                }
            }
            Stage::Search {
                kind,
                query,
                fields,
                ..
            } if kind == "text" => {
                let probe = rows.first().cloned().unwrap_or_else(|| json!({}));
                let needle = bound(query, &probe, &request.parameters)?
                    .as_str()
                    .ok_or_else(|| error("type_error", "text search query must be a string"))?
                    .to_lowercase();
                rows = rows
                    .into_iter()
                    .filter_map(|mut row| {
                        let text = if let Some(fields) = fields {
                            fields
                                .iter()
                                .filter_map(|field| get(&row, field))
                                .map(stable)
                                .collect::<Vec<_>>()
                                .join("\n")
                        } else {
                            stable(&visible(row.clone()))
                        };
                        if text.to_lowercase().contains(&needle) {
                            if let Some(object) = row.as_object_mut() {
                                object.insert("searchText".into(), Value::String(text));
                                object.insert("searchScore".into(), json!(1.0));
                            }
                            Some(row)
                        } else {
                            None
                        }
                    })
                    .collect();
            }
            Stage::Search { kind, .. } => {
                return Err(error(
                    "unsupported_capability",
                    format!("{kind} search is not available"),
                ))
            }
            Stage::Match { .. } | Stage::Traverse { .. } => {
                return Err(error(
                    "unsupported_capability",
                    format!("{} execution is not available", stage_name(stage)),
                ))
            }
        };
        notes.push(json!({"ordinal":ordinal,"op":stage_name(stage),"inputRows":before,"outputRows":rows.len(),"indexes":["structured"]}));
    }
    if explicit_sort.is_empty() && group_keys.is_empty() {
        rows.sort_by_key(identity)
    }
    let cursor_sort = if explicit_sort.is_empty() {
        group_keys
            .iter()
            .cloned()
            .map(|key| (key, false))
            .collect::<Vec<_>>()
    } else {
        explicit_sort.clone()
    };
    let mut start = 0;
    if let Some(encoded) = request.page.as_ref().and_then(|p| p.cursor.as_deref()) {
        let c = decode_cursor(encoded, ctx.secret)?;
        if c.query_hash != query_hash
            || c.authorization_hash != ctx.authorization_hash
            || c.generation != ctx.generation
            || c.as_of_seq != as_of_seq
        {
            return Err(error(
                "cursor_mismatch",
                "cursor does not match query, authorization, snapshot, or generation",
            ));
        }
        if c.sort_values.len() != cursor_sort.len() {
            return Err(error("cursor_mismatch", "cursor sorting contract changed"));
        }
        if c.expires_at <= ctx.now_ms {
            return Err(error("cursor_expired", "cursor has expired"));
        }
        start = rows.partition_point(|row| !after_cursor(row, &c, &cursor_sort));
    }
    let total = rows.len();
    let page_rows = if explain_only {
        vec![]
    } else {
        rows.iter()
            .skip(start)
            .take(page_size)
            .cloned()
            .collect::<Vec<_>>()
    };
    let last = page_rows.last();
    let next_cursor = if !explain_only && start + page_rows.len() < total {
        last.map(|r| {
            encode_cursor(
                &Cursor {
                    page_offset: None,
                    query_hash: query_hash.clone(),
                    authorization_hash: ctx.authorization_hash.into(),
                    as_of_seq,
                    generation: ctx.generation,
                    sort_values: sort_values(r, &cursor_sort),
                    stable_identity: identity(r),
                    expires_at: ctx.now_ms + CURSOR_TTL_MS,
                },
                ctx.secret,
            )
        })
    } else {
        None
    };
    let result_rows = page_rows.into_iter().map(visible).collect::<Vec<_>>();
    let explain = json!({"normalizedPlan":plan,"asOfDecision":{"freshness":request.freshness,"committedSeqAtStart":ctx.committed_seq,"selectedAsOfSeq":as_of_seq},"stages":notes,"warnings":[]});
    if explain_only {
        return Ok(explain);
    }
    Ok(
        json!({"apiVersion":"query.usl.dev/v1","queryHash":query_hash,"asOfSeq":as_of_seq,"watermarks":[
            {"index":"structured","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":true},
            {"index":"fulltext","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":uses_fulltext},
            {"index":"lineage","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":false},
            {"index":"analytics","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":false}
        ],"rows":result_rows,"nextCursor":next_cursor,"warnings":[],"explain":if request.include_explain{Some(explain)}else{None}}),
    )
}
fn for_order(a: &Value, b: &Value, keys: &[String]) -> Ordering {
    for k in keys {
        let o = compare(
            get(a, k).unwrap_or(&Value::Null),
            get(b, k).unwrap_or(&Value::Null),
        );
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}
fn stage_name(s: &Stage) -> &'static str {
    match s {
        Stage::Where { .. } => "where",
        Stage::Search { .. } => "search",
        Stage::Match { .. } => "match",
        Stage::Traverse { .. } => "traverse",
        Stage::Group { .. } => "group",
        Stage::Summarize { .. } => "summarize",
        Stage::Project { .. } => "project",
        Stage::Sort { .. } => "sort",
        Stage::Limit { .. } => "limit",
    }
}

/// Execute a SessionQL query using SQLite pushdown over a read-only `mmap` [`ReadPool`].
///
/// Pushes `provider`, `sessionId`, `project`, `event.type`, `timestampMs` ranges,
/// `globalSeq` ranges, FTS5 (`unicode61` / CJK `trigram`), `sort`, and `limit`
/// directly into parameterized SQLite queries and returns detailed physical
/// `explain` plans including SQLite's `EXPLAIN QUERY PLAN`.
pub fn execute_with_pool(
    request: QueryRequest,
    pool: &ReadPool,
    ctx: ExecutionContext<'_>,
    explain_only: bool,
) -> Result<Value, Value> {
    let guard = pool
        .acquire()
        .map_err(|e| error("storage_error", format!("failed to acquire read pool: {e}")))?;
    execute_on_connection(request, &guard, ctx, explain_only)
}

/// Execute a SessionQL query using SQLite pushdown directly on a read-only [`Connection`].
pub fn execute_on_connection(
    request: QueryRequest,
    conn: &Connection,
    ctx: ExecutionContext<'_>,
    explain_only: bool,
) -> Result<Value, Value> {
    execute_scoped(request, conn, ctx, explain_only, None, true)
}

pub(crate) fn execute_scoped(
    request: QueryRequest,
    conn: &Connection,
    ctx: ExecutionContext<'_>,
    explain_only: bool,
    rule: Option<&crate::daemon::PolicyRule>,
    raw: bool,
) -> Result<Value, Value> {
    let started = std::time::Instant::now();
    if request.api_version != "query.usl.dev/v1" {
        return Err(error(
            "unsupported_version",
            "unsupported query API version",
        ));
    }
    if matches!(&request.freshness, Freshness::Wait { timeout_ms } if *timeout_ms > 10_000) {
        return Err(error(
            "invalid_parameter",
            "freshness wait timeout exceeds 10000ms",
        ));
    }
    let plan = match request.query {
        QueryInput::Text { sessionql } => {
            usl_query::parse(&sessionql).map_err(|e| serde_json::to_value(e).unwrap())?
        }
        QueryInput::Ir { plan } => {
            usl_query::validate(&plan).map_err(|e| serde_json::to_value(e).unwrap())?;
            plan
        }
    };
    for decl in &plan.parameters {
        match request.parameters.get(&decl.name) {
            Some(v) if valid_param(v, &decl.parameter_type) => {}
            Some(_) => {
                return Err(error(
                    "type_error",
                    format!("${} has the wrong declared type", decl.name),
                ))
            }
            None if decl.required => {
                return Err(error(
                    "invalid_parameter",
                    format!("missing parameter: ${}", decl.name),
                ))
            }
            None => {}
        }
    }
    for name in request.parameters.keys() {
        if !plan.parameters.iter().any(|decl| &decl.name == name) {
            return Err(error(
                "invalid_parameter",
                format!("undeclared parameter: ${name}"),
            ));
        }
    }

    // Reject unsupported future stages upfront before running SQLite.
    for stage in &plan.stages {
        match stage {
            Stage::Search { kind, .. } if kind != "text" => {
                return Err(error(
                    "unsupported_capability",
                    format!("{kind} search is not available"),
                ))
            }
            Stage::Match { .. } | Stage::Traverse { .. } => {
                return Err(error(
                    "unsupported_capability",
                    format!("{} execution is not available", stage_name(stage)),
                ))
            }
            _ => {}
        }
    }

    let page_size = request.page.as_ref().map(|p| p.size).unwrap_or(100);
    if page_size == 0 || page_size > MAX_PAGE {
        return Err(error(
            "invalid_parameter",
            "page size must be between 1 and 1000",
        ));
    }

    let as_of_seq = ctx.built_through_seq.min(ctx.committed_seq);
    let canonical = json!({"exact":request.exact,"plan":plan,"parameters":request.parameters,"authorizationHash":ctx.authorization_hash,"generation":ctx.generation});
    let query_hash = hash(&canonical);

    let has_cursor = request
        .page
        .as_ref()
        .and_then(|p| p.cursor.as_deref())
        .is_some();

    // When there is no cursor, we only need at most `page_size + 1` rows from
    // SQLite if no residual filtering/grouping remains after pushdown.
    let page_limit_hint = if !has_cursor && !explain_only && rule.is_none() {
        Some((page_size + 1) as u64)
    } else {
        None
    };

    let v7 = crate::v7::is_v7(conn);
    let Some(mut pushdown) = compile_for_schema(
        &plan,
        &request.parameters,
        as_of_seq,
        page_limit_hint,
        v7,
        request.exact,
    ) else {
        // Fallback for non-SQLite sources like `chunks`
        return execute(
            QueryRequest {
                api_version: request.api_version,
                query: QueryInput::Ir { plan },
                parameters: request.parameters,
                page: request.page,
                freshness: request.freshness,
                include_explain: request.include_explain,
                exact: request.exact,
            },
            Vec::new(),
            ctx,
            explain_only,
        );
    };

    // Fully ordered event pages can skip non-returned rows in SQLite. The
    // offset is signed together with query identity and both snapshot watermarks.
    let page_offset = if let Some(encoded) = request.page.as_ref().and_then(|p| p.cursor.as_deref())
    {
        let cursor = decode_cursor(encoded, ctx.secret)?;
        if cursor.query_hash != query_hash
            || cursor.generation != ctx.generation
            || cursor.as_of_seq != as_of_seq
            || cursor.authorization_hash != ctx.authorization_hash
        {
            return Err(error(
                "cursor_mismatch",
                "cursor does not match query snapshot",
            ));
        }
        if cursor.expires_at <= ctx.now_ms {
            return Err(error("cursor_expired", "cursor has expired"));
        }
        cursor.page_offset
    } else {
        Some(0)
    };
    let direct_page = v7
        && rule.is_none()
        && pushdown.is_fully_pushed
        && page_offset.is_some()
        && !explain_only
        && !plan.stages.iter().any(|s| matches!(s, Stage::Limit { .. }));
    let page_offset = page_offset.unwrap_or_default();
    if direct_page && has_cursor {
        pushdown
            .sql
            .push_str(&format!(" LIMIT {} OFFSET {}", page_size + 1, page_offset));
        pushdown.pushed_limit = Some((page_size + 1) as u64);
    }
    let sqlite_params: Vec<RusqliteValue> = pushdown
        .params
        .iter()
        .map(|p| match p {
            SqlParam::Null => RusqliteValue::Null,
            SqlParam::Int(v) => RusqliteValue::Integer(*v),
            SqlParam::Float(v) => RusqliteValue::Real(*v),
            SqlParam::Text(v) => RusqliteValue::Text(v.clone()),
        })
        .collect();

    let sqlite_query_plan = if explain_only || request.include_explain {
        explain_sqlite_plan(conn, &pushdown.sql, &sqlite_params)?
    } else {
        Vec::new()
    };

    let mut rows = if explain_only {
        Vec::new()
    } else {
        run_pushdown_query(
            conn,
            &pushdown,
            &sqlite_params,
            direct_page.then_some(page_size),
        )?
    };

    if let Some(rule) = rule {
        rows.retain(|r| crate::daemon::policy_allows(r, rule));
    }
    if !raw {
        for row in &mut rows {
            if let Some(e) = row.get_mut("evidence").and_then(Value::as_object_mut) {
                e.insert("sourcePath".into(), json!("[redacted]"));
            }
        }
    }
    for row in &mut rows {
        remember_identity(row);
    }

    let mut explicit_sort: Vec<(String, bool)> = pushdown
        .pushed_sort
        .iter()
        .map(|k| (k.field.clone(), k.direction == "desc"))
        .collect();
    if !explicit_sort.is_empty() {
        for row in &mut rows {
            let values = explicit_sort
                .iter()
                .map(|(key, _)| get(row, key).cloned().unwrap_or(Value::Null))
                .collect();
            if let Some(object) = row.as_object_mut() {
                object.insert("__sesdbSortValues".into(), Value::Array(values));
            }
        }
    }

    let mut group_keys: Vec<String> = Vec::new();
    let mut notes = Vec::new();

    // Record pushed stages in explain notes
    for pushed in &pushdown.pushed_stages {
        notes.push(json!({
            "ordinal": pushed.ordinal,
            "op": pushed.op,
            "pushedToSqlite": true,
            "fullyPushed": pushed.fully_pushed,
            "summary": pushed.summary,
            "indexes": pushdown.used_indexes,
            "outputRows": rows.len(),
        }));
    }

    // Execute only residual stages in Rust
    for ordinal in &pushdown.residual_stage_ordinals {
        if started.elapsed() > std::time::Duration::from_secs(10) {
            return Err(error("timeout", "query exceeded 10 second limit"));
        }
        let stage = &plan.stages[*ordinal];
        let before = rows.len();
        match stage {
            Stage::Where { expression } => {
                let expr = pushdown.residual_where.get(ordinal).unwrap_or(expression);
                let mut kept = Vec::with_capacity(rows.len());
                for row in rows {
                    if evaluate(expr, &row, &request.parameters)? {
                        kept.push(row);
                    }
                }
                rows = kept;
            }
            Stage::Project { fields } => {
                rows = rows
                    .into_iter()
                    .map(|row| {
                        let mut projected: Map<String, Value> = fields
                            .iter()
                            .map(|f| match f {
                                Projection::Field { path, alias } => (
                                    alias.as_deref().unwrap_or(path).into(),
                                    get(&row, path).cloned().unwrap_or(Value::Null),
                                ),
                                Projection::Aggregate { name, alias } => (
                                    alias.as_deref().unwrap_or(name).into(),
                                    row.get(name).cloned().unwrap_or(Value::Null),
                                ),
                            })
                            .collect();
                        for hidden in ["__sesdbIdentity", "__sesdbSortValues"] {
                            if let Some(value) = row.get(hidden) {
                                projected.insert(hidden.into(), value.clone());
                            }
                        }
                        projected.insert(
                            "__sesdbFields".into(),
                            row.get("__sesdbFields")
                                .cloned()
                                .unwrap_or_else(|| visible(row.clone())),
                        );
                        Value::Object(projected)
                    })
                    .collect();
            }
            Stage::Sort { keys } => {
                explicit_sort = keys
                    .iter()
                    .map(|k| (k.field.clone(), k.direction == "desc"))
                    .collect();
                rows.sort_by(|a, b| {
                    for (k, desc) in &explicit_sort {
                        let o = compare(
                            get(a, k).unwrap_or(&Value::Null),
                            get(b, k).unwrap_or(&Value::Null),
                        );
                        if o != Ordering::Equal {
                            return if *desc { o.reverse() } else { o };
                        }
                    }
                    identity(a).cmp(&identity(b))
                });
                for row in &mut rows {
                    let values = explicit_sort
                        .iter()
                        .map(|(key, _)| get(row, key).cloned().unwrap_or(Value::Null))
                        .collect();
                    if let Some(object) = row.as_object_mut() {
                        object.insert("__sesdbSortValues".into(), Value::Array(values));
                    }
                }
            }
            Stage::Limit { count } => rows.truncate(*count as usize),
            Stage::Group { keys } => group_keys = keys.clone(),
            Stage::Summarize { values } => {
                let mut groups: BTreeMap<Vec<String>, Vec<Value>> = BTreeMap::new();
                if group_keys.is_empty() {
                    groups.insert(vec![], rows);
                } else {
                    for row in rows {
                        groups
                            .entry(
                                group_keys
                                    .iter()
                                    .map(|k| stable(get(&row, k).unwrap_or(&Value::Null)))
                                    .collect(),
                            )
                            .or_default()
                            .push(row);
                    }
                }
                rows = groups
                    .into_values()
                    .map(|members| {
                        let mut out = Map::new();
                        for key in &group_keys {
                            out.insert(
                                key.clone(),
                                get(&members[0], key).cloned().unwrap_or(Value::Null),
                            );
                        }
                        for a in values {
                            out.insert(
                                a.alias.clone(),
                                aggregate(&a.function, a.field.as_deref(), &members),
                            );
                        }
                        Value::Object(out)
                    })
                    .collect();
                rows.sort_by(|a, b| for_order(a, b, &group_keys));
                for row in &mut rows {
                    remember_identity(row);
                }
            }
            Stage::Search {
                kind,
                query,
                fields,
                ..
            } if kind == "text" => {
                let probe = rows.first().cloned().unwrap_or_else(|| json!({}));
                let needle = bound(query, &probe, &request.parameters)?
                    .as_str()
                    .ok_or_else(|| error("type_error", "text search query must be a string"))?
                    .to_lowercase();
                rows = rows
                    .into_iter()
                    .filter_map(|mut row| {
                        let text = if let Some(fields) = fields {
                            fields
                                .iter()
                                .filter_map(|field| get(&row, field))
                                .map(stable)
                                .collect::<Vec<_>>()
                                .join("\n")
                        } else {
                            stable(&visible(row.clone()))
                        };
                        if text.to_lowercase().contains(&needle) {
                            if let Some(object) = row.as_object_mut() {
                                object.insert("searchText".into(), Value::String(text));
                                object.insert("searchScore".into(), json!(1.0));
                            }
                            Some(row)
                        } else {
                            None
                        }
                    })
                    .collect();
            }
            _ => {}
        }
        notes.push(json!({
            "ordinal": ordinal,
            "op": stage_name(stage),
            "pushedToSqlite": false,
            "inputRows": before,
            "outputRows": rows.len(),
            "indexes": ["residual-rust"],
        }));
    }

    let cursor_sort = if explicit_sort.is_empty() {
        group_keys
            .iter()
            .cloned()
            .map(|key| (key, false))
            .collect::<Vec<_>>()
    } else {
        explicit_sort.clone()
    };

    let mut start = 0;
    if let Some(encoded) = request.page.as_ref().and_then(|p| p.cursor.as_deref()) {
        let c = decode_cursor(encoded, ctx.secret)?;
        if c.query_hash != query_hash
            || c.authorization_hash != ctx.authorization_hash
            || c.generation != ctx.generation
            || c.as_of_seq != as_of_seq
        {
            return Err(error(
                "cursor_mismatch",
                "cursor does not match query, authorization, snapshot, or generation",
            ));
        }
        if c.sort_values.len() != cursor_sort.len() {
            return Err(error("cursor_mismatch", "cursor sorting contract changed"));
        }
        if c.expires_at <= ctx.now_ms {
            return Err(error("cursor_expired", "cursor has expired"));
        }
        if !direct_page {
            start = rows.partition_point(|row| !after_cursor(row, &c, &cursor_sort));
        }
    }

    let total = rows.len();
    let page_rows = if explain_only {
        vec![]
    } else {
        rows.iter()
            .skip(start)
            .take(page_size)
            .cloned()
            .collect::<Vec<_>>()
    };
    let last = page_rows.last();
    let next_cursor = if !explain_only && start + page_rows.len() < total {
        last.map(|r| {
            encode_cursor(
                &Cursor {
                    page_offset: direct_page.then_some(page_offset + page_rows.len()),
                    query_hash: query_hash.clone(),
                    authorization_hash: ctx.authorization_hash.into(),
                    as_of_seq,
                    generation: ctx.generation,
                    sort_values: sort_values(r, &cursor_sort),
                    stable_identity: identity(r),
                    expires_at: ctx.now_ms + CURSOR_TTL_MS,
                },
                ctx.secret,
            )
        })
    } else {
        None
    };

    let result_rows = page_rows.into_iter().map(visible).collect::<Vec<_>>();
    let uses_fulltext = pushdown
        .used_indexes
        .iter()
        .any(|i| i.starts_with("fulltext:"));
    let truncated = v7
        && !pushdown.terms.is_empty()
        && conn
            .query_row("SELECT EXISTS(SELECT 1 FROM search_limits)", [], |r| {
                r.get::<_, bool>(0)
            })
            .unwrap_or(true);
    let diagnostics = json!({"matchMode":if request.exact{"exact"}else{"all"},"terms":pushdown.terms.iter().map(|(t,s)|json!({"text":t,"mode":if request.exact{"exact"}else if matches!(s,FtsStrategy::Cjk2){"substring"}else{s.label()},"ftsStrategy":s.label()})).collect::<Vec<_>>(),"ftsStrategy":pushdown.fts_strategy.map(FtsStrategy::label),"partial":truncated,"indexTruncated":truncated});
    let elapsed_us = started.elapsed().as_micros() as u64;
    let explain = json!({
        "normalizedPlan": plan,
        "asOfDecision": {
            "freshness": request.freshness,
            "committedSeqAtStart": ctx.committed_seq,
            "selectedAsOfSeq": as_of_seq
        },
        "physicalPlan": {
            "engine": "sqlite-pushdown-mmap",
            "sql": pushdown.sql,
            "paramCount": pushdown.params.len(),
            "fullyPushed": pushdown.is_fully_pushed,
            "ftsStrategy": pushdown.fts_strategy.map(FtsStrategy::label),
            "pushedSort": pushdown.pushed_sort,
            "pushedLimit": pushdown.pushed_limit,
            "residualStages": pushdown.residual_stage_ordinals,
            "sqliteQueryPlan": sqlite_query_plan,
            "elapsedUs": elapsed_us,
        },
        "stages": notes,
        "warnings": [],
    });

    if explain_only {
        return Ok(explain);
    }

    Ok(json!({
        "apiVersion": "query.usl.dev/v1",
        "queryHash": query_hash,
        "asOfSeq": as_of_seq,
        "watermarks": [
            {"index":"structured","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":true},
            {"index":"fulltext","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":uses_fulltext},
            {"index":"lineage","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":false},
            {"index":"analytics","generation":ctx.generation.to_string(),"builtThroughSeq":ctx.built_through_seq,"used":false}
        ],
        "diagnostics":diagnostics,
        "rows": result_rows,
        "nextCursor": next_cursor,
        "warnings": [],
        "explain": if request.include_explain { Some(explain) } else { None },
    }))
}

fn explain_sqlite_plan(
    conn: &Connection,
    sql: &str,
    params: &[RusqliteValue],
) -> Result<Vec<String>, Value> {
    let eqp_sql = format!("EXPLAIN QUERY PLAN {sql}");
    let mut stmt = conn
        .prepare(&eqp_sql)
        .map_err(|e| error("storage_error", format!("explain prepare failed: {e}")))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params.iter()), |row| {
            row.get::<_, String>(3)
        })
        .map_err(|e| error("storage_error", format!("explain query failed: {e}")))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| error("storage_error", format!("explain row error: {e}")))?;
    Ok(rows)
}

fn run_pushdown_query(
    conn: &Connection,
    plan: &PushdownPlan,
    params: &[RusqliteValue],
    hydrate_limit: Option<usize>,
) -> Result<Vec<Value>, Value> {
    let mut cache = crate::index::EventBlockCache::default();
    let mut fetched = 0;
    let mut stmt = conn
        .prepare_cached(&plan.sql)
        .map_err(|e| error("storage_error", format!("pushdown prepare failed: {e}")))?;

    match plan.source.as_str() {
        "sessions" => {
            let rows = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    let first = row.get::<_, u64>(6)?;
                    let last = row.get::<_, u64>(7)?;
                    Ok(json!({
                        "sessionId": row.get::<_, String>(0)?,
                        "nativeSessionId": row.get::<_, String>(1)?,
                        "provider": row.get::<_, String>(2)?,
                        "project": row.get::<_, Option<String>>(3)?,
                        "title": row.get::<_, Option<String>>(4)?,
                        "eventCount": row.get::<_, u64>(5)?,
                        "firstSeenAt": first,
                        "lastUpdatedAt": last,
                        "firstSeenAtMs": first,
                        "lastUpdatedAtMs": last,
                    }))
                })
                .map_err(|e| error("storage_error", e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| error("storage_error", e.to_string()))?;
            Ok(rows)
        }
        "insights" => {
            let rows = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    let scope: String = row.get(2)?;
                    let evidence: String = row.get(6)?;
                    Ok(json!({
                        "insightId": row.get::<_, String>(0)?,
                        "content": row.get::<_, String>(1)?,
                        "scope": serde_json::from_str::<Value>(&scope).unwrap_or(Value::Null),
                        "revision": row.get::<_, u64>(3)?,
                        "state": row.get::<_, String>(4)?,
                        "updatedAt": row.get::<_, u64>(5)?,
                        "evidenceSeqs": serde_json::from_str::<Value>(&evidence).unwrap_or(json!([])),
                    }))
                })
                .map_err(|e| error("storage_error", e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| error("storage_error", e.to_string()))?;
            Ok(rows)
        }
        _ => {
            let rows = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    // The lookahead row is only used for hasMore.
                    fetched+=1;
                    if hydrate_limit.is_some_and(|n|fetched>n){return Ok(json!({}));}
                    let seq: u64 = row.get(0)?;
                    let event_id=crate::index::sql_ref_to_id(row.get_ref(1)?);
                    let session_id=crate::index::sql_ref_to_id(row.get_ref(2)?);
                    let provider: String = row.get(3)?;
                    let event_type: String = row.get(4)?;
                    let ts_ms: u64 = row.get(5)?;
                    let evidence_seqs=crate::index::decode_evidence_seqs_ref(row.get_ref(7)?);
                    let project:Option<String>=row.get(8)?;
                    let mut evidence_json:Option<String>=row.get(9)?;
                    let fts_score:Option<f64>=row.get(10)?;
                    let mut event=if row.as_ref().column_count()==14 {
                        if let Some(seq)=evidence_seqs[0].as_u64(){
                            use rusqlite::OptionalExtension;
                            evidence_json=conn.prepare_cached("SELECT json_object('sourcePath',CASE WHEN v.path_mode=1 THEN s.file_name ELSE d.dir_path||s.file_name END,'sourceDigest',lower(hex(v.sha256)),'byteStart',v.byte_start,'byteEnd',v.byte_end,'parserVersion','sesdb-engine@0.4') FROM evidence v JOIN sources s USING(source_id) JOIN source_dirs d USING(dir_id) WHERE v.seq=?1")?.query_row([seq],|r|r.get(0)).optional()?;
                        }
                        crate::index::hydrate_event(conn,&mut cache,row.get_ref(6)?,row.get(11)?,row.get(12)?,&event_id,&session_id,&event_type,ts_ms)
                    }else{serde_json::from_str(&row.get::<_,String>(6)?).unwrap_or_else(|_|json!({}))};
                    if let Some(object) = event.as_object_mut() {
                        if !plan.terms.is_empty() && row.as_ref().column_count()==14{
                            object.insert("searchText".into(),json!(row.get::<_,String>(13)?));
                        }
                        object.insert("globalSeq".into(), json!(seq));
                        object.insert("eventId".into(), json!(event_id));
                        object.insert("sessionId".into(), json!(session_id));
                        object.insert("provider".into(), json!(provider));
                        object.insert("type".into(), json!(event_type));
                        object.insert("project".into(), json!(project));
                        object.insert("timestampMs".into(), json!(ts_ms));
                        object.insert(
                            "evidenceSeqs".into(),
                            evidence_seqs,
                        );
                        if let Some(mut ev) =
                            evidence_json.and_then(|v| serde_json::from_str::<Value>(&v).ok())
                        {
                            if let Some(e)=ev.as_object_mut(){
                                e.insert("sessionId".into(),json!(session_id));
                                e.insert("eventId".into(),json!(event_id));
                            }
                            object.insert("evidence".into(), ev);
                        }
                        if let Some(score) = fts_score {
                            object.insert("searchScore".into(), json!(score));
                        }
                    }
                    Ok(event)
                })
                .map_err(|e| error("storage_error", e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| error("storage_error", e.to_string()))?;
            Ok(rows)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context<'a>() -> ExecutionContext<'a> {
        ExecutionContext {
            secret: b"test-secret",
            authorization_hash: "owner-policy-v1",
            generation: 7,
            built_through_seq: 10,
            committed_seq: 12,
            now_ms: 1_000,
        }
    }

    fn request(sessionql: &str, page_size: usize, cursor: Option<&str>) -> QueryRequest {
        serde_json::from_value(json!({
            "apiVersion": "query.usl.dev/v1",
            "query": { "sessionql": sessionql },
            "parameters": {},
            "page": { "size": page_size, "cursor": cursor },
            "freshness": { "kind": "indexed" }
        }))
        .unwrap()
    }

    #[test]
    fn cursor_is_signed_and_bound_to_the_query_snapshot() {
        let rows = vec![
            json!({"eventId":"e2","sessionId":"s","type":"tool.completed"}),
            json!({"eventId":"e1","sessionId":"s","type":"message.completed"}),
        ];
        let first = execute(
            request("from events | sort by eventId asc", 1, None),
            rows.clone(),
            context(),
            false,
        )
        .unwrap();
        assert_eq!(first["rows"][0]["eventId"], "e1");
        let cursor = first["nextCursor"].as_str().unwrap();

        let second = execute(
            request("from events | sort by eventId asc", 1, Some(cursor)),
            rows,
            context(),
            false,
        )
        .unwrap();
        assert_eq!(second["rows"][0]["eventId"], "e2");

        let error = execute(
            request("from events | sort by sessionId asc", 1, Some(cursor)),
            vec![json!({"eventId":"e1","sessionId":"s"})],
            context(),
            false,
        )
        .unwrap_err();
        assert_eq!(error["code"], "cursor_mismatch");
    }

    #[test]
    fn keyset_cursor_survives_projection_of_the_public_identity() {
        let rows = vec![
            json!({"eventId":"e1","sessionId":"s","type":"same"}),
            json!({"eventId":"e2","sessionId":"s","type":"same"}),
        ];
        let query = "from events | sort by eventId asc | project type";
        let first = execute(request(query, 1, None), rows.clone(), context(), false).unwrap();
        let cursor = first["nextCursor"].as_str().unwrap();
        assert_eq!(first["rows"], json!([{"type":"same"}]));
        let second = execute(request(query, 1, Some(cursor)), rows, context(), false).unwrap();
        assert_eq!(second["rows"], json!([{"type":"same"}]));
        assert!(second["nextCursor"].is_null());
    }

    #[test]
    fn post_projection_sort_uses_retained_planner_fields_without_leaking_them() {
        let rows = vec![
            json!({"eventId":"a","globalSeq":2,"type":"second"}),
            json!({"eventId":"z","globalSeq":1,"type":"first"}),
        ];
        let result = execute(
            request(
                "from events | project type | sort by globalSeq asc",
                10,
                None,
            ),
            rows,
            context(),
            false,
        )
        .unwrap();
        assert_eq!(result["rows"], json!([{"type":"first"},{"type":"second"}]));
    }

    #[test]
    fn typed_ir_groups_and_summarizes_at_a_fixed_watermark() {
        let request: QueryRequest = serde_json::from_value(json!({
            "apiVersion": "query.usl.dev/v1",
            "query": { "plan": {
                "irVersion": "1.0",
                "asp": { "eventSchema": "1.0", "projection": "1.1" },
                "mode": "batch",
                "source": "events",
                "parameters": [],
                "stages": [
                    { "op": "group", "keys": ["type"] },
                    { "op": "summarize", "values": [
                        { "function": "count", "as": "total" }
                    ] },
                    { "op": "sort", "keys": [
                        { "field": "type", "direction": "asc" }
                    ] }
                ]
            } },
            "parameters": {},
            "page": { "size": 100 },
            "freshness": { "kind": "indexed" },
            "includeExplain": true
        }))
        .unwrap();
        let result = execute(
            request,
            vec![
                json!({"eventId":"e1","type":"message.completed"}),
                json!({"eventId":"e2","type":"tool.completed"}),
                json!({"eventId":"e3","type":"tool.completed"}),
            ],
            context(),
            false,
        )
        .unwrap();
        assert_eq!(result["asOfSeq"], 10);
        assert_eq!(
            result["rows"][0],
            json!({"type":"message.completed","total":1})
        );
        assert_eq!(
            result["rows"][1],
            json!({"type":"tool.completed","total":2})
        );
        assert_eq!(result["explain"]["stages"].as_array().unwrap().len(), 3);
    }
}
