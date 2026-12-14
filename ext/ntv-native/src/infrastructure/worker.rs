//! The plugin thread pool: plugin scripts run on dedicated worker threads rather than the engine
//! thread (where the TSX UI runs), so heavy parsing or an infinite loop waiting for interrupt
//! never makes the UI stutter.
//!
//! Thread count is `available_parallelism() - 1` clamped to `[MIN_THREADS, MAX_THREADS]`: concurrent
//! source responses parse in parallel and a slow plugin only blocks calls sharing its thread. Each
//! thread runs a `LocalPool` so calls yield while awaiting network I/O; a QuickJS runtime cannot
//! cross threads, so a call stays on its chosen thread from start to finish (assigned least-loaded
//! with round-robin tie-breaking).
//!
//! `nsh_core`'s `fetch` and `timer` only work inside an engine task, so plugin calls proxy I/O
//! back to the engine thread over channels:
//! ```text
//! engine thread (TSX async export)             plugin worker thread (LocalPool)
//!   run(work) ── job ───────────────────────▶ work(services) runs QuickJS
//!     ◀── Io::Fetch / Io::Sleep ───────────── services.fetcher / timer
//!     nsh fetch / timer, reply via oneshot ─▶
//!     ◀── result ──────────────────────────── call ends, dirty storage flushed async
//! ```
//! Dropping a request on the plugin side (cancel/timeout) cancels the engine-side future too.
//! Shared across threads: [`PluginStorage`], bytecode cache, [`Memo`], and [`HttpCache`].
//! A panicking call is isolated via `AssertUnwindSafe` so the worker thread continues serving.

use std::{
    future::Future,
    panic::AssertUnwindSafe,
    path::PathBuf,
    pin::{Pin, pin},
    rc::Rc,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    task::Poll,
    time::{Duration, Instant},
};

use futures::{
    FutureExt, StreamExt,
    channel::{mpsc, oneshot},
    executor::LocalPool,
    future::LocalBoxFuture,
    stream::FuturesUnordered,
    task::LocalSpawnExt,
};

use super::{
    http::{HttpError, Reply, Request},
    script::{
        CALL_DEADLINE, FetchFuture, Fetcher, HttpCache, Memo, NetworkShares, PluginStorage,
        Services, SleepFuture, Timer, cancel::CancelToken,
    },
};
use crate::i18n::tr;

#[derive(Clone)]
pub struct Engine {
    pub fetcher: Rc<dyn Fetcher>,
    pub timer: Rc<dyn Timer>,
}

/// At least this many plugin threads so one slow plugin never stalls every call.
const MIN_THREADS: usize = 2;
/// Upper bound on plugin threads (each call owns a QuickJS runtime and few responses arrive at once).
const MAX_THREADS: usize = 4;
/// Worker stack size: QuickJS caps itself at 1 MiB, leaving headroom for host functions and parsing.
const STACK_SIZE: usize = 8 * 1024 * 1024;
/// Queue or compute time beyond this is logged as a warning.
const SLOW: Duration = Duration::from_millis(100);

enum Io {
    Fetch(Request, oneshot::Sender<Result<Reply, HttpError>>),
    Sleep(Duration, oneshot::Sender<()>),
}

#[derive(Clone)]
struct Shared {
    storage: PluginStorage,
    memo: Memo,
    http_cache: HttpCache,
}

type Job = Box<dyn FnOnce(Shared) -> LocalBoxFuture<'static, ()> + Send>;

struct Worker {
    jobs: mpsc::UnboundedSender<Job>,
    load: Arc<AtomicUsize>,
}

struct Pool {
    workers: Vec<Worker>,
    next: AtomicUsize,
    storage: PluginStorage,
}

static POOL: OnceLock<Pool> = OnceLock::new();

pub fn start(data_dir: Option<PathBuf>) {
    POOL.get_or_init(|| {
        let count = std::thread::available_parallelism()
            .map_or(MIN_THREADS, |n| n.get().saturating_sub(1))
            .clamp(MIN_THREADS, MAX_THREADS);
        Pool::new(
            count,
            Shared {
                storage: PluginStorage::new(data_dir),
                memo: Memo::new(),
                http_cache: HttpCache::new(),
            },
        )
    });
}

