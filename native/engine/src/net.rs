//! Downloads with the Google key and session added (as GoogleCloudAuth does),
//! many at once; finished bodies come back on a channel. URLs are never
//! logged with the key in them.

use crossbeam_channel::Sender;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

pub struct Done {
    pub node: u32,
    pub result: Result<Vec<u8>, String>,
}

pub struct Net {
    rt: tokio::runtime::Runtime,
    /// Each has a connection of its own: a server answers about 100 requests at a time on one, however many wait.
    clients: Vec<reqwest::Client>,
    next: std::sync::atomic::AtomicUsize,
    key: String,
    session: Arc<Mutex<Option<String>>>,
    sem: Arc<tokio::sync::Semaphore>,
    pub bytes: Arc<AtomicU64>,
    pub requests: Arc<AtomicU64>,
    pub in_flight: Arc<AtomicU64>,
}

fn authed(url: &str, key: &str, session: Option<&str>) -> Option<url::Url> {
    let mut u = url::Url::parse(url).ok()?;
    if u.host_str() == Some("tile.googleapis.com") {
        let keep: Vec<(String, String)> = u.query_pairs().filter(|(k, _)| k != "key" && k != "session").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        let mut q = u.query_pairs_mut();
        q.clear();
        for (k, v) in keep {
            q.append_pair(&k, &v);
        }
        q.append_pair("key", key);
        if let Some(s) = session {
            q.append_pair("session", s);
        }
        drop(q);
    }
    Some(u)
}

/// a request error with its causes, never its URL (the URL holds the key)
fn why(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut s = e.to_string();
    let mut src = std::error::Error::source(&e);
    while let Some(c) = src {
        s.push_str(": ");
        s.push_str(&c.to_string());
        src = c.source();
    }
    s
}

/// the wait between tries (short in tests)
const SECOND: std::time::Duration = std::time::Duration::from_millis(if cfg!(test) { 1 } else { 1000 });

/// the URL without its query (safe to log)
pub fn bare(url: &str) -> String {
    url.split('?').next().unwrap_or("").to_string()
}

impl Net {
    pub fn new(key: String, concurrency: usize) -> Net {
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
        // timeouts: a connection that never answers used to hang the job forever
        // (seen 2026-12-10: the first request sat 7+ min with no reply)
        let clients = (0..concurrency.div_ceil(32).max(1))
            .map(|_| {
                reqwest::Client::builder()
                    .pool_max_idle_per_host(concurrency)
                    .gzip(true)
                    .connect_timeout(std::time::Duration::from_secs(20))
                    .read_timeout(std::time::Duration::from_secs(60))
                    .build()
                    .unwrap()
            })
            .collect();
        Net {
            rt,
            clients,
            next: Default::default(),
            key,
            session: Arc::new(Mutex::new(None)),
            sem: Arc::new(tokio::sync::Semaphore::new(concurrency)),
            bytes: Arc::new(AtomicU64::new(0)),
            requests: Arc::new(AtomicU64::new(0)),
            in_flight: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn set_session(&self, s: Option<String>) {
        *self.session.lock() = s;
    }

    /// Blocking fetch (the root). With no connection or a busy server it tries four times, and then goes on for as
    /// long as `patience`, saying so: a render that needs a new session after hours isn't given up for a short outage.
    pub fn get_now(&self, url: &str, patience: std::time::Duration, say: &(dyn Fn(String) + Sync)) -> anyhow::Result<Vec<u8>> {
        let u = authed(url, &self.key, self.session.lock().as_deref()).ok_or_else(|| anyhow::anyhow!("bad url"))?;
        let c = self.clients[0].clone();
        self.rt.block_on(async move {
            // a few tries: a dropped connection or a rate limit shouldn't end the job
            let mut last = anyhow::anyhow!("no attempt");
            let started = std::time::Instant::now();
            for attempt in 0u32.. {
                if attempt > 0 {
                    if attempt >= 4 && started.elapsed() >= patience { break; }
                    if attempt >= 3 { say(format!("No answer from the map for {} s ({last}). Going on as soon as it is back", started.elapsed().as_secs())); }
                    tokio::time::sleep(SECOND * (2 << attempt.min(4)).min(20)).await;
                }
                let r = tokio::time::timeout(std::time::Duration::from_secs(90), async {
                    let r = c.get(u.clone()).send().await.map_err(|e| anyhow::anyhow!(why(e)))?;
                    let st = r.status();
                    let b = r.bytes().await.map_err(|e| anyhow::anyhow!(why(e)))?;
                    Ok::<_, anyhow::Error>((st, b))
                })
                .await;
                match r {
                    Err(_) => last = anyhow::anyhow!("no reply from {} in 90 s", u.host_str().unwrap_or("server")),
                    Ok(Err(e)) => last = e,
                    Ok(Ok((st, b))) if st.as_u16() == 429 || st.is_server_error() => last = anyhow::anyhow!("HTTP {}", st.as_u16()),
                    Ok(Ok((st, b))) => {
                        anyhow::ensure!(st.is_success(), "HTTP {}: {}", st.as_u16(), String::from_utf8_lossy(&b[..b.len().min(400)]));
                        return Ok(b.to_vec());
                    }
                }
            }
            Err(last)
        })
    }

    pub fn fetch(&self, node: u32, url: &str, tx: Sender<Done>) {
        let Some(u) = authed(url, &self.key, self.session.lock().as_deref()) else {
            let _ = tx.send(Done { node, result: Err("bad url".into()) });
            return;
        };
        let (c, sem, bytes, reqs, fl) = (self.clients[self.next.fetch_add(1, Ordering::Relaxed) % self.clients.len()].clone(), self.sem.clone(), self.bytes.clone(), self.requests.clone(), self.in_flight.clone());
        fl.fetch_add(1, Ordering::Relaxed);
        self.rt.spawn(async move {
            let _p = sem.acquire().await;
            let mut result = Err(String::new());
            // Google rate-limits bursts (429): back off up to ~1 min before giving up on a tile
            for attempt in 0..8 {
                let r = async {
                    let r = c.get(u.clone()).send().await.map_err(|e| why(e))?;
                    let st = r.status();
                    let b = r.bytes().await.map_err(|e| why(e))?;
                    if !st.is_success() {
                        return Err(format!("HTTP {}", st.as_u16()));
                    }
                    Ok(b.to_vec())
                }
                .await;
                let retry = matches!(&r, Err(e) if e.contains("429") || e.contains("HTTP 5") || !e.starts_with("HTTP"));
                result = r;
                if result.is_ok() || !retry {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis((250u64 << attempt).min(30_000))).await;
            }
            reqs.fetch_add(1, Ordering::Relaxed);
            if let Ok(b) = &result {
                bytes.fetch_add(b.len() as u64, Ordering::Relaxed);
            }
            fl.fetch_sub(1, Ordering::Relaxed);
            let _ = tx.send(Done { node, result });
        });
    }
}

/// the session token in a root tileset (the first content URI with one)
pub fn find_session(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::Object(m) => {
            if let Some(u) = m.get("uri").and_then(|u| u.as_str()) {
                if let Some(i) = u.find("session=") {
                    let s = &u[i + 8..];
                    return Some(s.split('&').next().unwrap_or("").to_string());
                }
            }
            m.values().find_map(find_session)
        }
        serde_json::Value::Array(a) => a.iter().find_map(find_session),
        _ => None,
    }
}
