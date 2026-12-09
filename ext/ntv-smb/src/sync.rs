//! Minimal cancel-safe async mutex with zero external dependencies.
//!
//! Used exclusively to serialize rare `&mut SmbClient` operations (initial share connects and DFS
//! referral fallbacks) without blocking the caller's executor thread across network awaits.

use std::{
    cell::UnsafeCell,
    future::Future,
    ops::{Deref, DerefMut},
    pin::Pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

struct LockState {
    locked: bool,
    waiters: Vec<Waker>,
}

/// Asynchronous mutual-exclusion lock that never blocks the polling thread.
pub(crate) struct AsyncMutex<T> {
    state: Mutex<LockState>,
    value: UnsafeCell<T>,
}

// SAFETY: Access to `value` is strictly serialized by `state.locked`.
unsafe impl<T: Send> Send for AsyncMutex<T> {}
unsafe impl<T: Send> Sync for AsyncMutex<T> {}

impl<T> AsyncMutex<T> {
    pub(crate) fn new(value: T) -> Self {
        Self {
            state: Mutex::new(LockState {
                locked: false,
                waiters: Vec::new(),
            }),
            value: UnsafeCell::new(value),
        }
    }

    /// Acquires the lock asynchronously; dropping the returned future before readiness is safe.
    pub(crate) fn lock(&self) -> LockFuture<'_, T> {
        LockFuture { mutex: self }
    }
}

pub(crate) struct LockFuture<'a, T> {
    mutex: &'a AsyncMutex<T>,
}

impl<'a, T> Future for LockFuture<'a, T> {
    type Output = AsyncMutexGuard<'a, T>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut state = self.mutex.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.locked {
            state.locked = true;
            return Poll::Ready(AsyncMutexGuard { mutex: self.mutex });
        }
        if !state.waiters.iter().any(|w| w.will_wake(cx.waker())) {
            state.waiters.push(cx.waker().clone());
        }
        Poll::Pending
    }
}

pub(crate) struct AsyncMutexGuard<'a, T> {
    mutex: &'a AsyncMutex<T>,
}

impl<T> Deref for AsyncMutexGuard<'_, T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        // SAFETY: Holding the guard guarantees exclusive access.
        unsafe { &*self.mutex.value.get() }
    }
}

impl<T> DerefMut for AsyncMutexGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        // SAFETY: Holding the guard guarantees exclusive access.
        unsafe { &mut *self.mutex.value.get() }
    }
}

impl<T> Drop for AsyncMutexGuard<'_, T> {
    fn drop(&mut self) {
        let waiters = {
            let mut state = self.mutex.state.lock().unwrap_or_else(|e| e.into_inner());
            state.locked = false;
            std::mem::take(&mut state.waiters)
        };
        for waker in waiters {
            waker.wake();
        }
    }
}
