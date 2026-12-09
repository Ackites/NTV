//! Reproducible release benchmarks for `ntv-smb` using an in-process loopback SMB2 server
//! with configurable per-request RTT latency:
//! `cargo test --release bench_smb -- --ignored --nocapture --test-threads=1`

use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use smb2::{
    msg::{
        close::CloseResponse,
        create::{CreateAction, CreateRequest, CreateResponse},
        header::{ErrorResponse, Header},
        negotiate::NegotiateResponse,
        query_directory::{QueryDirectoryFlags, QueryDirectoryRequest, QueryDirectoryResponse},
        read::{ReadRequest, ReadResponse},
        session_setup::{SessionFlags, SessionSetupResponse},
        tree_connect::{ShareType, TreeConnectResponse},
    },
    pack::{FileTime, Guid, Pack, ReadCursor, Unpack, WriteCursor},
    types::{
        Command, Dialect, FileId, OplockLevel, SessionId, TreeId,
        flags::{Capabilities, FileAttributes, SecurityMode, ShareCapabilities, ShareFlags},
        status::NtStatus,
    },
};

use crate::{Credentials, MAX_ENTRIES, SmbAddress, SmbFile, list};

/// Per-request simulated RTT on the loopback mock SMB2 server.
const SIM_RTT: Duration = Duration::from_millis(8);

/// Minimal NTLM Type 2 CHALLENGE_MESSAGE (56 bytes header, empty target name/info).
fn ntlm_challenge() -> Vec<u8> {
    let mut buf = Vec::with_capacity(56);
    buf.extend_from_slice(b"NTLMSSP\0");
    buf.extend_from_slice(&2u32.to_le_bytes()); // MessageType = CHALLENGE
    // TargetNameFields: len=0, max=0, offset=56
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&56u32.to_le_bytes());
    // NegotiateFlags: UNICODE | NTLM | EXTENDED_SESSIONSECURITY | 128 | 56
    let flags: u32 = 0x0000_0001 | 0x0000_0200 | 0x0008_0000 | 0x2000_0000 | 0x8000_0000;
    buf.extend_from_slice(&flags.to_le_bytes());
    // ServerChallenge (8 bytes)
    buf.extend_from_slice(&[0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88]);
    // Reserved (8 bytes)
    buf.extend_from_slice(&[0u8; 8]);
    // TargetInfoFields: len=0, max=0, offset=56
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&56u32.to_le_bytes());
    // Version (8 bytes)
    buf.extend_from_slice(&[0u8; 8]);
    buf
}

fn pack_msg(header: &Header, body: &dyn Pack) -> Vec<u8> {
    let mut cursor = WriteCursor::new();
    header.pack(&mut cursor);
    body.pack(&mut cursor);
    cursor.into_inner()
}

fn build_file_both_dir_info(name: &str, size: u64, is_dir: bool, is_last: bool) -> Vec<u8> {
    let name_u16: Vec<u16> = name.encode_utf16().collect();
    let name_bytes_len = name_u16.len() * 2;
    let raw_len = 94 + name_bytes_len;
    let padded_len = (raw_len + 7) & !7;
    let next_offset = if is_last { 0u32 } else { padded_len as u32 };

    let mut buf = Vec::with_capacity(padded_len);
    buf.extend_from_slice(&next_offset.to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes()); // FileIndex
    buf.extend_from_slice(&132_000_000_000_000_000u64.to_le_bytes());
    buf.extend_from_slice(&132_000_000_000_000_000u64.to_le_bytes());
    buf.extend_from_slice(&133_000_000_000_000_000u64.to_le_bytes());
    buf.extend_from_slice(&133_100_000_000_000_000u64.to_le_bytes());
    buf.extend_from_slice(&size.to_le_bytes());
    buf.extend_from_slice(&((size + 4095) & !4095).to_le_bytes());
    let attrs = if is_dir {
        FileAttributes::DIRECTORY
    } else {
        0x20
    };
    buf.extend_from_slice(&attrs.to_le_bytes());
    buf.extend_from_slice(&(name_bytes_len as u32).to_le_bytes());
    buf.extend_from_slice(&0u32.to_le_bytes()); // EaSize
    buf.push(0); // ShortNameLength
    buf.push(0); // Reserved
    buf.extend_from_slice(&[0u8; 24]); // ShortName
    for u in name_u16 {
        buf.extend_from_slice(&u.to_le_bytes());
    }
    if !is_last {
        buf.resize(padded_len, 0);
    }
    buf
}

