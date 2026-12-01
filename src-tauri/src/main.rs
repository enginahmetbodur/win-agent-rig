#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;
    type Bool = i32;

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct JobObjectBasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct JobObjectExtendedLimitInformation {
        pub basic_limit_information: JobObjectBasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_info_class: i32,
            lp_job_object_info: *const c_void,
            cb_job_object_info_length: u32,
        ) -> Bool;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> Bool;
        fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> Bool;
        fn CloseHandle(h_object: Handle) -> Bool;
    }

    pub struct WinJobObject {
        handle: Handle,
    }

    unsafe impl Send for WinJobObject {}
    unsafe impl Sync for WinJobObject {}

    impl WinJobObject {
        pub fn new_kill_on_close() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info: JobObjectExtendedLimitInformation = zeroed();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_child(&self, child: &Child) -> bool {
            if self.handle.is_null() {
                return false;
            }
            unsafe {
                AssignProcessToJobObject(self.handle, child.as_raw_handle() as Handle) != 0
            }
        }

        pub fn terminate_and_close(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    TerminateJobObject(self.handle, 1);
                    CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }

    impl Drop for WinJobObject {
        fn drop(&mut self) {
            self.terminate_and_close();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        #[test]
        fn job_object_struct_size_and_kill_on_close() {
            #[cfg(target_pointer_width = "64")]
            assert_eq!(size_of::<JobObjectExtendedLimitInformation>(), 144);

            let mut job = WinJobObject::new_kill_on_close().expect("create job object");
            let mut child = Command::new("cmd")
                .args(["/c", "ping", "-n", "10", "127.0.0.1", ">nul"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000)
                .spawn()
                .expect("spawn child");

            assert!(job.assign_child(&child), "assign child to Job Object");
            job.terminate_and_close();
            let status = child.wait().expect("wait terminated child");
            assert!(!status.success());
        }
    }
}

/// Readiness limit for the backend health check (unchanged from the previous build).
const READY_TIMEOUT: Duration = Duration::from_secs(12);
/// The server log is truncated at start when it is larger than this.
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// Oldest supported Node.js version (major, minor).
const MIN_NODE: (u32, u32) = (22, 5);
/// Backend exit codes with a dedicated message (contract with src/server/index.mjs).
const EXIT_PORT_IN_USE: i32 = 2;
const EXIT_DB_LOCKED: i32 = 3;

const NODE_MISSING_MSG: &str = "Node.js was not found on PATH.\n\nWin-Agent-Rig needs Node.js 22.5 or newer. Install it from https://nodejs.org, then start Win-Agent-Rig again.";

struct ShutdownState {
    port: u16,
    shutdown_secret: Option<String>,
    /// Launch key the backend trades for the dashboard session cookie (`/?k=<key>`).
    launch_key: Option<String>,
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    job: Mutex<Option<win_job::WinJobObject>>,
    done: AtomicBool,
    startup_error: Mutex<Option<String>>,
}

fn generate_shutdown_secret() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn pick_available_port() -> u16 {
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", 4321)) {
        drop(listener);
        return 4321;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|addr| addr.port())
        .unwrap_or(4321)
}

/// Order: RIG_APP_ROOT; a local build (see `choose_app_root`); the installed layout. The current
/// directory is never searched.
fn find_app_root() -> Option<PathBuf> {
    let has_server = |p: &Path| p.exists();

    if let Ok(env_root) = std::env::var("RIG_APP_ROOT") {
        let p = PathBuf::from(env_root);
        if has_server(&server_entry(&p)) {
            return Some(p);
        }
    }

    let exe = std::env::current_exe().ok()?;
    choose_app_root(&exe, &has_server)
}

fn server_entry(root: &Path) -> PathBuf {
    root.join("src").join("server").join("index.mjs")
}

/// Pure root decision for a given exe path. `exists` answers whether a file exists.
/// (1) Local build: the exe lives in `<root>/src-tauri/target/<...>/` and `<root>` holds
///     `src/server/index.mjs`: use `<root>` (the repository), never the staged copy next to the exe.
/// (2) Installed layout: `<exe dir>/resources`, then `<exe dir>`.
/// Nothing else is searched.
fn choose_app_root(exe: &Path, exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let exe_dir = exe.parent()?;

    for dir in exe_dir.ancestors() {
        let is_target = dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case("target"));
        if !is_target {
            continue;
        }
        let Some(tauri_dir) = dir.parent() else { continue };
        let is_src_tauri = tauri_dir
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("src-tauri"));
        if !is_src_tauri {
            continue;
        }
        if let Some(root) = tauri_dir.parent() {
            if exists(&server_entry(root)) {
                return Some(root.to_path_buf());
            }
        }
    }

    [exe_dir.join("resources"), exe_dir.to_path_buf()]
        .into_iter()
        .find(|d| exists(&server_entry(d)))
}

