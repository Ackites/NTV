//! At most [`PER_HOST`] plugin requests run at once per site (comparable to a browser's connection count for one site); the rest queue and one is let through as each finishes.
//!
//! While matching playback sources one plugin requests the same site from several calls at once (a detail per candidate, a few pages of a directory), and without a limit that would open
//! a dozen connections to one site at once: a small resource site throttles or refuses outright, which is slower still. Different sites do not limit each other (playback sources are still searched concurrently).
//!
//! It is only used on the engine thread (every plugin request is sent through there), so the state is thread local and unlocked. A waiter that stops waiting (cancellation, a timeout)
//! leaves the queue by itself; when its turn comes it is gone and the slot goes to the next one.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
};

use futures::channel::oneshot;

/// At most this many requests at once for one site.
pub const PER_HOST: usize = 6;

#[derive(Default)]
struct Host {
    active: usize,
    waiting: VecDeque<oneshot::Sender<Permit>>,
}

thread_local! {
    static HOSTS: RefCell<HashMap<String, Host>> = RefCell::default();
}

/// One request slot: dropping it hands it to the next in the queue (or frees it when nobody is queued).
pub struct Permit {
    host: String,
}

impl Drop for Permit {
    fn drop(&mut self) {
        // Take the next queued one out of the table first (not holding the borrow while sending: a slot handed back by a failed send comes here again)
        let next = HOSTS.with_borrow_mut(|hosts| {
            let entry = hosts.get_mut(&self.host)?;
            match entry.waiting.pop_front() {
                Some(next) => Some(next),
                None => {
                    entry.active -= 1;
                    if entry.active == 0 {
                        hosts.remove(&self.host);
                    }
                    None
                }
            }
        });
        if let Some(next) = next {
            // The slot goes over together with the Permit; when the other side stopped waiting `send` returns it, and dropping it passes it on to the next
            let _ = next.send(Permit {
                host: std::mem::take(&mut self.host),
            });
        }
    }
}

/// The key of a site: scheme, host and port; the raw text when the URL cannot be parsed (the request itself fails without affecting other sites).
fn key_of(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(url) => format!(
            "{}://{}:{}",
            url.scheme(),
            url.host_str().unwrap_or_default(),
            url.port_or_known_default().unwrap_or_default()
        ),
        Err(_) => url.to_owned(),
    }
}

/// Takes a slot for the site of `url`: immediately when there is room, otherwise by queueing.
pub async fn acquire(url: &str) -> Permit {
    let host = key_of(url);
    let waiting = HOSTS.with_borrow_mut(|hosts| {
        let entry = hosts.entry(host.clone()).or_default();
        if entry.active < PER_HOST {
            entry.active += 1;
            return None;
        }
        let (tx, rx) = oneshot::channel();
        entry.waiting.push_back(tx);
        Some(rx)
    });
    match waiting {
        None => Permit { host },
        // The sender is only used up when it hands a slot over; it is never dropped for no reason (the entry stays while someone holds a slot)
        Some(rx) => rx.await.unwrap_or(Permit {
            host: String::new(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        pin::pin,
        task::{Context, Poll, Waker},
    };

    use super::*;

    fn now(url: &str) -> Option<Permit> {
        let mut future = pin!(acquire(url));
        match future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(permit) => Some(permit),
            Poll::Pending => None,
        }
    }

    #[test]
    fn excess_requests_to_a_host_queue() {
        let held: Vec<Permit> = (0..PER_HOST)
            .map(|_| now("https://a.example/x").unwrap())
            .collect();
        // Other sites are unaffected; different paths and port spellings of one site count as the same
        assert!(now("https://b.example/").is_some());
        let mut cx = Context::from_waker(Waker::noop());
        // The one queued first stopped waiting: its turn goes to the next
        let mut gone = Box::pin(acquire("https://a.example/z"));
        assert!(gone.as_mut().poll(&mut cx).is_pending());
        let mut waiting = Box::pin(acquire("https://a.example:443/y"));
        assert!(waiting.as_mut().poll(&mut cx).is_pending());
        drop(gone);
        let mut held = held.into_iter();
        drop(held.next());
        let Poll::Ready(_turn) = waiting.as_mut().poll(&mut cx) else {
            panic!("名额应顺延给还在等的那个");
        };
        HOSTS.with_borrow(|hosts| assert_eq!(hosts["https://a.example:443"].active, PER_HOST));
    }

    #[test]
    fn released_slots_leave_no_record() {
        let permits: Vec<Permit> = (0..3).map(|_| now("https://c.example/").unwrap()).collect();
        drop(permits);
        HOSTS.with_borrow(|hosts| assert!(!hosts.contains_key("https://c.example:443")));
    }
}
