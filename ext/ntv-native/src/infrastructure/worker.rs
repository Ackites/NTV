//! The plugin thread pool: plugin scripts all run on dedicated plugin threads rather than the engine thread (where the TSX UI runs),
//! so even a plugin's heaviest work (parsing a big page, a loop spinning for the second or two before it is interrupted) never makes the UI stutter.
//!
//! There are as many threads as CPU cores minus one, kept between [`MIN_THREADS`] and [`MAX_THREADS`]: when several sources' responses arrive at once the parsing really runs in parallel
//! and a slow plugin only blocks the calls on its own thread. Every thread is a `LocalPool` whose calls
//! yield to each other while waiting on the network. A new call goes to the thread with the fewest calls in hand (rotating when equal). A QuickJS runtime cannot cross threads,
//! so one call stays on one thread from start to finish.
//!
//! Only one thing has to go back to the engine thread: nsh's `fetch` and `timer` work in an engine task only. So every call:
//!
//! ```text
//! the engine thread (the async function exported to TSX)          some plugin thread (a LocalPool with several calls at once)
//!   run(work) ── the job ───────────────────────▶ work(services) runs the plugin
//!     ◀── Io::Fetch / Io::Sleep ───────────────── services.fetcher / timer (coming back over a channel)
//!     nsh fetch / timer, the result handed back over a oneshot ───▶
//!     ◀── the result ──────────────────────────── the call ends and the changed plugin storage is written
//! ```
//!
//! The engine side's `run` does this call's network and timing while it waits ([`Engine`]: nsh's `fetch` and `timer` in the app
//! and a fake in the tests); when the plugin side drops a request (a cancel, a timeout) the engine side drops it too.
//!
//! Shared across the threads: the plugin storage ([`PluginStorage`], writing what changed at the end of every call), the bytecode cache and the HTTP response cache
//! (both in `script`, locking themselves). A panicking call is lost on its own and the thread carries on.
//!
//! Every call records its queue time (from handing over the job to starting), its time on the plugin thread (the script really computing, without waiting on the network)
//! and its total time, all into the debug log with anything above [`SLOW`] logged as a warning.

use std::{
    future::Future,
    panic::AssertUnwindSafe,
    path::PathBuf,
    pin::pin,
    rc::Rc,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    task::Poll,
    time::{Duration, Instant},
};

use super::{
    http::{HttpError, Reply, Request},
    script::{
        CALL_DEADLINE, FetchFuture, Fetcher, HttpCache, Memo, NetworkShares, PluginStorage,
        Services, SleepFuture, Timer, cancel::CancelToken,
    },
};
use crate::i18n::tr;
use futures::{
    FutureExt, StreamExt,
    channel::{mpsc, oneshot},
    executor::LocalPool,
    future::LocalBoxFuture,
    stream::FuturesUnordered,
    task::LocalSpawnExt,
};

/// The side that really does the network and timing on the engine thread.
#[derive(Clone)]
pub struct Engine {
    pub fetcher: Rc<dyn Fetcher>,
    pub timer: Rc<dyn Timer>,
}

/// At least this many plugin threads, so one slow plugin does not block every call.
const MIN_THREADS: usize = 2;
/// At most this many plugin threads, since more only take more memory (every call having a runtime of its own) and the sources' responses rarely arrive in greater numbers at once.
const MAX_THREADS: usize = 4;
/// The plugin threads' stack: QuickJS caps itself at 1 MB, with room left for the host functions and parsing.
const STACK_SIZE: usize = 8 * 1024 * 1024;
/// A queue or compute time beyond this is logged as a warning.
const SLOW: Duration = Duration::from_millis(100);

/// The I/O the plugin thread has done for it.
enum Io {
    Fetch(Request, oneshot::Sender<Result<Reply, HttpError>>),
    Sleep(Duration, oneshot::Sender<()>),
}

/// The host data shared across the threads: the plugin storage and the memory caches.
#[derive(Clone)]
struct Shared {
    storage: PluginStorage,
    memo: Memo,
    http_cache: HttpCache,
}

/// One job handed to a plugin thread: it gets the shared host data and returns the future to run.
type Job = Box<dyn FnOnce(Shared) -> LocalBoxFuture<'static, ()> + Send>;