fn node_command() -> Command {
    let mut cmd = Command::new("node");
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Parses `node --version` output such as `v22.5.1` into (major, minor).
fn parse_node_version(text: &str) -> Option<(u32, u32)> {
    let v = text.trim().trim_start_matches('v');
    let mut parts = v.split('.');
    let major = parts.next()?.trim().parse().ok()?;
    let minor = parts.next()?.trim().parse().ok()?;
    Some((major, minor))
}

fn check_node() -> Result<(), String> {
    let output = match node_command()
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        Ok(o) => o,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(NODE_MISSING_MSG.to_string())
        }
        Err(e) => return Err(format!("Could not run `node --version`: {e}")),
    };
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    match parse_node_version(&text) {
        Some(found) if found >= MIN_NODE => Ok(()),
        Some(_) => Err(format!(
            "Node.js {text} is too old.\n\nWin-Agent-Rig needs Node.js 22.5 or newer. Update it from https://nodejs.org, then start Win-Agent-Rig again."
        )),
        None => Err(format!(
            "Could not read the Node.js version (`node --version` printed \"{text}\").\n\nWin-Agent-Rig needs Node.js 22.5 or newer on PATH."
        )),
    }
}

fn log_file_path() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    base.join("Win-Agent-Rig").join("logs").join("server.log")
}

/// Opens the server log for appending (truncated first when larger than 5 MB) and writes a
/// start marker. Returns the file and the offset where this run's output begins.
fn open_server_log(path: &Path) -> std::io::Result<(File, u64)> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    if fs::metadata(path)
        .map(|m| m.len() > LOG_MAX_BYTES)
        .unwrap_or(false)
    {
        File::create(path)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    let start = file.seek(SeekFrom::End(0))?;
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    writeln!(file, "---- Win-Agent-Rig desktop start (unix time {secs}) ----")?;
    Ok((file, start))
}

/// Last `max_lines` non-empty lines written to the log since `from`.
fn read_log_tail(path: &Path, from: u64, max_lines: usize) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = from.max(len.saturating_sub(64 * 1024));
    if file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = file.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty() && !l.starts_with("---- Win-Agent-Rig desktop start"))
        .collect();
    lines[lines.len().saturating_sub(max_lines)..].join("\n")
}

fn spawn_node_server(
    app_root: &Path,
    port: u16,
    shutdown_secret: &str,
    launch_key: &str,
    log: Option<&File>,
) -> std::io::Result<Child> {
    let entry = app_root.join("src").join("server").join("index.mjs");
    let mut cmd = node_command();
    cmd.arg(entry)
        .current_dir(app_root)
        .env("PORT", port.to_string())
        .env("RIG_PARENT_PID", std::process::id().to_string())
        .env("RIG_SHUTDOWN_SECRET", shutdown_secret)
        .env("RIG_LAUNCH_KEY", launch_key)
        .env("RIG_DESKTOP", "1")
        .stdin(Stdio::null());
    match log {
        Some(file) => {
            cmd.stdout(Stdio::from(file.try_clone()?))
                .stderr(Stdio::from(file.try_clone()?));
        }
        None => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    cmd.spawn()
}

fn probe_health(port: u16) -> bool {
    let addr = format!("127.0.0.1:{}", port);
    if let Ok(mut stream) = TcpStream::connect(&addr) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let req = format!(
            "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
            port
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let mut buf = [0u8; 64];
            if let Ok(n) = stream.read(&mut buf) {
                return String::from_utf8_lossy(&buf[..n]).contains("200");
            }
        }
    }
    false
}

