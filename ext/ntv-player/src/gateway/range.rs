//! RFC 9110 §14.1.2 single byte-range and `Content-Range` parsing and clamping.
//!
//! Mirrors Android `ByteRange.java` and `LocalMediaProxy.totalFromContentRange`:
//! - Only single `bytes=` ranges (`bytes=first-last`, `bytes=first-`, `bytes=-suffix`) are served;
//!   malformed, multi-range, non-`bytes`, backwards, or zero-suffix headers return `None` so callers
//!   fall back to `200 OK` with the full representation (RFC 9110 §14.2).
//! - Numeric fields accept at most 18 ASCII digits so `last - first + 1` can never overflow `u64`.

/// A single parsed HTTP `Range` byte-range specifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ByteRange {
    /// `bytes=first-` (`last == None`) or `bytes=first-last` (`last == Some(end)` with `end >= first`).
    From { first: u64, last: Option<u64> },
    /// `bytes=-suffix` (the last `suffix` bytes, always `>= 1`).
    Suffix(u64),
}

/// A concrete inclusive byte interval `[start, end]` resolved against a representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ResolvedRange {
    pub(crate) start: u64,
    pub(crate) end: u64,
}

/// Parsed upstream `Content-Range` header value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ParsedContentRange {
    /// Inclusive `(start, end)` if present (`None` for unsatisfied `bytes */total`).
    pub(crate) span: Option<(u64, u64)>,
    /// Complete entity byte length after `/`, or `None` when wildcard `*`.
    pub(crate) total: Option<u64>,
}

impl ByteRange {
    /// Parses a `Range` header value, returning `None` for missing or unsupported headers.
    pub(crate) fn parse(header: &str) -> Option<Self> {
        let trimmed = header.trim();
        let prefix = trimmed.get(..6)?;
        if !prefix.eq_ignore_ascii_case("bytes=") {
            return None;
        }
        let spec = &trimmed[6..];
        if spec.contains(',') {
            return None;
        }
        let (from_raw, to_raw) = spec.split_once('-')?;
        let from = from_raw.trim();
        let to = to_raw.trim();
        if from.is_empty() {
            let suffix = parse_digits(to)?;
            return (suffix > 0).then_some(Self::Suffix(suffix));
        }
        let first = parse_digits(from)?;
        if to.is_empty() {
            return Some(Self::From { first, last: None });
        }
        let last = parse_digits(to)?;
        if last < first {
            return None;
        }
        Some(Self::From {
            first,
            last: Some(last),
        })
    }

    /// Formats the specifier as an upstream HTTP `Range` header value.
    pub(crate) fn to_header_value(self) -> String {
        match self {
            Self::From {
                first,
                last: Some(last),
            } => format!("bytes={first}-{last}"),
            Self::From { first, last: None } => format!("bytes={first}-"),
            Self::Suffix(suffix) => format!("bytes=-{suffix}"),
        }
    }

    /// Resolves and clamps this range against a known entity length `total`.
    ///
    /// Returns `None` when the range is unsatisfiable (`total == 0` or `first >= total`),
    /// signalling that the server must respond with `416 Range Not Satisfiable`.
    pub(crate) fn resolve(self, total: u64) -> Option<ResolvedRange> {
        if total == 0 {
            return None;
        }
        match self {
            Self::From { first, last } => {
                if first >= total {
                    return None;
                }
                let end = match last {
                    Some(l) => l.min(total - 1),
                    None => total - 1,
                };
                Some(ResolvedRange { start: first, end })
            }
            Self::Suffix(suffix) => {
                let start = total.saturating_sub(suffix);
                Some(ResolvedRange {
                    start,
                    end: total - 1,
                })
            }
        }
    }
}

impl ResolvedRange {
    /// Number of bytes covered by `[start, end]` inclusive.
    pub(crate) fn len(self) -> u64 {
        self.end - self.start + 1
    }

    /// Formats `Content-Range: bytes start-end/total` (or `/*` when `total` is unknown).
    #[cfg(test)]
    pub(crate) fn content_range_value(self, total: Option<u64>) -> String {
        match total {
            Some(total) => format!("bytes {}-{}/{total}", self.start, self.end),
            None => format!("bytes {}-{}/*", self.start, self.end),
        }
    }
}

/// Parses an upstream `Content-Range` header (`bytes start-end/total`, `bytes start-end/*`, or `bytes */total`).
pub(crate) fn parse_content_range(value: &str) -> Option<ParsedContentRange> {
    let trimmed = value.trim();
    let rest = trimmed
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("bytes "))
        .map(|_| trimmed[6..].trim())?;
    let (range_part, total_part) = rest.split_once('/')?;
    let range_part = range_part.trim();
    let total_part = total_part.trim();

    let total = if total_part == "*" {
        None
    } else {
        Some(parse_digits(total_part)?)
    };

    let span = if range_part == "*" {
        None
    } else {
        let (start_raw, end_raw) = range_part.split_once('-')?;
        let start = parse_digits(start_raw.trim())?;
        let end = parse_digits(end_raw.trim())?;
        if end < start {
            return None;
        }
        Some((start, end))
    };

    Some(ParsedContentRange { span, total })
}

/// Extracts the complete entity length after `/` from a `Content-Range` header, ignoring `/*`.
pub(crate) fn parse_content_range_total(value: &str) -> Option<u64> {
    if let Some(parsed) = parse_content_range(value) {
        return parsed.total;
    }
    // Tolerate servers with unusual unit casing/spacing by checking the trailing `/<digits>`.
    let (_, tail) = value.rsplit_once('/')?;
    let tail = tail.trim();
    if tail == "*" {
        return None;
    }
    parse_digits(tail)
}

/// Parses an unsigned ASCII digit sequence of 1..=18 digits (no signs, no overflow).
fn parse_digits(text: &str) -> Option<u64> {
    if text.is_empty() || text.len() > 18 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse::<u64>().ok()
}