impl Pool {
    fn new(count: usize, shared: Shared) -> Self {
        let storage = shared.storage.clone();
        let workers = (0..count).map(|i| spawn(i, shared.clone())).collect();
        log::info!("ntv.plugin: {count} plugin threads");
        Self {
            workers,
            next: AtomicUsize::new(0),
            storage,
        }
    }

    fn submit(&self, job: Job) -> Result<(), String> {
        let count = self.workers.len();
        let first = self.next.fetch_add(1, Ordering::Relaxed);
        let worker = (0..count)
            .map(|i| &self.workers[(first + i) % count])
            .min_by_key(|w| w.load.load(Ordering::Relaxed))
            .ok_or_else(|| tr!("plugin_error.not_started"))?;
        worker.load.fetch_add(1, Ordering::Relaxed);
        worker.jobs.unbounded_send(job).map_err(|_| {
            worker.load.fetch_sub(1, Ordering::Relaxed);
            tr!("plugin_error.stopped")
        })
    }
}

fn spawn(index: usize, shared: Shared) -> Worker {
    let (jobs, mut rx) = mpsc::unbounded::<Job>();
    let load = Arc::new(AtomicUsize::new(0));
    let counter = load.clone();
    std::thread::Builder::new()
        .name(format!("ntv-plugins-{index}"))
        .stack_size(STACK_SIZE)
        .spawn(move || {
            let mut pool = LocalPool::new();
            let spawner = pool.spawner();
            pool.run_until(async move {
                while let Some(job) = rx.next().await {
                    let (shared, counter) = (shared.clone(), counter.clone());
                    let task = async move {
                        let storage = shared.storage.clone();
                        // Isolate panics to the failing call so the worker `LocalPool` stays alive.
                        if AssertUnwindSafe(job(shared)).catch_unwind().await.is_err() {
                            log::error!("ntv.plugin: a plugin call panicked and was dropped");
                        }
                        // Flush dirty plugin storage off the worker's `LocalPool` thread.
                        storage.flush_async();
                        counter.fetch_sub(1, Ordering::Relaxed);
                    };
                    if spawner.spawn_local(task).is_err() {
                        log::error!("ntv.plugin: a plugin thread can no longer take calls");
                    }
                }
            });
        })
        .expect("starting a plugin thread failed");
    Worker { jobs, load }
}

fn submit(job: Job) -> Result<(), String> {
    POOL.get()
        .ok_or_else(|| tr!("plugin_error.not_started"))?
        .submit(job)
}

/// Runs `work` on a worker thread while serving its HTTP and timer requests on the caller's task.
pub async fn run<T, F>(
    label: String,
    engine: Engine,
    cancel: CancelToken,
    work: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Services) -> LocalBoxFuture<'static, T> + Send + 'static,
{
    let (io_tx, mut io_rx) = mpsc::unbounded::<Io>();
    let (done_tx, done_rx) = oneshot::channel::<T>();
    let queued = Instant::now();
    submit(Box::new(move |shared| {
        let started = Instant::now();
        let proxy = Rc::new(Proxy(io_tx));
        let services = Services {
            fetcher: proxy.clone(),
            // SMB bypasses the engine thread: `ntv-smb` runs on its own smol reactor (`nsh` fetch is HTTP-only).
            shares: Rc::new(NetworkShares),
            timer: proxy,
            storage: shared.storage,
            memo: shared.memo,
            http_cache: shared.http_cache,
            cancel,
            deadline: CALL_DEADLINE,
        };
        Box::pin(async move {
            let (value, busy) = timed(work(services)).await;
            report(&label, started - queued, busy, started.elapsed());
            let _ = done_tx.send(value);
        })
    }))?;

    let mut done = pin!(done_rx);
    let mut serving: FuturesUnordered<LocalBoxFuture<'static, ()>> = FuturesUnordered::new();
    let mut io_open = true;
    std::future::poll_fn(|cx| {
        if let Poll::Ready(outcome) = done.as_mut().poll(cx) {
            return Poll::Ready(outcome.map_err(|_| tr!("plugin_error.runtime")));
        }
        while io_open {
            match io_rx.poll_next_unpin(cx) {
                Poll::Ready(Some(io)) => serving.push(serve(&engine, io)),
                Poll::Ready(None) => io_open = false,
                Poll::Pending => break,
            }
        }
        while let Poll::Ready(Some(())) = serving.poll_next_unpin(cx) {}
        Poll::Pending
    })
    .await
}