fn build_dir_batch(start_idx: usize, count: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(count * 128);
    for i in 0..count {
        let name = format!("file_{:05}.mkv", start_idx + i);
        let is_last = i + 1 == count;
        out.extend_from_slice(&build_file_both_dir_info(&name, 1_000_000, false, is_last));
    }
    out
}

/// Configuration for the in-process mock SMB2 server.
struct MockConfig {
    rtt: Duration,
    max_read_size: u32,
    file_size: u64,
    dir_entries_by_path: HashMap<String, usize>,
    batch_size: usize,
    query_dir_count: Arc<AtomicUsize>,
    read_count: Arc<AtomicUsize>,
}

/// Handle to a running mock SMB2 server on `127.0.0.1:<port>`.
struct MockServer {
    port: u16,
    stop: Arc<AtomicBool>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

impl MockServer {
    fn start(cfg: MockConfig) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let cfg = Arc::new(cfg);

        thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nodelay(true);
                        let _ = stream.set_nonblocking(false);
                        let cfg = cfg.clone();
                        let stop = stop_flag.clone();
                        thread::spawn(move || serve_connection(stream, cfg, stop));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(1));
                    }
                    Err(_) => break,
                }
            }
        });

        Self { port, stop }
    }
}

struct OpenHandle {
    total_entries: usize,
    cursor: usize,
}

fn write_framed(stream: &mut TcpStream, msg: &[u8]) -> std::io::Result<()> {
    let len = msg.len() as u32;
    let hdr = [
        0u8,
        ((len >> 16) & 0xFF) as u8,
        ((len >> 8) & 0xFF) as u8,
        (len & 0xFF) as u8,
    ];
    stream.write_all(&hdr)?;
    stream.write_all(msg)?;
    stream.flush()
}

fn serve_connection(mut reader: TcpStream, cfg: Arc<MockConfig>, stop: Arc<AtomicBool>) {
    let writer = Arc::new(Mutex::new(reader.try_clone().unwrap()));
    let next_fid = Arc::new(AtomicU64::new(1));
    let session_round = Arc::new(AtomicUsize::new(0));
    let handles: Arc<Mutex<HashMap<u64, OpenHandle>>> = Arc::new(Mutex::new(HashMap::new()));

    // Pre-build a 1 MiB deterministic byte pattern so READ responses don't allocate pattern work.
    let pattern: Arc<Vec<u8>> = Arc::new((0..(1 << 20)).map(|i| (i & 0xFF) as u8).collect());

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let mut len_buf = [0u8; 4];
        if reader.read_exact(&mut len_buf).is_err() {
            break;
        }
        let frame_len =
            ((len_buf[1] as usize) << 16) | ((len_buf[2] as usize) << 8) | (len_buf[3] as usize);
        let mut frame = vec![0u8; frame_len];
        if reader.read_exact(&mut frame).is_err() {
            break;
        }

        // Dispatch every request asynchronously with simulated RTT so concurrent/pipelined
        // client requests overlap on the same connection just like a real SMB2 server.
        let writer = writer.clone();
        let cfg = cfg.clone();
        let next_fid = next_fid.clone();
        let session_round = session_round.clone();
        let handles = handles.clone();
        let pattern = pattern.clone();

        thread::spawn(move || {
            let reply =
                handle_compound(&frame, &cfg, &next_fid, &session_round, &handles, &pattern);
            if !cfg.rtt.is_zero() {
                thread::sleep(cfg.rtt);
            }
            if let Ok(mut w) = writer.lock() {
                let _ = write_framed(&mut w, &reply);
            }
        });
    }
}

