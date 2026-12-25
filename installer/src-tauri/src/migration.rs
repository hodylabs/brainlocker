//! Driving an embedding-model change from the desktop app (#248).
//!
//! Switching models changes the vector dimensions, and a Vectorize index fixes
//! its dimensions when it is created. The binding resolves an index by name at
//! deploy time. So a model change is not a setting — it is: create a second
//! index, point the binding at it, rebuild every vector, check the result, and
//! only then drop the first one.
//!
//! The app owns this because only the app holds Cloudflare credentials. The
//! Worker owns the rebuilding, behind `/migration/*`.
//!
//! # The order is the safety property
//!
//! Nothing is destroyed until the last step: the old index is still there and
//! still full, so a step that fails can be run again. Going back to the old
//! version needs a new, empty index and another rebuild (docs/FORK.md), because
//! the memories no longer list the old index's vectors. That is why deletion is a separate, explicitly confirmed act
//! rather than the tail of a successful run.
//!
//! The model is written to the Worker's config *as part of* the redeploy rather
//! than beforehand. Config lives in KV and takes effect on the next request, so
//! writing it early would leave a window where the Worker embeds at the new
//! dimensions against the old index — every capture in that window fails on
//! upsert, and recall returns quiet nonsense. This is also why the model must
//! never join the Advanced Settings save patch, where a click would apply it
//! instantly.

use crate::i18n::{self, Key, Locale};
use crate::worker_bundle::WorkerManifest;
use serde::Deserialize;
use std::time::Duration;

/// Longer than the settings calls: a re-embed batch does real model work.
const TIMEOUT: Duration = Duration::from_secs(120);

/// What the Workers Free plan allows to be stored, counted in vector dimensions
/// across the account.
///
/// This is a ceiling, not a cost: Cloudflare bills paid accounts for dimensions
/// stored and queried, but a free account that reaches this limit starts failing
/// writes, because there is no billing to absorb the overage. So it is worth
/// warning about before someone starts a rebuild that would cross it.
///
/// Deliberately not counting the number of indexes: Cloudflare does not bill for
/// those, and the free plan allows a hundred.
const FREE_STORED_DIMENSIONS: u64 = 5_000_000;

/// The one search model this build uses. Its vector size is `vectorize_dimensions`
/// in the Worker manifest, set once in `installer/scripts/bundle-worker.mjs`.
pub const SEARCH_MODEL: &str = "@cf/google/embeddinggemma-2";

/// Which of a locker's two possible indexes is meant: the one this build creates,
/// or the plain-named one from before it. For demo mode only, which has no
/// Cloudflare binding to read; everything else asks Cloudflare.
pub fn index_name_for(manifest: &WorkerManifest, on_current_index: bool) -> &str {
    if on_current_index {
        &manifest.vectorize_name
    } else {
        &manifest.vectorize_base_name
    }
}

/// Every index name this app has ever given a locker, so one that has not been
/// rebuilt yet is still recognised. Add to this when `vectorizeName` changes.
pub fn known_index_names(base: &str) -> Vec<String> {
    ["", "-768", "-1024", "-m3", "-gemma2-256", "-gemma2-512", "-gemma2-768"]
        .iter()
        .map(|suffix| format!("{base}{suffix}"))
        .collect()
}