async fn timed<T>(mut work: LocalBoxFuture<'static, T>) -> (T, Duration) {
    let mut busy = Duration::ZERO;
    let value = std::future::poll_fn(|cx| {
        let polled = Instant::now();
        let poll = work.as_mut().poll(cx);
        busy += polled.elapsed();
        poll
    })
    .await;
    (value, busy)
}

fn report(label: &str, waited: Duration, busy: Duration, total: Duration) {
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let level = if waited >= SLOW || busy >= SLOW {
        log::Level::Warn
    } else {
        log::Level::Debug
    };
    log::log!(
        level,
        "ntv.plugin: {label} queued {:.1} ms, computed {:.1} ms, {:.1} ms in all",
        ms(waited),
        ms(busy),
        ms(total)
    );
}

/// Clears a plugin's persisted storage bucket and immediately queues its disk removal.
pub fn clear_storage(id: &str) {
    if let Some(pool) = POOL.get() {
        pool.storage.clear(id);
        pool.storage.flush_async();
    }
}

/// Serializes with any in-flight worker `flush_async()` and enqueues remaining dirty plugin
/// storage buckets onto [`super::atomic_io::BackgroundWriter`].
pub fn flush_storage() {
    if let Some(pool) = POOL.get() {
        pool.storage.drain_dirty_for_shutdown();
    }
}

fn relay<T: 'static>(
    mut work: Pin<Box<dyn Future<Output = T>>>,
    mut tx: oneshot::Sender<T>,
) -> LocalBoxFuture<'static, ()> {
    Box::pin(async move {
        let outcome = std::future::poll_fn(|cx| {
            if let Poll::Ready(v) = work.as_mut().poll(cx) {
                return Poll::Ready(Some(v));
            }
            tx.poll_canceled(cx).map(|()| None)
        })
        .await;
        if let Some(v) = outcome {
            let _ = tx.send(v);
        }
    })
}

fn serve(engine: &Engine, io: Io) -> LocalBoxFuture<'static, ()> {
    match io {
        Io::Fetch(req, reply) => relay(engine.fetcher.send(req), reply),
        Io::Sleep(dur, woke) => relay(engine.timer.sleep(dur), woke),
    }
}

struct Proxy(mpsc::UnboundedSender<Io>);

impl Fetcher for Proxy {
    fn send(&self, request: Request) -> FetchFuture {
        let (tx, rx) = oneshot::channel();
        let sent = self.0.unbounded_send(Io::Fetch(request, tx));
        Box::pin(async move {
            sent.map_err(|_| HttpError::Network(tr!("host.call_ended")))?;
            rx.await
                .map_err(|_| HttpError::Network(tr!("host.request_dropped")))?
        })
    }
}

