#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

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

struct ShutdownState {
    port: u16,
    shutdown_secret: String,
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    job: Mutex<Option<win_job::WinJobObject>>,
    done: AtomicBool,
}

fn generate_shutdown_secret() -> String {
    let mut h1 = RandomState::new().build_hasher();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    h1.write_u128(nanos);
    h1.write_u32(std::process::id());
    let part1 = h1.finish();

    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(part1 ^ 0x9e37_79b9_7f4a_7c15);
    let part2 = h2.finish();
    format!("{part1:016x}{part2:016x}")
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

fn find_app_root() -> Option<PathBuf> {
    if let Ok(env_root) = std::env::var("RIG_APP_ROOT") {
        let p = PathBuf::from(env_root);
        if p.join("src").join("server").join("index.mjs").exists() {
            return Some(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(cwd) = std::env::current_dir() {
        let mut cur: Option<&Path> = Some(cwd.as_path());
        for _ in 0..4 {
            if let Some(dir) = cur {
                candidates.push(dir.to_path_buf());
                candidates.push(dir.join("resources"));
                cur = dir.parent();
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        let mut cur: Option<&Path> = exe.parent();
        for _ in 0..5 {
            if let Some(dir) = cur {
                candidates.push(dir.to_path_buf());
                candidates.push(dir.join("resources"));
                cur = dir.parent();
            }
        }
    }

    candidates
        .into_iter()
        .find(|dir| dir.join("src").join("server").join("index.mjs").exists())
}

fn spawn_node_server(app_root: &Path, port: u16, shutdown_secret: &str) -> std::io::Result<Child> {
    let entry = app_root.join("src").join("server").join("index.mjs");
    let mut cmd = Command::new("node");
    cmd.arg(entry)
        .current_dir(app_root)
        .env("PORT", port.to_string())
        .env("RIG_PARENT_PID", std::process::id().to_string())
        .env("RIG_SHUTDOWN_SECRET", shutdown_secret)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn()
}

fn wait_for_server_ready(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let addr = format!("127.0.0.1:{}", port);
    while Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect(&addr) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let req = format!(
                "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                port
            );
            if stream.write_all(req.as_bytes()).is_ok() {
                let mut buf = [0u8; 64];
                if let Ok(n) = stream.read(&mut buf) {
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.contains("200") {
                        return true;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    false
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

    request_graceful_backend_shutdown(state.port, &state.shutdown_secret);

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
    let port = pick_available_port();
    let app_root = find_app_root().expect("Could not locate src/server/index.mjs for Win-Agent-Rig");
    let shutdown_secret = generate_shutdown_secret();
    let child = spawn_node_server(&app_root, port, &shutdown_secret)
        .expect("Failed to launch Node.js backend (`node src/server/index.mjs`)");

    #[cfg(windows)]
    let job = {
        let j = win_job::WinJobObject::new_kill_on_close();
        if let Some(ref job_obj) = j {
            let _ = job_obj.assign_child(&child);
        }
        j
    };

    let state = Arc::new(ShutdownState {
        port,
        shutdown_secret,
        child: Mutex::new(Some(child)),
        #[cfg(windows)]
        job: Mutex::new(job),
        done: AtomicBool::new(false),
    });

    let win_shutdown = Arc::clone(&state);
    let run_shutdown = Arc::clone(&state);

    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let ready = wait_for_server_ready(port, Duration::from_secs(12));
                if ready {
                    if let Some(win) = handle.get_webview_window("main") {
                        if let Ok(url) = tauri::Url::parse(&format!("http://127.0.0.1:{}/", port)) {
                            let _ = win.navigate(url);
                        }
                    }
                }
            });
            Ok(())
        })
        .on_window_event(move |_window, event| {
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                shutdown_all(&win_shutdown);
            }
        })
        .build(tauri::generate_context!())
        .expect("Error while building Win-Agent-Rig Tauri desktop application")
        .run(move |_app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                shutdown_all(&run_shutdown);
            }
        });
}
