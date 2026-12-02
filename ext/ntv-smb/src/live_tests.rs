//! Tests against a real SMB server: they are skipped (with one line of explanation) when the environment variables are unset. See "SMB" in docs_zh/testing.md.
//!
//! - `NTV_SMB_TEST`: the URL of a directory, such as `smb://192.168.1.10/影视/测试`, holding at least one non-empty file (read only, nothing is written);
//! - `NTV_SMB_TEST_USER` and `NTV_SMB_TEST_PASSWORD`: the account (a guest when unset).

use crate::{Credentials, SmbAddress, SmbError, SmbFile, list};

fn target() -> Option<(SmbAddress, Credentials)> {
    let Ok(url) = std::env::var("NTV_SMB_TEST") else {
        eprintln!("跳过：没有设置 NTV_SMB_TEST");
        return None;
    };
    let user = std::env::var("NTV_SMB_TEST_USER").unwrap_or_default();
    let password = std::env::var("NTV_SMB_TEST_PASSWORD").unwrap_or_default();
    Some((
        SmbAddress::parse(&url).expect("NTV_SMB_TEST 不是有效的 smb:// 地址"),
        Credentials::new(&user, &password),
    ))
}

fn child(dir: &SmbAddress, name: &str) -> SmbAddress {
    let base = format!("smb://{}/{}/{}", dir.server(), dir.share(), dir.path());
    SmbAddress::parse(&format!(
        "{}/{}",
        base.trim_end_matches('/'),
        name.replace('%', "%25")
    ))
    .unwrap()
}

#[test]
fn live_server_list_read_and_errors() {
    let Some((dir, credentials)) = target() else {
        return;
    };
    let entries = list(&dir, &credentials).expect("列不出目录");
    let file = entries
        .iter()
        .find(|e| !e.dir && e.size > 0)
        .expect("目录里要有一个非空文件");
    let path = child(&dir, &file.name);

    let f = SmbFile::open(&path, &credentials).expect("打不开文件");
    assert_eq!(f.len(), file.size);
    // Reading it all at once (across several request blocks) gives the same result as reading it in small pieces
    let want = (f.len() as usize).min(9 << 20);
    let mut whole = vec![0; want];
    assert_eq!(f.read_at(&mut whole, 0).unwrap(), want);
    let mut pieces = Vec::new();
    let mut buf = vec![0; 333_333];
    while pieces.len() < want {
        let n = f
            .read_at(
                &mut buf[..(want - pieces.len()).min(333_333)],
                pieces.len() as u64,
            )
            .unwrap();
        assert!(n > 0);
        pieces.extend_from_slice(&buf[..n]);
    }
    assert!(whole == pieces, "分段读的内容不一样");
    // Reading to the end gives only what is left; reading past it gives 0
    let mut tail = vec![0; 100];
    assert_eq!(f.read_at(&mut tail, f.len() - 10).unwrap(), 10);
    assert_eq!(f.read_at(&mut tail, f.len() + 5).unwrap(), 0);
    drop(f);

    // The second time on the same connection (without signing in again)
    assert_eq!(list(&dir, &credentials).unwrap(), entries);
    assert!(matches!(
        SmbFile::open(&dir, &credentials),
        Err(SmbError::WrongKind(_))
    ));
    assert!(matches!(
        list(&path, &credentials),
        Err(SmbError::WrongKind(_))
    ));
    assert_eq!(
        SmbFile::open(&child(&dir, "没有这个文件.mkv"), &credentials).err(),
        Some(SmbError::NotFound)
    );
    if credentials != Credentials::guest() {
        let wrong = Credentials::new(&credentials.user, "不是这个密码");
        assert_eq!(list(&dir, &wrong).err(), Some(SmbError::Login));
    }
}