impl Timer for Proxy {
    fn sleep(&self, duration: Duration) -> SleepFuture {
        let (tx, rx) = oneshot::channel();
        let sent = self.0.unbounded_send(Io::Sleep(duration, tx));
        Box::pin(async move {
            if sent.is_ok() {
                let _ = rx.await;
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use serde_json::json;

    use super::*;
    use crate::infrastructure::script::{DelayTimer, Sandbox, ScriptError, block_on, call};

    #[derive(Default)]
    struct FakeNet {
        threads: RefCell<Vec<Option<String>>>,
        hang: bool,
    }

    impl Fetcher for FakeNet {
        fn send(&self, _: Request) -> FetchFuture {
            self.threads
                .borrow_mut()
                .push(std::thread::current().name().map(str::to_owned));
            if self.hang {
                return Box::pin(std::future::pending());
            }
            Box::pin(async { Ok(Reply::text("{\"n\":21}")) })
        }
    }

    fn shared(storage: PluginStorage) -> Shared {
        Shared {
            storage,
            memo: Memo::new(),
            http_cache: HttpCache::new(),
        }
    }

    const PLUGIN: &str = r#"export async function twice() { return JSON.parse(await http.get("https://a.com/n")).n * 2; }"#;

    fn engine(net: &Rc<FakeNet>) -> Engine {
        Engine {
            fetcher: net.clone(),
            timer: Rc::new(DelayTimer),
        }
    }

    fn twice(
        net: &Rc<FakeNet>,
        cancel: CancelToken,
    ) -> Result<(Result<serde_json::Value, ScriptError>, Option<String>), String> {
        start(None);
        block_on(run("t twice".to_owned(), engine(net), cancel, |services| {
            Box::pin(async move {
                let thread = std::thread::current().name().map(str::to_owned);
                let hosts = ["a.com".to_owned()];
                let sandbox = Sandbox {
                    plugin: "t",
                    hosts: &hosts,
                    config: &[],
                    services,
                };
                (call(PLUGIN, &sandbox, "twice", &[]).await, thread)
            })
        }))
    }

    #[test]
    fn plugins_run_on_plugin_threads_with_engine_network() {
        let net = Rc::new(FakeNet::default());
        let (result, thread) = twice(&net, CancelToken::default()).unwrap();
        assert_eq!(result, Ok(json!(42)));
        assert!(thread.unwrap().starts_with("ntv-plugins-"));
        let caller = std::thread::current().name().map(str::to_owned);
        assert_eq!(*net.threads.borrow(), [caller]);
    }

    #[test]
    fn engine_cancels_calls_on_plugin_threads() {
        let net = Rc::new(FakeNet {
            hang: true,
            ..Default::default()
        });
        let token = CancelToken::default();
        let later = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            later.cancel();
        });
        let (result, _) = twice(&net, token).unwrap();
        assert_eq!(result, Err(ScriptError::Cancelled));
    }

    #[test]
    fn panic_does_not_affect_later_calls() {
        start(None);
        let net = Rc::new(FakeNet::default());
        let e = block_on(run(
            "t panic".to_owned(),
            engine(&net),
            CancelToken::default(),
            |_| -> LocalBoxFuture<'static, ()> { Box::pin(async { panic!("坏了") }) },
        ))
        .unwrap_err();
        assert!(e.contains("插件运行时出错"), "{e}");
        let (result, _) = twice(&net, CancelToken::default()).unwrap();
        assert_eq!(result, Ok(json!(42)));
    }

    #[test]
    fn concurrent_calls_use_different_threads() {
        let pool = Pool::new(2, shared(PluginStorage::memory()));
        let (tx, rx) = std::sync::mpsc::channel();
        for _ in 0..2 {
            let tx = tx.clone();
            pool.submit(Box::new(move |_| {
                let name = std::thread::current().name().map(str::to_owned);
                Box::pin(async move {
                    let _ = tx.send(name);
                    std::future::pending::<()>().await;
                })
            }))
            .unwrap();
        }
        let timeout = Duration::from_secs(5);
        assert_ne!(
            rx.recv_timeout(timeout).unwrap(),
            rx.recv_timeout(timeout).unwrap()
        );
    }

    #[test]
    fn storage_is_flushed_after_call() {
        let dir = crate::test_support::ScratchDir::empty("worker-flush");
        let pool = Pool::new(1, shared(PluginStorage::new(Some(dir.0.clone()))));
        let (tx, rx) = std::sync::mpsc::channel();
        pool.submit(Box::new(move |shared| {
            shared.storage.set("p", "k", "v");
            Box::pin(async move {
                let _ = tx.send(());
            })
        }))
        .unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let file = dir.path().join("plugin-storage/p.json");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"k":"v"}"#);
    }
}