/// One plugin thread: the job entry point and the calls it holds.
struct Worker {
    jobs: mpsc::UnboundedSender<Job>,
    load: Arc<AtomicUsize>,
}

/// The plugin thread pool.
struct Pool {
    workers: Vec<Worker>,
    /// Which thread to start from when the call counts are equal (rotating).
    next: AtomicUsize,
}

static POOL: OnceLock<Pool> = OnceLock::new();

/// Starts the plugin thread pool (once only). `data_dir` is the app data directory holding the plugin storage.
pub fn start(data_dir: Option<PathBuf>) {
    POOL.get_or_init(|| {
        Pool::new(
            thread_count(),
            Shared {
                storage: PluginStorage::new(data_dir),
                memo: Memo::new(),
                http_cache: HttpCache::new(),
            },
        )
    });
}

/// The CPU core count minus one (leaving one for the engine thread), kept between [`MIN_THREADS`] and [`MAX_THREADS`].
fn thread_count() -> usize {
    std::thread::available_parallelism()
        .map_or(MIN_THREADS, |n| n.get().saturating_sub(1))
        .clamp(MIN_THREADS, MAX_THREADS)
}

impl Pool {
    fn new(count: usize, shared: Shared) -> Self {
        let workers = (0..count).map(|i| spawn(i, shared.clone())).collect();
        log::info!("ntv.plugin: {count} plugin threads");
        Self {
            workers,
            next: AtomicUsize::new(0),
        }
    }

    /// Hands it to the thread with the fewest calls in hand.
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

/// Starts plugin thread `index`.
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
                        let outcome = AssertUnwindSafe(job(shared)).catch_unwind().await;
                        if outcome.is_err() {
                            log::error!("ntv.plugin: a plugin call panicked and was dropped");
                        }
                        // Offload dirty plugin storage writes off the worker's `LocalPool` thread.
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

/// Runs one call `work` on a plugin thread (which gets this call's host services) while the engine side does its network and timing until the result comes back.
/// `label` is the name written into the timing log (such as "maccms source.search"). A panicking call gives "插件运行时出错".
/// It has to be called in an engine task (the exported async functions are).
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
            // SMB does not go through the engine thread: ntv-smb runs on its own smol reactor (nsh's fetch only covers HTTP)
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

/// Runs `work` while accumulating the time it holds the thread (the sum of every poll's duration, the script computing without waiting on the network).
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

/// Writes one call's timings: queue, compute and total.
fn report(label: &str, waited: Duration, busy: Duration, total: Duration) {
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    let line = format!(
        "ntv.plugin: {label} queued {:.1} ms, computed {:.1} ms, {:.1} ms in all",
        ms(waited),
        ms(busy),
        ms(total)
    );
    if waited >= SLOW || busy >= SLOW {
        log::warn!("{line}");
    } else {
        log::debug!("{line}");
    }
}

/// Hands a job to a plugin thread without waiting for it (deleting plugin storage, say); storage changed afterwards is still written.
pub fn post(job: impl FnOnce(&PluginStorage) + Send + 'static) {
    let job: Job = Box::new(move |shared| {
        job(&shared.storage);
        Box::pin(async {})
    });
    if let Err(e) = submit(job) {
        log::warn!("ntv.plugin: {e}");
    }
}

/// Does one piece of I/O on the engine side, giving up once the plugin side no longer wants it (the receiver being dropped).
fn serve(engine: &Engine, io: Io) -> LocalBoxFuture<'static, ()> {
    match io {
        Io::Fetch(request, mut reply) => {
            let mut send = engine.fetcher.send(request);
            Box::pin(async move {
                let outcome = std::future::poll_fn(|cx| {
                    if let Poll::Ready(result) = send.as_mut().poll(cx) {
                        return Poll::Ready(Some(result));
                    }
                    reply.poll_canceled(cx).map(|()| None)
                })
                .await;
                if let Some(result) = outcome {
                    let _ = reply.send(result);
                }
            })
        }
        Io::Sleep(duration, mut woke) => {
            let mut delay = engine.timer.sleep(duration);
            Box::pin(async move {
                let elapsed = std::future::poll_fn(|cx| {
                    if delay.as_mut().poll(cx).is_ready() {
                        return Poll::Ready(true);
                    }
                    woke.poll_canceled(cx).map(|()| false)
                })
                .await;
                if elapsed {
                    let _ = woke.send(());
                }
            })
        }
    }
}

