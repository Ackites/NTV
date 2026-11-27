//! so even a plugin's heaviest work (parsing a big page, a loop spinning for the second or two before it is interrupted) never makes the UI stutter.
//!
//! Only one thing has to go back to the engine thread: nsh's `fetch` and `timer` work in an engine task only. So every call:
//!
//! ```text
//!   run(work) ── the job ───────────────────────▶ work(services) runs the plugin
//!     ◀── Io::Fetch / Io::Sleep ───────────────── services.fetcher / timer (coming back over a channel)
//!     nsh fetch / timer, the result handed back over a oneshot ───▶
//! ```
//!
//! The engine side's `run` does this call's network and timing while it waits ([`Engine`]: nsh's `fetch` and `timer` in the app
//! and a fake in the tests); when the plugin side drops a request (a cancel, a timeout) the engine side drops it too.

use std::{
    future::Future,
    panic::AssertUnwindSafe,
    path::PathBuf,
    pin::pin,
    rc::Rc,
    sync::{Mutex, OnceLock},
    task::Poll,
    time::Duration,
};

use super::{
    http::{Reply, Request},
    script::{
        CALL_DEADLINE, FetchFuture, Fetcher, FileStorage, PluginStorage, Services, SleepFuture,
        Timer, cancel::CancelToken,
    },
};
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

/// The plugin threads' stack: QuickJS caps itself at 1 MB, with room left for the host functions and parsing.
const STACK_SIZE: usize = 8 * 1024 * 1024;

/// The I/O the plugin thread has done for it.
enum Io {
    Fetch(Request, oneshot::Sender<Result<Reply, String>>),
    Sleep(Duration, oneshot::Sender<()>),
}

type Job = Box<dyn FnOnce(Rc<dyn PluginStorage>) -> LocalBoxFuture<'static, ()> + Send>;

static JOBS: OnceLock<Mutex<mpsc::UnboundedSender<Job>>> = OnceLock::new();

pub fn start(data_dir: Option<PathBuf>) {
    JOBS.get_or_init(|| {
        let (tx, mut rx) = mpsc::unbounded::<Job>();
        std::thread::Builder::new()
            .name("ntv-plugins".to_owned())
            .stack_size(STACK_SIZE)
            .spawn(move || {
                let storage: Rc<dyn PluginStorage> = Rc::new(FileStorage::new(data_dir));
                let mut pool = LocalPool::new();
                let spawner = pool.spawner();
                pool.run_until(async move {
                    while let Some(job) = rx.next().await {
                        let work = AssertUnwindSafe(job(storage.clone())).catch_unwind();
                        let task = work.map(|outcome| {
                            if outcome.is_err() {
                                log::error!("ntv.plugin: 插件调用 panic，已丢弃这次调用");
                            }
                        });
                        if spawner.spawn_local(task).is_err() {
                            log::error!("ntv.plugin: 插件线程无法再接收调用");
                        }
                    }
                });
            })
            .expect("启动插件线程失败");
        Mutex::new(tx)
    });
}

fn submit(job: Job) -> Result<(), String> {
    let jobs = JOBS.get().ok_or("插件线程还没有启动")?;
    let sender = jobs.lock().map_err(|_| "插件线程不可用")?;
    sender
        .unbounded_send(job)
        .map_err(|_| "插件线程已停止".to_owned())
}

/// Runs one call `work` on a plugin thread (which gets this call's host services) while the engine side does its network and timing until the result comes back.
pub async fn run<T, F>(engine: Engine, cancel: CancelToken, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Services) -> LocalBoxFuture<'static, T> + Send + 'static,
{
    let (io_tx, mut io_rx) = mpsc::unbounded::<Io>();
    let (done_tx, done_rx) = oneshot::channel::<T>();
    submit(Box::new(move |storage| {
        let proxy = Rc::new(Proxy(io_tx));
        let services = Services {
            fetcher: proxy.clone(),
            timer: proxy,
            storage,
            cancel,
            deadline: CALL_DEADLINE,
        };
        Box::pin(async move {
            let _ = done_tx.send(work(services).await);
        })
    }))?;

    let mut done = pin!(done_rx);
    let mut serving: FuturesUnordered<LocalBoxFuture<'static, ()>> = FuturesUnordered::new();
    let mut io_open = true;
    std::future::poll_fn(|cx| {
        if let Poll::Ready(outcome) = done.as_mut().poll(cx) {
            return Poll::Ready(outcome.map_err(|_| "插件运行时出错（详见日志）".to_owned()));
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

pub fn post(job: impl FnOnce(Rc<dyn PluginStorage>) + Send + 'static) {
    let job: Job = Box::new(move |storage| {
        job(storage);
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
            sent.map_err(|_| "网络不可用：调用已结束".to_owned())?;
            rx.await.map_err(|_| "网络请求被丢弃".to_owned())?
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
        block_on(run(engine(net), cancel, |services| {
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
    fn 插件在插件线程上执行_网络由引擎这一侧做() {
        let net = Rc::new(FakeNet::default());
        let (result, thread) = twice(&net, CancelToken::default()).unwrap();
        assert_eq!(result, Ok(json!(42)));
        assert_eq!(thread.as_deref(), Some("ntv-plugins"));
        // The request goes out on the thread calling run (the test thread here and the engine thread in the app)
        let caller = std::thread::current().name().map(str::to_owned);
        assert_eq!(*net.threads.borrow(), [caller]);
    }

    #[test]
    fn 从引擎这一侧取消插件线程上的调用() {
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
    fn 一次调用_panic_不影响之后的调用() {
        start(None);
        let net = Rc::new(FakeNet::default());
        let e = block_on(run(
            engine(&net),
            CancelToken::default(),
            |_| -> LocalBoxFuture<'static, ()> { Box::pin(async { panic!("坏了") }) },
        ))
        .unwrap_err();
        assert!(e.contains("插件运行时出错"), "{e}");
        let (result, _) = twice(&net, CancelToken::default()).unwrap();
        assert_eq!(result, Ok(json!(42)));
    }
}
