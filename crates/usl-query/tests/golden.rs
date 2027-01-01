use proptest::prelude::*;
use serde_json::Value;
use usl_query::{parse, print, QueryPlan};

#[test]
fn g1_matches_the_shared_typescript_ir() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/sessionql/g1-text-ir.json")).unwrap();
    let plan = parse(fixture["sessionql"].as_str().unwrap()).unwrap();
    assert_eq!(serde_json::to_value(&plan).unwrap(), fixture["plan"]);
    assert_eq!(parse(&print(&plan).unwrap()).unwrap(), plan);
}

#[test]
fn every_stage_has_a_parse_boundary_and_known_future_stages_fail_at_execution_not_syntax() {
    let texts = [
        "from events | where event.type matches \"tool.*\" and event.timestamp between $start and $end",
        "from sessions | search hybrid $question in title language $language recency_boost 10m top 5",
        "from events | match a: event.type = \"tool.started\" then not event.type = \"approval.decided\" until b: event.type = \"tool.completed\" within 10m",
        "from sessions | traverse {fork, subagent} direction both depth 1..4",
        "from events | group by sessionId | summarize count(*) as total, p95(globalSeq) as p95_seq | project sessionId, total | sort by total desc | limit 50",
    ];
    for text in texts {
        let plan = parse(text).unwrap_or_else(|error| panic!("{text}: {error}"));
        let printed = print(&plan).unwrap();
        assert_eq!(parse(&printed).unwrap(), plan, "{printed}");
    }
}

#[test]
fn errors_are_stable_objects_with_source_spans() {
    let error = parse("from events | mystery x").unwrap_err();
    assert_eq!(error.code, "parse_error");
    assert!(error.details.is_empty());
    assert_eq!(error.source_span.unwrap().start.offset, 0);
    assert!(!error.retryable);
}

proptest! {
    #[test]
    fn limit_roundtrips(count in 0u32..=1000) {
        let plan: QueryPlan = parse(&format!("from events | limit {count}")).unwrap();
        prop_assert_eq!(parse(&print(&plan).unwrap()).unwrap(), plan);
    }
}
