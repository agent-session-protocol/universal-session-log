//! Only the writer thread owns mutable Store and Sidecar. HTTP reads borrow a
//! publication just long enough to clone its Arc, never a reference to Writer.
use crate::{
    daemon::{Config, Writer},
    index::IndexStatus,
    read_pool::ReadPool,
    Paths,
};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Weak,
    },
};
use tokio::sync::watch;
use usl_core::store::CommittedLogView;

pub struct Publication {
    pub pool: ReadPool,
    pub log: Arc<CommittedLogView>,
    pub config: Config,
    pub(crate) hot_paths: Vec<PathBuf>,
    pub status: IndexStatus,
}
#[derive(Clone)]
pub struct ReadService {
    current: watch::Receiver<Arc<Publication>>,
    pub paths: Paths,
    pub(crate) busy: Arc<AtomicBool>,
}
impl ReadService {
    pub fn snapshot(&self) -> Arc<Publication> {
        self.current.borrow().clone()
    }
    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::Acquire)
    }
    pub async fn wait(&self, timeout_ms: u64) -> Result<(), String> {
        let mut rx = self.current.clone();
        let target = rx.borrow().log.next_seq;
        tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), async {
            while rx.borrow_and_update().status.built_through_seq < target {
                rx.changed().await.map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
        .map_err(|_| "index wait timed out".to_string())?
    }
}

pub(crate) struct GenerationLease {
    root: PathBuf,
    generation: u64,
    retired: AtomicBool,
}
impl Drop for GenerationLease {
    fn drop(&mut self) {
        if !self.retired.load(Ordering::Acquire) {
            return;
        }
        for kind in ["fulltext", "lineage", "analytics", "structured"] {
            let dir = self
                .root
                .join(kind)
                .join("generations")
                .join(self.generation.to_string());
            if let Err(e) = std::fs::remove_dir_all(dir) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("generation cleanup failed: {e}");
                }
            }
        }
    }
}
#[derive(Default)]
struct GenerationRegistry(Vec<Weak<GenerationLease>>);
impl GenerationRegistry {
    fn prune(&mut self, writer: &Writer) {
        self.0.retain(|l| l.strong_count() != 0);
        let retain: Vec<_> = self
            .0
            .iter()
            .filter_map(Weak::upgrade)
            .map(|l| l.generation)
            .collect();
        if let Err(e) = writer.sidecar.prune_generations(&retain) {
            eprintln!("generation prune: {e}");
        }
    }
    fn publish(
        &mut self,
        w: &Writer,
        previous: Option<&Publication>,
    ) -> Result<Arc<Publication>, String> {
        let status = w.sidecar.status(w.store.next_seq(), w.degraded);
        let log = previous
            .filter(|p| p.log.next_seq == w.store.next_seq())
            .map(|p| p.log.clone())
            .unwrap_or_else(|| Arc::new(w.store.committed_view()));
        let pool = if let Some(p) = previous.filter(|p| p.status.generation == status.generation) {
            p.pool.clone()
        } else {
            let mut pool = ReadPool::from_sidecar(&w.sidecar)?;
            if pool.meta()? != (status.generation, status.built_through_seq) {
                return Err("published meta mismatch".into());
            }
            let lease = Arc::new(GenerationLease {
                root: w.paths.home.join("indexes"),
                generation: status.generation,
                retired: AtomicBool::new(false),
            });
            self.0.retain(|l| l.strong_count() != 0);
            for old in self.0.iter().filter_map(Weak::upgrade) {
                old.retired.store(true, Ordering::Release);
            }
            self.0.push(Arc::downgrade(&lease));
            pool.lease = Some(lease);
            pool
        };
        Ok(Arc::new(Publication {
            pool,
            log,
            status,
            config: w.config.clone(),
            hot_paths: w.hot_paths(),
        }))
    }
}
type Finish = Box<dyn FnOnce(Result<(), String>) + Send>;
type Job = Box<dyn FnOnce(&mut Writer) -> Finish + Send>;
#[derive(Clone)]
pub struct WriteHandle(mpsc::SyncSender<Job>);
impl WriteHandle {
    /// Blocking bridge for synchronous Writer methods. Invoke from a blocking worker.
    pub fn call<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Writer) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = mpsc::channel();
        self.0
            .send(Box::new(move |w| {
                let result = f(w);
                Box::new(move |published| {
                    let _ = tx.send(published.and(result));
                })
            }))
            .map_err(|_| "writer stopped")?;
        rx.recv()
            .map_err(|_| "writer stopped before acknowledgement".to_string())?
    }
}
pub fn start(mut writer: Writer) -> Result<(ReadService, WriteHandle), String> {
    let mut registry = GenerationRegistry::default();
    let (publisher, current) = watch::channel(registry.publish(&writer, None)?);
    registry.prune(&writer);
    let (tx, rx) = mpsc::sync_channel::<Job>(64);
    let busy = Arc::new(AtomicBool::new(false));
    let reads = ReadService {
        current,
        paths: writer.paths.clone(),
        busy: busy.clone(),
    };
    std::thread::Builder::new()
        .name("sesdb-writer".into())
        .spawn(move || {
            for job in rx {
                busy.store(true, Ordering::Release);
                let done = job(&mut writer);
                let previous = publisher.borrow().clone();
                let changed = previous.status.generation != writer.sidecar.generation();
                let result = registry.publish(&writer, Some(&previous)).map(|p| {
                    drop(publisher.send_replace(p));
                });
                drop(previous);
                if changed && result.is_ok() {
                    registry.prune(&writer);
                }
                busy.store(false, Ordering::Release);
                done(result);
            }
        })
        .map_err(|e| e.to_string())?;
    Ok((reads, WriteHandle(tx)))
}