fn handle_compound(
    frame: &[u8],
    cfg: &MockConfig,
    next_fid: &AtomicU64,
    session_round: &AtomicUsize,
    handles: &Mutex<HashMap<u64, OpenHandle>>,
    pattern: &[u8],
) -> Vec<u8> {
    let mut responses = Vec::new();
    let mut offset = 0usize;
    let mut last_fid = FileId {
        persistent: 0,
        volatile: 0,
    };

    loop {
        let slice = &frame[offset..];
        let mut cur = ReadCursor::new(slice);
        let req_hdr = Header::unpack(&mut cur).unwrap();
        let next_cmd = req_hdr.next_command as usize;
        let msg_end = if next_cmd == 0 { slice.len() } else { next_cmd };
        let body_bytes = &slice[64..msg_end];

        let resp_msg = handle_single(
            &req_hdr,
            body_bytes,
            cfg,
            next_fid,
            session_round,
            handles,
            pattern,
            &mut last_fid,
        );
        responses.push(resp_msg);

        if next_cmd == 0 {
            break;
        }
        offset += next_cmd;
    }

    if responses.len() == 1 {
        return responses.pop().unwrap();
    }

    // Chain compound responses with 8-byte alignment and NextCommand offsets.
    let mut out = Vec::new();
    let count = responses.len();
    for (idx, mut msg) in responses.into_iter().enumerate() {
        let is_last = idx + 1 == count;
        if !is_last {
            let padded = (msg.len() + 7) & !7;
            msg.resize(padded, 0);
            let next_bytes = (padded as u32).to_le_bytes();
            msg[20..24].copy_from_slice(&next_bytes);
        }
        out.extend_from_slice(&msg);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn handle_single(
    req_hdr: &Header,
    body_bytes: &[u8],
    cfg: &MockConfig,
    next_fid: &AtomicU64,
    session_round: &AtomicUsize,
    handles: &Mutex<HashMap<u64, OpenHandle>>,
    pattern: &[u8],
    last_fid: &mut FileId,
) -> Vec<u8> {
    let mut h = Header::new_request(req_hdr.command);
    h.flags.set_response();
    h.message_id = req_hdr.message_id;
    h.session_id = req_hdr.session_id;
    h.tree_id = req_hdr.tree_id;
    h.credits = 256;

    match req_hdr.command {
        Command::Negotiate => {
            let resp = NegotiateResponse {
                security_mode: SecurityMode::new(SecurityMode::SIGNING_ENABLED),
                dialect_revision: Dialect::Smb2_0_2,
                server_guid: Guid::ZERO,
                capabilities: Capabilities::default(),
                max_transact_size: cfg.max_read_size.max(65536),
                max_read_size: cfg.max_read_size,
                max_write_size: cfg.max_read_size,
                system_time: 133_000_000_000_000_000,
                server_start_time: 132_000_000_000_000_000,
                security_buffer: vec![],
                negotiate_contexts: vec![],
            };
            pack_msg(&h, &resp)
        }
        Command::SessionSetup => {
            let round = session_round.fetch_add(1, Ordering::Relaxed);
            h.session_id = SessionId(1);
            if round == 0 {
                h.status = NtStatus::MORE_PROCESSING_REQUIRED;
                let resp = SessionSetupResponse {
                    session_flags: SessionFlags(0),
                    security_buffer: ntlm_challenge(),
                };
                pack_msg(&h, &resp)
            } else {
                h.status = NtStatus::SUCCESS;
                let resp = SessionSetupResponse {
                    session_flags: SessionFlags(SessionFlags::IS_GUEST),
                    security_buffer: vec![],
                };
                pack_msg(&h, &resp)
            }
        }
        Command::TreeConnect => {
            h.tree_id = Some(TreeId(1));
            let resp = TreeConnectResponse {
                share_type: ShareType::Disk,
                share_flags: ShareFlags(0),
                capabilities: ShareCapabilities(0),
                maximal_access: 0x001F_01FF,
            };
            pack_msg(&h, &resp)
        }
        Command::Create => {
            let mut cur = ReadCursor::new(body_bytes);
            let req = CreateRequest::unpack(&mut cur).unwrap();
            let id = next_fid.fetch_add(1, Ordering::Relaxed);
            let fid = FileId {
                persistent: id,
                volatile: id,
            };
            *last_fid = fid;
            let norm = req.name.replace('\\', "/");
            let is_dir = (req.create_options & 0x0000_0001) != 0; // FILE_DIRECTORY_FILE
            if is_dir {
                let total = cfg.dir_entries_by_path.get(&norm).copied().unwrap_or(50);
                handles.lock().unwrap().insert(
                    id,
                    OpenHandle {
                        total_entries: total,
                        cursor: 0,
                    },
                );
            }
            let resp = CreateResponse {
                oplock_level: OplockLevel::None,
                flags: 0,
                create_action: CreateAction::FileOpened,
                creation_time: FileTime::ZERO,
                last_access_time: FileTime::ZERO,
                last_write_time: FileTime::ZERO,
                change_time: FileTime::ZERO,
                allocation_size: if is_dir { 0 } else { cfg.file_size },
                end_of_file: if is_dir { 0 } else { cfg.file_size },
                file_attributes: if is_dir {
                    FileAttributes::DIRECTORY
                } else {
                    0x20
                },
                file_id: fid,
                create_contexts: vec![],
            };
            pack_msg(&h, &resp)
        }
        Command::QueryDirectory => {
            cfg.query_dir_count.fetch_add(1, Ordering::Relaxed);
            let mut cur = ReadCursor::new(body_bytes);
            let req = QueryDirectoryRequest::unpack(&mut cur).unwrap();
            let fid = if req.file_id.persistent == u64::MAX {
                *last_fid
            } else {
                req.file_id
            };
            let mut map = handles.lock().unwrap();
            let entry = map.get_mut(&fid.persistent).unwrap();
            if (req.flags.0 & QueryDirectoryFlags::RESTART_SCANS) != 0 {
                entry.cursor = 0;
            }
            if entry.cursor >= entry.total_entries {
                h.status = NtStatus::NO_MORE_FILES;
                let err = ErrorResponse {
                    error_context_count: 0,
                    error_data: vec![],
                };
                return pack_msg(&h, &err);
            }
            let start = entry.cursor;
            let count = (entry.total_entries - start).min(cfg.batch_size);
            entry.cursor += count;
            drop(map);
            let data = build_dir_batch(start, count);
            let resp = QueryDirectoryResponse {
                output_buffer: data,
            };
            pack_msg(&h, &resp)
        }
        Command::Read => {
            cfg.read_count.fetch_add(1, Ordering::Relaxed);
            let mut cur = ReadCursor::new(body_bytes);
            let req = ReadRequest::unpack(&mut cur).unwrap();
            let start = req.offset;
            if start >= cfg.file_size {
                h.status = NtStatus::END_OF_FILE;
                let err = ErrorResponse {
                    error_context_count: 0,
                    error_data: vec![],
                };
                return pack_msg(&h, &err);
            }
            let avail = (cfg.file_size - start).min(u64::from(req.length)) as usize;
            let mut data = Vec::with_capacity(avail);
            let mut rem = avail;
            let mut off = (start as usize) % pattern.len();
            while rem > 0 {
                let take = rem.min(pattern.len() - off);
                data.extend_from_slice(&pattern[off..off + take]);
                rem -= take;
                off = 0;
            }
            let resp = ReadResponse {
                data_offset: 0x50,
                data_remaining: 0,
                flags: 0,
                data,
            };
            pack_msg(&h, &resp)
        }
        Command::Close => {
            let resp = CloseResponse {
                flags: 0,
                creation_time: FileTime::ZERO,
                last_access_time: FileTime::ZERO,
                last_write_time: FileTime::ZERO,
                change_time: FileTime::ZERO,
                allocation_size: 0,
                end_of_file: 0,
                file_attributes: 0,
            };
            pack_msg(&h, &resp)
        }
        _ => {
            h.status = NtStatus::NOT_SUPPORTED;
            let err = ErrorResponse {
                error_context_count: 0,
                error_data: vec![],
            };
            pack_msg(&h, &err)
        }
    }
}

#[test]
#[ignore = "timing measurements, run by hand"]
fn bench_smb() {
    let query_dir_count = Arc::new(AtomicUsize::new(0));
    let read_count = Arc::new(AtomicUsize::new(0));
    let mut dirs = HashMap::new();
    dirs.insert("huge".to_owned(), 30_000);
    for i in 0..16 {
        dirs.insert(format!("dir_{i}"), 40);
    }
    let server = MockServer::start(MockConfig {
        rtt: SIM_RTT,
        max_read_size: 65_536, // 64 KiB negotiated MaxReadSize (common SMB2/NAS cap)
        file_size: 8 * 1024 * 1024, // 8 MiB file
        dir_entries_by_path: dirs,
        batch_size: 500, // 60 batches for 30k entries; early stop at 10k needs only 20!
        query_dir_count: query_dir_count.clone(),
        read_count: read_count.clone(),
    });
    let creds = Credentials::guest();
    let base = format!("smb://127.0.0.1:{}/media", server.port);

    // Warm up session + share connection once.
    let warmup_addr = SmbAddress::parse(&format!("{base}/dir_0")).unwrap();
    let warmup = list(&warmup_addr, &creds).unwrap();
    assert_eq!(warmup.len(), 40);

    // 1. 16 concurrent directory listings over 1 shared session.
    let start = Instant::now();
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let addr = SmbAddress::parse(&format!("{base}/dir_{i}")).unwrap();
            let creds = creds.clone();
            thread::spawn(move || list(&addr, &creds).unwrap().len())
        })
        .collect();
    for h in handles {
        assert_eq!(h.join().unwrap(), 40);
    }
    println!(
        "{:<44} {:>8.2} ms",
        "smb 16 concurrent list() (8ms RTT)",
        start.elapsed().as_secs_f64() * 1000.0
    );

    // 2. Huge 30,000-entry directory capped at MAX_ENTRIES (10,000).
    query_dir_count.store(0, Ordering::Relaxed);
    let huge_addr = SmbAddress::parse(&format!("{base}/huge")).unwrap();
    let start = Instant::now();
    let entries = list(&huge_addr, &creds).unwrap();
    let elapsed = start.elapsed();
    let qd = query_dir_count.load(Ordering::Relaxed);
    assert_eq!(entries.len(), MAX_ENTRIES);
    println!(
        "{:<44} {:>8.2} ms ({qd} QUERY_DIRECTORY RTTs)",
        "smb huge dir 30k->10k list() (8ms RTT)",
        elapsed.as_secs_f64() * 1000.0
    );

    // 3. 4 MiB sequential SmbFile::read_at in 512 KiB chunks (max_read=64 KiB).
    read_count.store(0, Ordering::Relaxed);
    let file_addr = SmbAddress::parse(&format!("{base}/movie.mkv")).unwrap();
    let file = SmbFile::open(&file_addr, &creds).unwrap();
    let mut buf = vec![0u8; 512 * 1024];
    let mut pos = 0u64;
    let total = 4 * 1024 * 1024u64;
    let start = Instant::now();
    while pos < total {
        let n = file.read_at(&mut buf, pos).unwrap();
        assert_eq!(n, buf.len());
        // Verify deterministic data integrity.
        assert_eq!(buf[0], (pos & 0xFF) as u8);
        assert_eq!(buf[n - 1], ((pos + n as u64 - 1) & 0xFF) as u8);
        pos += n as u64;
    }
    let elapsed = start.elapsed();
    let mb_s = (total as f64 / (1024.0 * 1024.0)) / elapsed.as_secs_f64();
    println!(
        "{:<44} {:>8.2} ms ({mb_s:.2} MiB/s, {} READs)",
        "smb 4 MiB seq read_at 512KiB (64K max, 8ms)",
        elapsed.as_secs_f64() * 1000.0,
        read_count.load(Ordering::Relaxed)
    );
}