/// The network and timing of a plugin thread, handed to the engine thread.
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
    use crate::infrastructure::script::{Sandbox, ScriptError, ThreadTimer, block_on, call};

    /// The engine side's fake network, recording the thread it was called on and never answering with `hang`.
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

    const PLUGIN: &str = r#"
export async function twice() { return JSON.parse(await http.get("https://a.com/n")).n * 2; }
"#;

    fn engine(net: &Rc<FakeNet>) -> Engine {
        Engine {
            fetcher: net.clone(),
            timer: Rc::new(ThreadTimer),
        }
    }

    /// Runs `PLUGIN`'s `twice` on a plugin thread, giving back the result and the name of the thread that ran it.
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
        // The request goes out on the thread calling run (the test thread here and the engine thread in the app)
        let caller = std::thread::current().name().map(str::to_owned);
        assert_eq!(*net.threads.borrow(), [caller]);
    }

    #[test]
    fn engine_cancels_calls_on_plugin_threads() {
        let net = Rc::new(FakeNet {
            hang: true,
            ..FakeNet::default()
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
                    // Never ending, so the calls in hand stay at 1 and the next call should go to another thread
                    let _ = tx.send(name);
                    std::future::pending::<()>().await;
                })
            }))
            .unwrap();
        }
        let timeout = Duration::from_secs(5);
        let a = rx.recv_timeout(timeout).unwrap();
        let b = rx.recv_timeout(timeout).unwrap();
        assert_ne!(a, b);
    }

    #[test]
    fn storage_is_flushed_after_call() {
        let dir = std::env::temp_dir().join(format!("ntv-worker-flush-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let pool = Pool::new(1, shared(PluginStorage::new(Some(dir.clone()))));
        let (tx, rx) = std::sync::mpsc::channel();
        pool.submit(Box::new(move |shared| {
            shared.storage.set("p", "k", "v");
            Box::pin(async move {
                let _ = tx.send(());
            })
        }))
        .unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let file = dir.join("plugin-storage/p.json");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !file.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"k":"v"}"#);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A timing measurement (not run by default): 8 Apple CMS searches (87 KB of JSON) arriving at once, how long until all are parsed.
    /// `cargo test --release pool_bench -- --ignored --nocapture`
    #[test]
    #[ignore = "耗时测量，手动运行"]
    fn pool_bench() {
        use crate::{application::builtins, infrastructure::script::Services};

        struct Fixture(Arc<String>);
        impl Fetcher for Fixture {
            fn send(&self, _: Request) -> FetchFuture {
                let body = (*self.0).clone();
                Box::pin(async move { Ok(Reply::text(body)) })
            }
        }
        let body = Arc::new(
            std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/maccms/lz-search.json"
            ))
            .unwrap(),
        );
        const CALLS: usize = 8;
        for threads in [1, 2, 4] {
            let pool = Pool::new(threads, shared(PluginStorage::memory()));
            let mut best = Duration::MAX;
            for _ in 0..20 {
                let (tx, rx) = std::sync::mpsc::channel();
                let started = Instant::now();
                for _ in 0..CALLS {
                    let (tx, body) = (tx.clone(), body.clone());
                    pool.submit(Box::new(move |_| {
                        Box::pin(async move {
                            let hosts = ["*".to_owned()];
                            let config = [(
                                "api".to_owned(),
                                json!("https://a.com/api.php/provide/vod/"),
                            )];
                            let sandbox = Sandbox {
                                plugin: "bench",
                                hosts: &hosts,
                                config: &config,
                                services: Services::with_fetcher(Rc::new(Fixture(body))),
                            };
                            let args = [json!("片"), json!(1)];
                            let result =
                                call(builtins::script("maccms"), &sandbox, "source.search", &args)
                                    .await;
                            let _ = tx.send(result.is_ok());
                        })
                    }))
                    .unwrap();
                }
                for _ in 0..CALLS {
                    assert!(rx.recv().unwrap());
                }
                best = best.min(started.elapsed());
            }
            println!(
                "{CALLS} 个搜索同时到达，{threads} 个插件线程：{:.1} ms",
                best.as_secs_f64() * 1000.0
            );
        }
    }
}
