#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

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

fn spawn_node_server(app_root: &Path, port: u16) -> std::io::Result<Child> {
    let entry = app_root.join("src").join("server").join("index.mjs");
    let mut cmd = Command::new("node");
    cmd.arg(entry)
        .current_dir(app_root)
        .env("PORT", port.to_string())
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

fn terminate_server_child(holder: &Arc<Mutex<Option<Child>>>) {
    if let Ok(mut guard) = holder.lock() {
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
    let child = spawn_node_server(&app_root, port)
        .expect("Failed to launch Node.js backend (`node src/server/index.mjs`)");
    let child_holder = Arc::new(Mutex::new(Some(child)));
    let exit_holder = Arc::clone(&child_holder);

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
        .build(tauri::generate_context!())
        .expect("Error while building Win-Agent-Rig Tauri desktop application")
        .run(move |_app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                terminate_server_child(&exit_holder);
            }
        });
}
