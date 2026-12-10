//! Process-isolated test verifying that non-P2P startup and settings calls keep the lazy
//! `TorrentRuntime` uninitialized (0 Tokio worker threads, 0 `librqbit` session resources).

use ntv_torrent::{Torrent, TorrentConfig, is_runtime_initialized};

#[tokio::test]
async fn non_p2p_calls_never_initialize_torrent_runtime() {
    assert!(!is_runtime_initialized());

    let mut rnd = [0u8; 8];
    getrandom::fill(&mut rnd).unwrap();
    let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let cache_dir = std::env::temp_dir().join(format!("ntv-torrent-lazy-{suffix}"));

    Torrent::configure(TorrentConfig {
        cache_dir: cache_dir.to_string_lossy().into_owned(),
        cache_max_bytes: 512 * 1024 * 1024,
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(!is_runtime_initialized());

    let usage = Torrent::cache_usage().await.unwrap();
    assert_eq!(usage.bytes, 0);
    assert_eq!(usage.entries, 0);
    assert!(!is_runtime_initialized());

    Torrent::cancel("unused-token".into());
    assert!(
        Torrent::stats("nonexistent".into())
            .await
            .unwrap()
            .is_none()
    );
    Torrent::stop("nonexistent".into(), Some(false))
        .await
        .unwrap();
    Torrent::clear_cache().await.unwrap();

    // Even an invalid external server URL fast-fails without booting the runtime.
    let bad = Torrent::check_external_server("ftp://invalid".into())
        .await
        .unwrap();
    assert!(!bad.ok);
    assert!(!is_runtime_initialized());
}