#[test]
fn mock_server_list_async_early_stop_and_pipelined_reads() {
    use crate::list_async;

    let query_dir_count = Arc::new(AtomicUsize::new(0));
    let read_count = Arc::new(AtomicUsize::new(0));
    let mut dirs = HashMap::new();
    dirs.insert("huge".to_owned(), 25_000);
    for i in 0..8 {
        dirs.insert(format!("sub_{i}"), 30);
    }
    let file_size = 2 * 1024 * 1024 + 1234; // non-aligned EOF
    let server = MockServer::start(MockConfig {
        rtt: Duration::ZERO,
        max_read_size: 65_536,
        file_size,
        dir_entries_by_path: dirs,
        batch_size: 500,
        query_dir_count: query_dir_count.clone(),
        read_count: read_count.clone(),
    });
    let creds = Credentials::guest();
    let base = format!("smb://127.0.0.1:{}/media", server.port);

    // 1. Concurrent list_async via futures::future::try_join_all
    let addrs: Vec<_> = (0..8)
        .map(|i| SmbAddress::parse(&format!("{base}/sub_{i}")).unwrap())
        .collect();
    let results = futures::executor::block_on(futures::future::try_join_all(
        addrs.iter().map(|a| list_async(a, &creds)),
    ))
    .unwrap();
    for entries in results {
        assert_eq!(entries.len(), 30);
        assert!(entries.windows(2).all(|w| w[0].name <= w[1].name));
    }

    // 2. Early stop at MAX_ENTRIES stops querying further batches
    query_dir_count.store(0, Ordering::Relaxed);
    let huge = list(&SmbAddress::parse(&format!("{base}/huge")).unwrap(), &creds).unwrap();
    assert_eq!(huge.len(), MAX_ENTRIES);
    assert_eq!(query_dir_count.load(Ordering::Relaxed), 20);

    // 3. Sequential + unaligned + seek + EOF + read_at_vec + multi-thread concurrent reads
    let file = Arc::new(
        SmbFile::open(
            &SmbAddress::parse(&format!("{base}/video.mkv")).unwrap(),
            &creds,
        )
        .unwrap(),
    );
    assert_eq!(file.len(), file_size);

    // Sequential 256 KiB reads across whole file up to unaligned EOF
    let mut pos = 0u64;
    let mut buf = vec![0u8; 256 * 1024];
    while pos < file_size {
        let n = file.read_at(&mut buf, pos).unwrap();
        assert!(n > 0);
        for (i, &b) in buf[..n].iter().enumerate() {
            assert_eq!(b, ((pos + i as u64) & 0xFF) as u8);
        }
        pos += n as u64;
    }
    // At and past EOF returns 0
    assert_eq!(file.read_at(&mut buf, file_size).unwrap(), 0);
    assert_eq!(file.read_at(&mut buf, file_size + 100).unwrap(), 0);

    // Random seek + read_at_vec
    let mid = file.read_at_vec(123_456, 200_000).unwrap();
    assert_eq!(mid.len(), 200_000);
    assert_eq!(mid[0], (123_456u64 & 0xFF) as u8);
    assert_eq!(mid[199_999], ((123_456u64 + 199_999) & 0xFF) as u8);

    // 4 threads concurrently reading different offsets on the same SmbFile
    let handles: Vec<_> = (0..4u64)
        .map(|t| {
            let f = file.clone();
            thread::spawn(move || {
                let off = t * 400_000 + 77;
                let data = f.read_at_vec(off, 180_000).unwrap();
                assert_eq!(data.len(), 180_000);
                for (i, &b) in data.iter().enumerate() {
                    assert_eq!(b, ((off + i as u64) & 0xFF) as u8);
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
}

/// Verifies that small ExoPlayer-sized sequential reads (16 KiB) prefetch in full 512 KiB chunks
/// without splintering into tiny wire READs, and that mid-stream random seeks cancel stale prefetch
/// epochs cleanly and return exact bytes.
#[test]
fn small_sequential_reads_avoid_splintering_and_seeks_cancel_stale_prefetch() {
    let query_dir_count = Arc::new(AtomicUsize::new(0));
    let read_count = Arc::new(AtomicUsize::new(0));
    let file_size = 4 * 1024 * 1024u64;
    let server = MockServer::start(MockConfig {
        rtt: Duration::from_millis(2),
        max_read_size: 65_536,
        file_size,
        dir_entries_by_path: HashMap::new(),
        batch_size: 500,
        query_dir_count: query_dir_count.clone(),
        read_count: read_count.clone(),
    });
    let creds = Credentials::guest();
    let addr =
        SmbAddress::parse(&format!("smb://127.0.0.1:{}/media/small.mkv", server.port)).unwrap();
    let file = SmbFile::open(&addr, &creds).unwrap();

    // 1. Read the entire 4 MiB file in 16 KiB steps (256 calls). Without splinter prevention,
    //    steady-state would issue a separate 16 KiB wire READ per call (~256+ READs). With clean
    //    512 KiB prefetch blocks and 64 KiB MaxReadSize, total wire READs stay close to 4 MiB / 64 KiB = 64.
    read_count.store(0, Ordering::Relaxed);
    let mut pos = 0u64;
    let mut buf = vec![0u8; 16 * 1024];
    while pos < file_size {
        let n = file.read_at(&mut buf, pos).unwrap();
        assert_eq!(n, 16 * 1024);
        for (i, &b) in buf[..n].iter().enumerate() {
            assert_eq!(b, ((pos + i as u64) & 0xFF) as u8);
        }
        pos += n as u64;
    }
    let small_reads = read_count.load(Ordering::Relaxed);
    // 2 initial 16 KiB foreground reads + ~64 x 64 KiB full-block prefetch reads (well below 100 vs ~256 splintered).
    assert!(
        small_reads <= 96,
        "expected coalesced 512 KiB prefetch blocks, saw {small_reads} wire READs"
    );

    // 2. Start a sequential streak at offset 0, then seek abruptly to 2.5 MiB and back to 1 MiB.
    for step in 0..4u64 {
        let off = step * 32 * 1024;
        let mut b = vec![0u8; 32 * 1024];
        let n = file.read_at(&mut b, off).unwrap();
        assert_eq!(n, b.len());
        assert_eq!(b[0], (off & 0xFF) as u8);
    }
    for seek_off in [2_500_000u64, 1_000_000u64, 3_900_000u64, 0u64] {
        let data = file.read_at_vec(seek_off, 48 * 1024).unwrap();
        assert_eq!(data.len(), 48 * 1024);
        for (i, &b) in data.iter().enumerate() {
            assert_eq!(b, ((seek_off + i as u64) & 0xFF) as u8);
        }
    }
}
