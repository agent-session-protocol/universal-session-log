/**
 * Deterministic, clean-room local retrieval. No model downloads, API keys, native
 * modules, network calls, or ambient randomness are used.
 */

export type LocalSearchMode = "lexical" | "hybrid" | "semantic";

export interface HybridDocument {
  id: string;
  text: string;
  sessionId?: string;
  kind?: "event" | "session" | "memory";
  [key: string]: unknown;
}

export interface HybridRankedDocument<T extends HybridDocument = HybridDocument> {
  document: T;
  score: number;
  lexicalScore: number;
  semanticScore: number;
  rrfScore?: number;
  features: string[];
}

export interface LocalRankingDiagnostics {
  rankingMode: "lexical_bm25_local" | "hybrid_rrf_local" | "semantic_local";
  semanticBackend: "local_feature_hash_v1";
  dimensions: 256;
  candidateCount: number;
  lexicalCandidates: number;
  semanticCandidates: number;
  networkRequests: 0;
}

const CONCEPT_SYNONYMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  auth: ["authentication", "authorization", "login", "oauth", "token", "鉴权", "认证", "授权", "登录"],
  bug: ["error", "failure", "exception", "defect", "regression", "错误", "异常", "故障", "缺陷"],
  database: ["db", "sqlite", "sql", "postgres", "数据库"],
  deadlock: ["lock", "contention", "blocked", "死锁", "锁竞争", "阻塞"],
  memory: ["remember", "recall", "knowledge", "记忆", "回忆"],
  deploy: ["deployment", "release", "publish", "ship", "部署", "发布"],
  test: ["testing", "unittest", "integration", "e2e", "verify", "测试", "验证"],
  performance: ["latency", "slow", "benchmark", "optimize", "性能", "延迟", "优化"],
  agent: ["assistant", "harness", "subagent", "workflow", "代理", "智能体"],
  session: ["conversation", "transcript", "trace", "会话", "对话"],
  file: ["path", "edit", "write", "文件", "修改"],
  command: ["shell", "bash", "terminal", "exec", "命令", "终端"],
  sync: ["synchronize", "replication", "pull", "remote", "同步", "拉取"],
  token: ["credential", "secret", "apikey", "令牌", "密钥"],
  crash: ["panic", "segfault", "abort", "崩溃", "闪退"],
  retry: ["backoff", "timeout", "retryable", "重试", "超时"],
});

const STOP_WORDS = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "is", "it", "for", "on", "with", "was", "are", "be"]);

export function stemEnglish(input: string): string {
  let word = input.toLowerCase();
  if (word.length <= 3) return word;
  // Deliberately conservative: deterministic developer-language stemming rather
  // than a large linguistic model or locale-dependent external stemmer.
  if (word.endsWith("ies") && word.length > 5) word = `${word.slice(0, -3)}y`;
  else if (word.endsWith("sses")) word = word.slice(0, -2);
  else if (word.endsWith("ing") && word.length > 6) word = word.slice(0, -3);
  else if (word.endsWith("ed") && word.length > 5) word = word.slice(0, -2);
  else if (word.endsWith("ers") && word.length > 5) word = word.slice(0, -1);
  else if (word.endsWith("s") && !word.endsWith("ss") && word.length > 4) word = word.slice(0, -1);
  if (word.endsWith("e") && word.length > 5 && /[^aeiou]e$/.test(word)) word = word.slice(0, -1);
  return word;
}