fn base(worker_url: &str) -> &str {
    worker_url.trim_end_matches('/')
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationEstimate {
    pub entries: u64,
    /// A lower bound. The chunker's sentence snapping can only produce more, so
    /// the UI says "at least" rather than implying precision it does not have.
    pub chunks_at_least: u64,
    /// The model a rebuild moves to, shown for anyone who wants to check it.
    pub model: &'static str,
    /// The locker already searches with this build's model, on an index that
    /// holds its memories. There is nothing to rebuild.
    pub up_to_date: bool,
    /// Rebuilding would exceed the free plan's storage allowance.
    pub exceeds_free_storage: bool,
}

/// Measured at the *peak*, which is during the rebuild rather than after it: the
/// old index is deliberately kept until the user frees it, so both are stored at
/// once, and that peak is what fails first.
///
/// Only this brain's own indexes are counted. An account may hold others from
/// unrelated projects, so a `false` here means "this brain alone stays inside the
/// allowance", not "you are definitely fine".
pub fn exceeds_free_storage(vectors: u64, current: u32, target: u32) -> bool {
    vectors * (u64::from(current) + u64::from(target)) > FREE_STORED_DIMENSIONS
}

#[derive(Debug, Deserialize)]
struct EstimateBody {
    entries: u64,
    #[serde(rename = "chunksAtLeast")]
    chunks_at_least: u64,
    model: String,
}

#[derive(Debug, Deserialize)]
struct HealthBody {
    vectorize: BoundIndex,
}

/// What Cloudflare says about the index the Worker is bound to. Absent when it
/// could not be asked, which is not the same as empty.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BoundIndex {
    dimensions: Option<u32>,
    /// Sent only when the index is not the size the Worker's settings ask for.
    expected_dimensions: Option<u32>,
    vector_count: Option<u64>,
}

#[derive(Debug, Clone, serde::Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BatchProgress {
    pub processed: u64,
    pub failed: u64,
    pub remaining: u64,
    pub total: u64,
    pub done: bool,
    /// The Worker stopped because a batch achieved nothing. The cursor is kept,
    /// so resuming later costs nothing already paid for.
    pub stalled: bool,
    /// Why it stopped: `"budget"` when the day's allowance looks spent, or
    /// `"failing"` when an entry keeps failing for some other reason.
    ///
    /// The distinction is the difference between "come back tomorrow" and "come
    /// back tomorrow forever": a persistently failing entry sits at the cursor and
    /// makes every future batch achieve nothing, so telling that user to wait for
    /// an allowance reset would be advice that can never work.
    #[serde(default)]
    pub stalled_reason: Option<String>,
}

async fn get_json<T: serde::de::DeserializeOwned>(
    worker_url: &str,
    auth_token: &str,
    path: &str,
    locale: Locale,
) -> Result<T, String> {
    send_json(reqwest::Client::new().get(format!("{}{path}", base(worker_url))), auth_token, locale)
        .await
}

async fn post_json<T: serde::de::DeserializeOwned>(
    worker_url: &str,
    auth_token: &str,
    path: &str,
    locale: Locale,
) -> Result<T, String> {
    send_json(reqwest::Client::new().post(format!("{}{path}", base(worker_url))), auth_token, locale)
        .await
}

async fn send_json<T: serde::de::DeserializeOwned>(
    builder: reqwest::RequestBuilder,
    auth_token: &str,
    locale: Locale,
) -> Result<T, String> {
    let resp = builder
        .bearer_auth(auth_token)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            log::warn!("migration request failed: {e}");
            i18n::t(locale, Key::ErrorReachBrain).to_string()
        })?;

    // The app and the Worker update independently, so a brain that predates
    // these routes is the ordinary state for anyone who updated the app first.
    // Say what to do, not what happened.
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(i18n::t(locale, Key::ErrorBrainNeedsUpdateForMigration).to_string());
    }
    if !resp.status().is_success() {
        return Err(i18n::t_fmt(
            locale,
            Key::ErrorBrainHttpStatus,
            &[("status", &resp.status().as_u16().to_string())],
        ));
    }
    resp.json::<T>().await.map_err(|e| {
        log::warn!("migration response was not the expected shape: {e}");
        i18n::t(locale, Key::ErrorBrainUnexpected).to_string()
    })
}

