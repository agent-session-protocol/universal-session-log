//! The host owns only children it spawned. It never sends a descriptor's
//! bearer to a WebView, to a proxy, or to a redirect target.
use crate::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    base_url: String,
    pid: u32,
    token: String,
}

fn client() -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(4)))
        .build()
        .into()
}

fn local(url: &str) -> bool {
    url.strip_prefix("http://")
        .and_then(|s| s.parse::<SocketAddr>().ok())
        .is_some_and(|a| a.ip().is_loopback() && a.port() != 0 && url == format!("http://{a}"))
}

fn descriptor(home: &Path) -> Option<Descriptor> {
    let d: Descriptor =
        serde_json::from_slice(&fs::read(home.join("run/daemon.json")).ok()?).ok()?;
    (local(&d.base_url) && d.token.len() == 64 && d.token.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(d)
}

fn executable() -> Result<PathBuf> {
    let mut path = env::current_exe()?;
    path.set_file_name("sesdbd");
    if path.is_file() {
        return Ok(path);
    }
    if let Some(file) = env::var_os("SESDB_DAEMON")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
    {
        return Ok(file);
    }
    Err("Install sesdbd beside sesdb-desktop or set SESDB_DAEMON to its absolute path".into())
}

pub(crate) struct Daemon {
    home: PathBuf,
    owned: Option<Child>,
    pub(crate) url: String,
}

fn bootstrap(url: &str, header: &str, value: &str) -> Result<String> {
    let mut response = client()
        .get(format!("{url}/v1/ui/bootstrap"))
        .header(header, value)
        .call()?;
    let v: Value = serde_json::from_str(&response.body_mut().read_to_string()?)?;
    if v["ok"] != true || v["mode"] != "live" || v["totalHarnesses"] != 18 {
        return Err("The running daemon does not support this workbench".into());
    }
    v["csrfToken"]
        .as_str()
        .filter(|t| t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
        .ok_or_else(|| "Invalid bootstrap response".into())
}

impl Daemon {
    pub(crate) fn open(home: PathBuf, isolated: bool) -> Result<Self> {
        if !isolated {
            if let Some(d) = descriptor(&home) {
                if bootstrap(&d.base_url, "Authorization", &format!("Bearer {}", d.token)).is_ok() {
                    return Ok(Self {
                        home,
                        owned: None,
                        url: d.base_url,
                    });
                }
            }
        }
        let mut cmd = Command::new(executable()?);
        cmd.env("SESDB_HOME", &home)
            .env_remove("SESDB_REMOTE_BIND")
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        if isolated {
            cmd.env("HOME", &home).stderr(Stdio::null());
        }
        let mut daemon = Self {
            home,
            owned: Some(cmd.spawn()?),
            url: String::new(),
        };
        let deadline = Instant::now() + Duration::from_secs(if isolated { 15 } else { 120 });
        while Instant::now() < deadline {
            let child = daemon.owned.as_mut().expect("spawned child");
            if let Some(status) = child.try_wait()? {
                daemon.owned = None;
                // The writer lock may have been won by a simultaneous launch.
                if !isolated {
                    if let Some(d) = descriptor(&daemon.home) {
                        bootstrap(&d.base_url, "Authorization", &format!("Bearer {}", d.token))?;
                        daemon.url = d.base_url;
                        return Ok(daemon);
                    }
                }
                return Err(format!("sesdbd stopped during startup ({status})").into());
            }
            if let Some(d) = descriptor(&daemon.home).filter(|d| d.pid == child.id()) {
                if bootstrap(&d.base_url, "Authorization", &format!("Bearer {}", d.token)).is_ok() {
                    daemon.url = d.base_url;
                    return Ok(daemon);
                }
            }
            thread::sleep(Duration::from_millis(30));
        }
        Err("Timed out waiting for the local workbench".into())
    }

    pub(crate) fn browser_url(&self) -> Result<String> {
        let d = descriptor(&self.home)
            .filter(|d| d.base_url == self.url)
            .ok_or("Daemon changed")?;
        let mut response = client()
            .post(format!("{}/browser-session", self.url))
            .header("Authorization", format!("Bearer {}", d.token))
            .send_empty()?;
        let data: Value = serde_json::from_str(&response.body_mut().read_to_string()?)?;
        let url = data["url"].as_str().ok_or("Missing launch URL")?;
        let code = url
            .strip_prefix(&format!("{}/auth/browser?code=", self.url))
            .ok_or("Unexpected launch URL")?;
        if code.len() != 48 || !code.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid browser code".into());
        }
        Ok(url.to_owned())
    }

    pub(crate) fn verify_ui(&self) -> Result<usize> {
        let url = &self.url;
        let agent = client();
        let login = agent.get(self.browser_url()?).call()?;
        if login.status() != 303
            || !login
                .headers()
                .get("location")
                .is_some_and(|v| v == "/console")
        {
            return Err("Invalid launch redirect".into());
        }
        let cookie = login
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find(|v| {
                v.starts_with("sesdb_ui_")
                    && v.contains("HttpOnly")
                    && v.contains("SameSite=Strict")
            })
            .and_then(|v| v.split(';').next())
            .ok_or("Missing UI cookie")?;
        let csrf = bootstrap(url, "Cookie", cookie)?;
        let mut targets = agent
            .get(format!("{url}/v1/ui/harnesses/targets"))
            .header("Cookie", cookie)
            .header("Origin", url)
            .header("X-Sesdb-Ui-Csrf", csrf.as_str())
            .call()?;
        let data: Value = serde_json::from_str(&targets.body_mut().read_to_string()?)?;
        let items = data["targets"].as_array().ok_or("Missing harness targets")?;
        let providers: std::collections::HashSet<_> = items
            .iter()
            .filter(|item| item["supportsResumeWriteback"] == true)
            .filter_map(|item| item["provider"].as_str())
            .collect();
        if data["ok"] != true || items.len() != 18 || providers.len() != 18 {
            return Err("Expected 18 writable harness targets".into());
        }
        let mut response = agent.post(format!("{url}/v1/ui/sql-explain"))
            .header("Cookie", cookie)
            .header("Origin", url)
            .header("Content-Type", "application/json")
            .header("X-Sesdb-Ui-Csrf", csrf)
            .send(json!({"sql":"SELECT session_id FROM sessions WHERE provider = ?1","params":["codex"]}).to_string())?;
        let plan: Value = serde_json::from_str(&response.body_mut().read_to_string()?)?;
        if plan["ok"] != true || !plan["planNodes"][0]["scanKind"].is_string() {
            return Err("No sandbox plan nodes".into());
        }
        let mut page = agent.get(format!("{url}/console")).call()?;
        let html = page.body_mut().read_to_string()?;
        if !html.contains("usl-interop-engine")
            || !html.contains("VirtualTurnList")
            || !html.contains("/v1/ui/bootstrap")
        {
            return Err("This daemon serves an incompatible console".into());
        }
        Ok(providers.len())
    }

    pub(crate) fn shutdown(&mut self) -> Result<()> {
        let Some(mut child) = self.owned.take() else {
            return Ok(());
        };
        if child.try_wait()?.is_some() {
            return Ok(());
        }
        let owned =
            || descriptor(&self.home).filter(|d| d.pid == child.id() && d.base_url == self.url);
        if let Some(d) = owned() {
            let _ = client()
                .post(format!("{}/daemon/stop", d.base_url))
                .header("Authorization", format!("Bearer {}", d.token))
                .send_empty();
            let until = Instant::now() + Duration::from_secs(5);
            while Instant::now() < until {
                if let Some(status) = child.try_wait()? {
                    return if status.success() {
                        Ok(())
                    } else {
                        Err("sesdbd exited abnormally".into())
                    };
                }
                thread::sleep(Duration::from_millis(25));
            }
        }
        let _ = child.kill();
        child.wait()?;
        if descriptor(&self.home).is_some_and(|d| d.pid == child.id() && d.base_url == self.url) {
            fs::remove_file(self.home.join("run/daemon.json"))?;
        }
        Err("sesdbd required forced shutdown".into())
    }
}
impl Drop for Daemon {
    fn drop(&mut self) {
        if let Err(e) = self.shutdown() {
            eprintln!("{e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_an_exact_loopback_authority_is_accepted() {
        assert!(local("http://127.0.0.1:39001"));
        for url in [
            "http://127.0.0.1:0",
            "http://127.0.0.1:90/other",
            "http://localhost.evil:80",
            "https://example.org",
            "http://private@127.0.0.1:89",
        ] {
            assert!(!local(url));
        }
    }
    #[test]
    fn borrowed_daemon_is_never_stopped() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir(t.path().join("run")).unwrap();
        let file = t.path().join("run/daemon.json");
        fs::write(&file, b"existing").unwrap();
        let mut daemon = Daemon {
            home: t.path().into(),
            owned: None,
            url: "http://127.0.0.1:1".into(),
        };
        daemon.shutdown().unwrap();
        assert_eq!(fs::read(file).unwrap(), b"existing");
    }
}
