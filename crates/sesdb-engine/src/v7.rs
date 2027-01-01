//! Read-only v7 adapters. TEMP views are per connection, never stored in L2.
use crate::index::{decompress_event_block, sql_ref_to_id};
use rusqlite::{functions::FunctionFlags, types::ValueRef, Connection};
use serde_json::{json, Value};
pub(crate) fn is_v7(db: &Connection) -> bool {
    db.query_row(
        "SELECT schema_version FROM meta WHERE singleton=1",
        [],
        |r| r.get::<_, i64>(0),
    )
    .is_ok_and(|v| v >= 7)
}

pub(crate) fn install(db: &Connection) -> rusqlite::Result<()> {
    let mut cached = None;
    let mut slots = Vec::new();
    db.create_scalar_function(
        "sesdb_event",
        8,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        move |ctx| {
            let Some(id) = ctx.get::<Option<i64>>(0)? else {
                return Ok(match ctx.get_raw(7) {
                    ValueRef::Blob(b) | ValueRef::Text(b) => {
                        String::from_utf8_lossy(b).into_owned()
                    }
                    _ => "{}".into(),
                });
            };
            if cached != Some(id) {
                slots = decompress_event_block(
                    ctx.get_raw(1)
                        .as_blob()
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                )
                .ok_or(rusqlite::Error::InvalidQuery)?;
                cached = Some(id);
            }
            let (flags, bytes) = slots
                .get(ctx.get::<usize>(2)?)
                .ok_or(rusqlite::Error::InvalidQuery)?;
            let mut event: Value =
                serde_json::from_slice(bytes).map_err(|_| rusqlite::Error::InvalidQuery)?;
            if flags & 2 != 0 {
                event["eventId"] = json!(sql_ref_to_id(ctx.get_raw(3)));
            }
            if flags & 4 != 0 {
                event["sessionId"] = json!(sql_ref_to_id(ctx.get_raw(4)));
            }
            if flags & 8 != 0 {
                event["type"] = json!(ctx.get::<String>(5)?);
            }
            if flags & 16 != 0 {
                event["timestampMs"] = json!(ctx.get::<u64>(6)?);
            }
            Ok(event.to_string())
        },
    )?;
    db.execute_batch("CREATE TEMP VIEW sessions AS SELECT lower(hex(s.session_id)) session_id,s.native_session_id,(SELECT name FROM main.providers WHERE provider_id=s.provider_id) provider,s.project,s.title,s.event_count,s.first_seen_at,s.last_updated_at,s.active,s.session_pk,(SELECT model FROM main.session_usage u WHERE u.session_pk=s.session_pk) model,coalesce((SELECT input_tokens FROM main.session_usage u WHERE u.session_pk=s.session_pk),0) input_tokens,coalesce((SELECT output_tokens FROM main.session_usage u WHERE u.session_pk=s.session_pk),0) output_tokens,coalesce((SELECT cached_tokens FROM main.session_usage u WHERE u.session_pk=s.session_pk),0) cached_tokens,coalesce((SELECT reasoning_tokens FROM main.session_usage u WHERE u.session_pk=s.session_pk),0) reasoning_tokens,coalesce((SELECT duration_ms FROM main.session_usage u WHERE u.session_pk=s.session_pk),max(0,s.last_updated_at-s.first_seen_at)) duration_ms FROM main.sessions s;
 CREATE TEMP VIEW events AS SELECT e.seq,CASE typeof(e.event_id) WHEN 'blob' THEN lower(hex(e.event_id)) ELSE e.event_id END event_id,
 lower(hex(s.session_id)) session_id,s.native_session_id,(SELECT name FROM main.providers WHERE provider_id=e.provider_id) provider,(SELECT name FROM main.event_types WHERE type_id=e.event_type_id) event_type,e.ts_ms,
 sesdb_event(e.block_id,(SELECT zstd_data FROM main.event_blocks b WHERE b.block_id=e.block_id),e.block_slot,e.event_id,s.session_id,(SELECT name FROM main.event_types WHERE type_id=e.event_type_id),e.ts_ms,e.event_json) event_json,
 CASE typeof(e.evidence_seqs) WHEN 'integer' THEN json_array(e.evidence_seqs) ELSE coalesce(e.evidence_seqs,'[]') END evidence_seqs,
 e.search_text,e.active,s.session_pk FROM main.events e JOIN main.sessions s USING(session_pk);
 CREATE TEMP VIEW subagents AS SELECT lower(hex(s.session_id)) session_id,(SELECT name FROM main.providers WHERE provider_id=s.provider_id) provider,s.project,
 sub.session_pk,sub.subagent_id,sub.parent_subagent_id,sub.parent_tool_call_id,sub.agent_kind,sub.model,sub.title,sub.depth,sub.status,sub.started_at_ms,sub.ended_at_ms,sub.duration_ms,sub.turn_count,sub.event_count,sub.input_tokens,sub.output_tokens,sub.cached_tokens,sub.reasoning_tokens,sub.active
 FROM main.subagents sub JOIN main.sessions s USING(session_pk) WHERE sub.active=1 AND s.active=1;
 CREATE TEMP VIEW workflows AS SELECT lower(hex(s.session_id)) session_id,(SELECT name FROM main.providers WHERE provider_id=s.provider_id) provider,s.project,
 wf.session_pk,wf.workflow_id,wf.kind,wf.name,wf.trigger_source,wf.status,wf.started_at_ms,wf.ended_at_ms,wf.duration_ms,wf.step_count,wf.active
 FROM main.workflows wf JOIN main.sessions s USING(session_pk) WHERE wf.active=1 AND s.active=1;
 CREATE TEMP VIEW workflow_agents AS SELECT lower(hex(s.session_id)) session_id,(SELECT name FROM main.providers WHERE provider_id=s.provider_id) provider,s.project,
 wa.session_pk,wa.workflow_id,wa.agent_id,wa.parent_agent_id,wa.role,wa.ordinal,wa.model,wa.status,wa.duration_ms,wa.input_tokens,wa.output_tokens,wa.active
 FROM main.workflow_agents wa JOIN main.sessions s USING(session_pk) WHERE wa.active=1 AND s.active=1;
 CREATE TEMP VIEW insights AS SELECT memory_id insight_id,revision,status state,content,scope_json,evidence_seqs,updated_at_ms FROM main.memories WHERE status='approved';
 CREATE TEMP VIEW lineage AS SELECT event_id edge_id,session_id,ts_ms,event_type,event_json FROM temp.events WHERE active=1 AND event_type IN ('session.forked','session.resumed','session.handoff','subagent.started');")?;
    for (name, prefix, field, key) in [
        ("turns", "turn", "turnId", "turn_id"),
        ("messages", "message", "messageId", "message_id"),
        ("tools", "tool", "toolCallId", "tool_call_id"),
        ("approvals", "approval", "approvalId", "approval_id"),
        ("artifacts", "artifact", "artifactId", "artifact_id"),
    ] {
        let run = if name == "turns" {
            "json_extract(event_json,'$.correlation.runId') run_id,"
        } else {
            ""
        };
        db.execute_batch(&format!("CREATE TEMP VIEW {name} AS SELECT session_id,{run}json_extract(event_json,'$.correlation.{field}') {key},ts_ms,event_type,event_json FROM temp.events WHERE active=1 AND event_type LIKE '{prefix}.%';"))?;
    }
    Ok(())
}
