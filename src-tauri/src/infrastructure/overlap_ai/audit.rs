//! Per-call diagnostics. Never serialize an HTTP request, image, provider
//! envelope, error message (can echo a key), or a private reasoning block.
use super::{evidence::Image, models::Provider, provider, throttle::Failure, Pair, Preset};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

const FILE_BYTES: u64 = 8 * 1024 * 1024;
const FILES: usize = 5;
static WRITER: Mutex<()> = Mutex::new(());

#[test]
fn rotate_only_the_five_diagnostic_files() {
    let dir = tempfile::tempdir().unwrap();
    for n in 0..8 {
        append(dir.path(), format!("{n}\n").as_bytes(), 2).unwrap();
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), FILES);
    assert_eq!(
        fs::read_to_string(dir.path().join("exchanges.jsonl")).unwrap(),
        "7\n"
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("exchanges.4.jsonl")).unwrap(),
        "3\n"
    );
}

fn append(dir: &Path, line: &[u8], limit: u64) -> io::Result<()> {
    let _lock = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(dir)?;
    let file = |n: usize| {
        if n == 0 {
            dir.join("exchanges.jsonl")
        } else {
            dir.join(format!("exchanges.{n}.jsonl"))
        }
    };
    if fs::metadata(file(0)).is_ok_and(|m| m.len().saturating_add(line.len() as u64) > limit) {
        for n in (1..FILES).rev() {
            match fs::rename(file(n - 1), file(n)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                result => result?,
            }
        }
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(file(0))?
        .write_all(line)
}

fn input(model: &Preset, body: &Value, images: &[Image]) -> Value {
    let (system, content, settings) = match model.provider {
        Provider::OpenAI => (
            &body["messages"][0]["content"],
            &body["messages"][1]["content"],
            json!({"max_completion_tokens":body["max_completion_tokens"],"reasoning_effort":body["reasoning_effort"],"response_format":body["response_format"],"store":body["store"]}),
        ),
        Provider::Google => (
            &body["system_instruction"],
            &body["input"],
            json!({"generation_config":body["generation_config"],"response_format":body["response_format"],"store":body["store"]}),
        ),
        Provider::Anthropic => (
            &body["system"],
            &body["messages"][0]["content"],
            json!({"max_tokens":body["max_tokens"],"output_config":body["output_config"],"thinking":body["thinking"]}),
        ),
    };
    let pages: Vec<_> = images.iter().enumerate().map(|(i, image)| {
        let part = &content[2*i + 2];
        json!({"id":i+1,"side":image.side,"page":image.number,"jpeg_bytes":image.jpeg.len(),
            "label":content[2*i + 1]["text"].as_str(),
            "resolution":part["resolution"].as_str().or_else(|| part["image_url"]["detail"].as_str())})
    }).collect();
    json!({"system":system.as_str(),"intro":content[0]["text"].as_str(),"settings":settings,"pages":pages})
}

fn code(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| {
        s.len() <= 96
            && !s.starts_with("sk-")
            && !s.starts_with("AIza")
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-:".contains(&c))
    })
}

