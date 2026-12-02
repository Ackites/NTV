//! Cancelling plugin calls: when the UI no longer needs a result (a page was left, the keyword changed) TSX cancels the call with the token it passed in.
//!
//! Cancelling acts on two places at once:
//! - a pending network request and `util.sleep`: [`CancelToken::cancelled`] races the call, so cancelling drops the whole call (and the request with it);
//! - the running script: QuickJS's interrupt check reads [`CancelToken::is_cancelled`], so even a busy loop stops.
//!
//! Tokens are allocated by TSX (one per call) and the registry lives on the engine thread (cancellations come from TSX); the token crosses to the plugin thread.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
};

use futures::task::AtomicWaker;

/// One call's cancellation token: cloneable and cross-thread.
#[derive(Clone, Default)]
pub struct CancelToken(Arc<State>);

#[derive(Default)]
struct State {
    cancelled: AtomicBool,
    waker: AtomicWaker,
}

impl CancelToken {
    /// Cancels (cancelling again is harmless).
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
        self.0.waker.wake();
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }

    /// A future that completes on cancellation.
    pub fn cancelled(&self) -> Cancelled {
        Cancelled(self.clone())
    }
}

/// The future of [`CancelToken::cancelled`].
pub struct Cancelled(CancelToken);

impl Future for Cancelled {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let state = &self.0.0;
        if state.cancelled.load(Ordering::Acquire) {
            return Poll::Ready(());
        }
        state.waker.register(cx.waker());
        // Checked once more after registering, so a cancellation made before it is not missed
        if state.cancelled.load(Ordering::Acquire) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    }
}

/// At most this many cancellations arriving before their call are remembered (cancelled before it starts: it is void when it does).
const MAX_EARLY: usize = 256;

#[derive(Default)]
struct Registry {
    /// The calls in flight: token id → token.
    running: HashMap<u32, CancelToken>,
    /// The cancellations that arrived early.
    early: VecDeque<u32>,
}

thread_local! {
    static REGISTRY: RefCell<Registry> = RefCell::default();
}

/// Registers one call; with a `None` token the call cannot be cancelled. The returned guard unregisters it when the call ends.
pub fn register(ticket: Option<u32>) -> Registration {
    let token = CancelToken::default();
    if let Some(ticket) = ticket {
        REGISTRY.with_borrow_mut(|r| {
            if let Some(i) = r.early.iter().position(|t| *t == ticket) {
                r.early.remove(i);
                token.cancel();
            }
            r.running.insert(ticket, token.clone());
        });
    }
    Registration { ticket, token }
}

/// Cancels the call with the token `ticket`; when the call has not started it is recorded and voided as soon as it does.
pub fn cancel(ticket: u32) {
    REGISTRY.with_borrow_mut(|r| match r.running.get(&ticket) {
        Some(token) => token.cancel(),
        None => {
            if r.early.len() >= MAX_EARLY {
                r.early.pop_front();
            }
            r.early.push_back(ticket);
        }
    });
}

/// The registration of one call: it holds the token and unregisters on drop.
pub struct Registration {
    ticket: Option<u32>,
    pub token: CancelToken,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(ticket) = self.ticket {
            REGISTRY.with_borrow_mut(|r| {
                r.running.remove(&ticket);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::script::block_on;

    #[test]
    fn cancels_running_and_pending_calls() {
        let running = register(Some(1));
        assert!(!running.token.is_cancelled());
        cancel(1);
        assert!(running.token.is_cancelled());
        block_on(running.token.cancelled());
        // Cancelled before it started: void as soon as it does
        cancel(2);
        assert!(register(Some(2)).token.is_cancelled());
        // Unregistered once it ended: cancelling the same token again is only recorded
        drop(running);
        assert!(!register(Some(3)).token.is_cancelled());
        assert!(!register(None).token.is_cancelled());
    }
}
