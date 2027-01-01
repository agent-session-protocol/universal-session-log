//! SessionQL 1.0 contract layer. It contains no storage or authorization code.

pub mod pushdown;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Position {
    pub offset: usize,
    pub line: usize,
    pub column: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSpan {
    pub start: Position,
    pub end: Position,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryError {
    pub code: String,
    pub message: String,
    pub details: serde_json::Map<String, JsonValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_span: Option<SourceSpan>,
    pub retryable: bool,
}
impl QueryError {
    fn parse(message: impl Into<String>) -> Self {
        Self {
            code: "parse_error".into(),
            message: message.into(),
            details: Default::default(),
            source_span: None,
            retryable: false,
        }
    }
    fn unsupported(message: impl Into<String>) -> Self {
        Self {
            code: "unsupported_capability".into(),
            message: message.into(),
            details: Default::default(),
            source_span: None,
            retryable: false,
        }
    }
    fn type_error(message: impl Into<String>) -> Self {
        Self {
            code: "type_error".into(),
            message: message.into(),
            details: Default::default(),
            source_span: None,
            retryable: false,
        }
    }
}
impl fmt::Display for QueryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for QueryError {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParameterType {
    String,
    Number,
    Boolean,
    Timestamp,
    Duration,
    #[serde(rename = "string[]")]
    StringArray,
    #[serde(rename = "number[]")]
    NumberArray,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParameterDecl {
    pub name: String,
    #[serde(rename = "type")]
    pub parameter_type: ParameterType,
    pub required: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Value {
    Literal {
        value: JsonValue,
        #[serde(skip_serializing_if = "Option::is_none")]
        value_type: Option<String>,
    },
    Parameter {
        name: String,
    },
    Field {
        path: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Expression {
    Compare {
        operator: String,
        left: Value,
        right: Value,
    },
    In {
        #[serde(default, skip_serializing_if = "is_false")]
        negated: bool,
        left: Value,
        right: Value,
    },
    Null {
        #[serde(default, skip_serializing_if = "is_false")]
        negated: bool,
        value: Value,
    },
    Matches {
        value: Value,
        pattern: Value,
    },
    Between {
        value: Value,
        start: Value,
        end: Value,
    },
    Not {
        item: Box<Expression>,
    },
    And {
        items: Vec<Expression>,
    },
    Or {
        items: Vec<Expression>,
    },
}
fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum PatternTerm {
    Event {
        relation: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        bind: Option<String>,
        predicate: Expression,
    },
    AbsenceUntil {
        relation: String,
        predicate: Expression,
        until: BoundPredicate,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoundPredicate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bind: Option<String>,
    pub predicate: Expression,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pattern {
    pub partition_by: Vec<String>,
    pub terms: Vec<PatternTerm>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub within: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Aggregate {
    pub function: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    #[serde(rename = "as")]
    pub alias: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Projection {
    Field {
        path: String,
        #[serde(rename = "as", skip_serializing_if = "Option::is_none")]
        alias: Option<String>,
    },
    Aggregate {
        name: String,
        #[serde(rename = "as", skip_serializing_if = "Option::is_none")]
        alias: Option<String>,
    },
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SortKey {
    pub field: String,
    pub direction: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Stage {
    Where {
        expression: Expression,
    },
    Search {
        kind: String,
        query: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        fields: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        language: Option<Value>,
        hits_per_session: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        recency_boost: Option<String>,
    },
    Match {
        pattern: Pattern,
    },
    Traverse {
        edges: Vec<String>,
        direction: String,
        min_depth: u32,
        max_depth: u32,
    },
    Group {
        keys: Vec<String>,
    },
    Summarize {
        values: Vec<Aggregate>,
    },
    Project {
        fields: Vec<Projection>,
    },
    Sort {
        keys: Vec<SortKey>,
    },
    Limit {
        count: u32,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AspVersion {
    pub event_schema: String,
    pub projection: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryPlan {
    pub ir_version: String,
    pub asp: AspVersion,
    pub source: String,
    pub stages: Vec<Stage>,
    pub parameters: Vec<ParameterDecl>,
    pub mode: String,
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Word(String),
    String(String),
    Number(f64),
    Temporal(String, String),
    Parameter(String),
    Operator(String),
    Punct(char),
}

fn pipeline(input: &str) -> Result<Vec<String>, QueryError> {
    let mut out = vec![];
    let mut current = String::new();
    let mut quote = false;
    let mut escape = false;
    let mut comment = false;
    for c in input.chars() {
        if comment {
            if c == '\n' {
                comment = false;
                current.push(' ');
            }
            continue;
        }
        if quote {
            current.push(c);
            if escape {
                escape = false
            } else if c == '\\' {
                escape = true
            } else if c == '"' {
                quote = false
            };
            continue;
        }
        if c == '#' {
            comment = true
        } else if c == '"' {
            quote = true;
            current.push(c)
        } else if c == '|' {
            out.push(current.trim().to_owned());
            current.clear()
        } else {
            current.push(c)
        }
    }
    if quote {
        return Err(QueryError::parse("unterminated string literal"));
    }
    out.push(current.trim().to_owned());
    Ok(out.into_iter().filter(|s| !s.is_empty()).collect())
}
fn tokens(input: &str) -> Result<Vec<Token>, QueryError> {
    let b = input.as_bytes();
    let mut i = 0;
    let mut out = vec![];
    while i < b.len() {
        if b[i].is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b[i] == b'"' {
            let start = i;
            i += 1;
            let mut esc = false;
            while i < b.len() {
                if esc {
                    esc = false
                } else if b[i] == b'\\' {
                    esc = true
                } else if b[i] == b'"' {
                    break;
                }
                i += 1
            }
            if i == b.len() {
                return Err(QueryError::parse("unterminated string literal"));
            }
            let s: String = serde_json::from_str(&input[start..=i])
                .map_err(|_| QueryError::parse("invalid string escape"))?;
            out.push(Token::String(s));
            i += 1;
            continue;
        }
        if b[i] == b'$' {
            i += 1;
            let s = i;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                i += 1
            }
            if s == i {
                return Err(QueryError::parse("invalid parameter"));
            }
            out.push(Token::Parameter(input[s..i].into()));
            continue;
        }
        if b[i].is_ascii_digit() {
            let end = input[i..]
                .find(|c: char| c.is_ascii_whitespace() || "[],(){}=!<>".contains(c))
                .map(|v| i + v)
                .unwrap_or(b.len());
            let candidate = &input[i..end];
            let duration_unit = ["ms", "s", "m", "h", "d"]
                .iter()
                .find(|unit| candidate.ends_with(**unit));
            if duration_unit.is_some_and(|unit| {
                candidate[..candidate.len() - unit.len()]
                    .bytes()
                    .all(|v| v.is_ascii_digit())
            }) {
                out.push(Token::Temporal(candidate.into(), "duration".into()));
                i = end;
                continue;
            }
            if candidate.len() >= 20
                && candidate.as_bytes().get(4) == Some(&b'-')
                && candidate.contains('T')
                && (candidate.ends_with('Z')
                    || candidate.rfind(['+', '-']).is_some_and(|at| at > 10))
            {
                out.push(Token::Temporal(candidate.into(), "timestamp".into()));
                i = end;
                continue;
            }
        }
        if b[i].is_ascii_digit() || b[i] == b'-' {
            let s = i;
            i += 1;
            while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'.') {
                i += 1
            }
            let n = input[s..i]
                .parse()
                .map_err(|_| QueryError::parse("invalid number"))?;
            out.push(Token::Number(n));
            continue;
        }
        if b"[](),{}:*".contains(&b[i]) {
            out.push(Token::Punct(b[i] as char));
            i += 1;
            continue;
        }
        if b"=!<>".contains(&b[i]) {
            let s = i;
            i += 1;
            if i < b.len() && b[i] == b'=' {
                i += 1
            }
            out.push(Token::Operator(input[s..i].into()));
            continue;
        }
        if b[i].is_ascii_alphabetic() || b[i] == b'_' {
            let s = i;
            i += 1;
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b"_.-".contains(&b[i])) {
                i += 1
            }
            out.push(Token::Word(input[s..i].into()));
            continue;
        }
        return Err(QueryError::parse(format!(
            "unexpected character: {}",
            b[i] as char
        )));
    }
    Ok(out)
}

struct ExprParser {
    t: Vec<Token>,
    i: usize,
}
impl ExprParser {
    fn peek_word(&self, w: &str) -> bool {
        matches!(self.t.get(self.i),Some(Token::Word(v)) if v.eq_ignore_ascii_case(w))
    }
    fn take(&mut self) -> Result<Token, QueryError> {
        let v = self
            .t
            .get(self.i)
            .cloned()
            .ok_or_else(|| QueryError::parse("unexpected end of expression"))?;
        self.i += 1;
        Ok(v)
    }
    fn parse(&mut self) -> Result<Expression, QueryError> {
        self.or()
    }
    fn or(&mut self) -> Result<Expression, QueryError> {
        let mut v = vec![self.and()?];
        while self.peek_word("or") {
            self.i += 1;
            v.push(self.and()?)
        }
        Ok(if v.len() == 1 {
            v.remove(0)
        } else {
            Expression::Or { items: v }
        })
    }
    fn and(&mut self) -> Result<Expression, QueryError> {
        let mut v = vec![self.unary()?];
        while self.peek_word("and") {
            self.i += 1;
            v.push(self.unary()?)
        }
        Ok(if v.len() == 1 {
            v.remove(0)
        } else {
            Expression::And { items: v }
        })
    }
    fn unary(&mut self) -> Result<Expression, QueryError> {
        if self.peek_word("not") {
            self.i += 1;
            return Ok(Expression::Not {
                item: Box::new(self.unary()?),
            });
        }
        if matches!(self.t.get(self.i), Some(Token::Punct('('))) {
            self.i += 1;
            let e = self.parse()?;
            if !matches!(self.take()?, Token::Punct(')')) {
                return Err(QueryError::parse("expected )"));
            }
            return Ok(e);
        }
        let left = self.value()?;
        if self.peek_word("is") {
            self.i += 1;
            let neg = self.peek_word("not");
            if neg {
                self.i += 1
            }
            if !self.peek_word("null") {
                return Err(QueryError::parse("expected null"));
            }
            self.i += 1;
            return Ok(Expression::Null {
                negated: neg,
                value: left,
            });
        }
        let neg = self.peek_word("not");
        if neg {
            self.i += 1
        }
        if self.peek_word("in") {
            self.i += 1;
            return Ok(Expression::In {
                negated: neg,
                left,
                right: self.value()?,
            });
        }
        if neg {
            return Err(QueryError::parse("expected in after not"));
        }
        if self.peek_word("matches") {
            self.i += 1;
            return Ok(Expression::Matches {
                value: left,
                pattern: self.value()?,
            });
        }
        if self.peek_word("between") {
            self.i += 1;
            let start = self.value()?;
            if !self.peek_word("and") {
                return Err(QueryError::parse("expected and"));
            }
            self.i += 1;
            return Ok(Expression::Between {
                value: left,
                start,
                end: self.value()?,
            });
        }
        let Token::Operator(op) = self.take()? else {
            return Err(QueryError::parse("expected comparison operator"));
        };
        if !["=", "!=", "<", "<=", ">", ">="].contains(&op.as_str()) {
            return Err(QueryError::parse("invalid comparison operator"));
        }
        Ok(Expression::Compare {
            operator: op,
            left,
            right: self.value()?,
        })
    }
    fn value(&mut self) -> Result<Value, QueryError> {
        match self.take()? {
            Token::String(v) => Ok(Value::Literal {
                value: v.into(),
                value_type: None,
            }),
            Token::Number(v) => Ok(Value::Literal {
                value: serde_json::Number::from_f64(v)
                    .map(JsonValue::Number)
                    .ok_or_else(|| QueryError::parse("invalid number"))?,
                value_type: None,
            }),
            Token::Temporal(value, value_type) => Ok(Value::Literal {
                value: JsonValue::String(value),
                value_type: Some(value_type),
            }),
            Token::Parameter(name) => Ok(Value::Parameter { name }),
            Token::Word(v) if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false") => {
                Ok(Value::Literal {
                    value: JsonValue::Bool(v.eq_ignore_ascii_case("true")),
                    value_type: None,
                })
            }
            Token::Word(v) if v.eq_ignore_ascii_case("null") => Ok(Value::Literal {
                value: JsonValue::Null,
                value_type: None,
            }),
            Token::Word(path) => Ok(Value::Field { path }),
            Token::Punct('[') => {
                let mut a = vec![];
                while !matches!(self.t.get(self.i), Some(Token::Punct(']'))) {
                    let Value::Literal { value, .. } = self.value()? else {
                        return Err(QueryError::parse("arrays contain literals only"));
                    };
                    a.push(value);
                    if matches!(self.t.get(self.i), Some(Token::Punct(','))) {
                        self.i += 1
                    } else {
                        break;
                    }
                }
                if !matches!(self.take()?, Token::Punct(']')) {
                    return Err(QueryError::parse("expected ]"));
                }
                Ok(Value::Literal {
                    value: JsonValue::Array(a),
                    value_type: None,
                })
            }
            _ => Err(QueryError::parse("expected value")),
        }
    }
}
fn expression(s: &str) -> Result<Expression, QueryError> {
    let mut p = ExprParser {
        t: tokens(s)?,
        i: 0,
    };
    let v = p.parse()?;
    if p.i != p.t.len() {
        return Err(QueryError::parse("unexpected tokens after expression"));
    }
    Ok(v)
}
fn list(s: &str) -> Result<Vec<String>, QueryError> {
    s.split(',')
        .map(|v| {
            let v = v.trim();
            if v.is_empty()
                || !v.bytes().enumerate().all(|(i, c)| {
                    c.is_ascii_alphanumeric() || c == b'_' || c == b'.' || c == b'-' && i > 0
                })
            {
                Err(QueryError::parse(format!("invalid field: {v}")))
            } else {
                Ok(v.into())
            }
        })
        .collect()
}
fn projection_list(s: &str) -> Result<Vec<Projection>, QueryError> {
    s.split(',')
        .map(|item| {
            let mut parts = item.split_whitespace();
            let name = parts
                .next()
                .ok_or_else(|| QueryError::parse("empty projection"))?
                .to_owned();
            let alias = match parts.next() {
                None => None,
                Some(v) if v.eq_ignore_ascii_case("as") => Some(
                    parts
                        .next()
                        .ok_or_else(|| QueryError::parse("projection alias is missing"))?
                        .to_owned(),
                ),
                _ => return Err(QueryError::parse("invalid projection")),
            };
            if parts.next().is_some() {
                return Err(QueryError::parse("invalid projection"));
            }
            Ok(Projection::Field { path: name, alias })
        })
        .collect()
}
fn aggregate_list(s: &str) -> Result<Vec<Aggregate>, QueryError> {
    s.split(',')
        .map(|item| {
            let item = item.trim();
            let open = item
                .find('(')
                .ok_or_else(|| QueryError::parse("aggregate is missing ("))?;
            let close = item[open + 1..]
                .find(')')
                .map(|v| v + open + 1)
                .ok_or_else(|| QueryError::parse("aggregate is missing )"))?;
            let function = item[..open].trim().to_ascii_lowercase();
            if ![
                "count",
                "count_distinct",
                "min",
                "max",
                "sum",
                "avg",
                "p50",
                "p95",
            ]
            .contains(&function.as_str())
            {
                return Err(QueryError::parse("unknown aggregate"));
            }
            let raw = item[open + 1..close].trim();
            let rest = item[close + 1..].trim();
            let alias = rest
                .strip_prefix("as ")
                .ok_or_else(|| QueryError::parse("aggregate alias is required"))?
                .trim();
            if alias.is_empty() {
                return Err(QueryError::parse("aggregate alias is required"));
            }
            Ok(Aggregate {
                function,
                field: if raw == "*" { None } else { Some(raw.into()) },
                alias: alias.into(),
            })
        })
        .collect()
}
fn search_stage(s: &str) -> Result<Stage, QueryError> {
    let t = tokens(s)?;
    let Some(Token::Word(kind)) = t.first() else {
        return Err(QueryError::parse("search kind is missing"));
    };
    if !["text", "semantic", "hybrid"].contains(&kind.as_str()) {
        return Err(QueryError::parse("unknown search kind"));
    }
    let mut parser = ExprParser {
        t: t[1..].to_vec(),
        i: 0,
    };
    let query = parser.value()?;
    let mut fields = None;
    let mut language = None;
    let mut hits = 3;
    let mut recency = None;
    while parser.i < parser.t.len() {
        let Token::Word(option) = parser.take()? else {
            return Err(QueryError::parse("invalid search option"));
        };
        match option.as_str() {
            "language" => language = Some(parser.value()?),
            "top" => {
                let Token::Number(n) = parser.take()? else {
                    return Err(QueryError::parse("top requires an integer"));
                };
                hits = n as u32;
                if n.fract() != 0.0 || hits == 0 || hits > 20 {
                    return Err(QueryError::unsupported("search top is outside 1..20"));
                }
            }
            "recency_boost" => {
                let Token::Temporal(value, kind) = parser.take()? else {
                    return Err(QueryError::parse("recency_boost requires a duration"));
                };
                if kind != "duration" {
                    return Err(QueryError::parse("recency_boost requires a duration"));
                }
                recency = Some(value)
            }
            "in" => {
                let mut names = vec![];
                loop {
                    let Some(Token::Word(name)) = parser.t.get(parser.i).cloned() else {
                        break;
                    };
                    if ["language", "top", "recency_boost"].contains(&name.as_str()) {
                        break;
                    }
                    parser.i += 1;
                    names.push(name);
                    if matches!(parser.t.get(parser.i), Some(Token::Punct(','))) {
                        parser.i += 1
                    } else {
                        break;
                    }
                }
                if names.is_empty() {
                    return Err(QueryError::parse("search in requires fields"));
                }
                fields = Some(names)
            }
            _ => return Err(QueryError::parse("unknown search option")),
        }
    }
    Ok(Stage::Search {
        kind: kind.clone(),
        query,
        fields,
        language,
        hits_per_session: hits,
        recency_boost: recency,
    })
}
fn traverse_stage(s: &str) -> Result<Stage, QueryError> {
    let open = s
        .find('{')
        .ok_or_else(|| QueryError::parse("traverse requires an edge set"))?;
    let close = s
        .find('}')
        .ok_or_else(|| QueryError::parse("traverse edge set is not closed"))?;
    let edges = list(&s[open + 1..close])?;
    if edges
        .iter()
        .any(|v| !["fork", "resume", "handoff", "subagent"].contains(&v.as_str()))
    {
        return Err(QueryError::parse("unknown lineage edge"));
    }
    let mut direction = "out".to_owned();
    let mut min_depth = 1;
    let mut max_depth = 1;
    let mut p = s[close + 1..].split_whitespace();
    while let Some(option) = p.next() {
        match option {
            "direction" => {
                direction = p
                    .next()
                    .ok_or_else(|| QueryError::parse("missing direction"))?
                    .into();
                if !["out", "in", "both"].contains(&direction.as_str()) {
                    return Err(QueryError::parse("invalid direction"));
                }
            }
            "depth" => {
                let range = p.next().ok_or_else(|| QueryError::parse("missing depth"))?;
                let (a, b) = range
                    .split_once("..")
                    .ok_or_else(|| QueryError::parse("depth must be min..max"))?;
                min_depth = a.parse().map_err(|_| QueryError::parse("invalid depth"))?;
                max_depth = b.parse().map_err(|_| QueryError::parse("invalid depth"))?;
                if min_depth > max_depth || max_depth > 8 {
                    return Err(QueryError::unsupported(
                        "traverse depth exceeds supported bounds",
                    ));
                }
            }
            _ => return Err(QueryError::parse("unknown traverse option")),
        }
    }
    Ok(Stage::Traverse {
        edges,
        direction,
        min_depth,
        max_depth,
    })
}
fn bound_predicate(s: &str) -> Result<BoundPredicate, QueryError> {
    let trimmed = s.trim();
    let (bind, body) = if let Some(colon) = trimmed.find(':') {
        let candidate = trimmed[..colon].trim();
        if !candidate.is_empty() && !candidate.contains('.') && !candidate.contains(' ') {
            (Some(candidate.to_owned()), trimmed[colon + 1..].trim())
        } else {
            (None, trimmed)
        }
    } else {
        (None, trimmed)
    };
    Ok(BoundPredicate {
        bind,
        predicate: expression(body)?,
    })
}
fn pattern_stage(s: &str) -> Result<Stage, QueryError> {
    let mut partition_by = vec!["sessionId".into()];
    let mut body = s.trim();
    if let Some(rest) = body.strip_prefix("partition by ") {
        let boundary = rest
            .find(": ")
            .and_then(|colon| rest[..colon].rfind(' ').map(|space| space + 1))
            .or_else(|| rest.find(" event."))
            .ok_or_else(|| QueryError::parse("partition by must be followed by a pattern"))?;
        partition_by = list(rest[..boundary].trim())?;
        body = rest[boundary..].trim();
    }
    let (within, body) = if let Some(at) = body.rfind(" within ") {
        (Some(body[at + 8..].trim().to_owned()), body[..at].trim())
    } else {
        (None, body)
    };
    let mut segments = Vec::<(String, String)>::new();
    let mut remaining = body;
    let mut relation = "first".to_owned();
    loop {
        let next = remaining.find(" next ").map(|i| (i, "next", 6));
        let then = remaining.find(" then ").map(|i| (i, "then", 6));
        let found = match (next, then) {
            (Some(a), Some(b)) => Some(if a.0 < b.0 { a } else { b }),
            (a, None) => a,
            (None, b) => b,
        };
        if let Some((at, next_relation, width)) = found {
            segments.push((relation, remaining[..at].trim().into()));
            relation = next_relation.into();
            remaining = &remaining[at + width..];
        } else {
            segments.push((relation, remaining.trim().into()));
            break;
        }
    }
    let mut terms = vec![];
    for (relation, text) in segments {
        if let Some(rest) = text.strip_prefix("not ") {
            let (absence, until) = rest
                .split_once(" until ")
                .ok_or_else(|| QueryError::parse("absence must be closed by until"))?;
            if relation == "first" {
                return Err(QueryError::parse(
                    "absence requires a preceding positive term",
                ));
            }
            terms.push(PatternTerm::AbsenceUntil {
                relation,
                predicate: expression(absence)?,
                until: bound_predicate(until)?,
            });
        } else {
            let bound = bound_predicate(&text)?;
            terms.push(PatternTerm::Event {
                relation,
                bind: bound.bind,
                predicate: bound.predicate,
            });
        }
    }
    Ok(Stage::Match {
        pattern: Pattern {
            partition_by,
            terms,
            within,
        },
    })
}
fn collect_params_value(v: &Value, out: &mut BTreeSet<String>) {
    if let Value::Parameter { name } = v {
        out.insert(name.clone());
    }
}
fn collect_params_expr(e: &Expression, out: &mut BTreeSet<String>) {
    match e {
        Expression::Compare { left, right, .. } | Expression::In { left, right, .. } => {
            collect_params_value(left, out);
            collect_params_value(right, out)
        }
        Expression::Null { value, .. } => collect_params_value(value, out),
        Expression::Matches { value, pattern } => {
            collect_params_value(value, out);
            collect_params_value(pattern, out)
        }
        Expression::Between { value, start, end } => {
            collect_params_value(value, out);
            collect_params_value(start, out);
            collect_params_value(end, out)
        }
        Expression::Not { item } => collect_params_expr(item, out),
        Expression::And { items } | Expression::Or { items } => {
            for i in items {
                collect_params_expr(i, out)
            }
        }
    }
}
fn field_parameter_type(path: &str) -> ParameterType {
    if path == "seq"
        || path == "globalSeq"
        || ["Seq", "Count", "Index", "Ms", "Depth", "revision"]
            .iter()
            .any(|suffix| path.ends_with(suffix))
    {
        ParameterType::Number
    } else if ["timestamp", "Time", "At"]
        .iter()
        .any(|suffix| path.ends_with(suffix))
    {
        ParameterType::Timestamp
    } else {
        ParameterType::String
    }
}
fn infer_pair(
    left: &Value,
    right: &Value,
    array: bool,
    out: &mut BTreeMap<String, ParameterType>,
) -> Result<(), QueryError> {
    let pair = match (left, right) {
        (Value::Field { path }, Value::Parameter { name }) => Some((name, path)),
        (Value::Parameter { name }, Value::Field { path }) => Some((name, path)),
        _ => None,
    };
    if let Some((name, path)) = pair {
        let base = field_parameter_type(path);
        let kind = if array {
            match base {
                ParameterType::String => ParameterType::StringArray,
                ParameterType::Number => ParameterType::NumberArray,
                _ => {
                    return Err(QueryError::type_error(format!(
                        "field {path} has no supported array parameter type"
                    )))
                }
            }
        } else {
            base
        };
        if out.get(name).is_some_and(|prior| prior != &kind) {
            return Err(QueryError::type_error(format!(
                "parameter ${name} has conflicting inferred types"
            )));
        }
        out.insert(name.clone(), kind);
    }
    Ok(())
}
fn infer_expression(
    e: &Expression,
    out: &mut BTreeMap<String, ParameterType>,
) -> Result<(), QueryError> {
    match e {
        Expression::Compare { left, right, .. } => infer_pair(left, right, false, out)?,
        Expression::In { left, right, .. } => infer_pair(left, right, true, out)?,
        Expression::Matches { value, pattern } => infer_pair(value, pattern, false, out)?,
        Expression::Between { value, start, end } => {
            infer_pair(value, start, false, out)?;
            infer_pair(value, end, false, out)?
        }
        Expression::Null { .. } => {}
        Expression::Not { item } => infer_expression(item, out)?,
        Expression::And { items } | Expression::Or { items } => {
            for item in items {
                infer_expression(item, out)?
            }
        }
    }
    Ok(())
}

fn parse_inner(input: &str) -> Result<QueryPlan, QueryError> {
    let mut parts = pipeline(input)?.into_iter();
    let head = parts
        .next()
        .ok_or_else(|| QueryError::parse("query is empty"))?;
    let mut h = head.split_whitespace();
    if h.next() != Some("from") {
        return Err(QueryError::parse("query must start with from"));
    }
    let source = h
        .next()
        .ok_or_else(|| QueryError::parse("missing source"))?
        .to_owned();
    if h.next().is_some()
        || ![
            "sessions",
            "events",
            "turns",
            "messages",
            "tools",
            "approvals",
            "artifacts",
            "chunks",
            "lineage",
            "insights",
        ]
        .contains(&source.as_str())
    {
        return Err(QueryError::parse("invalid or unsupported query source"));
    }
    let mut stages = vec![];
    for s in parts {
        if let Some(x) = s.strip_prefix("where ") {
            stages.push(Stage::Where {
                expression: expression(x)?,
            })
        } else if let Some(x) = s.strip_prefix("project ") {
            let aggregate_aliases = stages
                .iter()
                .flat_map(|stage| match stage {
                    Stage::Summarize { values } => values
                        .iter()
                        .map(|value| value.alias.clone())
                        .collect::<Vec<_>>(),
                    _ => Vec::new(),
                })
                .collect::<BTreeSet<_>>();
            let fields = projection_list(x)?
                .into_iter()
                .map(|field| match field {
                    Projection::Field { path, alias } if aggregate_aliases.contains(&path) => {
                        Projection::Aggregate { name: path, alias }
                    }
                    other => other,
                })
                .collect();
            stages.push(Stage::Project { fields })
        } else if let Some(x) = s.strip_prefix("sort by ") {
            let keys = x
                .split(',')
                .map(|x| {
                    let mut p = x.split_whitespace();
                    let field = p
                        .next()
                        .ok_or_else(|| QueryError::parse("empty sort key"))?
                        .into();
                    let direction = p.next().unwrap_or("asc").to_ascii_lowercase();
                    if !["asc", "desc"].contains(&direction.as_str()) || p.next().is_some() {
                        return Err(QueryError::parse("invalid sort key"));
                    }
                    Ok(SortKey { field, direction })
                })
                .collect::<Result<_, _>>()?;
            stages.push(Stage::Sort { keys })
        } else if let Some(x) = s.strip_prefix("limit ") {
            let count = x.parse().map_err(|_| QueryError::parse("invalid limit"))?;
            if count > 1000 {
                return Err(QueryError::unsupported("limit exceeds maximum of 1000"));
            }
            stages.push(Stage::Limit { count })
        } else if let Some(x) = s.strip_prefix("group by ") {
            stages.push(Stage::Group { keys: list(x)? })
        } else if let Some(x) = s.strip_prefix("summarize ") {
            stages.push(Stage::Summarize {
                values: aggregate_list(x)?,
            })
        } else if let Some(x) = s.strip_prefix("search ") {
            stages.push(search_stage(x)?)
        } else if s.starts_with("traverse ") {
            stages.push(traverse_stage(&s)?)
        } else if let Some(x) = s.strip_prefix("match ") {
            stages.push(pattern_stage(x)?)
        } else {
            return Err(QueryError::parse(format!(
                "unknown SessionQL stage: {}",
                s.split_whitespace().next().unwrap_or("")
            )));
        }
    }
    let mut names = BTreeSet::new();
    let mut inferred = BTreeMap::new();
    for s in &stages {
        match s {
            Stage::Where { expression } => {
                collect_params_expr(expression, &mut names);
                infer_expression(expression, &mut inferred)?;
            }
            Stage::Search {
                query, language, ..
            } => {
                collect_params_value(query, &mut names);
                if let Value::Parameter { name } = query {
                    inferred.insert(name.clone(), ParameterType::String);
                }
                if let Some(v) = language {
                    collect_params_value(v, &mut names);
                    if let Value::Parameter { name } = v {
                        inferred.insert(name.clone(), ParameterType::String);
                    }
                }
            }
            _ => {}
        }
    }
    let plan = QueryPlan {
        ir_version: "1.0".into(),
        asp: AspVersion {
            event_schema: "1.0".into(),
            projection: "1.1".into(),
        },
        source,
        stages,
        parameters: names
            .into_iter()
            .map(|name| {
                let parameter_type = inferred.remove(&name).unwrap_or(ParameterType::String);
                ParameterDecl {
                    name,
                    parameter_type,
                    required: true,
                }
            })
            .collect(),
        mode: "batch".into(),
    };
    validate(&plan)?;
    Ok(plan)
}

pub fn parse(input: &str) -> Result<QueryPlan, QueryError> {
    parse_inner(input).map_err(|mut error| {
        if error.source_span.is_none() {
            let line = input.bytes().filter(|byte| *byte == b'\n').count() + 1;
            let column = input.rsplit('\n').next().map(str::len).unwrap_or(0) + 1;
            error.source_span = Some(SourceSpan {
                start: Position {
                    offset: 0,
                    line: 1,
                    column: 1,
                },
                end: Position {
                    offset: input.len(),
                    line,
                    column,
                },
            });
        }
        error
    })
}

fn pv(v: &Value) -> String {
    match v {
        Value::Field { path } => path.clone(),
        Value::Parameter { name } => format!("${name}"),
        Value::Literal { value, value_type }
            if value_type.as_deref() == Some("timestamp")
                || value_type.as_deref() == Some("duration") =>
        {
            value.as_str().unwrap_or_default().to_owned()
        }
        Value::Literal { value, .. } => serde_json::to_string(value).unwrap(),
    }
}
fn pe(e: &Expression) -> String {
    match e {
        Expression::Compare {
            operator,
            left,
            right,
        } => format!("{} {operator} {}", pv(left), pv(right)),
        Expression::In {
            negated,
            left,
            right,
        } => format!(
            "{}{} in {}",
            pv(left),
            if *negated { " not" } else { "" },
            pv(right)
        ),
        Expression::Null { negated, value } => format!(
            "{} is{} null",
            pv(value),
            if *negated { " not" } else { "" }
        ),
        Expression::Matches { value, pattern } => format!("{} matches {}", pv(value), pv(pattern)),
        Expression::Between { value, start, end } => {
            format!("{} between {} and {}", pv(value), pv(start), pv(end))
        }
        Expression::Not { item } => format!("not {}", pe(item)),
        Expression::And { items } => items.iter().map(pe).collect::<Vec<_>>().join(" and "),
        Expression::Or { items } => items.iter().map(pe).collect::<Vec<_>>().join(" or "),
    }
}
pub fn print(plan: &QueryPlan) -> Result<String, QueryError> {
    validate(plan)?;
    let mut out = format!("from {}", plan.source);
    for s in &plan.stages {
        match s {
            Stage::Where { expression } => out += &format!(" | where {}", pe(expression)),
            Stage::Search {
                kind,
                query,
                fields,
                language,
                hits_per_session,
                recency_boost,
            } => {
                out += &format!(" | search {kind} {}", pv(query));
                if let Some(v) = fields {
                    out += &format!(" in {}", v.join(", "));
                }
                if let Some(v) = language {
                    out += &format!(" language {}", pv(v));
                }
                if let Some(v) = recency_boost {
                    out += &format!(" recency_boost {v}");
                }
                if *hits_per_session != 3 {
                    out += &format!(" top {hits_per_session}");
                }
            }
            Stage::Project { fields } => {
                out += &format!(
                    " | project {}",
                    fields
                        .iter()
                        .map(|f| match f {
                            Projection::Field { path, alias } => format!(
                                "{path}{}",
                                alias
                                    .as_ref()
                                    .map(|a| format!(" as {a}"))
                                    .unwrap_or_default()
                            ),
                            Projection::Aggregate { name, alias } => format!(
                                "{name}{}",
                                alias
                                    .as_ref()
                                    .map(|a| format!(" as {a}"))
                                    .unwrap_or_default()
                            ),
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            }
            Stage::Sort { keys } => {
                out += &format!(
                    " | sort by {}",
                    keys.iter()
                        .map(|k| format!("{} {}", k.field, k.direction))
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            }
            Stage::Limit { count } => out += &format!(" | limit {count}"),
            Stage::Group { keys } => out += &format!(" | group by {}", keys.join(", ")),
            Stage::Summarize { values } => {
                out += &format!(
                    " | summarize {}",
                    values
                        .iter()
                        .map(|v| format!(
                            "{}({}) as {}",
                            v.function,
                            v.field.as_deref().unwrap_or("*"),
                            v.alias
                        ))
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            }
            Stage::Traverse {
                edges,
                direction,
                min_depth,
                max_depth,
            } => {
                out += &format!(
                    " | traverse {{{}}} direction {direction} depth {min_depth}..{max_depth}",
                    edges.join(", ")
                )
            }
            Stage::Match { pattern } => {
                let mut terms = Vec::new();
                for (index, term) in pattern.terms.iter().enumerate() {
                    let relation = if index == 0 {
                        ""
                    } else {
                        match term {
                            PatternTerm::Event { relation, .. }
                            | PatternTerm::AbsenceUntil { relation, .. } => relation.as_str(),
                        }
                    };
                    let body = match term {
                        PatternTerm::Event {
                            bind, predicate, ..
                        } => format!(
                            "{}{}",
                            bind.as_ref().map(|v| format!("{v}: ")).unwrap_or_default(),
                            pe(predicate)
                        ),
                        PatternTerm::AbsenceUntil {
                            predicate, until, ..
                        } => format!(
                            "not {} until {}{}",
                            pe(predicate),
                            until
                                .bind
                                .as_ref()
                                .map(|v| format!("{v}: "))
                                .unwrap_or_default(),
                            pe(&until.predicate)
                        ),
                    };
                    terms.push(if relation.is_empty() {
                        body
                    } else {
                        format!("{relation} {body}")
                    });
                }
                out += &format!(
                    " | match{} {}{}",
                    if pattern.partition_by == ["sessionId"] {
                        "".into()
                    } else {
                        format!(" partition by {}", pattern.partition_by.join(", "))
                    },
                    terms.join(" "),
                    pattern
                        .within
                        .as_ref()
                        .map(|v| format!(" within {v}"))
                        .unwrap_or_default()
                );
            }
        }
    }
    Ok(out)
}
pub fn validate(plan: &QueryPlan) -> Result<(), QueryError> {
    if plan.ir_version != "1.0" {
        return Err(QueryError::parse("unsupported IR version"));
    }
    if plan.asp.event_schema != "1.0" || plan.asp.projection != "1.1" {
        return Err(QueryError::parse("unsupported ASP projection"));
    }
    if plan.mode != "batch" && plan.mode != "subscription" {
        return Err(QueryError::parse("invalid query mode"));
    }
    let known_sources = [
        "sessions",
        "events",
        "turns",
        "messages",
        "tools",
        "approvals",
        "artifacts",
        "chunks",
        "lineage",
        "insights",
    ];
    if !known_sources.contains(&plan.source.as_str()) {
        return Err(QueryError::type_error(format!(
            "unknown source: {}",
            plan.source
        )));
    }
    let mut aliases = BTreeSet::new();
    for s in &plan.stages {
        if let Stage::Limit { count } = s {
            if *count > 1000 {
                return Err(QueryError::unsupported("limit exceeds maximum"));
            }
        }
        if let Stage::Summarize { values } = s {
            for value in values {
                if value.alias.is_empty() {
                    return Err(QueryError::type_error("aggregate alias is required"));
                }
                aliases.insert(value.alias.clone());
            }
        }
        let mut fields = Vec::new();
        collect_stage_fields(s, &mut fields);
        for field in fields {
            if !aliases.contains(&field) && !field_allowed(&plan.source, &field) {
                return Err(QueryError::type_error(format!(
                    "unknown {} field: {field}",
                    plan.source
                )));
            }
        }
    }
    Ok(())
}

fn collect_value_field(value: &Value, out: &mut Vec<String>) {
    if let Value::Field { path } = value {
        out.push(path.clone())
    }
}
fn collect_expression_fields(expression: &Expression, out: &mut Vec<String>) {
    match expression {
        Expression::Compare { left, right, .. } | Expression::In { left, right, .. } => {
            collect_value_field(left, out);
            collect_value_field(right, out)
        }
        Expression::Null { value, .. } => collect_value_field(value, out),
        Expression::Matches { value, pattern } => {
            collect_value_field(value, out);
            collect_value_field(pattern, out)
        }
        Expression::Between { value, start, end } => {
            collect_value_field(value, out);
            collect_value_field(start, out);
            collect_value_field(end, out)
        }
        Expression::Not { item } => collect_expression_fields(item, out),
        Expression::And { items } | Expression::Or { items } => {
            for item in items {
                collect_expression_fields(item, out)
            }
        }
    }
}
fn collect_stage_fields(stage: &Stage, out: &mut Vec<String>) {
    match stage {
        Stage::Where { expression } => collect_expression_fields(expression, out),
        Stage::Search {
            fields,
            language,
            query,
            ..
        } => {
            if let Some(fields) = fields {
                out.extend(fields.iter().cloned())
            }
            collect_value_field(query, out);
            if let Some(value) = language {
                collect_value_field(value, out)
            }
        }
        Stage::Match { pattern } => {
            for term in &pattern.terms {
                match term {
                    PatternTerm::Event { predicate, .. } => {
                        collect_expression_fields(predicate, out)
                    }
                    PatternTerm::AbsenceUntil {
                        predicate, until, ..
                    } => {
                        collect_expression_fields(predicate, out);
                        collect_expression_fields(&until.predicate, out)
                    }
                }
            }
        }
        Stage::Traverse { .. } | Stage::Limit { .. } => {}
        Stage::Group { keys } => out.extend(keys.iter().cloned()),
        Stage::Summarize { values } => out.extend(values.iter().filter_map(|v| v.field.clone())),
        Stage::Project { fields } => {
            for field in fields {
                if let Projection::Field { path, .. } = field {
                    out.push(path.clone())
                }
            }
        }
        Stage::Sort { keys } => out.extend(keys.iter().map(|v| v.field.clone())),
    }
}
fn field_allowed(source: &str, field: &str) -> bool {
    let common = [
        "sessionId",
        "provider",
        "project",
        "type",
        "timestamp",
        "timestampMs",
        "resourceLabels",
        "event.type",
        "event.time",
        "event.timestamp",
        "provenance.runtime",
    ];
    if common.contains(&field) {
        return true;
    }
    let source_fields: &[&str] = match source {
        "sessions" => &[
            "nativeSessionId",
            "title",
            "firstSeenAt",
            "lastUpdatedAt",
            "firstSeenAtMs",
            "lastUpdatedAtMs",
            "eventCount",
            "search.hits",
            "search.score",
        ],
        "events" => &[
            "globalSeq",
            "seq",
            "eventId",
            "turnId",
            "runId",
            "messageId",
            "toolCallId",
            "approvalId",
            "artifactId",
            "message.role",
            "message.content",
            "message.text",
            "tool.name",
            "tool.status",
            "tool.durationMs",
            "approval.status",
            "artifact.uri",
            "artifact.mimeType",
            "event.eventId",
            "event.sessionId",
            "event.globalSeq",
            "event.correlation.agentSessionId",
            "event.correlation.runId",
            "event.correlation.turnId",
            "event.correlation.messageId",
            "event.correlation.toolCallId",
            "event.correlation.toolResultId",
            "event.correlation.parentId",
            "event.correlation.clientActionId",
        ],
        "turns" => &["runId", "turnId", "startedAt", "endedAt"],
        "messages" => &[
            "turnId",
            "messageId",
            "message.role",
            "message.content",
            "message.text",
        ],
        "tools" => &[
            "turnId",
            "toolCallId",
            "tool.name",
            "tool.status",
            "tool.durationMs",
        ],
        "approvals" => &["turnId", "toolCallId", "approvalId", "approval.status"],
        "artifacts" => &["artifactId", "artifact.uri", "artifact.mimeType"],
        "chunks" => &[
            "chunkId",
            "turnId",
            "text",
            "search.score",
            "evidenceEventIds",
        ],
        "lineage" => &[
            "edgeId",
            "sourceSessionId",
            "targetSessionId",
            "edge.type",
            "edge.globalSeq",
            "lineage.depth",
            "lineage.path",
        ],
        "insights" => &[
            "insightId",
            "revision",
            "state",
            "content",
            "scope",
            "evidenceSeqs",
            "updatedAt",
        ],
        _ => &[],
    };
    source_fields.contains(&field)
        || field.split_once('.').is_some_and(|(binding, suffix)| {
            !binding.is_empty() && ["eventId", "timestamp"].contains(&suffix)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn g1() {
        let q="from tools | where tool.name = $name and tool.status in [\"failed\",\"denied\"] | project sessionId, turnId, toolCallId, tool.status | sort by sessionId asc, toolCallId asc | limit 50";
        let p = parse(q).unwrap();
        assert_eq!(parse(&print(&p).unwrap()).unwrap(), p);
        assert_eq!(p.parameters[0].name, "name");
    }
}