function isCjk(character: string): boolean {
  const cp = character.codePointAt(0) ?? 0;
  return (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}

/** CJK 2/3-grams, English stems and subwords, plus common engineering concepts. */
export function tokenizeLocalFeatures(input: string, expandSynonyms = true): string[] {
  const normalized = input.normalize("NFKC").toLowerCase();
  const features = new Set<string>();
  const englishWords = normalized.match(/[a-z0-9_+#.-]{2,}/g) ?? [];
  for (const raw of englishWords) {
    const word = raw.replace(/^[.-]+|[.-]+$/g, "");
    if (!word || STOP_WORDS.has(word)) continue;
    const stem = stemEnglish(word);
    features.add(`w:${stem}`);
    if (word !== stem) features.add(`w:${word}`);
    for (const part of word.split(/[_+.#-]+/)) if (part.length > 1) features.add(`w:${stemEnglish(part)}`);
    if (stem.length >= 6) {
      for (let index = 0; index <= stem.length - 4; index++) features.add(`s:${stem.slice(index, index + 4)}`);
    }
  }
  const runs = normalized.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of runs) {
    const characters = [...run];
    if (characters.length === 1) features.add(`c:${characters[0]}`);
    for (const size of [2, 3]) {
      for (let index = 0; index <= characters.length - size; index++) {
        features.add(`c:${characters.slice(index, index + size).join("")}`);
      }
    }
  }
  if (expandSynonyms) {
    const expanded = new Set(features);
    for (const [concept, synonyms] of Object.entries(CONCEPT_SYNONYMS)) {
      const all = [concept, ...synonyms];
      const present = all.some(term => normalized.includes(term.normalize("NFKC").toLowerCase()));
      if (present) {
        expanded.add(`concept:${concept}`);
        // One stable concept feature is sufficient; adding every translated token
        // would over-weight long synonym lists.
      }
    }
    return [...expanded].sort();
  }
  return [...features].sort();
}

export function expandSearchConcepts(query: string): string[] {
  const normalized = query.normalize("NFKC").toLowerCase();
  const concepts: string[] = [];
  for (const [concept, synonyms] of Object.entries(CONCEPT_SYNONYMS)) {
    if ([concept, ...synonyms].some(term => normalized.includes(term.normalize("NFKC").toLowerCase()))) concepts.push(concept);
  }
  return concepts.sort();
}

function hash32(text: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
    hash ^= hash >>> 13;
  }
  return hash >>> 0;
}

/** 256-dimensional signed feature hashing (a fixed random projection). */
export function featureHashVector(features: readonly string[]): Float64Array {
  const vector = new Float64Array(256);
  for (const feature of features) {
    const hash = hash32(feature);
    const index = hash & 255;
    const sign = (hash32(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vector[index]! += sign;
  }
  return vector;
}

export function cosineSimilarity(left: ArrayLike<number>, right: ArrayLike<number>): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export function simHash256(features: readonly string[]): string {
  const vector = featureHashVector(features);
  let bits = "";
  for (const value of vector) bits += value >= 0 ? "1" : "0";
  return bits;
}

export function bm25Score(
  queryFeatures: readonly string[],
  documentFeatures: readonly string[],
  documentLength: number,
  averageDocumentLength: number,
  documentFrequency: ReadonlyMap<string, number>,
  documentCount: number,
): number {
  const counts = new Map<string, number>();
  for (const feature of documentFeatures) counts.set(feature, (counts.get(feature) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  let score = 0;
  for (const feature of new Set(queryFeatures)) {
    const frequency = counts.get(feature) ?? 0;
    if (!frequency) continue;
    const df = documentFrequency.get(feature) ?? 0;
    const idf = Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
    const denominator = frequency + k1 * (1 - b + b * documentLength / Math.max(1, averageDocumentLength));
    score += idf * frequency * (k1 + 1) / Math.max(0.0001, denominator);
  }
  return score;
}

export function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  options: { k?: number; weights?: readonly number[] } = {},
): Map<string, number> {
  const k = options.k ?? 60;
  const scores = new Map<string, number>();
  rankings.forEach((ranking, rankingIndex) => {
    const weight = options.weights?.[rankingIndex] ?? 1;
    ranking.forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + weight / (k + index + 1)));
  });
  return scores;
}

export function rankLocalDocuments<T extends HybridDocument>(
  query: string,
  documents: readonly T[],
  mode: LocalSearchMode = "hybrid",
  limit = 20,
): { items: Array<HybridRankedDocument<T>>; diagnostics: LocalRankingDiagnostics } {
  const queryFeatures = tokenizeLocalFeatures(query);
  const prepared = documents.map(document => ({ document, features: tokenizeLocalFeatures(document.text) }));
  const df = new Map<string, number>();
  for (const item of prepared) for (const feature of new Set(item.features)) df.set(feature, (df.get(feature) ?? 0) + 1);
  const averageLength = prepared.reduce((sum, item) => sum + item.features.length, 0) / Math.max(1, prepared.length);
  const queryVector = featureHashVector(queryFeatures);
  const scored = prepared.map(item => ({
    document: item.document,
    features: item.features,
    lexicalScore: bm25Score(queryFeatures, item.features, item.features.length, averageLength, df, prepared.length),
    semanticScore: cosineSimilarity(queryVector, featureHashVector(item.features)),
    score: 0,
  }));
  const lexical = [...scored].sort((a, b) => b.lexicalScore - a.lexicalScore || a.document.id.localeCompare(b.document.id));
  const semantic = [...scored].sort((a, b) => b.semanticScore - a.semanticScore || a.document.id.localeCompare(b.document.id));
  let items: Array<HybridRankedDocument<T>>;
  if (mode === "hybrid") {
    const fusion = reciprocalRankFusion([
      lexical.filter(item => item.lexicalScore > 0).map(item => item.document.id),
      semantic.filter(item => item.semanticScore > 0).map(item => item.document.id),
    ], { weights: [1.15, 1] });
    items = scored.map(item => ({
      ...item,
      rrfScore: fusion.get(item.document.id) ?? 0,
      score: fusion.get(item.document.id) ?? 0,
    })).filter(item => item.score > 0).sort((a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore || a.document.id.localeCompare(b.document.id));
  } else {
    const source = mode === "lexical" ? lexical : semantic;
    items = source.map(item => ({ ...item, score: mode === "lexical" ? item.lexicalScore : item.semanticScore }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || a.document.id.localeCompare(b.document.id));
  }
  return {
    items: items.slice(0, Math.max(0, limit)),
    diagnostics: {
      rankingMode: mode === "hybrid" ? "hybrid_rrf_local" : mode === "lexical" ? "lexical_bm25_local" : "semantic_local",
      semanticBackend: "local_feature_hash_v1",
      dimensions: 256,
      candidateCount: documents.length,
      lexicalCandidates: lexical.filter(item => item.lexicalScore > 0).length,
      semanticCandidates: semantic.filter(item => item.semanticScore > 0).length,
      networkRequests: 0,
    },
  };
}

/** Lexical spans for pretty output; semantic-only matches intentionally have no fake spans. */
export function lexicalMatchSpans(text: string, query: string): Array<{ start: number; end: number }> {
  const folded = text.normalize("NFKC").toLowerCase();
  const terms = query.normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
  const spans: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    let at = 0;
    while ((at = folded.indexOf(term, at)) >= 0) {
      spans.push({ start: at, end: at + term.length });
      at += Math.max(1, term.length);
    }
  }
  return spans.sort((a, b) => a.start - b.start || a.end - b.end).slice(0, 32);
}
