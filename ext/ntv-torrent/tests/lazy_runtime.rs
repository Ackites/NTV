//! Process-isolated test verifying that non-P2P startup, settings, and offline `.torrent`
//! inspection calls keep the lazy `TorrentRuntime` uninitialized (0 Tokio worker threads,
//! 0 `librqbit` session resources).

use ntv_torrent::{StartStreamRequest, Torrent, TorrentConfig, is_runtime_initialized};

fn bencode_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(s.len().to_string().as_bytes());
    out.push(b':');
    out.extend_from_slice(s.as_bytes());
}

/// Minimal valid single-file `.torrent` bencode (`name = "clip.mkv"`, `length = 16384`,
/// `piece length = 16384`, 20 zero-byte piece hash, `announce = udp://tracker.example:1337/announce`).
fn sample_torrent_bytes() -> Vec<u8> {
    let mut out = Vec::new();
    out.push(b'd');
    bencode_str(&mut out, "announce");
    bencode_str(&mut out, "udp://tracker.example:1337/announce");
    bencode_str(&mut out, "info");
    out.push(b'd');
    bencode_str(&mut out, "length");
    out.extend_from_slice(b"i16384e");
    bencode_str(&mut out, "name");
    bencode_str(&mut out, "clip.mkv");
    bencode_str(&mut out, "piece length");
    out.extend_from_slice(b"i16384e");
    bencode_str(&mut out, "pieces");
    out.extend_from_slice(b"20:");
    out.extend_from_slice(&[0u8; 20]);
    out.extend_from_slice(b"ee");
    out
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let (chunks, rem) = bytes.as_chunks::<3>();
    for chunk in chunks {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = u32::from(rem[0]) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = (u32::from(rem[0]) << 16) | (u32::from(rem[1]) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

#[tokio::test]
async fn non_p2p_and_offline_torrent_inspection_never_initialize_runtime() {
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

    // Offline `.torrent` inspection (bytes + path) must NOT boot Tokio or librqbit.
    let raw_torrent = sample_torrent_bytes();
    let inspection = Torrent::inspect_torrent_bytes(encode_base64(&raw_torrent))
        .await
        .unwrap();
    assert_eq!(inspection.name, "clip.mkv");
    assert_eq!(inspection.files.len(), 1);
    assert!(inspection.files[0].is_video);
    assert_eq!(inspection.default_file_idx, Some(0));
    assert!(!inspection.is_private);
    assert!(!is_runtime_initialized());

    std::fs::create_dir_all(&cache_dir).unwrap();
    let torrent_file = cache_dir.join("clip.torrent");
    std::fs::write(&torrent_file, &raw_torrent).unwrap();
    let via_path = Torrent::inspect_torrent_path(torrent_file.to_string_lossy().into_owned())
        .await
        .unwrap();
    assert_eq!(via_path, inspection);
    assert!(!is_runtime_initialized());

    // Cached magnet inspection & invalid magnet fast-fail also keep runtime uninitialized.
    let cached_magnet = Torrent::inspect_magnet(
        format!("magnet:?xt=urn:btih:{}", inspection.info_hash),
        None,
    )
    .await
    .unwrap();
    assert_eq!(cached_magnet.info_hash, inspection.info_hash);
    assert!(!is_runtime_initialized());

    assert!(
        Torrent::inspect_magnet("not-a-magnet".into(), None)
            .await
            .is_err()
    );
    assert!(!is_runtime_initialized());

    // Malformed `startStream` payload fast-fails without booting the runtime.
    assert!(
        Torrent::start_stream(
            StartStreamRequest {
                torrent_bytes_base64: Some("!!!invalid-base64!!!".into()),
                ..Default::default()
            },
            None,
        )
        .await
        .is_err()
    );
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

    let _ = std::fs::remove_dir_all(&cache_dir);
}
