//!

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndpointError {
    Empty,
    Scheme,
    Host,
}

impl fmt::Display for EndpointError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Empty => "接口地址为空",
            Self::Scheme => "接口地址必须以 http:// 或 https:// 开头",
            Self::Host => "接口地址缺少域名",
        })
    }
}

pub fn normalize(input: &str) -> Result<String, EndpointError> {
    let input = input.trim();
    if input.is_empty() {
        return Err(EndpointError::Empty);
    }
    // The query string (ac, at and so on) and the fragment are decided per request and are not part of the base URL
    let input = input.split(['?', '#']).next().unwrap_or_default();
    let (scheme, rest) = match input.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => ("http".to_owned(), input),
    };
    if scheme != "http" && scheme != "https" {
        return Err(EndpointError::Scheme);
    }
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    if host.is_empty() || host.contains(char::is_whitespace) {
        return Err(EndpointError::Host);
    }
    let mut segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // The response format is recognized from the content, so any format declared in the URL is dropped
    if let Some(i) = segments.iter().position(|s| s.eq_ignore_ascii_case("at"))
        && i + 1 < segments.len()
    {
        segments.drain(i..i + 2);
    }
    let mut base = format!("{scheme}://{host}/");
    for segment in segments {
        base.push_str(segment);
        base.push('/');
    }
    Ok(base)
}

pub fn url(base: &str, query: &[(&str, &str)]) -> String {
    let query = form_urlencoded::Serializer::new(String::new())
        .extend_pairs(query)
        .finish();
    format!("{base}?{query}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 去掉路径中的格式声明() {
        assert_eq!(
            normalize("https://caiji.maotaizy.cc/api.php/provide/vod/at/josn/"),
            Ok("https://caiji.maotaizy.cc/api.php/provide/vod/".to_owned())
        );
        assert_eq!(
            normalize("https://xyezy.com/api.php/provide/vod/at/xmlsea/"),
            Ok("https://xyezy.com/api.php/provide/vod/".to_owned())
        );
    }

    #[test]
    fn 保留指定线路() {
        assert_eq!(
            normalize("https://hhzyapi.com/api.php/provide/vod/from/hhm3u8/at/xml"),
            Ok("https://hhzyapi.com/api.php/provide/vod/from/hhm3u8/".to_owned())
        );
    }

    #[test]
    fn 去掉查询串并补全斜杠与协议() {
        assert_eq!(
            normalize("  https://cj.rycjapi.com/api.php/provide/vod/?ac=list  "),
            Ok("https://cj.rycjapi.com/api.php/provide/vod/".to_owned())
        );
        assert_eq!(
            normalize("https://subocj.com/api.php/provide/vod"),
            Ok("https://subocj.com/api.php/provide/vod/".to_owned())
        );
        assert_eq!(
            normalize("cj.lziapi.com/api.php/provide/vod"),
            Ok("http://cj.lziapi.com/api.php/provide/vod/".to_owned())
        );
        assert_eq!(
            normalize("HTTPS://jyzyapi.com/provide/vod/"),
            Ok("https://jyzyapi.com/provide/vod/".to_owned())
        );
    }

    #[test]
    fn 无效地址() {
        assert_eq!(normalize("   "), Err(EndpointError::Empty));
        assert_eq!(normalize("ftp://a.com/vod/"), Err(EndpointError::Scheme));
        assert_eq!(normalize("https:///api.php"), Err(EndpointError::Host));
        assert_eq!(normalize("https://a b.com/"), Err(EndpointError::Host));
    }

    #[test]
    fn 拼接查询参数() {
        assert_eq!(
            url(
                "http://a.com/vod/",
                &[("ac", "detail"), ("wd", "凡人 修仙")]
            ),
            "http://a.com/vod/?ac=detail&wd=%E5%87%A1%E4%BA%BA+%E4%BF%AE%E4%BB%99"
        );
    }
}