enum Readiness {
    Ready,
    Exited(Option<i32>),
    TimedOut,
    ShuttingDown,
}

fn wait_for_server_ready(state: &ShutdownState, timeout: Duration) -> Readiness {
    let deadline = Instant::now() + timeout;
    loop {
        if state.done.load(Ordering::SeqCst) {
            return Readiness::ShuttingDown;
        }
        if let Ok(mut guard) = state.child.lock() {
            match guard.as_mut() {
                Some(child) => {
                    if let Ok(Some(status)) = child.try_wait() {
                        return Readiness::Exited(status.code());
                    }
                }
                None => return Readiness::ShuttingDown,
            }
        }
        if probe_health(state.port) {
            return Readiness::Ready;
        }
        if Instant::now() >= deadline {
            return Readiness::TimedOut;
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

fn log_hint(log_path: &Path, log_start: Option<u64>) -> String {
    let mut out = String::new();
    if let Some(from) = log_start {
        let tail = read_log_tail(log_path, from, 15);
        if !tail.is_empty() {
            out.push_str("\n\nLast log lines:\n");
            out.push_str(&tail);
        }
        out.push_str(&format!("\n\nFull log: {}", log_path.display()));
    }
    out
}

/// Starts the backend and waits for it. Ok(true) = ready, Ok(false) = the app is closing.
fn launch_and_wait(state: &ShutdownState) -> Result<bool, String> {
    let secret = state.shutdown_secret.as_deref().ok_or_else(|| {
        "Could not get random bytes from the operating system for the shutdown secret."
            .to_string()
    })?;
    let launch_key = state.launch_key.as_deref().ok_or_else(|| {
        "Could not get random bytes from the operating system for the dashboard launch key."
            .to_string()
    })?;
    let app_root = find_app_root().ok_or_else(|| {
        "Could not locate src/server/index.mjs for Win-Agent-Rig.\n\nSet RIG_APP_ROOT to the Win-Agent-Rig folder or reinstall the app.".to_string()
    })?;
    check_node()?;

    let log_path = log_file_path();
    let (log_file, log_start) = match open_server_log(&log_path) {
        Ok((file, start)) => (Some(file), Some(start)),
        Err(_) => (None, None),
    };

    let mut child = spawn_node_server(&app_root, state.port, secret, launch_key, log_file.as_ref())
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                NODE_MISSING_MSG.to_string()
            } else {
                format!("Failed to launch the Node.js backend (`node src/server/index.mjs`): {e}")
            }
        })?;
    drop(log_file);

    #[cfg(windows)]
    let job = {
        let j = win_job::WinJobObject::new_kill_on_close();
        if let Some(ref job_obj) = j {
            let _ = job_obj.assign_child(&child);
        }
        j
    };

    {
        let mut guard = state
            .child
            .lock()
            .map_err(|_| "Internal error: backend state lock poisoned.".to_string())?;
        if state.done.load(Ordering::SeqCst) {
            // The window closed while the backend was starting; shutdown_all has already run.
            let _ = child.kill();
            let _ = child.wait();
            return Ok(false);
        }
        *guard = Some(child);
        #[cfg(windows)]
        if let Ok(mut job_guard) = state.job.lock() {
            *job_guard = job;
        }
    }

    let readiness = wait_for_server_ready(state, READY_TIMEOUT);
    if let Readiness::Exited(_) = readiness {
        // The backend is gone: forget it so shutdown_all does not POST the secret to a port
        // that may now belong to another program (exit code 2).
        if let Ok(mut guard) = state.child.lock() {
            if let Some(mut dead) = guard.take() {
                let _ = dead.wait();
            }
        }
    }

    match readiness {
        Readiness::Ready => Ok(true),
        Readiness::ShuttingDown => Ok(false),
        Readiness::Exited(Some(EXIT_PORT_IN_USE)) => Err(format!(
            "Port {} is already in use by another program.\n\nClose that program or free the port, then start Win-Agent-Rig again.{}",
            state.port,
            log_hint(&log_path, log_start)
        )),
        Readiness::Exited(Some(EXIT_DB_LOCKED)) => Err(format!(
            "Another Win-Agent-Rig instance is already using the database.\n\nClose the other Win-Agent-Rig window, then start Win-Agent-Rig again.{}",
            log_hint(&log_path, log_start)
        )),
        Readiness::Exited(code) => Err(format!(
            "The backend stopped during startup (exit code {}).{}",
            code.map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".into()),
            log_hint(&log_path, log_start)
        )),
        Readiness::TimedOut => Err(format!(
            "The backend did not become ready within {} seconds.{}",
            READY_TIMEOUT.as_secs(),
            log_hint(&log_path, log_start)
        )),
    }
}

