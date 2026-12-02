//! The total memory of the plugin runtimes: all plugin calls running at once together stay within [`TOTAL`].
//!
//! Every call has its own limit too (`MEMORY_LIMIT`, accounted by QuickJS itself), but with dozens of calls running at once (one per playback source while matching)
//! a per-call limit cannot stop the total from running away. Each runtime is given the [`Budgeted`] allocator: before asking the system for memory it records it in the global
//! account and refuses beyond the total, so that allocation fails, QuickJS raises out of memory and only that call fails without affecting the app.
//!
//! QuickJS allocates small blocks inside 4 KB chunks itself, so this only sees chunk refills and large allocations and the accounting cost is negligible.
//! The memory itself comes from Rust's global allocator ([`RustAllocator`], which records the size in front of each block and gives it back on free).
//! It is only used by the plugin runtimes; the runtime nsh runs the UI with is unaffected.

use std::sync::atomic::{AtomicUsize, Ordering};

use rquickjs::allocator::{Allocator, RustAllocator};

/// At most this much memory across all plugin calls.
pub const TOTAL: usize = 256 * 1024 * 1024;

/// The global account.
static USED: Budget = Budget::new(TOTAL);

/// One memory account: it tracks how much is used and refuses beyond the total.
pub struct Budget {
    total: usize,
    used: AtomicUsize,
}

impl Budget {
    pub const fn new(total: usize) -> Self {
        Self {
            total,
            used: AtomicUsize::new(0),
        }
    }

    /// Records `bytes`; beyond the total nothing is recorded and `false` is returned.
    /// Only added when it fits: adding first and taking back a refusal would show the refused bytes to the calls
    /// reserving in between, failing their allocations too.
    fn reserve(&self, bytes: usize) -> bool {
        self.used
            .try_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                used.checked_add(bytes).filter(|&next| next <= self.total)
            })
            .is_ok()
    }

    fn release(&self, bytes: usize) {
        self.used.fetch_sub(bytes, Ordering::AcqRel);
    }

    #[cfg(test)]
    fn used(&self) -> usize {
        self.used.load(Ordering::Acquire)
    }
}

/// Memory a plugin call holds outside QuickJS (an `html.parse` document tree) recorded in the same account, so the
/// total covers it as well; given back when dropped.
pub(crate) struct Reservation(usize);

impl Reservation {
    /// Records `bytes`; `None` when that would go beyond the total.
    pub(crate) fn new(bytes: usize) -> Option<Self> {
        // Not `then_some(Self(bytes))`: that builds the value either way, and dropping it after a refusal would give back bytes never taken
        if USED.reserve(bytes) {
            Some(Self(bytes))
        } else {
            None
        }
    }

    /// Records `more` on top; `false` (nothing recorded) when that would go beyond the total.
    pub(crate) fn grow(&mut self, more: usize) -> bool {
        let reserved = USED.reserve(more);
        if reserved {
            self.0 += more;
        }
        reserved
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        USED.release(self.0);
    }
}

/// The same rounding as [`RustAllocator`]: aligned to 8 bytes (the size it records, which is what `usable_size` returns).
fn rounded(size: usize) -> Option<usize> {
    Some(size.checked_add(7)? & !7)
}

/// The plugin runtimes' allocator: a [`RustAllocator`] that keeps the global account.
pub struct Budgeted;

impl Budgeted {
    /// Records and then allocates; a null pointer when recording or allocating fails (the account already rolled back).
    fn take(bytes: Option<usize>, allocate: impl FnOnce() -> *mut u8) -> *mut u8 {
        let Some(bytes) = bytes else {
            return std::ptr::null_mut();
        };
        if !USED.reserve(bytes) {
            return std::ptr::null_mut();
        }
        let ptr = allocate();
        if ptr.is_null() {
            USED.release(bytes);
        }
        ptr
    }
}

