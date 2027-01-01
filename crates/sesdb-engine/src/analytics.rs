//! Domain introspection accelerators, self-session anti-contamination
//! (`is_invoking` / `exclude_self`), and bilingual (ZH/EN) Durable Memory
//! Markdown projection export.

use crate::read_pool::ReadPool;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

// ---------------------------------------------------------------------------
// Anti-Self-Contamination (`is_invoking` / `exclude_self`)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfFilter {
    #[serde(default)]
    pub invoking_session_id: Option<String>,
    #[serde(default)]
    pub invoking_nonce: Option<String>,
    #[serde(default)]
    pub exclude_self: bool,
}

/// Resolve all canonical `session_id` values belonging to the invoking agent
/// conversation, by explicit session ID (canonical or native) and/or by
/// locating a unique `invoking_nonce` embedded in the current conversation.
pub fn resolve_invoking_sessions(
    conn: &Connection,
    filter: &SelfFilter,
) -> Result<HashSet<String>, String> {
    let mut ids = HashSet::new();
    if let Some(sid) = filter
        .invoking_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        ids.insert(sid.to_owned());
        let mut stmt = conn
            .prepare(
                "SELECT session_id FROM sessions WHERE session_id = ?1 OR native_session_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let matched = stmt
            .query_map([sid], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        ids.extend(matched);
    }

    if let Some(nonce) = filter
        .invoking_nonce
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if nonce.chars().count() >= 3 {
            let phrase = format!(
                "\"{}\"",
                usl_query::pushdown::normalize(nonce).replace('"', "\"\"")
            );
            let mut stmt = conn
                .prepare(
                    "SELECT DISTINCT e.session_id
                     FROM events_fts_trigram f
                     JOIN events e ON e.seq = f.rowid
                     WHERE events_fts_trigram MATCH ?1 AND e.active = 1
                     ",
                )
                .map_err(|e| e.to_string())?;
            let matched = stmt
                .query_map([phrase], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            ids.extend(matched);
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT DISTINCT session_id
                     FROM events
                     WHERE active = 1 AND instr(event_json, ?1) > 0
                     ORDER BY seq DESC
                     ",
                )
                .map_err(|e| e.to_string())?;
            let matched = stmt
                .query_map([nonce], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            ids.extend(matched);
        }
    }
    Ok(ids)
}

// ---------------------------------------------------------------------------
// 1. Overview Accelerator
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewRequest {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub from_ms: Option<u64>,
    #[serde(default)]
    pub to_ms: Option<u64>,
    #[serde(default)]
    pub top_tools_limit: Option<usize>,
    #[serde(flatten, default)]
    pub self_filter: SelfFilter,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenSummary {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    #[serde(default)]
    pub reasoning_tokens: u64,
    pub total_tokens: u64,
}

impl TokenSummary {
    fn add(&mut self, other: &TokenSummary) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cache_read_tokens = self
            .cache_read_tokens
            .saturating_add(other.cache_read_tokens);
        self.cache_write_tokens = self
            .cache_write_tokens
            .saturating_add(other.cache_write_tokens);
        self.reasoning_tokens = self
            .reasoning_tokens
            .saturating_add(other.reasoning_tokens);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
    }

    pub(crate) fn cached_tokens(&self) -> u64 {
        self.cache_read_tokens.saturating_add(self.cache_write_tokens)
    }
}

pub fn overview(pool: &ReadPool, req: &OverviewRequest) -> Result<Value, String> {
    let started = Instant::now();
    let conn = pool.acquire()?;
    let invoking = resolve_invoking_sessions(&conn, &req.self_filter)?;
    let top_tools_limit = req.top_tools_limit.unwrap_or(15).clamp(1, 100);

    // 1. Session aggregates (uses physical token/model columns in v7 — zero event_blocks decompression)
    let is_v7 = crate::v7::is_v7(&conn);
    let grouped = is_v7 && (!req.self_filter.exclude_self || invoking.is_empty());
    let session_sql = if grouped {
        "SELECT '',p.name,s.project,sum(s.event_count),min(s.first_seen_at),max(s.last_updated_at),count(*),
                u.model,coalesce(sum(u.input_tokens),0),coalesce(sum(u.output_tokens),0),coalesce(sum(u.cached_tokens),0),coalesce(sum(u.reasoning_tokens),0),coalesce(sum(u.duration_ms),0)
         FROM main.sessions s JOIN main.providers p ON p.provider_id=s.provider_id
         LEFT JOIN main.session_usage u ON u.session_pk=s.session_pk
         WHERE s.active=1 AND (?1 IS NULL OR p.name=?1) AND (?2 IS NULL OR s.project=?2)
          AND (?3 IS NULL OR s.last_updated_at>=?3) AND (?4 IS NULL OR s.first_seen_at<=?4)
         GROUP BY s.provider_id,s.project,u.model"
    } else if is_v7 {
        "SELECT lower(hex(s.session_id)),p.name,s.project,s.event_count,s.first_seen_at,s.last_updated_at,1,
                u.model,coalesce(u.input_tokens,0),coalesce(u.output_tokens,0),coalesce(u.cached_tokens,0),coalesce(u.reasoning_tokens,0),coalesce(u.duration_ms,0)
         FROM main.sessions s JOIN main.providers p ON p.provider_id=s.provider_id
         LEFT JOIN main.session_usage u ON u.session_pk=s.session_pk
         WHERE s.active=1 AND (?1 IS NULL OR p.name=?1) AND (?2 IS NULL OR s.project=?2)
          AND (?3 IS NULL OR s.last_updated_at>=?3) AND (?4 IS NULL OR s.first_seen_at<=?4)"
    } else {
        "SELECT session_id,provider,project,event_count,first_seen_at,last_updated_at,1,NULL,0,0,0,0,0 FROM sessions
          WHERE active=1 AND (?1 IS NULL OR provider=?1) AND (?2 IS NULL OR project=?2)
           AND (?3 IS NULL OR last_updated_at>=?3) AND (?4 IS NULL OR first_seen_at<=?4)"
    };
    let mut stmt = conn.prepare(session_sql).map_err(|e| e.to_string())?;

    let mut total_sessions: u64 = 0;
    let mut total_events: u64 = 0;
    let mut excluded_self_sessions: u64 = 0;
    let mut earliest_ms: Option<u64> = None;
    let mut latest_ms: Option<u64> = None;
    let mut by_provider: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    let mut by_project: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    #[derive(Default)]
    struct ModelAgg {
        sessions: u64,
        input: u64,
        output: u64,
        cached: u64,
        reasoning: u64,
        duration_ms: u64,
    }
    let mut by_model: BTreeMap<String, ModelAgg> = BTreeMap::new();

    let rows = stmt
        .query_map(
            params![req.provider, req.project, req.from_ms, req.to_ms],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, u64>(3)?,
                    row.get::<_, u64>(4)?,
                    row.get::<_, u64>(5)?,
                    row.get::<_, u64>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, u64>(8).unwrap_or(0),
                    row.get::<_, u64>(9).unwrap_or(0),
                    row.get::<_, u64>(10).unwrap_or(0),
                    row.get::<_, u64>(11).unwrap_or(0),
                    row.get::<_, u64>(12).unwrap_or(0),
                ))
            },
        )
        .map_err(|e| e.to_string())?;

    for row in rows {
        let (
            sid,
            provider,
            project,
            event_count,
            first_seen,
            last_updated,
            count,
            model,
            s_in,
            s_out,
            s_cached,
            s_reason,
            s_dur,
        ) = row.map_err(|e| e.to_string())?;
        if req.self_filter.exclude_self && invoking.contains(&sid) {
            excluded_self_sessions += count;
            continue;
        }
        total_sessions += count;
        total_events += event_count;
        earliest_ms = Some(earliest_ms.map_or(first_seen, |cur| cur.min(first_seen)));
        latest_ms = Some(latest_ms.map_or(last_updated, |cur| cur.max(last_updated)));

        let p_entry = by_provider.entry(provider).or_insert((0, 0, 0));
        p_entry.0 += count;
        p_entry.1 += event_count;
        p_entry.2 = p_entry.2.max(last_updated);

        let proj_key = project.unwrap_or_else(|| "(unassigned)".into());
        let proj_entry = by_project.entry(proj_key).or_insert((0, 0, 0));
        proj_entry.0 += count;
        proj_entry.1 += event_count;
        proj_entry.2 = proj_entry.2.max(last_updated);

        if let Some(m) = model.filter(|v| !v.is_empty()) {
            let entry = by_model.entry(m).or_default();
            entry.sessions += count;
            entry.input = entry.input.saturating_add(s_in);
            entry.output = entry.output.saturating_add(s_out);
            entry.cached = entry.cached.saturating_add(s_cached);
            entry.reasoning = entry.reasoning.saturating_add(s_reason);
            entry.duration_ms = entry.duration_ms.saturating_add(s_dur);
        }
    }

    let mut tool_stats: HashMap<String, (u64, u64, f64, u64)> = HashMap::new();
    let mut tokens = TokenSummary::default();

    if is_v7
        && req.provider.is_none()
        && req.project.is_none()
        && req.from_ms.is_none()
        && req.to_ms.is_none()
        && (!req.self_filter.exclude_self || invoking.is_empty())
    {
        let mut stmt = conn
            .prepare("SELECT tool,calls,errors,duration,timed,input,output,cache_read,cache_write,reasoning,total FROM main.activity_totals WHERE calls>0")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?),
                    TokenSummary {
                        input_tokens: r.get(5)?,
                        output_tokens: r.get(6)?,
                        cache_read_tokens: r.get(7)?,
                        cache_write_tokens: r.get(8)?,
                        reasoning_tokens: r.get(9)?,
                        total_tokens: r.get(10)?,
                    },
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (tool, counts, usage) = row.map_err(|e| e.to_string())?;
            if !tool.is_empty() {
                tool_stats.insert(tool, counts);
            }
            tokens.add(&usage);
        }
    } else if is_v7 {
        // Fast v7 filtered path: reads sparse `main.event_stats` without decompressing `event_blocks`.
        let mut ev_stmt = conn
            .prepare(
                "SELECT lower(hex(s.session_id)), es.tool, es.reason IS NOT NULL, es.duration,
                        es.input, es.output, es.cache_read, es.cache_write, es.reasoning, es.total
                 FROM main.event_stats es
                 JOIN main.events e ON e.seq = es.seq
                 JOIN main.sessions s ON s.session_pk = e.session_pk
                 JOIN main.providers p ON p.provider_id = e.provider_id
                 WHERE e.active = 1
                   AND (?1 IS NULL OR p.name = ?1)
                   AND (?2 IS NULL OR s.project = ?2)
                   AND (?3 IS NULL OR es.ts_ms >= ?3)
                   AND (?4 IS NULL OR es.ts_ms <= ?4)",
            )
            .map_err(|e| e.to_string())?;
        let ev_rows = ev_stmt
            .query_map(
                params![req.provider, req.project, req.from_ms, req.to_ms],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, bool>(2)?,
                        row.get::<_, Option<f64>>(3)?,
                        TokenSummary {
                            input_tokens: row.get(4)?,
                            output_tokens: row.get(5)?,
                            cache_read_tokens: row.get(6)?,
                            cache_write_tokens: row.get(7)?,
                            reasoning_tokens: row.get(8)?,
                            total_tokens: row.get(9)?,
                        },
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        for row in ev_rows {
            let (sid, tool, is_err, dur, usage) = row.map_err(|e| e.to_string())?;
            if req.self_filter.exclude_self && invoking.contains(&sid) {
                continue;
            }
            tokens.add(&usage);
            if !tool.is_empty() {
                let entry = tool_stats.entry(tool).or_insert((0, 0, 0.0, 0));
                entry.0 += 1;
                if is_err {
                    entry.1 += 1;
                }
                if let Some(d) = dur {
                    entry.2 += d;
                    entry.3 += 1;
                }
            }
        }
    } else {
        // Legacy non-v7 fallback
        let mut ev_stmt = conn
            .prepare(
                "SELECT e.session_id, e.event_type, e.event_json
             FROM events e
             LEFT JOIN sessions s ON s.session_pk = e.session_pk
             WHERE e.active = 1
               AND (?1 IS NULL OR e.provider = ?1)
               AND (?2 IS NULL OR s.project = ?2)
               AND (?3 IS NULL OR e.ts_ms >= ?3)
               AND (?4 IS NULL OR e.ts_ms <= ?4)",
            )
            .map_err(|e| e.to_string())?;

        let ev_rows = ev_stmt
            .query_map(
                params![req.provider, req.project, req.from_ms, req.to_ms],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;

        for row in ev_rows {
            let (sid, event_type, event_json) = row.map_err(|e| e.to_string())?;
            if req.self_filter.exclude_self && invoking.contains(&sid) {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(&event_json) else {
                continue;
            };
            let facts = event_facts(&event_type, &val);
            if let Some(usage) = facts.usage {
                tokens.add(&usage);
            }
            {
                if let Some(name) = facts.tool {
                    let entry = tool_stats.entry(name).or_insert((0, 0, 0.0, 0));
                    entry.0 += 1;
                    if facts.failure.is_some() {
                        entry.1 += 1;
                    }
                    if let Some(dur) = facts.duration {
                        entry.2 += dur;
                        entry.3 += 1;
                    }
                }
            }
        }
    }
    let mut top_tools: Vec<Value> = tool_stats
        .into_iter()
        .map(|(name, (calls, errors, dur_sum, dur_count))| {
            let avg_duration_ms = if dur_count > 0 {
                Some((dur_sum / dur_count as f64 * 100.0).round() / 100.0)
            } else {
                None
            };
            json!({
                "name": name,
                "callCount": calls,
                "errorCount": errors,
                "avgDurationMs": avg_duration_ms,
            })
        })
        .collect();
    top_tools.sort_by(|a, b| {
        b["callCount"]
            .as_u64()
            .cmp(&a["callCount"].as_u64())
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });
    top_tools.truncate(top_tools_limit);

    let providers: Vec<Value> = by_provider
        .into_iter()
        .map(|(provider, (sessions, events, latest))| {
            json!({
                "provider": provider,
                "sessionCount": sessions,
                "eventCount": events,
                "latestMs": latest,
            })
        })
        .collect();

    let mut projects: Vec<Value> = by_project
        .into_iter()
        .map(|(project, (sessions, events, latest))| {
            json!({
                "project": project,
                "sessionCount": sessions,
                "eventCount": events,
                "latestMs": latest,
            })
        })
        .collect();
    projects.sort_by(|a, b| {
        b["sessionCount"]
            .as_u64()
            .cmp(&a["sessionCount"].as_u64())
            .then_with(|| b["latestMs"].as_u64().cmp(&a["latestMs"].as_u64()))
    });

    let mut models: Vec<Value> = by_model
        .into_iter()
        .map(|(model, agg)| {
            json!({
                "model": model,
                "sessionCount": agg.sessions,
                "inputTokens": agg.input,
                "outputTokens": agg.output,
                "cachedTokens": agg.cached,
                "reasoningTokens": agg.reasoning,
                "durationMs": agg.duration_ms,
            })
        })
        .collect();
    models.sort_by(|a, b| {
        b["inputTokens"]
            .as_u64()
            .cmp(&a["inputTokens"].as_u64())
            .then_with(|| b["sessionCount"].as_u64().cmp(&a["sessionCount"].as_u64()))
    });

    let mut invoking_list: Vec<String> = invoking.into_iter().collect();
    invoking_list.sort();

    Ok(json!({
        "totalSessions": total_sessions,
        "totalEvents": total_events,
        "timeSpan": {
            "earliestMs": earliest_ms,
            "latestMs": latest_ms,
        },
        "providers": providers,
        "projects": projects,
        "models": models,
        "topTools": top_tools,
        "tokens": tokens,
        "invokingSessionIds": invoking_list,
        "excludedSelfSessions": excluded_self_sessions,
        "elapsedMs": started.elapsed().as_secs_f64() * 1_000.0,
    }))
}

// ---------------------------------------------------------------------------
// 2. File History Accelerator
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryRequest {
    pub path: String,
    /// Match a complete tool argument path rather than a substring in tool output.
    #[serde(default)]
    pub exact_path: bool,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub from_ms: Option<u64>,
    #[serde(default)]
    pub to_ms: Option<u64>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(flatten, default)]
    pub self_filter: SelfFilter,
}

pub fn file_history(pool: &ReadPool, req: &FileHistoryRequest) -> Result<Value, String> {
    let started = Instant::now();
    let needle = req.path.trim();
    if needle.is_empty() {
        return Err("file_history path must not be empty".into());
    }
    let limit = req.limit.unwrap_or(100).clamp(1, 1_000);
    let conn = pool.acquire()?;
    let invoking = resolve_invoking_sessions(&conn, &req.self_filter)?;

    let needle_lower = needle.to_lowercase();
    let normalized = usl_query::pushdown::normalize(needle);
    let use_fts = normalized.chars().count() >= 3;
    let projected = use_fts && !req.exact_path && crate::v7::is_v7(&conn);

    let sql = if req.exact_path {
        "SELECT e.seq, e.event_id, e.session_id, e.native_session_id, e.provider, s.project, s.title,
            e.event_type, e.ts_ms, json_object('path',f.path,'toolName',nullif(a.tool,''),'isError',a.reason IS NOT NULL)
         FROM main.file_touches f CROSS JOIN events e ON e.seq=f.seq
         JOIN main.event_stats a ON a.seq=f.seq JOIN main.sessions s ON s.session_pk=e.session_pk
         WHERE f.path=?1 AND e.active=1 AND (?2 IS NULL OR e.provider=?2)
            AND (?3 IS NULL OR s.project=?3) AND (?4 IS NULL OR f.ts_ms>=?4) AND (?5 IS NULL OR f.ts_ms<=?5)
         ORDER BY f.ts_ms DESC,f.seq DESC LIMIT ?6"
    } else if projected {
        "WITH hits AS MATERIALIZED (
            SELECT f.rowid AS seq,v.ts_ms FROM events_fts_trigram f CROSS JOIN main.events v ON v.seq=f.rowid
            WHERE events_fts_trigram MATCH ?1 AND v.active=1 AND instr(v.search_text,?7)>0
              AND (?2 IS NULL OR v.provider_id=(SELECT provider_id FROM main.providers WHERE name=?2))
              AND (?3 IS NULL OR v.session_pk IN (SELECT session_pk FROM main.sessions WHERE project=?3))
              AND (?4 IS NULL OR v.ts_ms>=?4) AND (?5 IS NULL OR v.ts_ms<=?5)
            ORDER BY v.ts_ms DESC,v.seq DESC LIMIT ?6
         )
         SELECT e.seq,e.event_id,e.session_id,e.native_session_id,e.provider,s.project,s.title,
                e.event_type,e.ts_ms,e.event_json
         FROM hits h CROSS JOIN events e ON e.seq=h.seq JOIN main.sessions s ON s.session_pk=e.session_pk
         ORDER BY h.ts_ms DESC,h.seq DESC"
    } else if use_fts {
        "SELECT e.seq, e.event_id, e.session_id, e.native_session_id, e.provider, s.project, s.title, e.event_type, e.ts_ms, e.event_json
         FROM events_fts_trigram f
         JOIN events e ON e.seq = f.rowid
         LEFT JOIN sessions s ON s.session_pk = e.session_pk
         WHERE events_fts_trigram MATCH ?1
           AND e.active = 1
           AND (?2 IS NULL OR e.provider = ?2)
           AND (?3 IS NULL OR s.project = ?3)
           AND (?4 IS NULL OR e.ts_ms >= ?4)
           AND (?5 IS NULL OR e.ts_ms <= ?5)
         ORDER BY e.ts_ms DESC, e.seq DESC
         LIMIT ?6"
    } else {
        "SELECT e.seq, e.event_id, e.session_id, e.native_session_id, e.provider, s.project, s.title, e.event_type, e.ts_ms, e.event_json
         FROM events e
         LEFT JOIN sessions s ON s.session_pk = e.session_pk
         WHERE e.active = 1
           AND instr(lower(e.event_json), lower(?1)) > 0
           AND (?2 IS NULL OR e.provider = ?2)
           AND (?3 IS NULL OR s.project = ?3)
           AND (?4 IS NULL OR e.ts_ms >= ?4)
           AND (?5 IS NULL OR e.ts_ms <= ?5)
         ORDER BY e.ts_ms DESC, e.seq DESC
         LIMIT ?6"
    };

    // A single basename trigram is a necessary condition. Check the full
    // normalized path before LIMIT so phrase length cannot multiply posting
    // list scans and a matching suffix alone can never count as a touch.
    let search_arg = if projected {
        let suffix = normalized.rsplit(['/', '\\']).next().unwrap_or_default();
        let token = if suffix.chars().count() >= 3 {
            suffix
        } else {
            &normalized
        };
        let gram = token.chars().take(3).collect::<String>();
        format!("\"{}\"", gram.replace('"', "\"\""))
    } else if use_fts && !req.exact_path {
        format!("\"{}\"", needle.replace('"', "\"\""))
    } else {
        needle.to_owned()
    };

    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let fetch_limit = (limit * 4).min(4_000) as i64;
    let args = params![
        search_arg,
        req.provider,
        req.project,
        req.from_ms,
        req.to_ms,
        fetch_limit,
        normalized
    ];
    let n = stmt.parameter_count();
    let rows = stmt
        .query_map(&args[..n], |row| {
            Ok((
                row.get::<_, u64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, u64>(8)?,
                row.get::<_, String>(9)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut matches = Vec::new();
    let mut excluded_self_count = 0usize;
    struct SessionTouch {
        native_session_id: String,
        provider: String,
        project: Option<String>,
        title: Option<String>,
        first_touch_ms: u64,
        last_touch_ms: u64,
        touch_count: usize,
        tools: BTreeSet<String>,
        is_invoking: bool,
    }
    let mut session_map: BTreeMap<String, SessionTouch> = BTreeMap::new();

    for row in rows {
        let (
            seq,
            event_id,
            session_id,
            native_session_id,
            provider,
            project,
            title,
            event_type,
            ts_ms,
            event_json,
        ) = row.map_err(|e| e.to_string())?;

        let is_invoking = invoking.contains(&session_id);
        if req.self_filter.exclude_self && is_invoking {
            excluded_self_count += 1;
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(&event_json) else {
            continue;
        };
        let candidate_paths = extract_file_paths(&val);
        let matched_path = candidate_paths
            .into_iter()
            .find(|p| {
                p.to_lowercase().contains(&needle_lower)
                    || p.to_lowercase().ends_with(&needle_lower)
            })
            .or_else(|| {
                if event_type.starts_with("tool.") || event_type.starts_with("artifact.") {
                    if event_json.to_lowercase().contains(&needle_lower) {
                        Some(needle.to_owned())
                    } else {
                        None
                    }
                } else {
                    None
                }
            });

        let Some(matched_path) = matched_path else {
            continue;
        };

        let tool_name = extract_tool_name(&val);
        let is_error = is_failure_event(&event_type, &val).is_some()
            || val.get("isError").and_then(Value::as_i64) == Some(1);

        let touch = session_map
            .entry(session_id.clone())
            .or_insert_with(|| SessionTouch {
                native_session_id: native_session_id.clone(),
                provider: provider.clone(),
                project: project.clone(),
                title: title.clone(),
                first_touch_ms: ts_ms,
                last_touch_ms: ts_ms,
                touch_count: 0,
                tools: BTreeSet::new(),
                is_invoking,
            });
        touch.first_touch_ms = touch.first_touch_ms.min(ts_ms);
        touch.last_touch_ms = touch.last_touch_ms.max(ts_ms);
        touch.touch_count += 1;
        if let Some(ref t) = tool_name {
            touch.tools.insert(t.clone());
        }

        matches.push(json!({
            "seq": seq,
            "eventId": event_id,
            "sessionId": session_id,
            "nativeSessionId": native_session_id,
            "provider": provider,
            "project": project,
            "title": title,
            "eventType": event_type,
            "toolName": tool_name,
            "matchedPath": matched_path,
            "timestampMs": ts_ms,
            "isError": is_error,
            "isInvoking": is_invoking,
        }));

        if matches.len() >= limit {
            break;
        }
    }

    let mut sessions: Vec<Value> = session_map
        .into_iter()
        .map(|(sid, t)| {
            json!({
                "sessionId": sid,
                "nativeSessionId": t.native_session_id,
                "provider": t.provider,
                "project": t.project,
                "title": t.title,
                "firstTouchMs": t.first_touch_ms,
                "lastTouchMs": t.last_touch_ms,
                "touchCount": t.touch_count,
                "tools": t.tools.into_iter().collect::<Vec<_>>(),
                "isInvoking": t.is_invoking,
            })
        })
        .collect();
    sessions.sort_by(|a, b| b["lastTouchMs"].as_u64().cmp(&a["lastTouchMs"].as_u64()));

    Ok(json!({
        "query": needle,
        "matchCount": matches.len(),
        "matches": matches,
        "sessions": sessions,
        "excludedSelfCount": excluded_self_count,
        "elapsedMs": started.elapsed().as_secs_f64() * 1_000.0,
    }))
}

// ---------------------------------------------------------------------------
// 3. Failures Accelerator
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailuresRequest {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub from_ms: Option<u64>,
    #[serde(default)]
    pub to_ms: Option<u64>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub context_window: Option<usize>,
    #[serde(flatten, default)]
    pub self_filter: SelfFilter,
}

pub fn failures(pool: &ReadPool, req: &FailuresRequest) -> Result<Value, String> {
    let started = Instant::now();
    let limit = req.limit.unwrap_or(100).clamp(1, 1_000);
    let context_window = req.context_window.unwrap_or(1).min(5);
    let conn = pool.acquire()?;
    let invoking = resolve_invoking_sessions(&conn, &req.self_filter)?;

    let indexed = crate::v7::is_v7(&conn);
    let sql = if indexed {
        "SELECT e.seq,e.event_id,e.session_id,e.native_session_id,e.provider,s.project,s.title,e.event_type,
             f.ts_ms,json_object('toolName',nullif(f.tool,''),'error',f.reason,'exitCode',f.exit_code,'status','failed')
         FROM main.event_stats f INDEXED BY idx_failures_time CROSS JOIN events e ON e.seq=f.seq
         JOIN main.sessions s ON s.session_pk=e.session_pk
         WHERE f.reason IS NOT NULL AND e.active=1
           AND (?1 IS NULL OR e.provider=?1) AND (?2 IS NULL OR s.project=?2) AND (?3 IS NULL OR e.session_id=?3)
           AND (?4 IS NULL OR f.ts_ms>=?4) AND (?5 IS NULL OR f.ts_ms<=?5)
         ORDER BY f.ts_ms DESC,f.seq DESC LIMIT ?6"
    } else {
        "SELECT e.seq, e.event_id, e.session_id, e.native_session_id, e.provider, s.project, s.title, e.event_type, e.ts_ms, e.event_json
             FROM events e
             LEFT JOIN sessions s ON s.session_pk = e.session_pk
             WHERE e.active = 1
               AND (?1 IS NULL OR e.provider = ?1)
               AND (?2 IS NULL OR s.project = ?2)
               AND (?3 IS NULL OR e.session_id = ?3)
               AND (?4 IS NULL OR e.ts_ms >= ?4)
               AND (?5 IS NULL OR e.ts_ms <= ?5)
               AND (
                   e.event_type LIKE '%error%'
                   OR e.event_type LIKE '%failed%'
                   OR json_extract(e.event_json, '$.payload.is_error') = 1
                   OR json_extract(e.event_json, '$.payload.isError') = 1
                   OR json_extract(e.event_json, '$.payload.tool.isError') = 1
                   OR json_extract(e.event_json, '$.payload.tool.is_error') = 1
                   OR json_extract(e.event_json, '$.payload.tool.status') IN ('error', 'failed')
                   OR json_extract(e.event_json, '$.payload.status') IN ('error', 'failed')
                   OR COALESCE(json_extract(e.event_json, '$.payload.exitCode'), 0) != 0
                   OR COALESCE(json_extract(e.event_json, '$.payload.exit_code'), 0) != 0
                   OR COALESCE(json_extract(e.event_json, '$.payload.tool.exitCode'), 0) != 0
                   OR COALESCE(json_extract(e.event_json, '$.payload.result.exitCode'), 0) != 0
               )
             ORDER BY e.ts_ms DESC, e.seq DESC
             LIMIT ?6"
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let fetch_limit = (limit * 3).min(3_000) as i64;
    let rows = stmt
        .query_map(
            params![
                req.provider,
                req.project,
                req.session_id,
                req.from_ms,
                req.to_ms,
                fetch_limit
            ],
            |row| {
                Ok((
                    row.get::<_, u64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, u64>(8)?,
                    row.get::<_, String>(9)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?;

    let mut items = Vec::new();
    let mut by_tool: BTreeMap<String, u64> = BTreeMap::new();
    let mut excluded_self_count = 0usize;

    for row in rows {
        let (
            seq,
            event_id,
            session_id,
            native_session_id,
            provider,
            project,
            title,
            event_type,
            ts_ms,
            event_json,
        ) = row.map_err(|e| e.to_string())?;

        let is_invoking = invoking.contains(&session_id);
        if req.self_filter.exclude_self && is_invoking {
            excluded_self_count += 1;
            continue;
        }
        let val = serde_json::from_str::<Value>(&event_json).unwrap_or(Value::Null);
        let Some(info) = is_failure_event(&event_type, &val) else {
            continue;
        };
        let tool_name = extract_tool_name(&val);
        if let Some(ref expected) = req.tool_name {
            if tool_name.as_deref() != Some(expected.as_str()) {
                continue;
            }
        }
        let tool_key = tool_name.clone().unwrap_or_else(|| event_type.clone());
        *by_tool.entry(tool_key).or_insert(0) += 1;

        let context = if context_window > 0 {
            load_surrounding_context(&conn, &session_id, seq, context_window)?
        } else {
            Vec::new()
        };

        items.push(json!({
            "seq": seq,
            "eventId": event_id,
            "sessionId": session_id,
            "nativeSessionId": native_session_id,
            "provider": provider,
            "project": project,
            "title": title,
            "eventType": event_type,
            "toolName": tool_name,
            "exitCode": info.exit_code,
            "reason": info.reason,
            "timestampMs": ts_ms,
            "isInvoking": is_invoking,
            "context": context,
        }));

        if items.len() >= limit {
            break;
        }
    }

    let mut summary_by_tool: Vec<Value> = by_tool
        .into_iter()
        .map(|(tool_name, count)| json!({ "toolName": tool_name, "failureCount": count }))
        .collect();
    summary_by_tool.sort_by(|a, b| b["failureCount"].as_u64().cmp(&a["failureCount"].as_u64()));

    Ok(json!({
        "failureCount": items.len(),
        "items": items,
        "summaryByTool": summary_by_tool,
        "excludedSelfCount": excluded_self_count,
        "elapsedMs": started.elapsed().as_secs_f64() * 1_000.0,
    }))
}

fn load_surrounding_context(
    conn: &Connection,
    session_id: &str,
    seq: u64,
    window: usize,
) -> Result<Vec<Value>, String> {
    let mut prev_stmt = conn
        .prepare(
            "SELECT seq, event_id, event_type, ts_ms FROM events
             WHERE session_id = ?1 AND active = 1 AND seq < ?2
             ORDER BY seq DESC LIMIT ?3",
        )
        .map_err(|e| e.to_string())?;
    let mut prev: Vec<Value> = prev_stmt
        .query_map(params![session_id, seq, window as i64], |r| {
            Ok(json!({
                "position": "before",
                "seq": r.get::<_, u64>(0)?,
                "eventId": r.get::<_, String>(1)?,
                "eventType": r.get::<_, String>(2)?,
                "timestampMs": r.get::<_, u64>(3)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    prev.reverse();

    let mut next_stmt = conn
        .prepare(
            "SELECT seq, event_id, event_type, ts_ms FROM events
             WHERE session_id = ?1 AND active = 1 AND seq > ?2
             ORDER BY seq ASC LIMIT ?3",
        )
        .map_err(|e| e.to_string())?;
    let next: Vec<Value> = next_stmt
        .query_map(params![session_id, seq, window as i64], |r| {
            Ok(json!({
                "position": "after",
                "seq": r.get::<_, u64>(0)?,
                "eventId": r.get::<_, String>(1)?,
                "eventType": r.get::<_, String>(2)?,
                "timestampMs": r.get::<_, u64>(3)?,
            }))
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    prev.extend(next);
    Ok(prev)
}

// ---------------------------------------------------------------------------
// 4. Recap Accelerator (Daily Heatmap, Tokens, Top Projects, Recent Sessions)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecapRequest {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub from_ms: Option<u64>,
    #[serde(default)]
    pub to_ms: Option<u64>,
    #[serde(default)]
    pub days: Option<u64>,
    #[serde(default)]
    pub recent_sessions_limit: Option<usize>,
    #[serde(flatten, default)]
    pub self_filter: SelfFilter,
}

pub fn recap(pool: &ReadPool, req: &RecapRequest) -> Result<Value, String> {
    let started = Instant::now();
    let conn = pool.acquire()?;
    let invoking = resolve_invoking_sessions(&conn, &req.self_filter)?;
    let recent_limit = req.recent_sessions_limit.unwrap_or(10).clamp(1, 100);

    let effective_from = req.from_ms.or_else(|| {
        req.days.map(|days| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            now.saturating_sub(days.saturating_mul(86_400_000))
        })
    });

    #[derive(Default)]
    struct DayBucket {
        sessions: HashSet<String>,
        event_count: u64,
        tool_calls: u64,
        failures: u64,
        tokens: u64,
    }

    let mut daily: BTreeMap<String, DayBucket> = BTreeMap::new();
    let mut total_tokens = TokenSummary::default();
    let mut tokens_by_provider: BTreeMap<String, TokenSummary> = BTreeMap::new();
    let mut tokens_by_model: BTreeMap<String, TokenSummary> = BTreeMap::new();

    if crate::v7::is_v7(&conn) {
        // Fast v7 path: join main.events with sparse main.event_stats — ZERO event_blocks decompression.
        let mut ev_stmt = conn
            .prepare(
                "SELECT lower(hex(s.session_id)), p.name, et.name, e.ts_ms,
                        es.tool, es.reason IS NOT NULL,
                        coalesce(es.input, 0), coalesce(es.output, 0),
                        coalesce(es.cache_read, 0), coalesce(es.cache_write, 0),
                        coalesce(es.reasoning, 0), coalesce(es.total, 0),
                        coalesce(es.model, u.model)
                 FROM main.events e
                 JOIN main.sessions s ON s.session_pk = e.session_pk
                 LEFT JOIN main.session_usage u ON u.session_pk = s.session_pk
                 JOIN main.providers p ON p.provider_id = e.provider_id
                 JOIN main.event_types et ON et.type_id = e.event_type_id
                 LEFT JOIN main.event_stats es ON es.seq = e.seq
                 WHERE e.active = 1
                   AND (?1 IS NULL OR p.name = ?1)
                   AND (?2 IS NULL OR s.project = ?2)
                   AND (?3 IS NULL OR e.ts_ms >= ?3)
                   AND (?4 IS NULL OR e.ts_ms <= ?4)",
            )
            .map_err(|e| e.to_string())?;
        let ev_rows = ev_stmt
            .query_map(
                params![req.provider, req.project, effective_from, req.to_ms],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u64>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<bool>>(5)?.unwrap_or(false),
                        TokenSummary {
                            input_tokens: row.get(6)?,
                            output_tokens: row.get(7)?,
                            cache_read_tokens: row.get(8)?,
                            cache_write_tokens: row.get(9)?,
                            reasoning_tokens: row.get(10)?,
                            total_tokens: row.get(11)?,
                        },
                        row.get::<_, Option<String>>(12)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        for row in ev_rows {
            let (sid, provider, event_type, ts_ms, tool, is_err, usage, model) =
                row.map_err(|e| e.to_string())?;
            if req.self_filter.exclude_self && invoking.contains(&sid) {
                continue;
            }
            let day_key = format_utc_day(ts_ms);
            let bucket = daily.entry(day_key).or_default();
            bucket.sessions.insert(sid);
            bucket.event_count += 1;
            if event_type.starts_with("tool.") || tool.as_deref().is_some_and(|t| !t.is_empty()) {
                bucket.tool_calls += 1;
            }
            if is_err {
                bucket.failures += 1;
            }
            if usage.total_tokens > 0
                || usage.input_tokens > 0
                || usage.output_tokens > 0
                || usage.reasoning_tokens > 0
            {
                bucket.tokens = bucket.tokens.saturating_add(usage.total_tokens);
                total_tokens.add(&usage);
                tokens_by_provider.entry(provider).or_default().add(&usage);
                if let Some(m) = model.filter(|v| !v.is_empty()) {
                    tokens_by_model.entry(m).or_default().add(&usage);
                }
            }
        }
    } else {
        let mut ev_stmt = conn
            .prepare(
                "SELECT e.session_id, e.provider, e.event_type, e.ts_ms, e.event_json
             FROM events e
             LEFT JOIN sessions s ON s.session_pk = e.session_pk
             WHERE e.active = 1
               AND (?1 IS NULL OR e.provider = ?1)
               AND (?2 IS NULL OR s.project = ?2)
               AND (?3 IS NULL OR e.ts_ms >= ?3)
               AND (?4 IS NULL OR e.ts_ms <= ?4)",
            )
            .map_err(|e| e.to_string())?;

        let ev_rows = ev_stmt
            .query_map(
                params![req.provider, req.project, effective_from, req.to_ms],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, u64>(3)?,
                        row.get::<_, String>(4)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;

        for row in ev_rows {
            let (sid, provider, event_type, ts_ms, event_json) = row.map_err(|e| e.to_string())?;
            if req.self_filter.exclude_self && invoking.contains(&sid) {
                continue;
            }
            let day_key = format_utc_day(ts_ms);
            let bucket = daily.entry(day_key).or_default();
            bucket.sessions.insert(sid);
            bucket.event_count += 1;

            let val = serde_json::from_str::<Value>(&event_json).unwrap_or(Value::Null);
            if event_type.starts_with("tool.") || extract_tool_name(&val).is_some() {
                bucket.tool_calls += 1;
            }
            if is_failure_event(&event_type, &val).is_some() {
                bucket.failures += 1;
            }
            if let Some(usage) = extract_tokens(&val) {
                bucket.tokens = bucket.tokens.saturating_add(usage.total_tokens);
                total_tokens.add(&usage);
                tokens_by_provider.entry(provider).or_default().add(&usage);
                if let Some(m) = extract_model(&val) {
                    tokens_by_model.entry(m).or_default().add(&usage);
                }
            }
        }
    }

    let daily_heatmap: Vec<Value> = daily
        .into_iter()
        .map(|(date, b)| {
            json!({
                "date": date,
                "sessionCount": b.sessions.len(),
                "eventCount": b.event_count,
                "toolCalls": b.tool_calls,
                "failures": b.failures,
                "tokens": b.tokens,
            })
        })
        .collect();

    // Sessions for top projects + recent sessions
    let mut sess_stmt = conn
        .prepare(
            "SELECT session_id, native_session_id, provider, project, title, event_count, first_seen_at, last_updated_at
             FROM sessions
             WHERE active = 1
               AND (?1 IS NULL OR provider = ?1)
               AND (?2 IS NULL OR project = ?2)
               AND (?3 IS NULL OR last_updated_at >= ?3)
               AND (?4 IS NULL OR first_seen_at <= ?4)
             ORDER BY last_updated_at DESC, session_id ASC",
        )
        .map_err(|e| e.to_string())?;

    let sess_rows = sess_stmt
        .query_map(
            params![req.provider, req.project, effective_from, req.to_ms],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, u64>(5)?,
                    row.get::<_, u64>(6)?,
                    row.get::<_, u64>(7)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?;

    let mut project_agg: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    let mut recent_sessions = Vec::new();
    let mut excluded_self_sessions = 0usize;

    for row in sess_rows {
        let (sid, native_sid, provider, project, title, event_count, first_seen, last_updated) =
            row.map_err(|e| e.to_string())?;
        let is_invoking = invoking.contains(&sid);
        if req.self_filter.exclude_self && is_invoking {
            excluded_self_sessions += 1;
            continue;
        }
        let proj_key = project
            .clone()
            .unwrap_or_else(|| "(unassigned)".to_string());
        let p = project_agg.entry(proj_key).or_insert((0, 0, 0));
        p.0 += 1;
        p.1 += event_count;
        p.2 = p.2.max(last_updated);

        if recent_sessions.len() < recent_limit {
            recent_sessions.push(json!({
                "sessionId": sid,
                "nativeSessionId": native_sid,
                "provider": provider,
                "project": project,
                "title": title,
                "eventCount": event_count,
                "firstSeenAt": first_seen,
                "lastUpdatedAt": last_updated,
                "isInvoking": is_invoking,
            }));
        }
    }

    let mut top_projects: Vec<Value> = project_agg
        .into_iter()
        .map(|(project, (sessions, events, last_updated))| {
            json!({
                "project": project,
                "sessionCount": sessions,
                "eventCount": events,
                "lastUpdatedAt": last_updated,
            })
        })
        .collect();
    top_projects.sort_by(|a, b| {
        b["sessionCount"]
            .as_u64()
            .cmp(&a["sessionCount"].as_u64())
            .then_with(|| b["eventCount"].as_u64().cmp(&a["eventCount"].as_u64()))
    });

    let by_provider_tokens: Vec<Value> = tokens_by_provider
        .into_iter()
        .map(|(provider, summary)| {
            json!({
                "provider": provider,
                "inputTokens": summary.input_tokens,
                "outputTokens": summary.output_tokens,
                "cacheReadTokens": summary.cache_read_tokens,
                "cacheWriteTokens": summary.cache_write_tokens,
                "cachedTokens": summary.cached_tokens(),
                "reasoningTokens": summary.reasoning_tokens,
                "totalTokens": summary.total_tokens,
            })
        })
        .collect();

    let by_model_tokens: Vec<Value> = tokens_by_model
        .into_iter()
        .map(|(model, summary)| {
            json!({
                "model": model,
                "inputTokens": summary.input_tokens,
                "outputTokens": summary.output_tokens,
                "cacheReadTokens": summary.cache_read_tokens,
                "cacheWriteTokens": summary.cache_write_tokens,
                "cachedTokens": summary.cached_tokens(),
                "reasoningTokens": summary.reasoning_tokens,
                "totalTokens": summary.total_tokens,
            })
        })
        .collect();

    Ok(json!({
        "dailyHeatmap": daily_heatmap,
        "tokenBreakdown": {
            "inputTokens": total_tokens.input_tokens,
            "outputTokens": total_tokens.output_tokens,
            "cacheReadTokens": total_tokens.cache_read_tokens,
            "cacheWriteTokens": total_tokens.cache_write_tokens,
            "cachedTokens": total_tokens.cached_tokens(),
            "reasoningTokens": total_tokens.reasoning_tokens,
            "totalTokens": total_tokens.total_tokens,
            "byProvider": by_provider_tokens,
            "byModel": by_model_tokens,
        },
        "topProjects": top_projects,
        "recentSessions": recent_sessions,
        "excludedSelfSessions": excluded_self_sessions,
        "elapsedMs": started.elapsed().as_secs_f64() * 1_000.0,
    }))
}

// ---------------------------------------------------------------------------
// 5. Bilingual (ZH/EN) Durable Memory Markdown Projection Export
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryExportOptions {
    #[serde(default)]
    pub project: Option<String>,
    /// `"bilingual"` (default), `"zh"`, or `"en"`.
    #[serde(default)]
    pub lang: Option<String>,
    /// If set, also writes Markdown file(s) atomically to disk.
    #[serde(default)]
    pub output_path: Option<PathBuf>,
    /// When `true` and `output_path` is a directory, emit one `.md` file per memory plus `INDEX.md`.
    #[serde(default)]
    pub split_files: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedMemoryDoc {
    pub memory_id: String,
    pub filename: String,
    pub revision: u64,
    pub updated_at_ms: u64,
    pub evidence_seqs: Vec<u64>,
    pub scope: Value,
    pub markdown: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryExportResult {
    pub exported_count: usize,
    pub skipped_non_approved: usize,
    pub lang: String,
    pub as_of_seq: u64,
    pub generation: String,
    pub combined_markdown: String,
    pub documents: Vec<ExportedMemoryDoc>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub written_files: Vec<String>,
}

/// Export all `approved` Durable Memories as bilingual (Chinese + English)
/// structured Markdown with YAML frontmatter and L1 `evidence_seqs` provenance.
pub fn export_memories_markdown(
    pool: &ReadPool,
    opts: &MemoryExportOptions,
) -> Result<MemoryExportResult, String> {
    let conn = pool.acquire()?;
    let (generation, built_through_seq) = conn
        .query_row(
            "SELECT generation, built_through_seq FROM meta WHERE singleton = 1",
            [],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, u64>(1)?)),
        )
        .unwrap_or((0, 0));

    let skipped_non_approved: usize = conn
        .query_row(
            "SELECT count(*) FROM memories WHERE status != 'approved'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap_or(0) as usize;

    let lang = opts
        .lang
        .as_deref()
        .unwrap_or("bilingual")
        .to_ascii_lowercase();
    let lang = match lang.as_str() {
        "zh" | "en" | "bilingual" => lang,
        _ => "bilingual".into(),
    };

    let mut stmt = conn
        .prepare(
            "SELECT memory_id, content, scope_json, evidence_seqs, revision, status, updated_at_ms
             FROM memories
             WHERE status = 'approved'
             ORDER BY updated_at_ms DESC, memory_id ASC",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, u64>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, u64>(6)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut documents = Vec::new();
    for row in rows {
        let (memory_id, content, scope_json, evidence_json, revision, _status, updated_at_ms) =
            row.map_err(|e| e.to_string())?;
        let scope: Value = serde_json::from_str(&scope_json).unwrap_or(Value::Null);
        if let Some(ref project_filter) = opts.project {
            let matches_project = scope
                .get("project")
                .and_then(Value::as_str)
                .is_some_and(|p| p == project_filter);
            if !matches_project {
                continue;
            }
        }
        let evidence_seqs: Vec<u64> = serde_json::from_str(&evidence_json).unwrap_or_default();
        let short_id: String = memory_id.chars().take(12).collect();
        let filename = format!("memory-{short_id}-r{revision}.md");
        let markdown = render_single_memory_markdown(
            &memory_id,
            &content,
            &scope,
            &evidence_seqs,
            revision,
            updated_at_ms,
            &lang,
        );
        documents.push(ExportedMemoryDoc {
            memory_id,
            filename,
            revision,
            updated_at_ms,
            evidence_seqs,
            scope,
            markdown,
        });
    }

    let combined_markdown =
        render_combined_markdown(&documents, generation, built_through_seq, &lang);

    let mut written_files = Vec::new();
    if let Some(ref out_path) = opts.output_path {
        written_files = write_export_to_disk(
            out_path,
            opts.split_files,
            &combined_markdown,
            &documents,
            generation,
            built_through_seq,
            &lang,
        )?;
    }

    Ok(MemoryExportResult {
        exported_count: documents.len(),
        skipped_non_approved,
        lang,
        as_of_seq: built_through_seq,
        generation: generation.to_string(),
        combined_markdown,
        documents,
        written_files,
    })
}

fn render_single_memory_markdown(
    memory_id: &str,
    content: &str,
    scope: &Value,
    evidence_seqs: &[u64],
    revision: u64,
    updated_at_ms: u64,
    lang: &str,
) -> String {
    let updated_rfc3339 = chrono::DateTime::from_timestamp_millis(updated_at_ms as i64)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".into());
    let evidence_yaml = evidence_seqs
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    let scope_inline = serde_json::to_string(scope).unwrap_or_else(|_| "{}".into());

    let (h_title, h_content, h_scope, h_audit, audit_note) = match lang {
        "zh" => (
            "持久化记忆",
            "记忆内容",
            "作用域",
            "L1 证据溯源",
            "本条记忆由 SesDB L1 不可变日志审计溯源。",
        ),
        "en" => (
            "Durable Memory",
            "Content",
            "Scope",
            "L1 Evidence Audit",
            "This memory is audited against immutable SesDB L1 evidence records.",
        ),
        _ => (
            "Durable Memory / 持久化记忆",
            "Content / 记忆内容",
            "Scope / 作用域",
            "L1 Evidence Audit / L1 证据溯源",
            "Audited against immutable SesDB L1 evidence records / 由 SesDB L1 不可变日志审计溯源。",
        ),
    };

    format!(
        "---\n\
id: \"{memory_id}\"\n\
status: approved\n\
revision: {revision}\n\
updated_at: \"{updated_rfc3339}\"\n\
updated_at_ms: {updated_at_ms}\n\
evidence_seqs: [{evidence_yaml}]\n\
scope: {scope_inline}\n\
lang: \"{lang}\"\n\
source: sesdb-l1-projection\n\
---\n\n\
# {h_title} (`{short}`)\n\n\
## {h_content}\n\n\
{content}\n\n\
## {h_scope}\n\n\
```json\n\
{scope_pretty}\n\
```\n\n\
## {h_audit}\n\n\
- {audit_note}\n\
- `evidence_seqs`: `[{evidence_yaml}]`\n\
- `revision`: `{revision}`\n\
- `updated_at`: `{updated_rfc3339}`\n",
        short = &memory_id[..memory_id.len().min(12)],
        scope_pretty = serde_json::to_string_pretty(scope).unwrap_or_else(|_| "{}".into()),
    )
}

fn render_combined_markdown(
    docs: &[ExportedMemoryDoc],
    generation: u64,
    as_of_seq: u64,
    lang: &str,
) -> String {
    let title = match lang {
        "zh" => "SesDB 持久化记忆投影",
        "en" => "SesDB Durable Memory Projection",
        _ => "SesDB Durable Memory Projection / 持久化记忆投影",
    };
    let mut out = format!(
        "---\n\
format: sesdb.memory-projection/v1\n\
status_filter: approved\n\
lang: \"{lang}\"\n\
generation: \"{generation}\"\n\
as_of_seq: {as_of_seq}\n\
memory_count: {}\n\
---\n\n\
# {title}\n\n",
        docs.len()
    );
    if docs.is_empty() {
        out.push_str(match lang {
            "zh" => "_当前无已批准（approved）的记忆记录。_\n",
            "en" => "_No approved memory records found._\n",
            _ => "_No approved memory records found / 当前无已批准（approved）的记忆记录。_\n",
        });
        return out;
    }
    for doc in docs {
        let ev = doc
            .evidence_seqs
            .iter()
            .map(u64::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!(
            "---\n\n\
## `{short}` (rev {rev})\n\n\
- **ID**: `{id}`\n\
- **Evidence Seqs / 证据序列**: `[{ev}]`\n\
- **Scope / 作用域**: `{scope}`\n\n\
{body}\n\n",
            short = &doc.memory_id[..doc.memory_id.len().min(12)],
            rev = doc.revision,
            id = doc.memory_id,
            scope = serde_json::to_string(&doc.scope).unwrap_or_else(|_| "{}".into()),
            body = extract_body_from_doc(&doc.markdown),
        ));
    }
    out
}

fn extract_body_from_doc(doc_md: &str) -> &str {
    // Strip YAML frontmatter (`---\n...\n---\n\n`)
    if let Some(rest) = doc_md.strip_prefix("---\n") {
        if let Some(idx) = rest.find("\n---\n") {
            return rest[idx + 5..].trim();
        }
    }
    doc_md.trim()
}

fn write_export_to_disk(
    output_path: &Path,
    split_files: bool,
    combined: &str,
    docs: &[ExportedMemoryDoc],
    generation: u64,
    as_of_seq: u64,
    lang: &str,
) -> Result<Vec<String>, String> {
    let mut written = Vec::new();
    if split_files {
        std::fs::create_dir_all(output_path).map_err(|e| e.to_string())?;
        for doc in docs {
            let file_path = output_path.join(&doc.filename);
            write_atomic_text(&file_path, &doc.markdown)?;
            written.push(file_path.display().to_string());
        }
        let mut index_md = format!(
            "---\nformat: sesdb.memory-index/v1\nlang: \"{lang}\"\ngeneration: \"{generation}\"\nas_of_seq: {as_of_seq}\ncount: {}\n---\n\n# Approved Memories Index / 已批准记忆索引\n\n",
            docs.len()
        );
        for doc in docs {
            let ev = doc
                .evidence_seqs
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            index_md.push_str(&format!(
                "- [{filename}](./{filename}) — rev `{rev}`, evidence_seqs `[{ev}]`\n",
                filename = doc.filename,
                rev = doc.revision
            ));
        }
        let index_path = output_path.join("INDEX.md");
        write_atomic_text(&index_path, &index_md)?;
        written.push(index_path.display().to_string());
    } else {
        if let Some(parent) = output_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        write_atomic_text(output_path, combined)?;
        written.push(output_path.display().to_string());
    }
    Ok(written)
}

fn write_atomic_text(path: &Path, content: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// JSON Field Extraction Helpers
// ---------------------------------------------------------------------------

/// Projection record for the physical `subagents` table.
#[derive(Clone, Debug, Default)]
pub(crate) struct SubagentProjectionFact {
    pub subagent_id: String,
    pub parent_subagent_id: Option<String>,
    pub parent_tool_call_id: Option<String>,
    pub agent_kind: Option<String>,
    pub model: Option<String>,
    pub title: Option<String>,
    pub depth: i64,
    pub status: Option<String>,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    pub duration_ms: Option<i64>,
    pub turn_delta: i64,
    pub event_delta: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_tokens: i64,
    pub reasoning_tokens: i64,
}

/// Projection record for the physical `workflows` table.
#[derive(Clone, Debug, Default)]
pub(crate) struct WorkflowProjectionFact {
    pub workflow_id: String,
    pub kind: Option<String>,
    pub name: Option<String>,
    pub trigger_source: Option<String>,
    pub status: Option<String>,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    pub duration_ms: Option<i64>,
    pub step_delta: i64,
}

/// Projection record for the physical `workflow_agents` table.
#[derive(Clone, Debug, Default)]
pub(crate) struct WorkflowAgentProjectionFact {
    pub workflow_id: String,
    pub agent_id: String,
    pub parent_agent_id: Option<String>,
    pub role: Option<String>,
    pub ordinal: i64,
    pub model: Option<String>,
    pub status: Option<String>,
    pub duration_ms: Option<i64>,
    pub input_tokens: i64,
    pub output_tokens: i64,
}

/// Sparse projection shared by cold builds, L1 replays and WAL deltas.
/// Keep opaque payloads in canonical blocks, never in these summary rows.
pub(crate) struct EventFacts {
    tool: Option<String>,
    duration: Option<f64>,
    failure: Option<FailureInfo>,
    usage: Option<TokenSummary>,
    paths: Vec<String>,
    pub(crate) model: Option<String>,
    pub(crate) subagents: Vec<SubagentProjectionFact>,
    pub(crate) workflows: Vec<WorkflowProjectionFact>,
    pub(crate) workflow_agents: Vec<WorkflowAgentProjectionFact>,
}

impl EventFacts {
    pub(crate) fn usage_totals(&self) -> (i64, i64, i64, i64) {
        match &self.usage {
            Some(u) => (
                u.input_tokens as i64,
                u.output_tokens as i64,
                u.cached_tokens() as i64,
                u.reasoning_tokens as i64,
            ),
            None => (0, 0, 0, 0),
        }
    }

    pub(crate) fn duration_ms_i64(&self) -> i64 {
        self.duration
            .filter(|d| d.is_finite() && *d > 0.0)
            .map(|d| d.round() as i64)
            .unwrap_or(0)
    }

    pub(crate) fn insert(
        &self,
        db: &Connection,
        seq: u64,
        ts: u64,
        session_pk: i64,
    ) -> rusqlite::Result<()> {
        if self.tool.is_some()
            || self.failure.is_some()
            || self.usage.is_some()
            || self.model.is_some()
            || !self.paths.is_empty()
        {
            let zero = TokenSummary::default();
            let u = self.usage.as_ref().unwrap_or(&zero);
            db.prepare_cached(
                "INSERT INTO event_stats(seq,ts_ms,tool,reason,exit_code,duration,input,output,cache_read,cache_write,reasoning,total,model) \
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            )?
            .execute(params![
                seq,
                ts,
                self.tool.as_deref().unwrap_or(""),
                self.failure.as_ref().map(|f| f.reason.as_str()),
                self.failure.as_ref().and_then(|f| f.exit_code),
                self.duration,
                u.input_tokens,
                u.output_tokens,
                u.cache_read_tokens,
                u.cache_write_tokens,
                u.reasoning_tokens,
                u.total_tokens,
                self.model.as_deref(),
            ])?;
            for path in &self.paths {
                db.prepare_cached("INSERT OR IGNORE INTO file_touches VALUES(?1,?2,?3)")?
                    .execute(params![path, ts, seq])?;
            }
        }

        if !self.subagents.is_empty() {
            let mut stmt = db.prepare_cached(
                "INSERT INTO subagents(
                   session_pk, subagent_id, parent_subagent_id, parent_tool_call_id,
                   agent_kind, model, title, depth, status,
                   started_at_ms, ended_at_ms, duration_ms,
                   turn_count, event_count, input_tokens, output_tokens, cached_tokens, reasoning_tokens, active
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,1)
                 ON CONFLICT(session_pk, subagent_id) DO UPDATE SET
                   parent_subagent_id = CASE WHEN subagents.active=0 THEN excluded.parent_subagent_id ELSE coalesce(subagents.parent_subagent_id, excluded.parent_subagent_id) END,
                   parent_tool_call_id = CASE WHEN subagents.active=0 THEN excluded.parent_tool_call_id ELSE coalesce(subagents.parent_tool_call_id, excluded.parent_tool_call_id) END,
                   agent_kind = CASE WHEN subagents.active=0 THEN excluded.agent_kind ELSE coalesce(subagents.agent_kind, excluded.agent_kind) END,
                   model = CASE WHEN subagents.active=0 THEN excluded.model ELSE coalesce(excluded.model, subagents.model) END,
                   title = CASE WHEN subagents.active=0 THEN excluded.title ELSE coalesce(subagents.title, excluded.title) END,
                   depth = CASE WHEN subagents.active=0 THEN excluded.depth ELSE max(subagents.depth, excluded.depth) END,
                   status = CASE
                     WHEN subagents.active=0 THEN excluded.status
                     WHEN excluded.status IN ('completed','failed','error','cancelled') THEN excluded.status
                     ELSE coalesce(subagents.status, excluded.status)
                   END,
                   started_at_ms = CASE
                     WHEN subagents.active=0 THEN excluded.started_at_ms
                     WHEN subagents.started_at_ms=0 THEN excluded.started_at_ms
                     WHEN excluded.started_at_ms=0 THEN subagents.started_at_ms
                     ELSE min(subagents.started_at_ms, excluded.started_at_ms)
                   END,
                   ended_at_ms = CASE
                     WHEN subagents.active=0 THEN excluded.ended_at_ms
                     WHEN excluded.ended_at_ms IS NOT NULL THEN max(coalesce(subagents.ended_at_ms, 0), excluded.ended_at_ms)
                     ELSE subagents.ended_at_ms
                   END,
                   duration_ms = CASE
                     WHEN subagents.active=0 THEN excluded.duration_ms
                     WHEN excluded.duration_ms IS NOT NULL THEN excluded.duration_ms
                     WHEN coalesce(excluded.ended_at_ms, subagents.ended_at_ms) IS NOT NULL
                          AND min(CASE WHEN subagents.started_at_ms=0 THEN excluded.started_at_ms ELSE subagents.started_at_ms END,
                                  CASE WHEN excluded.started_at_ms=0 THEN subagents.started_at_ms ELSE excluded.started_at_ms END) > 0
                     THEN max(0, max(coalesce(subagents.ended_at_ms, 0), coalesce(excluded.ended_at_ms, 0))
                                - min(CASE WHEN subagents.started_at_ms=0 THEN excluded.started_at_ms ELSE subagents.started_at_ms END,
                                      CASE WHEN excluded.started_at_ms=0 THEN subagents.started_at_ms ELSE excluded.started_at_ms END))
                     ELSE subagents.duration_ms
                   END,
                   turn_count = CASE WHEN subagents.active=0 THEN excluded.turn_count ELSE subagents.turn_count + excluded.turn_count END,
                   event_count = CASE WHEN subagents.active=0 THEN excluded.event_count ELSE subagents.event_count + excluded.event_count END,
                   input_tokens = CASE WHEN subagents.active=0 THEN excluded.input_tokens ELSE subagents.input_tokens + excluded.input_tokens END,
                   output_tokens = CASE WHEN subagents.active=0 THEN excluded.output_tokens ELSE subagents.output_tokens + excluded.output_tokens END,
                   cached_tokens = CASE WHEN subagents.active=0 THEN excluded.cached_tokens ELSE subagents.cached_tokens + excluded.cached_tokens END,
                   reasoning_tokens = CASE WHEN subagents.active=0 THEN excluded.reasoning_tokens ELSE subagents.reasoning_tokens + excluded.reasoning_tokens END,
                   active = 1",
            )?;
            for s in &self.subagents {
                let started_ms = if s.started_at_ms > 0 { s.started_at_ms } else { ts };
                let dur = s.duration_ms.or_else(|| {
                    s.ended_at_ms
                        .filter(|&end| end >= started_ms && started_ms > 0)
                        .map(|end| (end - started_ms) as i64)
                });
                stmt.execute(params![
                    session_pk,
                    s.subagent_id,
                    s.parent_subagent_id,
                    s.parent_tool_call_id,
                    s.agent_kind,
                    s.model,
                    s.title,
                    s.depth.max(1),
                    s.status.as_deref().unwrap_or("running"),
                    started_ms as i64,
                    s.ended_at_ms.map(|v| v as i64),
                    dur,
                    s.turn_delta.max(0),
                    s.event_delta.max(1),
                    s.input_tokens.max(0),
                    s.output_tokens.max(0),
                    s.cached_tokens.max(0),
                    s.reasoning_tokens.max(0),
                ])?;
            }
        }

        if !self.workflows.is_empty() {
            let mut stmt = db.prepare_cached(
                "INSERT INTO workflows(
                   session_pk, workflow_id, kind, name, trigger_source, status,
                   started_at_ms, ended_at_ms, duration_ms, step_count, active
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,1)
                 ON CONFLICT(session_pk, workflow_id) DO UPDATE SET
                   kind = CASE WHEN workflows.active=0 THEN excluded.kind ELSE coalesce(workflows.kind, excluded.kind) END,
                   name = CASE WHEN workflows.active=0 THEN excluded.name ELSE coalesce(workflows.name, excluded.name) END,
                   trigger_source = CASE WHEN workflows.active=0 THEN excluded.trigger_source ELSE coalesce(workflows.trigger_source, excluded.trigger_source) END,
                   status = CASE
                     WHEN workflows.active=0 THEN excluded.status
                     WHEN excluded.status IN ('completed','failed','error','cancelled') THEN excluded.status
                     ELSE coalesce(workflows.status, excluded.status)
                   END,
                   started_at_ms = CASE
                     WHEN workflows.active=0 THEN excluded.started_at_ms
                     WHEN workflows.started_at_ms=0 THEN excluded.started_at_ms
                     WHEN excluded.started_at_ms=0 THEN workflows.started_at_ms
                     ELSE min(workflows.started_at_ms, excluded.started_at_ms)
                   END,
                   ended_at_ms = CASE
                     WHEN workflows.active=0 THEN excluded.ended_at_ms
                     WHEN excluded.ended_at_ms IS NOT NULL THEN max(coalesce(workflows.ended_at_ms, 0), excluded.ended_at_ms)
                     ELSE workflows.ended_at_ms
                   END,
                   duration_ms = CASE
                     WHEN workflows.active=0 THEN excluded.duration_ms
                     WHEN excluded.duration_ms IS NOT NULL THEN excluded.duration_ms
                     ELSE workflows.duration_ms
                   END,
                   step_count = CASE WHEN workflows.active=0 THEN excluded.step_count ELSE workflows.step_count + excluded.step_count END,
                   active = 1",
            )?;
            for w in &self.workflows {
                let started_ms = if w.started_at_ms > 0 { w.started_at_ms } else { ts };
                let dur = w.duration_ms.or_else(|| {
                    w.ended_at_ms
                        .filter(|&end| end >= started_ms && started_ms > 0)
                        .map(|end| (end - started_ms) as i64)
                });
                stmt.execute(params![
                    session_pk,
                    w.workflow_id,
                    w.kind,
                    w.name,
                    w.trigger_source,
                    w.status.as_deref().unwrap_or("running"),
                    started_ms as i64,
                    w.ended_at_ms.map(|v| v as i64),
                    dur,
                    w.step_delta.max(1),
                ])?;
            }
        }

        if !self.workflow_agents.is_empty() {
            let mut stmt = db.prepare_cached(
                "INSERT INTO workflow_agents(
                   session_pk, workflow_id, agent_id, parent_agent_id, role, ordinal,
                   model, status, duration_ms, input_tokens, output_tokens, active
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,1)
                 ON CONFLICT(session_pk, workflow_id, agent_id) DO UPDATE SET
                   parent_agent_id = CASE WHEN workflow_agents.active=0 THEN excluded.parent_agent_id ELSE coalesce(workflow_agents.parent_agent_id, excluded.parent_agent_id) END,
                   role = CASE WHEN workflow_agents.active=0 THEN excluded.role ELSE coalesce(workflow_agents.role, excluded.role) END,
                   ordinal = CASE WHEN workflow_agents.active=0 THEN excluded.ordinal ELSE min(workflow_agents.ordinal, excluded.ordinal) END,
                   model = CASE WHEN workflow_agents.active=0 THEN excluded.model ELSE coalesce(excluded.model, workflow_agents.model) END,
                   status = CASE
                     WHEN workflow_agents.active=0 THEN excluded.status
                     WHEN excluded.status IN ('completed','failed','error','cancelled') THEN excluded.status
                     ELSE coalesce(workflow_agents.status, excluded.status)
                   END,
                   duration_ms = CASE WHEN workflow_agents.active=0 THEN excluded.duration_ms ELSE coalesce(excluded.duration_ms, workflow_agents.duration_ms) END,
                   input_tokens = CASE WHEN workflow_agents.active=0 THEN excluded.input_tokens ELSE workflow_agents.input_tokens + excluded.input_tokens END,
                   output_tokens = CASE WHEN workflow_agents.active=0 THEN excluded.output_tokens ELSE workflow_agents.output_tokens + excluded.output_tokens END,
                   active = 1",
            )?;
            for wa in &self.workflow_agents {
                stmt.execute(params![
                    session_pk,
                    wa.workflow_id,
                    wa.agent_id,
                    wa.parent_agent_id,
                    wa.role,
                    wa.ordinal,
                    wa.model,
                    wa.status.as_deref().unwrap_or("running"),
                    wa.duration_ms,
                    wa.input_tokens.max(0),
                    wa.output_tokens.max(0),
                ])?;
            }
        }
        Ok(())
    }
}

pub(crate) fn event_facts(kind: &str, event: &Value) -> EventFacts {
    let payload = event.get("payload").unwrap_or(event);
    let message = payload
        .pointer("/entry/message")
        .or_else(|| payload.get("message"));
    let response = payload.get("payload");
    let ts_ms = event
        .get("timestampMs")
        .or_else(|| payload.get("timestampMs"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let model = extract_model(event);
    let usage = extract_tokens(event).or_else(|| message.and_then(extract_tokens));
    let mut facts = EventFacts {
        tool: extract_tool_name(event),
        duration: extract_duration_ms(event),
        failure: is_failure_event(kind, event),
        usage,
        paths: extract_file_paths(event),
        model,
        subagents: Vec::new(),
        workflows: Vec::new(),
        workflow_agents: Vec::new(),
    };
    let blocks = message
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array);
    for node in message
        .into_iter()
        .chain(response)
        .chain(blocks.into_iter().flatten())
    {
        let typ = node.get("type").and_then(Value::as_str).unwrap_or_default();
        if matches!(
            typ,
            "toolCall" | "tool_use" | "function_call" | "custom_tool_call"
        ) {
            facts.paths.extend(extract_file_paths(node));
            if let Some(text) = node.get("input").and_then(Value::as_str) {
                for line in text.lines() {
                    for prefix in [
                        "*** Update File: ",
                        "*** Add File: ",
                        "*** Delete File: ",
                        "*** Move to: ",
                    ] {
                        if let Some(path) = line.strip_prefix(prefix) {
                            facts.paths.push(path.trim().into());
                        }
                    }
                }
            }
            if let Some(args) = node
                .get("arguments")
                .and_then(Value::as_str)
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
            {
                facts.paths.extend(extract_file_paths(&args));
            }
            facts.tool = facts.tool.or_else(|| extract_tool_name(node));
        }
        if typ == "tool_result"
            || node.get("role").and_then(Value::as_str) == Some("toolResult")
            || matches!(typ, "function_call_output" | "custom_tool_call_output")
        {
            facts.tool = facts.tool.or_else(|| extract_tool_name(node));
            let output = node
                .get("output")
                .or_else(|| node.get("content"))
                .and_then(|v| {
                    v.as_str()
                        .or_else(|| v.pointer("/0/text").and_then(Value::as_str))
                });
            let exit = output
                .and_then(|s| s.lines().next())
                .and_then(|s| s.strip_prefix("Exit code "))
                .and_then(|s| s.trim().parse::<i64>().ok());
            if let Some(code) = exit.filter(|&n| n != 0) {
                facts.failure = Some(FailureInfo {
                    exit_code: Some(code),
                    reason: output.unwrap_or_default().chars().take(512).collect(),
                });
            } else if facts.failure.is_none() {
                facts.failure = is_failure_event(kind, node);
            }
        }
    }
    extract_projections(kind, event, payload, ts_ms, &mut facts);
    facts
}

fn extract_projections(
    kind: &str,
    event: &Value,
    payload: &Value,
    ts_ms: u64,
    facts: &mut EventFacts,
) {
    let (in_tok, out_tok, cached_tok, reason_tok) = facts.usage_totals();

    // 1. Explicit adapter-emitted structured projections (`payload.subagents`, `payload.subagent`,
    //    `payload.workflows`, `payload.workflow`, `payload.workflowAgents`)
    if let Some(arr) = payload.get("subagents").and_then(Value::as_array) {
        for item in arr {
            if let Some(f) = parse_subagent_fact(item, ts_ms, &facts.model) {
                facts.subagents.push(f);
            }
        }
    }
    if let Some(item) = payload.get("subagent").filter(|v| v.is_object()) {
        if let Some(f) = parse_subagent_fact(item, ts_ms, &facts.model) {
            facts.subagents.push(f);
        }
    }
    if let Some(arr) = payload.get("workflows").and_then(Value::as_array) {
        for item in arr {
            if let Some(f) = parse_workflow_fact(item, ts_ms) {
                facts.workflows.push(f);
            }
        }
    }
    if let Some(wf) = payload.get("workflow").filter(|v| v.is_object()) {
        if let Some(f) = parse_workflow_fact(wf, ts_ms) {
            facts.workflows.push(f);
        }
    }
    if let Some(arr) = payload.get("workflowAgents").and_then(Value::as_array) {
        for (idx, item) in arr.iter().enumerate() {
            if let Some(f) = parse_workflow_agent_fact(item, idx as i64, &facts.model) {
                facts.workflow_agents.push(f);
            }
        }
    }

    // 2. Generic fallback detection for sidechains / subagents when adapter didn't emit explicit array
    if facts.subagents.is_empty() {
        let is_sidechain = payload
            .get("isSidechain")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || payload
                .pointer("/entry/isSidechain")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let agent_id = payload
            .get("agentId")
            .or_else(|| payload.pointer("/entry/agentId"))
            .or_else(|| payload.pointer("/entry/toolUseResult/agentId"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && *s != "main");
        if is_sidechain || agent_id.is_some() {
            let sub_id = agent_id
                .map(str::to_owned)
                .or_else(|| {
                    payload
                        .get("parentToolUseId")
                        .or_else(|| payload.pointer("/entry/parentToolUseId"))
                        .and_then(Value::as_str)
                        .map(|p| format!("sidechain:{p}"))
                })
                .unwrap_or_else(|| "sidechain".into());
            let parent_sub = payload
                .get("parentAgentId")
                .or_else(|| payload.get("parentSubagentId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && *s != "main")
                .map(str::to_owned);
            let parent_tool = payload
                .get("parentToolUseId")
                .or_else(|| payload.get("parentToolCallId"))
                .or_else(|| payload.pointer("/entry/parentToolUseId"))
                .or_else(|| payload.pointer("/entry/parent_tool_use_id"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let role = payload
                .pointer("/message/role")
                .or_else(|| payload.pointer("/entry/message/role"))
                .or_else(|| payload.pointer("/entry/role"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            facts.subagents.push(SubagentProjectionFact {
                subagent_id: sub_id,
                parent_subagent_id: parent_sub,
                parent_tool_call_id: parent_tool,
                agent_kind: payload
                    .get("agentKind")
                    .or_else(|| payload.get("subagentType"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| Some("sidechain".into())),
                model: facts.model.clone(),
                title: payload
                    .get("subagentTitle")
                    .or_else(|| payload.pointer("/entry/slug"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                depth: payload
                    .get("subagentDepth")
                    .and_then(Value::as_i64)
                    .unwrap_or(1)
                    .max(1),
                status: Some(if kind == "subagent.completed" {
                    "completed".into()
                } else {
                    "running".into()
                }),
                started_at_ms: ts_ms,
                ended_at_ms: if kind == "subagent.completed" {
                    Some(ts_ms)
                } else {
                    None
                },
                duration_ms: facts.duration.map(|d| d.round() as i64),
                turn_delta: if role == "user" || kind == "turn.started" {
                    1
                } else {
                    0
                },
                event_delta: 1,
                input_tokens: in_tok,
                output_tokens: out_tok,
                cached_tokens: cached_tok,
                reasoning_tokens: reason_tok,
            });
        } else if let Some(parent_tid) = payload
            .get("parentThreadId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let tid = payload
                .get("threadId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("subthread");
            facts.subagents.push(SubagentProjectionFact {
                subagent_id: tid.to_owned(),
                parent_subagent_id: Some(parent_tid.to_owned()),
                parent_tool_call_id: None,
                agent_kind: Some("thread_spawn".into()),
                model: facts.model.clone(),
                title: None,
                depth: payload
                    .get("subagentDepth")
                    .and_then(Value::as_i64)
                    .unwrap_or(1)
                    .max(1),
                status: Some("running".into()),
                started_at_ms: ts_ms,
                ended_at_ms: None,
                duration_ms: facts.duration.map(|d| d.round() as i64),
                turn_delta: if kind == "message.created" { 1 } else { 0 },
                event_delta: 1,
                input_tokens: in_tok,
                output_tokens: out_tok,
                cached_tokens: cached_tok,
                reasoning_tokens: reason_tok,
            });
        } else if kind.starts_with("subagent.") {
            let sid = payload
                .get("subagentId")
                .or_else(|| payload.get("id"))
                .or_else(|| event.pointer("/correlation/subagentId"))
                .and_then(Value::as_str)
                .unwrap_or("subagent");
            facts.subagents.push(SubagentProjectionFact {
                subagent_id: sid.to_owned(),
                parent_subagent_id: payload
                    .get("parentSubagentId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                parent_tool_call_id: payload
                    .get("parentToolCallId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                agent_kind: payload
                    .get("agentKind")
                    .or_else(|| payload.get("typeName"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                model: facts.model.clone(),
                title: payload
                    .get("title")
                    .or_else(|| payload.get("role"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                depth: payload
                    .get("depth")
                    .and_then(Value::as_i64)
                    .unwrap_or(1)
                    .max(1),
                status: Some(
                    payload
                        .get("status")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| {
                            if kind.ends_with("completed") {
                                "completed".into()
                            } else if kind.ends_with("failed") {
                                "failed".into()
                            } else {
                                "running".into()
                            }
                        }),
                ),
                started_at_ms: ts_ms,
                ended_at_ms: if kind.ends_with("completed") || kind.ends_with("failed") {
                    Some(ts_ms)
                } else {
                    None
                },
                duration_ms: facts.duration.map(|d| d.round() as i64),
                turn_delta: 0,
                event_delta: 1,
                input_tokens: in_tok,
                output_tokens: out_tok,
                cached_tokens: cached_tok,
                reasoning_tokens: reason_tok,
            });
        }
    }
}

fn parse_subagent_fact(
    item: &Value,
    ts_ms: u64,
    fallback_model: &Option<String>,
) -> Option<SubagentProjectionFact> {
    let subagent_id = item
        .get("subagentId")
        .or_else(|| item.get("subagent_id"))
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(SubagentProjectionFact {
        subagent_id,
        parent_subagent_id: item
            .get("parentSubagentId")
            .or_else(|| item.get("parent_subagent_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        parent_tool_call_id: item
            .get("parentToolCallId")
            .or_else(|| item.get("parent_tool_call_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        agent_kind: item
            .get("agentKind")
            .or_else(|| item.get("agent_kind"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        model: item
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| fallback_model.clone()),
        title: item
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        depth: item.get("depth").and_then(Value::as_i64).unwrap_or(1).max(1),
        status: item
            .get("status")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        started_at_ms: item
            .get("startedAtMs")
            .or_else(|| item.get("started_at_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(ts_ms),
        ended_at_ms: item
            .get("endedAtMs")
            .or_else(|| item.get("ended_at_ms"))
            .and_then(Value::as_u64),
        duration_ms: item
            .get("durationMs")
            .or_else(|| item.get("duration_ms"))
            .and_then(Value::as_i64),
        turn_delta: item
            .get("turnCount")
            .or_else(|| item.get("turnDelta"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        event_delta: item
            .get("eventCount")
            .or_else(|| item.get("eventDelta"))
            .and_then(Value::as_i64)
            .unwrap_or(1),
        input_tokens: item
            .get("inputTokens")
            .or_else(|| item.get("input_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        output_tokens: item
            .get("outputTokens")
            .or_else(|| item.get("output_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        cached_tokens: item
            .get("cachedTokens")
            .or_else(|| item.get("cached_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        reasoning_tokens: item
            .get("reasoningTokens")
            .or_else(|| item.get("reasoning_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
    })
}

fn parse_workflow_fact(item: &Value, ts_ms: u64) -> Option<WorkflowProjectionFact> {
    let workflow_id = item
        .get("workflowId")
        .or_else(|| item.get("workflow_id"))
        .or_else(|| item.get("id"))
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(WorkflowProjectionFact {
        workflow_id,
        kind: item
            .get("kind")
            .or_else(|| item.get("type"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        name: item
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        trigger_source: item
            .get("triggerSource")
            .or_else(|| item.get("trigger_source"))
            .or_else(|| item.get("trigger"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        status: item
            .get("status")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        started_at_ms: item
            .get("startedAtMs")
            .or_else(|| item.get("started_at_ms"))
            .and_then(Value::as_u64)
            .unwrap_or(ts_ms),
        ended_at_ms: item
            .get("endedAtMs")
            .or_else(|| item.get("ended_at_ms"))
            .and_then(Value::as_u64),
        duration_ms: item
            .get("durationMs")
            .or_else(|| item.get("duration_ms"))
            .and_then(Value::as_i64),
        step_delta: item
            .get("stepCount")
            .or_else(|| item.get("stepDelta"))
            .and_then(Value::as_i64)
            .unwrap_or(1),
    })
}

fn parse_workflow_agent_fact(
    item: &Value,
    default_ordinal: i64,
    fallback_model: &Option<String>,
) -> Option<WorkflowAgentProjectionFact> {
    let workflow_id = item
        .get("workflowId")
        .or_else(|| item.get("workflow_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let agent_id = item
        .get("agentId")
        .or_else(|| item.get("agent_id"))
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    Some(WorkflowAgentProjectionFact {
        workflow_id,
        agent_id,
        parent_agent_id: item
            .get("parentAgentId")
            .or_else(|| item.get("parent_agent_id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        role: item
            .get("role")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        ordinal: item
            .get("ordinal")
            .and_then(Value::as_i64)
            .unwrap_or(default_ordinal),
        model: item
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| fallback_model.clone()),
        status: item
            .get("status")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        duration_ms: item
            .get("durationMs")
            .or_else(|| item.get("duration_ms"))
            .and_then(Value::as_i64),
        input_tokens: item
            .get("inputTokens")
            .or_else(|| item.get("input_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
        output_tokens: item
            .get("outputTokens")
            .or_else(|| item.get("output_tokens"))
            .and_then(Value::as_i64)
            .unwrap_or(0),
    })
}

struct FailureInfo {
    exit_code: Option<i64>,
    reason: String,
}

fn is_failure_event(event_type: &str, event: &Value) -> Option<FailureInfo> {
    let lower_type = event_type.to_ascii_lowercase();
    let payload = event.get("payload").unwrap_or(event);

    let is_error_flag = payload
        .get("is_error")
        .or_else(|| payload.get("isError"))
        .or_else(|| payload.pointer("/tool/isError"))
        .or_else(|| payload.pointer("/tool/is_error"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let status_failed = payload
        .pointer("/tool/status")
        .or_else(|| payload.get("status"))
        .and_then(Value::as_str)
        .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "error" | "failed"));

    let exit_code = payload
        .get("exitCode")
        .or_else(|| payload.get("exit_code"))
        .or_else(|| payload.pointer("/tool/exitCode"))
        .or_else(|| payload.pointer("/result/exitCode"))
        .and_then(Value::as_i64);

    let nonzero_exit = exit_code.is_some_and(|code| code != 0);
    let type_error = lower_type.contains("error") || lower_type.contains("failed");

    if !(is_error_flag || status_failed || nonzero_exit || type_error) {
        return None;
    }

    let reason = payload
        .get("error")
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.get("message").and_then(Value::as_str).map(str::to_owned))
        })
        .or_else(|| {
            payload
                .pointer("/tool/error")
                .or_else(|| payload.pointer("/tool/summary"))
                .or_else(|| payload.get("message"))
                .or_else(|| payload.get("stderr"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| {
            if let Some(code) = exit_code {
                format!("non-zero exit code: {code}")
            } else {
                format!("event {event_type}")
            }
        });

    Some(FailureInfo { exit_code, reason })
}

fn extract_tool_name(event: &Value) -> Option<String> {
    let payload = event.get("payload").unwrap_or(event);
    payload
        .pointer("/tool/name")
        .or_else(|| payload.get("toolName"))
        .or_else(|| payload.get("tool_name"))
        .or_else(|| payload.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_duration_ms(event: &Value) -> Option<f64> {
    let payload = event.get("payload").unwrap_or(event);
    payload
        .pointer("/tool/durationMs")
        .or_else(|| payload.get("durationMs"))
        .or_else(|| payload.get("duration_ms"))
        .and_then(Value::as_f64)
}

pub(crate) fn extract_model(event: &Value) -> Option<String> {
    let payload = event.get("payload").unwrap_or(event);
    for pointer in [
        "/model",
        "/modelId",
        "/model_id",
        "/selectedModelId",
        "/message/model",
        "/message/modelId",
        "/message/data/modelID",
        "/message/data/model",
        "/entry/model",
        "/entry/modelId",
        "/entry/message/model",
        "/entry/data/model",
        "/entry/payload/model",
        "/entry/body/model",
        "/turnContext/model",
        "/payload/model",
        "/metadata/model",
        "/state/model",
        "/record/model",
    ] {
        if let Some(s) = payload.pointer(pointer).and_then(Value::as_str) {
            if !s.is_empty() {
                return Some(s.to_owned());
            }
        }
    }
    None
}

pub(crate) fn extract_tokens(event: &Value) -> Option<TokenSummary> {
    let payload = event.get("payload").unwrap_or(event);
    let usage = payload
        .get("usage")
        .or_else(|| payload.pointer("/message/usage"))
        .or_else(|| payload.pointer("/message/data/tokens"))
        .or_else(|| payload.pointer("/entry/message/usage"))
        .or_else(|| payload.pointer("/entry/usage"))
        .or_else(|| payload.pointer("/entry/tokens"))
        .or_else(|| payload.pointer("/entry/data/usage"))
        .or_else(|| payload.pointer("/entry/payload/usage"))
        .or_else(|| payload.pointer("/entry/body/usage"))
        .or_else(|| payload.pointer("/payload/info/last_token_usage"))
        .or_else(|| payload.pointer("/payload/info/total_token_usage"))
        .or_else(|| payload.pointer("/payload/usage"))
        .or_else(|| payload.pointer("/metadata/usage"))
        .or_else(|| payload.pointer("/record/usage"))
        .or_else(|| payload.get("tokens"))?;

    let input = usage
        .get("inputTokens")
        .or_else(|| usage.get("input_tokens"))
        .or_else(|| usage.get("prompt_tokens"))
        .or_else(|| usage.get("input"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = usage
        .get("outputTokens")
        .or_else(|| usage.get("output_tokens"))
        .or_else(|| usage.get("completion_tokens"))
        .or_else(|| usage.get("output"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cacheReadTokens")
        .or_else(|| usage.get("cache_read_input_tokens"))
        .or_else(|| usage.get("cache_read_tokens"))
        .or_else(|| usage.get("cached_input_tokens"))
        .or_else(|| usage.get("cachedTokens"))
        .or_else(|| usage.get("cached_tokens"))
        .or_else(|| usage.get("cacheRead"))
        .or_else(|| usage.pointer("/cache/read"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = usage
        .get("cacheWriteTokens")
        .or_else(|| usage.get("cache_creation_input_tokens"))
        .or_else(|| usage.get("cache_write_tokens"))
        .or_else(|| usage.get("cacheWrite"))
        .or_else(|| usage.pointer("/cache/write"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning = usage
        .get("reasoningTokens")
        .or_else(|| usage.get("reasoning_tokens"))
        .or_else(|| usage.get("reasoning_output_tokens"))
        .or_else(|| usage.get("reasoning"))
        .or_else(|| usage.pointer("/output_tokens_details/reasoning_tokens"))
        .or_else(|| usage.pointer("/completion_tokens_details/reasoning_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let explicit_total = usage
        .get("totalTokens")
        .or_else(|| usage.get("total_tokens"))
        .and_then(Value::as_u64);
    let total = explicit_total.unwrap_or(input + output + cache_read + cache_write + reasoning);
    if total == 0
        && input == 0
        && output == 0
        && cache_read == 0
        && cache_write == 0
        && reasoning == 0
    {
        return None;
    }
    Some(TokenSummary {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cache_read,
        cache_write_tokens: cache_write,
        reasoning_tokens: reasoning,
        total_tokens: total,
    })
}

fn extract_file_paths(event: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    let payload = event.get("payload").unwrap_or(event);
    for pointer in [
        "/tool/input/path",
        "/tool/input/file_path",
        "/tool/input/filePath",
        "/tool/input/target_file",
        "/tool/arguments/path",
        "/tool/arguments/file_path",
        "/tool/path",
        "/input/path",
        "/input/file_path",
        "/input/filePath",
        "/arguments/path",
        "/arguments/file_path",
        "/artifact/uri",
        "/artifact/path",
        "/path",
        "/filePath",
        "/file_path",
    ] {
        if let Some(s) = payload.pointer(pointer).and_then(Value::as_str) {
            if !s.is_empty() {
                paths.push(s.to_owned());
            }
        }
    }
    if let Some(list) = payload
        .pointer("/tool/input/paths")
        .or_else(|| payload.pointer("/paths"))
        .and_then(Value::as_array)
    {
        for item in list {
            if let Some(s) = item.as_str() {
                if !s.is_empty() {
                    paths.push(s.to_owned());
                }
            }
        }
    }
    paths
}

fn format_utc_day(ts_ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms as i64)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".into())
}