/// JS that calls `window.rigShowStartupError(msg)`, retrying until the loading page defines it.
fn startup_error_script(msg: &str) -> String {
    let literal =
        serde_json::to_string(msg).unwrap_or_else(|_| "\"Startup failed.\"".to_string());
    format!(
        "(function r(n){{if(typeof window.rigShowStartupError==='function'){{window.rigShowStartupError({literal});}}else if(n<200){{setTimeout(function(){{r(n+1);}},50);}}}})(0);"
    )
}

fn report_startup_error(app: &AppHandle, state: &ShutdownState, msg: String) {
    let script = startup_error_script(&msg);
    if let Ok(mut guard) = state.startup_error.lock() {
        *guard = Some(msg);
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval(script.as_str());
    }
}

fn start_backend(app: AppHandle, state: Arc<ShutdownState>) {
    match launch_and_wait(&state) {
        Ok(true) => {
            if state.done.load(Ordering::SeqCst) {
                return;
            }
            let key = state.launch_key.as_deref().unwrap_or_default();
            if let Some(win) = app.get_webview_window("main") {
                if let Ok(url) =
                    tauri::Url::parse(&format!("http://127.0.0.1:{}/?k={}", state.port, key))
                {
                    let _ = win.navigate(url);
                }
            }
        }
        Ok(false) => {}
        Err(msg) => report_startup_error(&app, &state, msg),
    }
}

fn request_graceful_backend_shutdown(port: u16, shutdown_secret: &str) {
    let Ok(addr) = format!("127.0.0.1:{}", port).parse() else {
        return;
    };
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
        let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
        let req = format!(
            "POST /api/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Rig-Shutdown-Secret: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            port, shutdown_secret
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let mut buf = [0u8; 256];
            let _ = stream.read(&mut buf);
        }
    }
}

fn shutdown_all(state: &ShutdownState) {
    if state.done.swap(true, Ordering::SeqCst) {
        return;
    }

    // Only ask for a graceful stop when this app actually started a backend; otherwise the
    // port may belong to an unrelated program.
    let has_child = state.child.lock().map(|g| g.is_some()).unwrap_or(true);
    if has_child {
        if let Some(secret) = state.shutdown_secret.as_deref() {
            request_graceful_backend_shutdown(state.port, secret);
        }
    }

    #[cfg(windows)]
    {
        if let Ok(mut guard) = state.job.lock() {
            if let Some(mut job) = guard.take() {
                job.terminate_and_close();
            }
        }
    }

    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            #[cfg(windows)]
            {
                let mut kill_cmd = Command::new("taskkill");
                kill_cmd
                    .args(["/PID", &child.id().to_string(), "/T", "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .creation_flags(CREATE_NO_WINDOW);
                let _ = kill_cmd.status();
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn main() {
    let state = Arc::new(ShutdownState {
        port: pick_available_port(),
        shutdown_secret: generate_shutdown_secret(),
        launch_key: generate_shutdown_secret(),
        child: Mutex::new(None),
        #[cfg(windows)]
        job: Mutex::new(None),
        done: AtomicBool::new(false),
        startup_error: Mutex::new(None),
    });

    let setup_state = Arc::clone(&state);
    let page_state = Arc::clone(&state);
    let win_shutdown = Arc::clone(&state);
    let run_shutdown = Arc::clone(&state);

    let built = tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || start_backend(handle, setup_state));
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            // Re-deliver a startup error raised before the loading page finished loading.
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let pending = page_state.startup_error.lock().ok().and_then(|g| g.clone());
            if let Some(msg) = pending {
                let _ = webview.eval(startup_error_script(&msg).as_str());
            }
        })
        .on_window_event(move |_window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                shutdown_all(&win_shutdown);
            }
        })
        .build(tauri::generate_context!());

    let app = match built {
        Ok(app) => app,
        Err(err) => {
            // No window exists yet, so there is no page to show the error on.
            eprintln!("Error while building the Win-Agent-Rig desktop application: {err}");
            std::process::exit(1);
        }
    };

    app.run(move |_app_handle, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            shutdown_all(&run_shutdown);
        }
    });
}

