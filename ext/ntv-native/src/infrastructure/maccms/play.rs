//!
//! JSON: `vod_play_from = "线路A$$$线路B"`, `vod_play_url = "第1集$地址#第2集$地址$$$第1集$地址…"`,

use crate::domain::{Episode, PlayLine, is_media_url};

const LINE_SEPARATOR: &str = "$$$";

pub(super) fn lines(from: Option<&str>, urls: Option<&str>) -> Vec<PlayLine> {
    let Some(urls) = urls else {
        return Vec::new();
    };
    let names: Vec<&str> = from
        .map(|f| f.split(LINE_SEPARATOR).collect())
        .unwrap_or_default();
    let parsed = urls
        .split(LINE_SEPARATOR)
        .enumerate()
        .filter_map(|(i, raw)| line(names.get(i).copied().unwrap_or(""), raw, i))
        .collect();
    sorted(parsed)
}

pub(super) fn line(name: &str, raw: &str, index: usize) -> Option<PlayLine> {
    let mut episodes = Vec::new();
    for item in raw.split('#') {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }
        let (label, url) = split_episode(item);
        if url.is_empty() {
            continue;
        }
        let name = if label.is_empty() {
            format!("第{}集", episodes.len() + 1)
        } else {
            label.to_owned()
        };
        episodes.push(Episode {
            name,
            url: url.to_owned(),
            playable: is_media_url(url),
            headers: Default::default(),
        });
    }
    if episodes.is_empty() {
        return None;
    }
    let name = name.trim();
    Some(PlayLine {
        name: if name.is_empty() {
            format!("线路{}", index + 1)
        } else {
            name.to_owned()
        },
        playable: episodes.iter().any(|e| e.playable),
        episodes,
    })
}

///
fn split_episode(item: &str) -> (&str, &str) {
    let mut url_span = None;
    let mut start = 0;
    for segment in item.split('$') {
        let end = start + segment.len();
        if segment.contains("://") {
            url_span = Some((start, end));
        }
        start = end + 1;
    }
    match url_span {
        Some((start, end)) => (
            item[..start.saturating_sub(1)].trim(),
            item[start..end].trim(),
        ),
        None => match item.rsplit_once('$') {
            Some((label, url)) => (label.trim(), url.trim()),
            None => ("", item),
        },
    }
}

pub(super) fn sorted(mut lines: Vec<PlayLine>) -> Vec<PlayLine> {
    lines.sort_by_key(|line| !line.playable);
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 解析并排序线路() {
        let lines = lines(
            Some("web$$$m3u8"),
            Some(
                "第1集$https://a.com/share/1#第2集$https://a.com/share/2$$$第1集$https://a.com/1.m3u8#第2集$https://a.com/2.m3u8",
            ),
        );
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].name, "m3u8");
        assert!(lines[0].playable);
        assert_eq!(lines[0].episodes[1].name, "第2集");
        assert_eq!(lines[0].episodes[1].url, "https://a.com/2.m3u8");
        assert_eq!(lines[1].name, "web");
        assert!(!lines[1].playable);
    }

    #[test]
    fn 容错_缺名_空集_数量不一致() {
        let lines = lines(
            Some("a"),
            Some(
                " https://a.com/1.m3u8 ## $https://a.com/2.m3u8 #第3集$ $$$第1集$https://b.com/1.mp4#",
            ),
        );
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].name, "a");
        let names: Vec<&str> = lines[0].episodes.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["第1集", "第2集"]);
        assert_eq!(lines[1].name, "线路2");
        assert_eq!(lines[1].episodes.len(), 1);
    }

    #[test]
    fn 拆分选集_末尾附线路名与集名含分隔符() {
        assert_eq!(
            split_episode("第1集$https://a.com/1/index.m3u8$gsm3u8"),
            ("第1集", "https://a.com/1/index.m3u8")
        );
        assert_eq!(
            split_episode("HD$国语$https://a.com/1.mp4"),
            ("HD$国语", "https://a.com/1.mp4")
        );
        assert_eq!(
            split_episode("https://a.com/1.m3u8"),
            ("", "https://a.com/1.m3u8")
        );
        assert_eq!(split_episode("第1集$/1.m3u8"), ("第1集", "/1.m3u8"));
        let line = line(
            "gsm3u8",
            "第1集$https://a.com/1.m3u8$gsm3u8#第2集$https://a.com/2.m3u8$gsm3u8",
            0,
        )
        .unwrap();
        assert!(line.playable);
        assert_eq!(line.episodes[1].name, "第2集");
        assert_eq!(line.episodes[1].url, "https://a.com/2.m3u8");
    }

    #[test]
    fn 没有播放串() {
        assert!(lines(Some("a"), None).is_empty());
        assert!(lines(Some("a"), Some("  ")).is_empty());
    }
}
