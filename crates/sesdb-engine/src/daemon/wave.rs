use super::*;
use crate::{c1_routes as c1, k2_routes as k2};

pub(super) fn router(state: AppState) -> Router {
    let reads = state.reads.clone();
    let key = state.token.as_bytes().to_vec();
    let k2 = k2::daemon_router(Arc::new(move || {
        let p = reads.snapshot();
        k2::K2LocalState::new(
            p.pool.clone(),
            key.clone(),
            hex::encode(Sha256::digest(
                serde_json::to_vec(&p.config.policy).unwrap_or_default(),
            )),
        )
    }));
    Router::new()
        .route("/v1/providers/detect", get(detect))
        .route("/v1/providers/all", get(all))
        .route(
            "/v1/providers/discover-all",
            get(discover_all).post(discover_all),
        )
        .route("/v1/providers/enable-batch", post(enable_batch))
        .route("/v1/import/file", post(import_file))
        .route("/v1/import/events", post(import_events))
        .route("/v1/recall", post(recall))
        .with_state(state.clone())
        .merge(k2)
        .route_layer(axum::middleware::from_fn_with_state(state, check_scope))
}
async fn check_scope(
    State(s): State<AppState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path();
    let scope = match path {
        "/v1/providers/enable-batch" => "settings:write",
        "/v1/import/events" | "/v1/import/file" => "index:write",
        "/v1/sql/sandbox" | "/v1/batch" => "sql:read",
        "/v1/memory/export-markdown" => "settings:write",
        _ => "query:read",
    };
    let who = match authorized(req.headers(), &s, false) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if !who.scopes.iter().any(|v| v == scope)
        || (s.reads.snapshot().config.policy.contains_key(&who.kind)
            && (path.starts_with("/v1/analytics/")
                || matches!(
                    path,
                    "/v1/sql/sandbox" | "/v1/batch" | "/v1/memory/export-markdown"
                )))
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "insufficient scope",
        );
    }
    next.run(req).await
}
async fn detect(
    State(s): State<AppState>,
    h: HeaderMap,
    Query(q): Query<c1::DetectQuery>,
) -> Response {
    if q.home.is_some() {
        if let Err(r) = authorized(&h, &s, true) {
            return r;
        }
    }
    blocking(move || Ok(c1::detect_providers_payload(q.home.as_deref()))).await
}
async fn all(State(s): State<AppState>) -> Json<Value> {
    Json(c1::list_config(
        &s.reads.snapshot().config,
        &provider_home(),
    ))
}
#[derive(Deserialize)]
struct Enable {
    #[serde(default)]
    reconcile: bool,
    #[serde(flatten)]
    request: c1::EnableBatchRequest,
}
async fn enable_batch(State(s): State<AppState>, Json(q): Json<Enable>) -> Response {
    blocking(move || {
        s.writes.call(move |w| {
            let mut r = json!(c1::enable_providers_batch(w, q.request, &provider_home())?);
            if q.reconcile {
                r["reconcile"] = w.reconcile(None)?;
                r["reconciled"] = json!(true);
            }
            Ok(r)
        })
    })
    .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileImport {
    #[serde(flatten)]
    request: c1::ImportFileRequest,
    session_id: Option<String>,
}
async fn import_file(State(s): State<AppState>, Json(q): Json<FileImport>) -> Response {
    blocking(move || {
        s.writes
            .call(move |w| c1::import_file_with_session(w, q.request, q.session_id))
    })
    .await
}

pub(super) fn empty_reason(db: &rusqlite::Connection, config: &Config) -> &'static str {
    if db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM main.events WHERE active=1)",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false)
    {
        "no_match"
    } else if config.providers.values().any(|v| v.enabled) {
        "index_empty"
    } else {
        "no_providers_enabled"
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Import {
    format: String,
    source_path: Option<String>,
    provider: Option<String>,
    project: Option<String>,
    session_id: Option<String>,
    native_session_id: Option<String>,
    raw_evidence: Option<Value>,
    events: Vec<Value>,
    #[serde(default)]
    dry_run: bool,
}
async fn import_events(State(s): State<AppState>, Json(q): Json<Import>) -> Response {
    blocking(move || s.writes.call(move |w| import(w, q))).await
}
fn import(w: &mut Writer, q: Import) -> Result<Value, String> {
    if q.format.trim().is_empty() || q.events.is_empty() || q.events.len() > 10000 {
        return Err("format and 1..10000 events required".into());
    }
    let source = q
        .source_path
        .unwrap_or_else(|| format!("import/{}", q.format));
    let mut ids = std::collections::BTreeSet::new();
    let mut seen = HashSet::new();
    let mut records = Vec::new();
    let mut providers = std::collections::BTreeSet::new();
    let mut duplicates = 0;
    let raw = q
        .raw_evidence
        .map(|v| {
            let text = v
                .as_str()
                .or_else(|| v["text"].as_str())
                .ok_or("rawEvidence must be text or {text}")?;
            if v["byteLength"]
                .as_u64()
                .is_some_and(|n| n != text.len() as u64)
            {
                return Err("rawEvidence length mismatch");
            }
            if v["sha256"].as_str().is_some_and(|s| {
                !s.eq_ignore_ascii_case(&hex::encode(Sha256::digest(text.as_bytes())))
            }) {
                return Err("rawEvidence digest mismatch");
            }
            Ok(text.as_bytes().to_vec())
        })
        .transpose()?;
    let first_seq = w.store.next_seq();
    let mut offset = 0;
    for mut event in q.events {
        if !event["type"].is_string() {
            return Err("canonical event type required".into());
        }
        let provider = q
            .provider
            .as_deref()
            .or_else(|| event["provider"].as_str())
            .or_else(|| event.pointer("/provenance/runtime").and_then(Value::as_str))
            .unwrap_or("import")
            .to_owned();
        let supplied = q
            .session_id
            .as_deref()
            .or_else(|| event["sessionId"].as_str());
        let native = q
            .native_session_id
            .as_deref()
            .or(supplied)
            .unwrap_or(&source)
            .to_owned();
        let sid = parse_id(supplied.unwrap_or(&native))
            .or_else(|_| parse_id(&canonical_session_id(&provider, &native)))?;
        ids.insert(sid.to_hex());
        let id = event["eventId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                hex::encode(Sha256::digest(json!([provider, native, event]).to_string()))
            });
        if w.imported(&id) || !seen.insert(id.clone()) {
            duplicates += 1;
            continue;
        }
        let ts = event["timestampMs"]
            .as_u64()
            .or_else(|| {
                event["timestamp"]
                    .as_str()
                    .and_then(usl_query::pushdown::parse_rfc3339_ms)
                    .and_then(|n| n.try_into().ok())
            })
            .unwrap_or(0);
        let bytes = raw
            .clone()
            .unwrap_or_else(|| event.to_string().into_bytes());
        let end = offset + bytes.len() as u64;
        if end > 64 * 1024 * 1024 {
            return Err("expanded evidence exceeds 64 MiB".into());
        }
        let digest = hex::encode(Sha256::digest(&bytes));
        let seq = w.store.next_seq() + records.len() as u64;
        let evidence = NativeEvidence {
            version: 1,
            provider: provider.clone(),
            source_path: source.clone(),
            source_generation: 1,
            byte_start: offset,
            byte_end: end,
            sha256: digest.clone(),
            raw: bytes,
        };
        records.push(Record::new(
            sid,
            KIND_EVIDENCE,
            ts,
            serde_json::to_vec(&evidence).map_err(|e| e.to_string())?,
        ));
        event["sessionId"] = json!(sid.to_hex());
        event["eventId"] = json!(id);
        event["timestampMs"] = json!(ts);
        if let Some(v) = &q.project {
            event["project"] = json!(v);
        }
        let body = CanonicalEventBody {
            version: 1,
            provider: provider.clone(),
            native_session_id: native,
            source_path: source.clone(),
            source_generation: 1,
            event_id: id.clone(),
            native_identity: id,
            entity_revision: 1,
            event,
            evidence: Some(
                json!({"sourcePath":source,"sourceDigest":digest,"byteStart":offset,"byteEnd":end}),
            ),
            evidence_seqs: vec![seq],
        };
        records.push(Record::new(
            sid,
            KIND_CANONICAL_EVENT,
            ts,
            serde_json::to_vec(&body).map_err(|e| e.to_string())?,
        ));
        providers.insert(provider);
        offset = end;
    }
    let count = records.len() / 2;
    for provider in providers {
        let sid = parse_id(&canonical_session_id(&provider, &source))?;
        let cp = SourceCheckpoint {
            version: 1,
            tracking: Some("detached".into()),
            provider,
            source_path: source.clone(),
            generation: 1,
            committed_offset: offset,
            snapshot_length: offset,
            chunks: vec![],
        };
        records.push(Record::new(
            sid,
            KIND_SOURCE_CHECKPOINT,
            now_ms(),
            serde_json::to_vec(&cp).map_err(|e| e.to_string())?,
        ));
    }
    if !q.dry_run && !records.is_empty() {
        w.append_project(records)?;
    }
    Ok(
        json!({"ok":true,"dryRun":q.dry_run,"format":q.format,"sessionIds":ids,"importedEvents":if q.dry_run{0}else{count},"skippedDuplicates":duplicates,"evidenceSeq":if !q.dry_run&&count!=0{Some(first_seq)}else{None},"asOfSeq":w.store.next_seq(),"generation":w.sidecar.status(w.store.next_seq(),w.degraded).generation.to_string()}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recall {
    query: String,
    #[serde(default)]
    exact: bool,
    provider: Option<String>,
    project: Option<String>,
    session_id: Option<String>,
    from_ms: Option<u64>,
    to_ms: Option<u64>,
    exclude_session_id: Option<String>,
    invoking_nonce: Option<String>,
    freshness: Option<ReadFreshness>,
    cursor: Option<String>,
    limit: Option<usize>,
    max_hits_per_session: Option<usize>,
    max_snippet_chars: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadFreshness {
    kind: String,
    timeout_ms: Option<u64>,
}
async fn recall(State(s): State<AppState>, h: HeaderMap, Json(q): Json<Recall>) -> Response {
    let principal = match authorized(&h, &s, false) {
        Ok(p) => p,
        Err(r) => return r,
    };
    if q.query.trim().is_empty() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_parameter",
            "query required",
        );
    }
    if let Some(f) = &q.freshness {
        if let Err(e) = wait_for_index(&s, &f.kind, f.timeout_ms).await {
            return e;
        }
    }
    blocking(move || recall_snapshot(s, principal, q)).await
}

/// Prefer an original message field. The index also includes metadata such
/// as project and provider, which must never be appended to the preview.
fn recall_snippet(
    row: &Value,
    terms: &[String],
    limit: usize,
) -> (&'static str, String, Vec<Value>) {
    use usl_query::pushdown::{normalize, normalize_with_offsets};
    let mut best = ("payload", String::new(), 0);
    for (path, value) in [
        (
            "payload.message.content",
            row.pointer("/payload/message/content"),
        ),
        (
            "payload.entry.message.content",
            row.pointer("/payload/entry/message/content"),
        ),
        ("payload.text", row.pointer("/payload/text")),
        ("text", row.get("text")),
        ("content", row.get("content")),
        ("message.content", row.pointer("/message/content")),
        ("payload", row.get("payload")),
    ] {
        let Some(value) = value else { continue };
        let text = crate::index::bounded_original_text(value);
        if text.is_empty() {
            continue;
        }
        let folded = normalize(&text);
        let count = terms.iter().filter(|t| folded.contains(t.as_str())).count();
        if best.1.is_empty() || count > best.2 {
            best = (path, text, count);
        }
        if count == terms.len() {
            break;
        }
    }
    let (path, text, _) = best;
    let (folded, offsets) = normalize_with_offsets(&text);
    let first = terms.iter().filter_map(|t| folded.find(t)).min();
    let original: Vec<_> = text.encode_utf16().collect();
    let mut left = first.map_or(0, |i| offsets[i].0.saturating_sub(limit / 4));
    let low_surrogate = |i| matches!(original.get(i), Some(0xdc00..=0xdfff));
    if low_surrogate(left) {
        left += 1;
    }
    let mut right = (left + limit).min(original.len());
    if low_surrogate(right) {
        right -= 1;
    }
    let snippet = String::from_utf16(&original[left..right]).expect("whole Unicode scalars");
    let mut spans = std::collections::BTreeSet::new();
    for term in terms {
        for (i, m) in folded.match_indices(term) {
            // Reordered combining marks can give non-monotone source offsets.
            let matched = &offsets[i..i + m.len()];
            let start = matched.iter().map(|r| r.0).min().unwrap();
            let end = matched.iter().map(|r| r.1).max().unwrap();
            if start >= left && end <= right {
                spans.insert((start - left, end - left));
            }
        }
    }
    let spans = spans
        .into_iter()
        .map(|(start, end)| json!({ "start": start, "end": end }))
        .collect();
    (path, snippet, spans)
}

// Both the declaration and the live evidence links must be compatible.
// A missing key leaves that dimension unrestricted.
fn memory_scope_matches(scope: &Value, filters: &QueryFilters) -> bool {
    [
        ("provider", filters.provider.as_deref()),
        ("project", filters.project.as_deref()),
        ("sessionId", filters.session_id.as_deref()),
        ("session_id", filters.session_id.as_deref()),
    ]
    .into_iter()
    .all(|(key, filter)| match (scope.get(key), filter) {
        (Some(value), Some(expected)) => value.as_str() == Some(expected),
        _ => true,
    })
}

fn recall_snapshot(
    state: AppState,
    who: AuthorizationPrincipal,
    q: Recall,
) -> Result<Value, String> {
    use crate::analytics::{resolve_invoking_sessions, SelfFilter};
    use usl_query::pushdown::{normalize, search_terms};
    let p = state.reads.snapshot();
    let db = p.pool.acquire()?;
    let (generation, built) = db
        .query_row(
            "SELECT generation,built_through_seq FROM meta WHERE singleton=1",
            [],
            |r| Ok((r.get::<_, u64>(0)?, r.get::<_, u64>(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let mut query = json!({"text":q.query,"mode":if q.exact{"exact"}else{"all"}});
    for (name, value) in [
        ("provider", &q.provider),
        ("project", &q.project),
        ("sessionId", &q.session_id),
        ("excludeSessionId", &q.exclude_session_id),
    ] {
        if let Some(v) = value {
            query[name] = json!(v);
        }
    }
    let exclude = resolve_invoking_sessions(
        &db,
        &SelfFilter {
            invoking_session_id: q.exclude_session_id,
            invoking_nonce: q.invoking_nonce.clone(),
            exclude_self: true,
        },
    )?;
    let limit = q.limit.unwrap_or(10).clamp(1, 100);
    let per = q.max_hits_per_session.unwrap_or(3).clamp(1, 20);
    let chars = q.max_snippet_chars.unwrap_or(320).clamp(1, 4096);
    let filters = checked_filters(q.provider, q.project, q.session_id, q.from_ms, q.to_ms)?;
    let rule = p.config.policy.get(&who.kind);
    let terms = search_terms(&q.query, q.exact)
        .into_iter()
        .map(|(s, _)| s)
        .collect::<Vec<_>>();
    let mut sessions: Vec<Value> = Vec::new();
    let mut positions = BTreeMap::<String, usize>::new();
    let mut cursor = q.cursor;
    let mut omitted = 0;
    let diagnostics = loop {
        let mut req = compatibility_query(
            "events",
            Some(q.query.clone()),
            &filters,
            (limit * per).clamp(64, 1000),
            cursor,
        )?;
        req.exact = q.exact;
        let result = execute_scoped(
            req,
            &db,
            ExecutionContext {
                secret: state.token.as_bytes(),
                authorization_hash: &who.id,
                generation,
                built_through_seq: built,
                committed_seq: built,
                now_ms: now_ms(),
            },
            false,
            rule,
            false,
        )
        .map_err(|e| e.to_string())?;
        for row in result["rows"].as_array().into_iter().flatten() {
            let Some(id) = row["sessionId"].as_str() else {
                continue;
            };
            if exclude.contains(id) {
                continue;
            }
            let pos = if let Some(idx) = positions.get(id) {
                *idx
            } else {
                if sessions.len() >= limit {
                    omitted += 1;
                    continue;
                }
                let (title, ts) = db
                    .prepare_cached(
                        "SELECT title,last_updated_at FROM main.sessions WHERE lower(hex(session_id))=lower(hex(?1))",
                    )
                    .map_err(|e| e.to_string())?
                    .query_row([hex::decode(id).map_err(|e| e.to_string())?], |r| {
                        Ok((r.get::<_, Option<String>>(0)?, r.get::<_, u64>(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                let idx = sessions.len();
                positions.insert(id.into(), idx);
                sessions.push(json!({"sessionId":id,"provider":row["provider"],"project":row["project"],"title":title,"lastUpdatedAtMs":ts,"hits":[]}));
                idx
            };
            let hits = sessions[pos]["hits"].as_array_mut().unwrap();
            if hits.len() >= per {
                omitted += 1;
                continue;
            }
            let (field, snippet, spans) = recall_snippet(row, &terms, chars);
            hits.push(json!({"eventId":row["eventId"],"seq":row["globalSeq"],"timestampMs":row["timestampMs"],"fieldPath":field,"snippet":snippet,"spans":spans,"evidenceSeqs":row["evidenceSeqs"]}));
        }
        cursor = result["nextCursor"].as_str().map(String::from);
        if cursor.is_none() || sessions.len() >= limit {
            break result["diagnostics"].clone();
        }
    };
    let mut memories = vec![];
    let mut stmt=db.prepare("SELECT memory_id,content,scope_json,evidence_seqs,revision,updated_at_ms FROM memories WHERE status='approved' ORDER BY updated_at_ms DESC").map_err(|e|e.to_string())?;
    let rows=stmt.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"content":r.get::<_,String>(1)?,"scope":serde_json::from_str::<Value>(&r.get::<_,String>(2)?).unwrap_or_default(),"evidenceSeqs":serde_json::from_str::<Value>(&r.get::<_,String>(3)?).unwrap_or_default(),"revision":r.get::<_,u64>(4)?,"updatedAt":r.get::<_,u64>(5)?,"state":"approved","status":"approved"}))).map_err(|e|e.to_string())?;
    for row in rows {
        let memory = row.map_err(|e| e.to_string())?;
        let scope = &memory["scope"];
        if !memory_scope_matches(scope, &filters)
            || ["sessionId", "session_id"]
                .iter()
                .any(|key| scope[*key].as_str().is_some_and(|id| exclude.contains(id)))
        {
            continue;
        }
        let content = normalize(memory["content"].as_str().unwrap_or_default());
        if !terms.iter().all(|t| content.contains(t))
            || rule.is_some_and(|r| !policy_allows(&memory, r))
            || q.invoking_nonce
                .as_ref()
                .is_some_and(|n| !n.is_empty() && content.contains(&normalize(n)))
        {
            continue;
        }
        let mut allowed = memory["evidenceSeqs"]
            .as_array()
            .is_some_and(|seqs| !seqs.is_empty());
        for seq in memory["evidenceSeqs"].as_array().into_iter().flatten() {
            let Some(n) = seq.as_u64() else {
                allowed = false;
                break;
            };
            // Count only live evidence in the same SQL read transaction as the hits.
            // Single evidence is stored directly, multiple evidence uses the link table.
            let mut stmt=db.prepare_cached("SELECT lower(hex(s.session_id)) FROM main.events e
                JOIN main.sessions s ON s.session_pk=e.session_pk
                JOIN main.providers p ON p.provider_id=e.provider_id
                WHERE e.active=1 AND (e.evidence_seqs=?1 OR e.seq IN (SELECT event_seq FROM event_evidence WHERE evidence_seq=?1))
                AND (?2 IS NULL OR p.name=?2) AND (?3 IS NULL OR s.project=?3)
                AND (?4 IS NULL OR lower(hex(s.session_id))=?4)
                AND (?5 IS NULL OR e.ts_ms>=?5) AND (?6 IS NULL OR e.ts_ms<?6)").map_err(|e|e.to_string())?;
            let mut links = stmt
                .query(rusqlite::params![
                    n,
                    filters.provider,
                    filters.project,
                    filters.session_id,
                    filters.from_ms,
                    filters.to_ms
                ])
                .map_err(|e| e.to_string())?;
            let mut active = false;
            while let Some(link) = links.next().map_err(|e| e.to_string())? {
                let sid: String = link.get(0).map_err(|e| e.to_string())?;
                if exclude.contains(&sid) {
                    allowed = false;
                    break;
                }
                active = true;
            }
            if !active || !allowed {
                allowed = false;
                break;
            }
        }
        if allowed {
            memories.push(memory);
        }
        if memories.len() >= limit {
            break;
        }
    }
    let mut response = json!({"ok":true,"apiVersion":"sesdb.recall/v1","query":query,"asOf":{"generation":generation.to_string(),"builtThroughSeq":built,"committedSeq":p.log.next_seq.max(built)},"truncated":omitted>0||cursor.is_some(),"omitted":omitted,"nextCursor":cursor,"partial":diagnostics["partial"],"sessions":sessions,"memories":memories,"diagnostics":diagnostics,"nextActions":[]});
    if sessions.is_empty() && memories.is_empty() {
        response["emptyReason"] = json!(empty_reason(&db, &p.config));
    }
    Ok(response)
}