// SAFETY: allocation is delegated to RustAllocator (which satisfies the trait's contract); this only accounts before and after, with the same size it records in the block header.
unsafe impl Allocator for Budgeted {
    fn alloc(&mut self, size: usize) -> *mut u8 {
        Self::take(rounded(size), || RustAllocator.alloc(size))
    }

    fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
        if count == 0 || size == 0 {
            return std::ptr::null_mut();
        }
        let Some(total) = count.checked_mul(size) else {
            return std::ptr::null_mut();
        };
        Self::take(rounded(total), || RustAllocator.calloc(count, size))
    }

    unsafe fn dealloc(&mut self, ptr: *mut u8) {
        // SAFETY: ptr was allocated by this allocator (that is, RustAllocator)
        unsafe {
            USED.release(RustAllocator::usable_size(ptr));
            RustAllocator.dealloc(ptr);
        }
    }

    unsafe fn realloc(&mut self, ptr: *mut u8, new_size: usize) -> *mut u8 {
        let Some(new) = rounded(new_size) else {
            return std::ptr::null_mut();
        };
        // SAFETY: ptr was allocated by this allocator (that is, RustAllocator)
        let old = unsafe { RustAllocator::usable_size(ptr) };
        if new > old && !USED.reserve(new - old) {
            // On failure the original block stays valid (as with C's realloc)
            return std::ptr::null_mut();
        }
        // SAFETY: as above
        let moved = unsafe { RustAllocator.realloc(ptr, new_size) };
        if moved.is_null() {
            if new > old {
                USED.release(new - old);
            }
            return moved;
        }
        if new < old {
            USED.release(old - new);
        }
        moved
    }

    unsafe fn usable_size(ptr: *mut u8) -> usize {
        // SAFETY: ptr was allocated by this allocator (that is, RustAllocator)
        unsafe { RustAllocator::usable_size(ptr) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_beyond_budget_and_reuses_after_release() {
        let budget = Budget::new(100);
        assert!(budget.reserve(60));
        assert!(!budget.reserve(41), "合计 101 超出");
        assert_eq!(budget.used(), 60, "拒绝的不记");
        assert!(budget.reserve(40));
        budget.release(60);
        assert!(budget.reserve(50));
        assert_eq!(budget.used(), 90);
    }

    #[test]
    fn accounting_matches_block_header_size() {
        let mut a = Budgeted;
        for size in [1, 7, 8, 9, 4096, 100_000] {
            let ptr = a.alloc(size);
            // SAFETY: just allocated
            unsafe {
                assert_eq!(Budgeted::usable_size(ptr), rounded(size).unwrap());
                let grown = a.realloc(ptr, size * 3);
                assert_eq!(Budgeted::usable_size(grown), rounded(size * 3).unwrap());
                a.dealloc(grown);
            }
        }
        let zeroed = a.calloc(3, 5);
        // SAFETY: just allocated
        unsafe {
            assert_eq!(std::slice::from_raw_parts(zeroed, 15), &[0u8; 15]);
            assert_eq!(Budgeted::usable_size(zeroed), 16);
            a.dealloc(zeroed);
        }
    }

    #[test]
    fn reservation_beyond_the_total_is_refused() {
        // The global account is shared with the tests running at once, so only what cannot race is checked
        assert!(Reservation::new(TOTAL + 1).is_none());
        // A refused reservation gave nothing back that it had not taken (the account still has room)
        let mut reservation = Reservation::new(1024).expect("room for 1 KB");
        assert!(reservation.grow(1024));
        assert!(!reservation.grow(TOTAL));
    }

    #[test]
    fn refused_reservation_never_shows_to_others() {
        let budget = Budget::new(100);
        std::thread::scope(|s| {
            s.spawn(|| {
                for _ in 0..200_000 {
                    assert!(!budget.reserve(usize::MAX / 2));
                }
            });
            for _ in 0..200_000 {
                assert!(
                    budget.reserve(1),
                    "a refused reservation elsewhere made this one fail"
                );
                budget.release(1);
            }
        });
    }
}
