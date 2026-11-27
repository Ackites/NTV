//! The plugin bytecode cache: one source is compiled once. Every call still creates a new runtime (plugins and calls never affect each other),
//! only the parsing and compiling is skipped (about 0.3 ms for a plugin of a dozen KB such as Apple CMS, and tapping play once calls every playback source).
//!

use std::{cell::RefCell, collections::VecDeque, rc::Rc};

/// At most this many plugins' bytecode is cached (usually no more than a dozen are installed).
const CAPACITY: usize = 32;

thread_local! {
    /// (source, bytecode), the most recently used last.
    static CACHE: RefCell<VecDeque<(Rc<str>, Rc<[u8]>)>> = RefCell::default();
}

/// The compiled bytecode of this source; `None` without one.
pub fn get(source: &str) -> Option<Rc<[u8]>> {
    CACHE.with_borrow_mut(|cache| {
        let index = cache.iter().position(|(s, _)| &**s == source)?;
        let entry = cache.remove(index)?;
        let bytes = entry.1.clone();
        cache.push_back(entry);
        Some(bytes)
    })
}

pub fn put(source: &str, bytes: Vec<u8>) {
    CACHE.with_borrow_mut(|cache| {
        cache.retain(|(s, _)| &**s != source);
        if cache.len() >= CAPACITY {
            cache.pop_front();
        }
        cache.push_back((source.into(), bytes.into()));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 最久没用的先丢() {
        for i in 0..CAPACITY {
            put(&format!("s{i}"), vec![i as u8]);
        }
        // s0 was used, so it becomes the most recent; storing another one drops s1
        assert_eq!(get("s0").as_deref(), Some(&[0u8][..]));
        put("new", vec![9]);
        assert!(get("s1").is_none());
        assert!(get("s0").is_some() && get("new").is_some());
        // The same source stored again: replaced
        put("new", vec![7]);
        assert_eq!(get("new").as_deref(), Some(&[7u8][..]));
    }
}