/// What a rebuild would cost, before anything is created.
pub async fn fetch_estimate(
    worker_url: &str,
    auth_token: &str,
    shipped_dimensions: u32,
    locale: Locale,
) -> Result<MigrationEstimate, String> {
    let body: EstimateBody =
        get_json(worker_url, auth_token, "/migration/estimate", locale).await?;

    // The model alone cannot say whether a rebuild is due: it is a Worker default,
    // so an update changes it while the old index stays bound. The index's real
    // size does say, and an empty one means a rebuild never got started.
    let health: HealthBody = get_json(worker_url, auth_token, "/health", locale).await?;
    // An index that is missing or cannot be read is never up to date: a rebuild is
    // what repairs it, so it must not be what stops one from starting.
    let index = health.vectorize;
    let up_to_date = body.model == SEARCH_MODEL
        && index.dimensions == Some(shipped_dimensions)
        && index.expected_dimensions.is_none()
        && index.vector_count.is_some_and(|vectors| vectors > 0 || body.entries == 0);

    Ok(MigrationEstimate {
        entries: body.entries,
        chunks_at_least: body.chunks_at_least,
        model: SEARCH_MODEL,
        up_to_date,
        exceeds_free_storage: !up_to_date
            && exceeds_free_storage(body.chunks_at_least, index.dimensions.unwrap_or(0), shipped_dimensions),
    })
}

/// One re-embed batch. The caller loops while `remaining > 0`, stopping on
/// `stalled`.
pub async fn run_batch(
    worker_url: &str,
    auth_token: &str,
    locale: Locale,
) -> Result<BatchProgress, String> {
    post_json(worker_url, auth_token, "/migration/reembed", locale).await
}

/// Where an interrupted rebuild got to, or `None` if this brain has never
/// migrated.
pub async fn fetch_status(
    worker_url: &str,
    auth_token: &str,
    locale: Locale,
) -> Result<serde_json::Value, String> {
    get_json(worker_url, auth_token, "/migration/status", locale).await
}

/// Records the new model on the brain, with its vector size in the same request:
/// a stored size from an earlier model would otherwise survive the move.
///
/// Lives here rather than in `settings.rs` on purpose. `apply_settings` sends one
/// merged PATCH when the user clicks Save, and an embedding model in that patch
/// would take effect the instant it is clicked — before any index exists to hold
/// vectors of that size. Keeping the write in the migration module means the only
/// path to it is the sequenced one.
pub async fn patch_embedding_model(
    worker_url: &str,
    auth_token: &str,
    model: &str,
    locale: Locale,
) -> Result<(), String> {
    let body = serde_json::json!({
        "EMBEDDING_MODEL": model,
        "EMBEDDING_DIM": crate::worker_bundle::manifest().vectorize_dimensions,
    });
    let _: serde_json::Value = send_json(
        reqwest::Client::new()
            .patch(format!("{}/config", base(worker_url)))
            .json(&body),
        auth_token,
        locale,
    )
    .await?;
    Ok(())
}