#[cfg(test)]
mod startup_tests {
    use super::*;

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_node_version("v22.5.0\n"), Some((22, 5)));
        assert_eq!(parse_node_version("v24.11.1"), Some((24, 11)));
        assert_eq!(parse_node_version("garbage"), None);
        assert!(parse_node_version("v22.4.9").unwrap() < MIN_NODE);
        assert!(parse_node_version("v22.5.0").unwrap() >= MIN_NODE);
        assert!(parse_node_version("v23.0.0").unwrap() >= MIN_NODE);
    }

    #[test]
    fn shutdown_secret_is_64_hex_chars() {
        let s = generate_shutdown_secret().expect("random bytes");
        assert_eq!(s.len(), 64);
        assert!(s.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(s, generate_shutdown_secret().unwrap());
    }

    #[test]
    fn startup_error_script_escapes_message() {
        let js = startup_error_script("a \"quoted\"\nline </script>");
        assert!(js.contains(r#"rigShowStartupError("a \"quoted\"\nline </script>")"#));
    }
}

#[cfg(test)]
mod app_root_tests {
    use super::*;

    fn run(exe: &str, present: &[&str]) -> Option<PathBuf> {
        let files: Vec<PathBuf> = present.iter().map(|r| server_entry(Path::new(r))).collect();
        choose_app_root(Path::new(exe), &|p| files.iter().any(|f| f == p))
    }

    #[test]
    fn local_release_build_prefers_the_repository_over_the_staged_copy() {
        let got = run(
            "C:/work/rig/src-tauri/target/release/app.exe",
            &["C:/work/rig", "C:/work/rig/src-tauri/target/release"],
        );
        assert_eq!(got, Some(PathBuf::from("C:/work/rig")));
    }

    #[test]
    fn local_debug_build_uses_the_repository() {
        let got = run("C:/work/rig/src-tauri/target/debug/app.exe", &["C:/work/rig"]);
        assert_eq!(got, Some(PathBuf::from("C:/work/rig")));
    }

    #[test]
    fn target_triple_folder_is_recognised() {
        let got = run(
            "C:/work/rig/src-tauri/Target/x86_64-pc-windows-msvc/release/app.exe",
            &["C:/work/rig", "C:/work/rig/src-tauri/Target/x86_64-pc-windows-msvc/release"],
        );
        assert_eq!(got, Some(PathBuf::from("C:/work/rig")));
    }

    #[test]
    fn installed_layout_uses_exe_dir() {
        let got = run("C:/Apps/Rig/app.exe", &["C:/Apps/Rig"]);
        assert_eq!(got, Some(PathBuf::from("C:/Apps/Rig")));
    }

    #[test]
    fn installed_layout_prefers_resources_folder() {
        let got = run("C:/Apps/Rig/app.exe", &["C:/Apps/Rig", "C:/Apps/Rig/resources"]);
        assert_eq!(got, Some(PathBuf::from("C:/Apps/Rig").join("resources")));
    }

    #[test]
    fn installed_app_inside_an_unrelated_folder_named_target_is_not_treated_as_a_local_build() {
        let got = run(
            "C:/Work/me/target/Rig/app.exe",
            &["C:/Work/me", "C:/Work", "C:/Work/me/target/Rig/resources"],
        );
        assert_eq!(got, Some(PathBuf::from("C:/Work/me/target/Rig").join("resources")));
    }

    #[test]
    fn nothing_found_returns_none() {
        assert_eq!(run("C:/Apps/Rig/app.exe", &[]), None);
        assert_eq!(run("C:/work/rig/src-tauri/target/release/app.exe", &[]), None);
    }
}
