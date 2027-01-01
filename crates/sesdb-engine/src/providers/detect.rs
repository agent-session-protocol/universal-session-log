//! Millisecond-speed, zero-content-read local environment probing (`detect_providers`).
//!
//! Scans all 18 default harness installation roots using ONLY `Path::exists()` and
//! directory metadata (`stat`), never opening or reading any session file contents.

use crate::provider::{adapter, ProviderKind};
use crate::providers::{deduplicate_ds_bot_roots, default_roots_for_home};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedProviderInfo {
    pub provider: &'static str,
    pub detected: bool,
    pub storage_kind: &'static str,
    pub roots: Vec<PathBuf>,
    pub existing_roots: Vec<PathBuf>,
    pub candidate_units: usize,
    pub total_bytes: u64,
    pub watch_mode: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectProvidersReport {
    pub providers: Vec<DetectedProviderInfo>,
    pub detected: Vec<&'static str>,
    pub total_harnesses: usize,
    pub total_candidate_units: usize,
    pub total_bytes: u64,
    pub elapsed_ms: u64,
    pub content_read: bool,
}

/// Probes the current user's `$HOME` across all 18 coding agent harnesses without reading file contents.
pub fn detect_providers() -> DetectProvidersReport {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    detect_providers_for_home(&home)
}

/// Probes an arbitrary `home` directory across all 18 coding agent harnesses without reading file contents.
pub fn detect_providers_for_home(home: &Path) -> DetectProvidersReport {
    let started = Instant::now();
    let deepseek_roots = default_roots_for_home(ProviderKind::Deepseek, home);
    let mut providers = Vec::with_capacity(ProviderKind::ALL_HARNESSES.len());
    let mut detected = Vec::new();
    let mut total_candidate_units = 0usize;
    let mut total_bytes = 0u64;

    for kind in ProviderKind::ALL_HARNESSES {
        let mut roots = default_roots_for_home(kind, home);
        if kind == ProviderKind::DsBot {
            roots = deduplicate_ds_bot_roots(&roots, &deepseek_roots);
        }
        let existing_roots: Vec<PathBuf> = roots.iter().filter(|r| r.exists()).cloned().collect();
        let prov = adapter(kind);
        let health = prov.health();

        let (candidate_units, bytes) = if existing_roots.is_empty() {
            (0, 0)
        } else {
            match prov.discover(&existing_roots) {
                Ok(units) => {
                    let b: u64 = units.iter().map(|u| u.size).sum();
                    (units.len(), b)
                }
                Err(_) => (0, 0),
            }
        };

        let is_detected = !existing_roots.is_empty() && candidate_units > 0;
        if is_detected {
            detected.push(kind.name());
        }
        total_candidate_units += candidate_units;
        total_bytes += bytes;

        providers.push(DetectedProviderInfo {
            provider: kind.name(),
            detected: is_detected,
            storage_kind: kind.storage_kind(),
            roots,
            existing_roots,
            candidate_units,
            total_bytes: bytes,
            watch_mode: health.watch_mode,
        });
    }

    DetectProvidersReport {
        providers,
        detected,
        total_harnesses: ProviderKind::ALL_HARNESSES.len(),
        total_candidate_units,
        total_bytes,
        elapsed_ms: started.elapsed().as_millis() as u64,
        content_read: false,
    }
}