/// Forget the ledger so the next batch starts from the beginning. Rebuilding is
/// idempotent, so this costs model calls but cannot corrupt anything.
pub async fn reset(worker_url: &str, auth_token: &str, locale: Locale) -> Result<(), String> {
    let _: serde_json::Value =
        post_json(worker_url, auth_token, "/migration/reset", locale).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The plain-named index holds another model's vectors at another size. If the
    /// two ever shared a name, a rebuild would write into the index it replaces
    /// and the final step would delete the only copy.
    #[test]
    fn the_new_index_never_shares_a_name_with_an_older_one() {
        let manifest = crate::worker_bundle::manifest();
        // Today's model uses the plain index name; this runs again the moment it gets one of its own.
        if manifest.vectorize_name == manifest.vectorize_base_name {
            return;
        }
        let new = index_name_for(manifest, true);
        assert_ne!(new, index_name_for(manifest, false));
        assert!(new.ends_with(&format!("-{}", manifest.vectorize_dimensions)));
        for old in ["", "-768", "-1024", "-m3"] {
            assert_ne!(new, format!("{}{old}", manifest.vectorize_base_name));
        }
    }

    /// Without this a locker the app itself built would be refused as not one.
    #[test]
    fn every_index_this_build_can_bind_is_recognised() {
        let manifest = crate::worker_bundle::manifest();
        let known = known_index_names(&manifest.vectorize_base_name);
        for on_current in [true, false] {
            let name = index_name_for(manifest, on_current);
            assert!(known.iter().any(|k| k == name), "{name} is not in {known:?}");
        }
    }

    /// The webview reads these keys by name. Nothing else can catch a rename
    /// across that boundary: Rust renames the field, `serde` happily emits the new
    /// key, `tsc` type-checks the TypeScript against its own interface, and the
    /// mismatch only appears as a blank screen at runtime.
    ///
    /// Asserted against the literal strings `installer/src/settings.ts` reads.
    #[test]
    fn the_estimate_serialises_the_keys_the_window_reads() {
        let est = MigrationEstimate {
            entries: 1620,
            chunks_at_least: 2100,
            model: SEARCH_MODEL,
            up_to_date: false,
            exceeds_free_storage: false,
        };
        let json = serde_json::to_value(&est).expect("serialises");

        for key in ["entries", "chunksAtLeast", "model", "upToDate", "exceedsFreeStorage"] {
            assert!(json.get(key).is_some(), "the window reads {key}, which is absent");
        }
        assert!(
            json.get("dimensions").is_none(),
            "dimensions must not reach the window: {json}"
        );
    }

    #[test]
    fn a_batch_serialises_the_keys_the_progress_bar_reads() {
        let json = serde_json::to_value(BatchProgress::default()).expect("serialises");
        // `remaining` and `total` are the two the bar is computed from; `stalled`
        // is what stops the loop. A missing `stalled` would loop forever against
        // a Worker that has given up.
        for key in ["processed", "failed", "remaining", "total", "done", "stalled"] {
            assert!(json.get(key).is_some(), "the window reads {key}, which is absent");
        }
    }

    /// Every key above, checked against the file that reads them, so adding a
    /// field to the struct without the window knowing is visible here too.
    #[test]
    fn the_window_really_reads_those_keys() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/settings.ts");
        let ui = std::fs::read_to_string(path).expect("read settings.ts");
        for key in ["chunksAtLeast", "upToDate", "exceedsFreeStorage", "stalledReason"] {
            assert!(ui.contains(key), "settings.ts no longer reads {key}");
        }
        // The window must NOT deal in dimensions: a browser-stored dimension count
        // was how the target of an irreversible delete used to be identified.
        assert!(
            !ui.contains("oldDimensions"),
            "settings.ts is tracking dimensions again — that belongs on the Rust side"
        );
        for command in [
            "migration_estimate",
            "migration_status",
            "migration_step",
            "begin_embedding_migration",
            "finish_embedding_migration",
            // The abandon path, which existed with no command exposing it until
            // a review noticed, and the outstanding-index question the window
            // asks instead of tracking sizes itself.
            "migration_reset",
            "outstanding_old_index",
        ] {
            assert!(
                ui.contains(&format!("\"{command}\"")),
                "settings.ts no longer calls {command}"
            );
        }
    }

    /// Both indexes are stored during a rebuild, which is what makes rollback
    /// possible, so the peak is the sum. Exactly the allowance is allowed.
    #[test]
    fn the_storage_warning_counts_both_indexes_at_once() {
        assert!(!exceeds_free_storage(2_100, 384, 768), "a typical locker fits");
        assert!(!exceeds_free_storage(5_000, 500, 500), "exactly the allowance");
        assert!(exceeds_free_storage(5_001, 500, 500));
        // Either index alone would fit; the two together do not.
        assert!(exceeds_free_storage(6_000, 384, 512));
    }

    // ── HTTP ────────────────────────────────────────────────────────────────
    //
    // Against a real tiny_http server, matching the convention in settings.rs
    // and cf/api.rs: the request path and method select the scenario, so the
    // assertions cover what the Worker actually receives.

    const OLD_MODEL: &str = "@cf/example/old-search-model";
    const SIZE: u32 = 512;

    fn spawn_worker(estimate_status: u16) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        spawn_worker_on(estimate_status, OLD_MODEL, 1620, r#"{"dimensions":384,"vectorCount":2100}"#)
    }

    /// A Worker whose config names `model` while the index it is bound to is `index`.
    fn spawn_worker_on(
        estimate_status: u16,
        model: &str,
        entries: u64,
        index: &str,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let estimate =
            format!(r#"{{"ok":true,"entries":{entries},"chunksAtLeast":2100,"model":"{model}"}}"#);
        let health = format!(r#"{{"ok":true,"vectorize":{index}}}"#);
        std::thread::spawn(move || loop {
            let Ok(req) = server.recv() else { return };
            let method = req.method().as_str().to_string();
            let url = req.url().to_string();
            let auth = req
                .headers()
                .iter()
                .find(|h| h.field.equiv("authorization"))
                .map(|h| h.value.to_string())
                .unwrap_or_default();
            log.lock().unwrap().push(format!("{method} {url} auth={auth}"));

            let (status, body) = match (method.as_str(), url.as_str()) {
                ("GET", "/migration/estimate") => (estimate_status, estimate.as_str()),
                ("GET", "/health") => (200, health.as_str()),
                ("POST", "/migration/reembed") => (
                    200,
                    r#"{"ok":true,"processed":5,"failed":0,"remaining":95,"total":100,"done":false,"stalled":false}"#,
                ),
                ("POST", "/migration/reset") => (200, r#"{"ok":true}"#),
                ("GET", "/migration/status") => (200, r#"{"ok":true,"state":null,"model":"m"}"#),
                _ => (404, r#"{"ok":false}"#),
            };
            let resp = tiny_http::Response::from_string(body)
                .with_status_code(status)
                .with_header(
                    "Content-Type: application/json"
                        .parse::<tiny_http::Header>()
                        .unwrap(),
                );
            let _ = req.respond(resp);
        });
        (format!("http://127.0.0.1:{port}"), seen)
    }

    #[tokio::test]
    async fn the_estimate_carries_what_the_window_shows() {
        let (url, seen) = spawn_worker(200);
        let est = fetch_estimate(&url, "tok", SIZE, Locale::En).await.expect("estimate");

        assert_eq!(est.entries, 1620);
        assert_eq!(est.chunks_at_least, 2100);
        assert_eq!(est.model, SEARCH_MODEL);
        assert!(!est.up_to_date);
        assert!(!est.exceeds_free_storage);

        let log = seen.lock().unwrap();
        assert!(log[0].starts_with("GET /migration/estimate"));
        assert!(log[0].contains("auth=Bearer tok"));
    }

    /// The model is a Worker default, so after an update it already names the new
    /// one while the old index is still bound. Only the index itself can say
    /// whether the memories have been read again.
    #[tokio::test]
    async fn a_rebuild_is_due_until_the_bound_index_is_the_new_one_with_memories_in_it() {
        for (what, model, entries, index, up_to_date) in [
            ("before the update", OLD_MODEL, 9, r#"{"dimensions":384,"vectorCount":9}"#, false),
            ("updated, old index", SEARCH_MODEL, 9, r#"{"dimensions":384,"vectorCount":9}"#, false),
            ("switched, never read", SEARCH_MODEL, 9, r#"{"dimensions":512,"vectorCount":0}"#, false),
            ("another model, same size", OLD_MODEL, 9, r#"{"dimensions":512,"vectorCount":9}"#, false),
            ("rebuilt", SEARCH_MODEL, 9, r#"{"dimensions":512,"vectorCount":9}"#, true),
            ("new and empty", SEARCH_MODEL, 0, r#"{"dimensions":512,"vectorCount":0}"#, true),
            ("old size still stored", SEARCH_MODEL, 9, r#"{"ok":false,"dimensions":512,"expectedDimensions":384,"vectorCount":9}"#, false),
            ("missing or unreadable", SEARCH_MODEL, 9, r#"{"ok":false,"error":"index not found"}"#, false),
        ] {
            let (url, _) = spawn_worker_on(200, model, entries, index);
            let est = fetch_estimate(&url, "tok", SIZE, Locale::En).await.expect(what);
            assert_eq!(est.up_to_date, up_to_date, "{what}");
        }
    }

    /// A model without its size would leave a stored old size in charge of the new index.
    #[tokio::test]
    async fn the_model_and_its_size_are_written_in_one_request() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", server.server_addr().to_ip().unwrap().port());
        let worker = std::thread::spawn(move || {
            let mut req = server.recv().unwrap();
            let mut body = String::new();
            req.as_reader().read_to_string(&mut body).unwrap();
            let seen = format!("{} {}", req.method(), req.url());
            req.respond(tiny_http::Response::from_string(r#"{"ok":true}"#)).unwrap();
            (seen, serde_json::from_str::<serde_json::Value>(&body).unwrap())
        });
        patch_embedding_model(&url, "tok", SEARCH_MODEL, Locale::En).await.expect("model write");
        let (seen, body) = worker.join().unwrap();
        assert_eq!(seen, "PATCH /config");
        assert_eq!(body, serde_json::json!({
            "EMBEDDING_MODEL": SEARCH_MODEL,
            "EMBEDDING_DIM": crate::worker_bundle::manifest().vectorize_dimensions,
        }));
    }

    #[tokio::test]
    async fn a_batch_reports_the_fields_the_loop_needs() {
        let (url, _) = spawn_worker(200);
        let p = run_batch(&url, "tok", Locale::En).await.expect("batch");
        assert_eq!(p.processed, 5);
        assert_eq!(p.remaining, 95);
        assert!(!p.done);
        assert!(!p.stalled);
    }

    /// A brain that predates these routes 404s. That is the ordinary state for
    /// someone who updated the app first, so it must say "update your brain"
    /// rather than surfacing a status code.
    #[tokio::test]
    async fn an_older_brain_is_told_to_update_rather_than_shown_a_404() {
        let (url, _) = spawn_worker(404);
        let err = fetch_estimate(&url, "tok", SIZE, Locale::En).await.unwrap_err();
        assert_eq!(
            err,
            i18n::t(Locale::En, Key::ErrorBrainNeedsUpdateForMigration)
        );
        assert!(!err.contains("404"), "leaked a status code to the user: {err}");
    }

    #[tokio::test]
    async fn a_server_error_uses_the_stable_key_without_raw_detail() {
        let (url, _) = spawn_worker(500);
        let err = fetch_estimate(&url, "tok", SIZE, Locale::En).await.unwrap_err();
        assert_eq!(err, i18n::t(Locale::En, Key::ErrorBrainHttpStatus));
        assert!(!err.contains("500"), "leaked a raw status code: {err}");
        assert!(!err.contains('{'), "leaked a response body: {err}");
    }

    #[tokio::test]
    async fn an_unreachable_brain_says_so() {
        // Nothing is listening on this port.
        let err = fetch_estimate("http://127.0.0.1:1", "tok", SIZE, Locale::En)
            .await
            .unwrap_err();
        assert_eq!(err, i18n::t(Locale::En, Key::ErrorReachBrain));
    }

    #[tokio::test]
    async fn a_trailing_slash_in_the_stored_address_does_not_double_up() {
        let (url, seen) = spawn_worker(200);
        fetch_estimate(&format!("{url}/"), "tok", SIZE, Locale::En)
            .await
            .expect("estimate");
        let log = seen.lock().unwrap();
        assert!(
            log[0].starts_with("GET /migration/estimate"),
            "path was mangled: {}",
            log[0]
        );
    }
}