fn answer(provider: Provider, v: &Value) -> Value {
    let mut text = String::new();
    let mut refusal = String::new();
    let mut blocks = |items: &Value| {
        for b in items.as_array().into_iter().flatten() {
            match b["type"].as_str() {
                Some("text") => text.push_str(b["text"].as_str().unwrap_or_default()),
                Some("refusal") => refusal.push_str(b["refusal"].as_str().unwrap_or("refusal")),
                _ => (),
            }
        }
    };
    let stop = match provider {
        Provider::OpenAI => {
            let choice = &v["choices"][0];
            text.push_str(choice["message"]["content"].as_str().unwrap_or_default());
            refusal.push_str(choice["message"]["refusal"].as_str().unwrap_or_default());
            &choice["finish_reason"]
        }
        Provider::Google => {
            for step in v["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|s| s["type"] == "model_output")
            {
                blocks(&step["content"]);
            }
            &v["status"]
        }
        Provider::Anthropic => {
            blocks(&v["content"]);
            &v["stop_reason"]
        }
    };
    let mut counts = json!({});
    for name in [
        "input_tokens",
        "output_tokens",
        "prompt_tokens",
        "completion_tokens",
        "total_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
        "total_input_tokens",
        "total_output_tokens",
        "total_thought_tokens",
    ] {
        if let Some(count) = v["usage"][name].as_u64() {
            counts[name] = json!(count);
        }
    }
    let safe = |s: String| {
        if s.contains("data:image/")
            || s.contains("Bearer ")
            || s.contains("sk-proj-")
            || s.contains("sk-ant-")
            || s.contains("AIza")
        {
            return json!({"redacted":true});
        }
        let cap = 128 * 1024;
        if s.len() > cap {
            json!({"prefix":s.chars().take(cap/4).collect::<String>(),"bytes":s.len(),"truncated":true})
        } else {
            json!(s)
        }
    };
    json!({"finish":code(stop),"answer":safe(text),"refusal":safe(refusal),
        "usage":counts,"tokens":provider::usage(provider,v),"response_id":code(&v["id"]),
        "provider_error":code(&v["error"]["code"]).or_else(||code(&v["error"]["status"]))})
}

pub(super) struct Exchange {
    dir: PathBuf,
    context: Value,
    provider: Provider,
    start: Instant,
    http: Value,
}

impl Exchange {
    fn record(&self, event: &str, detail: Value) {
        let mut row = self.context.clone();
        row["event"] = json!(event);
        row["unix_ms"] = json!(SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis());
        row["detail"] = detail;
        let mut line = row.to_string().into_bytes();
        line.push(b'\n');
        if let Err(error) = append(&self.dir, &line, FILE_BYTES) {
            tracing::warn!(kind = ?error.kind(), "Could not append overlap AI diagnostics");
        }
    }

    pub(super) fn send(
        root: &Path,
        model: &Preset,
        pair: &Pair,
        images: &[Image],
        body: Value,
        send: &mut impl FnMut(Value, &mut Self) -> Result<Value, Failure>,
    ) -> Result<(Self, Value), Failure> {
        let mut log = Self {
            dir: root.join("logs"),
            context: json!({"v":1,"call":uuid::Uuid::new_v4().to_string(),
                "task":if pair.samples.is_empty() {"difference"} else {"readability"},
                "provider":model.provider.key_id(),"model":model.id,"max_edge":super::evidence::edge(!pair.samples.is_empty()),"a":pair.a,"b":pair.b,
                "revision":pair.revision,"evidence":pair.key()}),
            start: Instant::now(),
            provider: model.provider,
            http: Value::Null,
        };
        log.record("request", input(model, &body, images));
        match send(body, &mut log) {
            Ok(response) => Ok((log, response)),
            Err(error) => {
                log.record(
                    "response",
                    json!({"elapsed_ms":log.start.elapsed().as_millis(),
                    "http":log.http,"error":error.message(),"retry_after_seconds":error.wait_secs(),"accepted":false}),
                );
                Err(error)
            }
        }
    }

    pub(super) fn status(&mut self, status: u16) {
        self.http = json!({"status":status});
    }

    pub(super) fn http_error(&mut self, body: &Value, key: &str) {
        let err = &body["error"];
        for name in ["code", "type", "status"] {
            if let Some(value) = code(&err[name]).filter(|v| !v.contains(key)) {
                let field = if name == "status" {
                    "provider_status"
                } else {
                    name
                };
                self.http[field] = json!(value);
            }
        }
    }

    pub(super) fn finish(self, response: &Value, validation: Option<Value>, outcome: Value) {
        let mut detail = answer(self.provider, response);
        detail["elapsed_ms"] = json!(self.start.elapsed().as_millis());
        detail["http"] = self.http.clone();
        detail["accepted"] = json!(validation.is_none());
        detail["validation"] = json!(validation);
        detail["outcome"] = outcome;
        self.record("response", detail);
    }
}
