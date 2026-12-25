//! The idempotent provisioning pipeline behind the "Setting up" screen.
//!
//! Given an authenticated backend + a one-time setup code, this creates
//! (or finds — every step checks before creating, so re-runs never duplicate)
//! the database, key-value namespace, vector index, uploads the dashboard
//! assets and Worker, wires the schedule and web address, and waits for the
//! result to answer. Progress is reported through a callback as coarse, user-friendly
//! steps; raw error detail stays internal.

use super::api::SignInAnswer;
use super::discover;
use super::types::CfApiError;
use crate::worker_bundle::WorkerManifest;
use serde::Serialize;
use std::time::Duration;

pub const KV_TITLE: &str = "brainlocker-oauth";
const HEALTH_ATTEMPTS: u32 = 12;
const HEALTH_WAIT: Duration = Duration::from_secs(8);
/// Cloudflare took almost 3 minutes in a rehearsal, so 6 before giving up.
const FILTER_ATTEMPTS: u32 = 36;
const FILTER_WAIT: Duration = Duration::from_secs(10);
const SUBDOMAIN_ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    /// Account + workers.dev address — "Creating your private space"
    Space,
    /// D1 + KV — "Building your memory store"
    Memory,
    /// Vectorize — "Turning on smart recall"
    Recall,
    /// Assets + Worker + schedule + smoke tests — "Finishing up"
    Finish,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StepStatus {
    Running,
    Done,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct StepEvent {
    pub step: Step,
    pub status: StepStatus,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionOutcome {
    pub worker_url: String,
    pub mcp_url: String,
}

/// The fixed-name resource category that prevents a fresh installation.
///
/// These are deliberately user-facing concepts rather than Cloudflare product
/// names. The webview uses the serialized value to choose recovery copy without
/// learning what D1, KV, Vectorize, or a Worker script is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceKind {
    MemoryStorage,
    SmartSearch,
    WebApp,
}

/// Fixed-name Cloudflare resources created during this app process.
///
/// This is deliberately only an in-memory retry aid, not a transaction journal:
/// the caller scopes each value to one Cloudflare account and drops it when the
/// setup session ends. D1 and KV include the IDs returned by their create calls
/// so a delete-and-recreate under the same name is not mistaken for our object.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CreatedResources {
    d1: Option<CreatedResource>,
    kv: Option<CreatedResource>,
    vectorize_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CreatedResource {
    name: String,
    id: String,
}

impl CreatedResources {
    fn record_d1(&mut self, name: &str, id: &str) {
        self.d1 = Some(CreatedResource {
            name: name.to_string(),
            id: id.to_string(),
        });
    }

    fn record_kv(&mut self, name: &str, id: &str) {
        self.kv = Some(CreatedResource {
            name: name.to_string(),
            id: id.to_string(),
        });
    }

    fn record_vectorize(&mut self, name: &str) {
        self.vectorize_name = Some(name.to_string());
    }

    fn owns_d1(&self, name: &str, id: &str) -> bool {
        self.d1
            .as_ref()
            .is_some_and(|created| created.name == name && created.id == id)
    }

    fn owns_kv(&self, name: &str, id: &str) -> bool {
        self.kv
            .as_ref()
            .is_some_and(|created| created.name == name && created.id == id)
    }

    fn owns_vectorize(&self, name: &str) -> bool {
        self.vectorize_name.as_deref() == Some(name)
    }
}

/// The read-only result immediately before a fresh provisioning run mutates an
/// account. A future transaction-journal variant can be added here without
/// weakening the rule that an unmarked fixed-name resource is never reused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProvisionPreflight {
    Clear,
    ExistingBrain { url: String },
    NameConflict { kind: ResourceKind },
}

#[derive(Debug, thiserror::Error)]
pub enum ProvisionError {
    #[error(transparent)]
    Api(#[from] CfApiError),
    #[error("the new Brain Locker deployed but isn't answering its health check yet")]
    HealthCheckFailed,
    /// The updated brain came up and *refused* the password the app sent it. A
    /// different failure from never coming up at all, and it needs a different answer from
    /// the person reading the screen: re-authorising Cloudflare cannot fix it,
    /// and neither can waiting longer.
    #[error("your Brain Locker refused the password the app sent it")]
    WorkerAuthRejected,
    #[error("Cloudflare has not finished preparing the search index")]
    SearchIndexNotReady,
    #[error("could not reserve a web address for this space")]
    SubdomainUnavailable,
    /// The stored address is not a workers.dev address, so there is no script
    /// name to deploy to. Distinct from a generic failure because retrying
    /// cannot help.
    #[error("this Brain Locker is on its own web address, so the app can't update it")]
    NotAWorkersDevAddress,
}

/// Everything the pipeline needs from the outside world, so tests can drive
/// it with a fake and the UI can run a dry-run backend.
#[allow(async_fn_in_trait)]
pub trait Backend {
    async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError>;
    async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError>;
    async fn list_workers(&self) -> Result<Vec<String>, CfApiError>;
    async fn find_d1(&self, name: &str) -> Result<Option<String>, CfApiError>;
    async fn create_d1(&self, name: &str) -> Result<String, CfApiError>;
    async fn find_kv(&self, title: &str) -> Result<Option<String>, CfApiError>;
    async fn create_kv(&self, title: &str) -> Result<String, CfApiError>;
    async fn vectorize_exists(&self, name: &str) -> Result<bool, CfApiError>;
    /// The size the index was made with, as Cloudflare reports it.
    async fn vectorize_dimensions(&self, name: &str) -> Result<u32, CfApiError>;
    /// Deletes an index and everything in it. Irreversible, so callers must have
    /// confirmed with the user first — see the embedding migration, which only
    /// reaches this after a rebuild has been verified.
    async fn delete_vectorize(&self, name: &str) -> Result<(), CfApiError>;
    async fn create_vectorize(
        &self,
        name: &str,
        dimensions: u32,
        metric: &str,
    ) -> Result<(), CfApiError>;
    /// Vectors in the index; `None` when Cloudflare reports no count.
    async fn vectorize_vector_count(&self, name: &str) -> Result<Option<u64>, CfApiError>;
    async fn vectorize_metadata_indexes(&self, name: &str) -> Result<Vec<String>, CfApiError>;
    async fn create_vectorize_metadata_index(
        &self,
        name: &str,
        property: &str,
        index_type: &str,
    ) -> Result<(), CfApiError>;
    /// Uploads the embedded dashboard assets; returns the completion JWT.
    async fn upload_assets(&self, script: &str) -> Result<String, CfApiError>;
    /// Uploads the embedded Worker module with the given multipart metadata.
    async fn deploy_worker(
        &self,
        script: &str,
        metadata: &serde_json::Value,
    ) -> Result<(), CfApiError>;
    async fn set_cron(&self, script: &str, crons: &[String]) -> Result<(), CfApiError>;
    async fn enable_script_subdomain(&self, script: &str) -> Result<(), CfApiError>;
    /// Writes one secret on a deployed script without redeploying it. Takes
    /// effect at the edge a little after it returns.
    async fn put_secret(&self, script: &str, name: &str, text: &str) -> Result<(), CfApiError>;
    /// The full health contract: live *and* its vector index wired. What a
    /// deploy has to wait for.
    async fn health_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError>;
    /// The size of the index a live Worker reads, when that is not the size it
    /// writes: only a rebuild makes [`Self::health_ok`] true then.
    async fn wrong_index_size(&self, worker_url: &str, auth_token: &str) -> Result<Option<u32>, CfApiError>;
    /// What the Worker says to anybody. See [`super::api::sign_in_answer`].
    async fn sign_in_answer(&self, worker_url: &str) -> Option<SignInAnswer>;
    /// The deployed script's current bindings (for a preserve-everything update).
    async fn get_script_bindings(&self, script: &str)
        -> Result<Vec<serde_json::Value>, CfApiError>;
    async fn sleep(&self, duration: Duration);
}

/// workers.dev subdomains are DNS labels: lowercase alphanumerics + dashes,
/// no leading/trailing dash, ≤ 63 chars (we stay well under).
pub fn slugify_subdomain(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = true; // suppress leading dash
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "brainlocker".to_string()
    } else {
        slug
    }
}

/// The multipart `metadata` part for the Worker upload — bindings must match
/// the names the Worker reads (see wrangler.jsonc / worker_bundle manifest).
///
/// `SETUP_CODE` and no `AUTH_TOKEN`: a Worker that starts this way signs nobody
/// in with a token, and its owner makes a passkey with the code.
pub fn build_worker_metadata(
    manifest: &WorkerManifest,
    d1_id: &str,
    kv_id: &str,
    setup_code: &str,
    assets_jwt: &str,
) -> serde_json::Value {
    let mut bindings = vec![
        serde_json::json!({ "type": "d1", "name": manifest.d1_binding, "database_id": d1_id }),
        serde_json::json!({ "type": "vectorize", "name": manifest.vectorize_binding, "index_name": manifest.vectorize_name }),
        serde_json::json!({ "type": "kv_namespace", "name": manifest.kv_binding, "namespace_id": kv_id }),
        serde_json::json!({ "type": "ai", "name": manifest.ai_binding }),
        serde_json::json!({ "type": "secret_text", "name": "SETUP_CODE", "text": setup_code }),
    ];
    for (name, value) in &manifest.vars {
        bindings.push(serde_json::json!({ "type": "plain_text", "name": name, "text": value }));
    }
    serde_json::json!({
        "main_module": "worker.js",
        "compatibility_date": manifest.compatibility_date,
        "compatibility_flags": manifest.compatibility_flags,
        "bindings": bindings,
        "assets": {
            "jwt": assets_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "none",
                "run_worker_first": false
            }
        },
        "observability": { "enabled": true, "redact_query_string": true }
    })
}

/// Pulls a binding's id/name field out of a deployed script's bindings array
/// (as returned by the settings endpoint), matched by binding type + field.
pub fn binding_field<'a>(
    bindings: &'a [serde_json::Value],
    binding_type: &str,
    field: &str,
) -> Option<&'a str> {
    bindings
        .iter()
        .find(|b| b.get("type").and_then(|t| t.as_str()) == Some(binding_type))
        .and_then(|b| b.get(field))
        .and_then(|v| v.as_str())
}

/// Update metadata: same bindings as a fresh deploy, but the `AUTH_TOKEN`
/// secret is *preserved* from the previous deployment via `keep_bindings`
/// rather than re-sent (the app never knows the password on an update).
/// Which Vectorize index a deploy should bind, and the shape to create it with
/// if it is missing.
///
/// Carried as a pair because the two must agree: an index's dimensions are fixed
/// at creation and cannot be altered, so a name paired with the wrong size
/// produces an index that rejects every vector written to it. A normal update
/// passes the manifest's values; an embedding migration (#248) passes the new
/// index it is moving to.
#[derive(Debug, Clone, Copy)]
pub struct VectorizeTarget<'a> {
    pub name: &'a str,
    pub dimensions: u32,
    /// Keep whatever index the deployed script is already bound to, when that
    /// index exists. A routine update passes `true`: a brain moved to another
    /// reading by an embedding migration must not be pointed back at the
    /// shipped index by the next "update your brain". A migration passes
    /// `false` — it is the one deploy whose job is to change the binding.
    pub keep_live_index: bool,
}

impl<'a> VectorizeTarget<'a> {
    /// What this build of the app ships with — the right target for every deploy
    /// that is not a migration.
    pub fn shipped(manifest: &'a WorkerManifest) -> Self {
        Self {
            name: &manifest.vectorize_name,
            dimensions: manifest.vectorize_dimensions,
            keep_live_index: true,
        }
    }
}

pub fn build_update_metadata(
    manifest: &WorkerManifest,
    d1_id: &str,
    kv_id: &str,
    assets_jwt: &str,
    vectorize_index: &str,
) -> serde_json::Value {
    let mut bindings = vec![
        serde_json::json!({ "type": "d1", "name": manifest.d1_binding, "database_id": d1_id }),
        serde_json::json!({ "type": "vectorize", "name": manifest.vectorize_binding, "index_name": vectorize_index }),
        serde_json::json!({ "type": "kv_namespace", "name": manifest.kv_binding, "namespace_id": kv_id }),
        serde_json::json!({ "type": "ai", "name": manifest.ai_binding }),
    ];
    for (name, value) in &manifest.vars {
        bindings.push(serde_json::json!({ "type": "plain_text", "name": name, "text": value }));
    }
    serde_json::json!({
        "main_module": "worker.js",
        "compatibility_date": manifest.compatibility_date,
        "compatibility_flags": manifest.compatibility_flags,
        "bindings": bindings,
        "keep_bindings": ["secret_text", "secret_key"],
        "assets": {
            "jwt": assets_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "none",
                "run_worker_first": false
            }
        },
        "observability": { "enabled": true, "redact_query_string": true }
    })
}

/// The vector metadata property recall filters on (src/vectorize/scope.ts).
const WORKSPACE_METADATA_PROPERTY: &str = "workspace_id";

/// Vectorize matches nothing on a filter whose property has no metadata index
/// (#394), and only vectors written after the index exists are filterable. So
/// the index is added only while the Vectorize index is empty; a populated one
/// without it is left for a re-embed, and the Worker queries it unfiltered.
/// Cloudflare builds it after answering, so this returns once it is listed:
/// notes written before that would never be found.
async fn ensure_workspace_metadata_index<B: Backend>(
    backend: &B,
    index: &str,
    known_empty: bool,
) -> Result<(), ProvisionError> {
    let existing = backend.vectorize_metadata_indexes(index).await?;
    if existing.iter().any(|p| p == WORKSPACE_METADATA_PROPERTY) {
        return Ok(());
    }
    if !known_empty && backend.vectorize_vector_count(index).await? != Some(0) {
        log::warn!("{index} has vectors but no workspace_id metadata index; it needs a re-embed to filter by workspace");
        return Ok(());
    }
    if let Err(e) = backend
        .create_vectorize_metadata_index(index, WORKSPACE_METADATA_PROPERTY, "string")
        .await
    {
        if known_empty {
            return Err(e.into());
        }
        // An earlier try may have asked for it already, and it is still being made.
        log::warn!("could not ask for the workspace_id metadata index on {index}: {e}");
    }
    for _ in 0..FILTER_ATTEMPTS {
        match backend.vectorize_metadata_indexes(index).await {
            Ok(listed) if listed.iter().any(|p| p == WORKSPACE_METADATA_PROPERTY) => return Ok(()),
            Err(CfApiError::Unauthorized) => return Err(CfApiError::Unauthorized.into()),
            _ => backend.sleep(FILTER_WAIT).await,
        }
    }
    Err(ProvisionError::SearchIndexNotReady)
}


/// Refuses to provision over any object using one of this installer's fixed
/// names unless the conventional script's control-plane bindings prove that it
/// is already a Brain Locker.
///
/// All fixed-name reads happen before a decision is returned. The only allowed
/// residue is an exact object recorded by this process for this account; an
/// unrecorded name remains no evidence of ownership. Cross-process recovery
/// still requires the transaction journal planned for Gate 4.
///
/// A Worker on a database this session created is our own unfinished one: the
/// caller forgets `created` once setup succeeds or anybody has seen a code for
/// it, so until then nobody can have signed in and deploying again loses nothing.
pub async fn preflight_account<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    brain_index_names: &[String],
    created: &CreatedResources,
) -> Result<ProvisionPreflight, CfApiError> {
    let (subdomain, scripts, d1, kv, vectorize) = tokio::join!(
        backend.get_account_subdomain(),
        backend.list_workers(),
        backend.find_d1(&manifest.d1_name),
        backend.find_kv(KV_TITLE),
        backend.vectorize_exists(&manifest.vectorize_name),
    );
    let subdomain = subdomain?;
    let scripts = scripts?;
    let d1 = d1?;
    let kv = kv?;
    let vectorize = vectorize?;

    let script_exists = scripts.iter().any(|name| name == &manifest.script_name);
    let script_bindings = if script_exists {
        match backend.get_script_bindings(&manifest.script_name).await {
            Ok(bindings) => Some(bindings),
            Err(CfApiError::Unauthorized) => return Err(CfApiError::Unauthorized),
            Err(CfApiError::Network(error)) => return Err(CfApiError::Network(error)),
            Err(error) => {
                log::warn!(
                    "could not prove ownership of fixed-name Worker {}: {error}",
                    manifest.script_name
                );
                return Ok(ProvisionPreflight::NameConflict {
                    kind: ResourceKind::WebApp,
                });
            }
        }
    } else {
        None
    };

    let unfinished = script_bindings
        .as_deref()
        .and_then(|bindings| binding_field(bindings, "d1", "database_id"))
        .is_some_and(|id| created.owns_d1(&manifest.d1_name, id));

    if !unfinished
        && script_bindings.as_deref().is_some_and(|bindings| {
            discover::bindings_look_like_a_brain(bindings, brain_index_names)
        })
    {
        if let Some(subdomain) = subdomain.filter(|name| discover::is_safe_dns_label(name)) {
            return Ok(ProvisionPreflight::ExistingBrain {
                url: discover::workers_dev_url(&manifest.script_name, &subdomain),
            });
        }

        // The bindings prove what the script is, but without a safe workers.dev
        // hostname the installer cannot offer a trustworthy address to connect.
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::WebApp,
        });
    }

    // A script name alone is explicitly not ownership. Put it first because a
    // subsequent deploy would overwrite executable code, bindings, and secrets.
    if script_exists && !unfinished {
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::WebApp,
        });
    }
    let foreign_d1 = d1
        .as_deref()
        .is_some_and(|id| !created.owns_d1(&manifest.d1_name, id));
    let foreign_kv = kv
        .as_deref()
        .is_some_and(|id| !created.owns_kv(KV_TITLE, id));
    if foreign_d1 || foreign_kv {
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::MemoryStorage,
        });
    }
    if vectorize && !created.owns_vectorize(&manifest.vectorize_name) {
        return Ok(ProvisionPreflight::NameConflict {
            kind: ResourceKind::SmartSearch,
        });
    }

    Ok(ProvisionPreflight::Clear)
}

async fn ensure_account_subdomain<B: Backend>(
    backend: &B,
    account_name: &str,
) -> Result<String, ProvisionError> {
    if let Some(existing) = backend.get_account_subdomain().await? {
        return Ok(existing);
    }
    let base = slugify_subdomain(account_name);
    for attempt in 0..SUBDOMAIN_ATTEMPTS {
        let candidate = if attempt == 0 {
            base.clone()
        } else {
            let mut suffix = [0u8; 2];
            rand::Rng::fill_bytes(&mut rand::rng(), &mut suffix);
            format!("{base}-{:02}{:02}", suffix[0] % 100, suffix[1] % 100)
        };
        match backend.register_account_subdomain(&candidate).await {
            Ok(registered) => return Ok(registered),
            // Taken / rejected names come back as API errors — try another.
            Err(CfApiError::Api { .. }) | Err(CfApiError::Http { .. }) => continue,
            Err(other) => return Err(other.into()),
        }
    }
    Err(ProvisionError::SubdomainUnavailable)
}

pub async fn provision<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    account_name: &str,
    setup_code: &str,
    progress: impl Fn(StepEvent),
) -> Result<ProvisionOutcome, ProvisionError> {
    let mut created = CreatedResources::default();
    provision_recording(
        backend,
        manifest,
        account_name,
        setup_code,
        &mut created,
        progress,
    )
    .await
}

/// Runs provisioning while retaining every successful fixed-name create even
/// when a later step fails. The caller owns the record so it survives the error
/// return and can be supplied to the next preflight in the same setup session.
pub async fn provision_recording<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    account_name: &str,
    setup_code: &str,
    created: &mut CreatedResources,
    progress: impl Fn(StepEvent),
) -> Result<ProvisionOutcome, ProvisionError> {
    let emit = |step: Step, status: StepStatus| progress(StepEvent { step, status });
    let script = manifest.script_name.as_str();

    // Wraps a step body so failures mark the step as errored exactly once.
    macro_rules! step {
        ($step:expr, $body:expr) => {{
            emit($step, StepStatus::Running);
            match $body.await {
                Ok(value) => {
                    emit($step, StepStatus::Done);
                    value
                }
                Err(e) => {
                    emit($step, StepStatus::Error);
                    return Err(e);
                }
            }
        }};
    }

    // 1. Space — make sure the account has a workers.dev address.
    let subdomain = step!(Step::Space, ensure_account_subdomain(backend, account_name));

    // 2. Memory — database + key-value namespace (find-before-create).
    let (d1_id, kv_id) = step!(Step::Memory, async {
        let d1_id = match backend.find_d1(&manifest.d1_name).await? {
            Some(id) => id,
            None => {
                let id = backend.create_d1(&manifest.d1_name).await?;
                created.record_d1(&manifest.d1_name, &id);
                id
            }
        };
        let kv_id = match backend.find_kv(KV_TITLE).await? {
            Some(id) => id,
            None => {
                let id = backend.create_kv(KV_TITLE).await?;
                created.record_kv(KV_TITLE, &id);
                id
            }
        };
        Ok::<_, ProvisionError>((d1_id, kv_id))
    });

    // 3. Recall — vector index.
    step!(Step::Recall, async {
        let created_now = !backend.vectorize_exists(&manifest.vectorize_name).await?;
        if created_now {
            backend
                .create_vectorize(
                    &manifest.vectorize_name,
                    manifest.vectorize_dimensions,
                    &manifest.vectorize_metric,
                )
                .await?;
            created.record_vectorize(&manifest.vectorize_name);
        }
        ensure_workspace_metadata_index(backend, &manifest.vectorize_name, created_now).await?;
        Ok::<_, ProvisionError>(())
    });

    // 4. Finish: assets, Worker, schedule, address, and an answer.
    let worker_url = format!("https://{script}.{subdomain}.workers.dev");
    step!(Step::Finish, async {
        let assets_jwt = backend.upload_assets(script).await?;
        let metadata = build_worker_metadata(manifest, &d1_id, &kv_id, setup_code, &assets_jwt);
        backend.deploy_worker(script, &metadata).await?;
        backend.set_cron(script, &manifest.cron).await?;
        backend.enable_script_subdomain(script).await?;

        // A fresh workers.dev hostname takes a little while to resolve, and the
        // edge to serve this upload. The public answer is the one check that
        // needs no credential, and `tokens: false` is what a Worker started
        // with only a setup code says: its database is ready and the deploy
        // that answers is this one.
        for attempt in 0..HEALTH_ATTEMPTS {
            if backend.sign_in_answer(&worker_url).await.is_some_and(|a| !a.tokens) {
                return Ok::<_, ProvisionError>(());
            }
            if attempt + 1 < HEALTH_ATTEMPTS {
                backend.sleep(HEALTH_WAIT).await;
            }
        }
        Err(ProvisionError::HealthCheckFailed)
    });

    Ok(ProvisionOutcome {
        mcp_url: format!("{worker_url}/mcp"),
        worker_url,
    })
}

/// Redeploys the bundled (newer) Worker over an existing one, preserving the
/// user's data, password, and connections. Reuses the deployed script's real
/// binding IDs; the password rides along via `keep_bindings`. Idempotent and
/// safe to retry. Reports progress through the Memory/Recall/Finish steps
/// (Space is skipped — the account already has its address).
///
/// Returns whether search by meaning needs a rebuild: an install from before
/// this build's search model keeps its own index, which is another size.
///
/// `auth_token` is `None` when this computer holds none. The deploy itself runs
/// on the Cloudflare sign-in; the token only makes the check at the end stronger.
pub async fn update_worker<B: Backend>(
    backend: &B,
    manifest: &WorkerManifest,
    worker_url: &str,
    auth_token: Option<&str>,
    vectorize: VectorizeTarget<'_>,
    progress: impl Fn(StepEvent),
) -> Result<bool, ProvisionError> {
    let emit = |step: Step, status: StepStatus| progress(StepEvent { step, status });

    // The script to deploy to comes from the address being updated, NOT from the
    // bundled manifest.
    //
    // #257: deploys are a PUT, so taking the name from the manifest meant a brain
    // connected as `my-brain.acme.workers.dev` was "updated" by writing the
    // bundle to a script called `brainlocker` in that account — creating a
    // Worker the user never asked for, or silently overwriting an unrelated one
    // that happened to hold the name. Every call below (`upload_assets`,
    // `deploy_worker`, `set_cron`, `enable_script_subdomain`) targets this one
    // value, so deriving it here fixes all of them at once.
    let script = crate::worker_url::script_of(worker_url)
        .ok_or(ProvisionError::NotAWorkersDevAddress)?;
    let script = script.as_str();

    macro_rules! step {
        ($step:expr, $body:expr) => {{
            emit($step, StepStatus::Running);
            match $body.await {
                Ok(value) => {
                    emit($step, StepStatus::Done);
                    value
                }
                Err(e) => {
                    emit($step, StepStatus::Error);
                    return Err(e);
                }
            }
        }};
    }

    // Memory — reuse the database + key-value namespace already bound to the
    // deployed script; fall back to find-or-create only if a binding is absent.
    let (d1_id, kv_id, live_index) = step!(Step::Memory, async {
        let bindings = backend.get_script_bindings(script).await?;
        let d1_id = match binding_field(&bindings, "d1", "database_id") {
            Some(id) => id.to_string(),
            None => match backend.find_d1(&manifest.d1_name).await? {
                Some(id) => id,
                None => backend.create_d1(&manifest.d1_name).await?,
            },
        };
        let kv_id = match binding_field(&bindings, "kv_namespace", "namespace_id") {
            Some(id) => id.to_string(),
            None => match backend.find_kv(KV_TITLE).await? {
                Some(id) => id,
                None => backend.create_kv(KV_TITLE).await?,
            },
        };
        let live_index = binding_field(&bindings, "vectorize", "index_name").map(str::to_string);
        Ok::<_, ProvisionError>((d1_id, kv_id, live_index))
    });

    // Recall — the index this deploy binds. A migrated brain keeps its index
    // across routine updates (`keep_live_index`), provided that index still
    // exists; otherwise the caller's target is created when missing and bound.
    // The target is deliberately not the manifest's index: a migration (#248)
    // redeploys against a differently sized index, and checking the manifest
    // would recreate the index being abandoned.
    let index_name: String = step!(Step::Recall, async {
        if vectorize.keep_live_index {
            if let Some(live) = live_index.as_deref() {
                if live != vectorize.name && backend.vectorize_exists(live).await? {
                    return Ok::<_, ProvisionError>(live.to_string());
                }
            }
        }
        let created_now = !backend.vectorize_exists(vectorize.name).await?;
        if created_now {
            backend
                .create_vectorize(vectorize.name, vectorize.dimensions, &manifest.vectorize_metric)
                .await?;
            // A new index is filled by the re-embed that follows; it must filter from the start.
            ensure_workspace_metadata_index(backend, vectorize.name, true).await?;
        } else if let Err(e) = ensure_workspace_metadata_index(backend, vectorize.name, false).await {
            if matches!(e, ProvisionError::SearchIndexNotReady) {
                return Err(e);
            }
            // A routine update must not start failing over an optional index.
            log::warn!("update: could not check the workspace_id metadata index on {}: {e}", vectorize.name);
        }
        Ok(vectorize.name.to_string())
    });

    // Finish — upload the newer assets + Worker (password preserved), then verify.
    let needs_rebuild = step!(Step::Finish, async {
        let assets_jwt = backend.upload_assets(script).await?;
        let metadata = build_update_metadata(manifest, &d1_id, &kv_id, &assets_jwt, &index_name);
        backend.deploy_worker(script, &metadata).await?;
        backend.set_cron(script, &manifest.cron).await?;
        backend.enable_script_subdomain(script).await?;

        let bound_size = match backend.vectorize_dimensions(&index_name).await {
            Ok(size) => Some(size),
            Err(_) => (index_name == vectorize.name).then_some(vectorize.dimensions),
        };
        // Without a token only the public answer is left, and the version being replaced gives one too.
        let is_deployed =
            |a: &SignInAnswer| a.tokens || a.version.as_ref() == Some(&manifest.product_version);
        let mut healthy = false;
        let mut wrong_size = false;
        for attempt in 0..HEALTH_ATTEMPTS {
            let answer = match auth_token {
                Some(token) => match backend.health_ok(worker_url, token).await {
                    // Tokens were turned off: the refusal is right, and the public answer decides.
                    Err(CfApiError::WorkerAuthRejected) => match backend.sign_in_answer(worker_url).await {
                        Some(a) if !a.tokens => Ok(is_deployed(&a)),
                        _ => Err(CfApiError::WorkerAuthRejected),
                    },
                    answer => answer,
                },
                None => Ok(backend.sign_in_answer(worker_url).await.is_some_and(|a| is_deployed(&a))),
            };
            match answer {
                Ok(true) => {
                    healthy = true;
                    break;
                }
                // Updated and working: waiting cannot resize an index. Only when it
                // is the index just bound, or the version being replaced would end
                // the wait and a rebuild would start against the old index.
                Ok(false) => {
                    // Only a token opens the full answer; without one, Cloudflare's record below decides.
                    let size = match auth_token {
                        Some(token) => backend.wrong_index_size(worker_url, token).await.unwrap_or(None),
                        None => None,
                    };
                    if size.is_some() && (bound_size.is_none() || size == bound_size) {
                        healthy = true;
                        wrong_size = true;
                        break;
                    }
                }
                // A wrong token here means the secret was NOT preserved — fail
                // rather than silently locking the user out. This poll uses the
                // password the app already had, so a refusal is a lost secret,
                // and waiting only delays telling the user they are locked out.
                Err(CfApiError::WorkerAuthRejected) => {
                    return Err(ProvisionError::WorkerAuthRejected)
                }
                Err(_) => {}
            }
            if attempt + 1 < HEALTH_ATTEMPTS {
                backend.sleep(HEALTH_WAIT).await;
            }
        }
        if !healthy {
            return Err(ProvisionError::HealthCheckFailed);
        }
        // The poll may have been answered by the version just replaced, for which
        // the old size was right. So Cloudflare's own record of the index counts too.
        Ok::<_, ProvisionError>(
            wrong_size || bound_size.is_some_and(|size| size != manifest.vectorize_dimensions),
        )
    });

    Ok(needs_rebuild)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn test_manifest() -> WorkerManifest {
        serde_json::from_value(serde_json::json!({
            "scriptName": "brainlocker",
            "workerVersion": "2.0.0",
            "productVersion": "0.1.0.2.0.0",
            "compatibilityDate": "2026-06-17",
            "compatibilityFlags": ["nodejs_compat"],
            "vars": { "VECTORIZE_GRACE_MS": "300000" },
            // All four schedules: nightly maintenance, the hourly integration sync
            // (its own budget, #290), nightly insight candidate accrual (its own
            // D1 subrequest budget), and weekly insight reasoning. The app has to
            // register every entry, not just the first.
            "cron": ["0 1 * * *", "30 * * * *", "45 1 * * *", "15 2 * * SUN"],
            "d1Binding": "DB",
            "d1Name": "brainlocker-db",
            "vectorizeBinding": "VECTORIZE",
            "vectorizeName": "brainlocker-vectors",
            "vectorizeBaseName": "brainlocker-vectors",
            "vectorizeDimensions": 384,
            "vectorizeMetric": "cosine",
            "kvBinding": "OAUTH_KV",
            "aiBinding": "AI"
        }))
        .unwrap()
    }

    fn test_brain_indexes() -> Vec<String> {
        vec![
            "brainlocker-vectors".to_string(),
            "brainlocker-vectors-768".to_string(),
        ]
    }

    #[derive(Default)]
    struct Fake {
        log: Mutex<Vec<String>>,
        existing_subdomain: Option<String>,
        existing_workers: Vec<String>,
        existing_d1: Option<String>,
        existing_kv: Option<String>,
        existing_vectorize: bool,
        created_d1: Mutex<Option<String>>,
        created_kv: Mutex<Option<String>>,
        created_vectorize: Mutex<Vec<String>>,
        kv_create_failures: Mutex<u32>,
        /// Index names to report as absent even when `existing_vectorize` is
        /// true, so a test can bind a script to an index that has since been
        /// deleted.
        missing_vectorize: Vec<String>,
        subdomain_rejections: Mutex<u32>,
        health_failures: Mutex<u32>,
        /// Probes to answer with a 401 before anything else, standing in for a
        /// secret that has not propagated to the edge yet.
        health_unauthorized: Mutex<u32>,
        /// Every authenticated probe, answered or not: a count the log cannot
        /// give, since the log only records the ones that pass.
        probe_calls: Mutex<u32>,
        /// Public questions left unanswered before `tokens_on` is told.
        silent_answers: Mutex<u32>,
        tokens_on: bool,
        /// Public answers that name `other_version` in place of the test
        /// manifest's (`None`: a Worker too old to tell).
        other_answers: Mutex<u32>,
        other_version: Option<String>,
        script_bindings: Vec<serde_json::Value>,
        last_deploy_metadata: Mutex<Option<serde_json::Value>>,
        /// `index:property` pairs that already have a metadata index.
        metadata_indexes: Mutex<Vec<String>>,
        /// Index names that hold vectors.
        populated_vectorize: Vec<String>,
        metadata_list_fails: bool,
        /// Lists after the request that do not show the metadata index yet.
        metadata_index_delay: Mutex<u32>,
        metadata_create_fails: bool,
        /// The size of each index that existed before the test. Unlisted: Cloudflare
        /// does not say.
        index_dimensions: Vec<(String, u32)>,
        /// The size the deployed Worker writes. `None`: the test is not about sizes.
        worker_dimensions: Option<u32>,
        /// Polls the version being replaced still answers.
        stale_polls: Mutex<u32>,
        /// The index size that version reports as wrong. `None`: it is happy with its index.
        stale_wrong_size: Option<u32>,
    }

    impl Fake {
        fn log(&self, entry: impl Into<String>) {
            self.log.lock().unwrap().push(entry.into());
        }
        fn entries(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
        fn size_of(&self, name: &str) -> Option<u32> {
            self.index_dimensions.iter().find(|(n, _)| n == name).map(|(_, size)| *size).or_else(|| {
                let prefix = format!("create_vectorize:{name}:");
                self.entries().iter().find_map(|l| l.strip_prefix(&prefix)?.split(':').next()?.parse().ok())
            })
        }
        /// The size of the bound index, when the deployed Worker writes another one.
        fn bound_index_wrong_size(&self) -> Option<u32> {
            let metadata = self.last_deploy_metadata.lock().unwrap().clone();
            let bound = metadata.as_ref().and_then(|m| {
                Some(binding_field(m["bindings"].as_array()?, "vectorize", "index_name")?.to_string())
            });
            match (self.worker_dimensions, bound.and_then(|name| self.size_of(&name))) {
                (Some(writes), Some(holds)) if writes != holds => Some(holds),
                _ => None,
            }
        }
        /// The scripted refusals, spent in order, and the call count. `None` means nothing was scripted and the probe is
        /// free to answer for itself.
        fn scripted_probe(&self) -> Option<Result<bool, CfApiError>> {
            *self.probe_calls.lock().unwrap() += 1;
            let mut unauthorized = self.health_unauthorized.lock().unwrap();
            if *unauthorized > 0 {
                *unauthorized -= 1;
                return Some(Err(CfApiError::WorkerAuthRejected));
            }
            let mut failures = self.health_failures.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Some(Ok(false));
            }
            None
        }
    }

    impl Backend for &Fake {
        async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError> {
            self.log("get_subdomain");
            Ok(self.existing_subdomain.clone())
        }
        async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError> {
            let mut rejections = self.subdomain_rejections.lock().unwrap();
            if *rejections > 0 {
                *rejections -= 1;
                self.log(format!("register_subdomain_rejected:{name}"));
                return Err(CfApiError::Api {
                    code: 10000,
                    message: "taken".into(),
                });
            }
            self.log(format!("register_subdomain:{name}"));
            Ok(name.to_string())
        }
        async fn list_workers(&self) -> Result<Vec<String>, CfApiError> {
            self.log("list_workers");
            Ok(self.existing_workers.clone())
        }
        async fn find_d1(&self, _name: &str) -> Result<Option<String>, CfApiError> {
            self.log("find_d1");
            Ok(self
                .existing_d1
                .clone()
                .or_else(|| self.created_d1.lock().unwrap().clone()))
        }
        async fn create_d1(&self, name: &str) -> Result<String, CfApiError> {
            self.log(format!("create_d1:{name}"));
            let id = "d1-uuid-new".to_string();
            *self.created_d1.lock().unwrap() = Some(id.clone());
            Ok(id)
        }
        async fn find_kv(&self, _title: &str) -> Result<Option<String>, CfApiError> {
            self.log("find_kv");
            Ok(self
                .existing_kv
                .clone()
                .or_else(|| self.created_kv.lock().unwrap().clone()))
        }
        async fn create_kv(&self, title: &str) -> Result<String, CfApiError> {
            self.log(format!("create_kv:{title}"));
            let mut failures = self.kv_create_failures.lock().unwrap();
            if *failures > 0 {
                *failures -= 1;
                return Err(CfApiError::Other("scripted KV failure".into()));
            }
            let id = "kv-id-new".to_string();
            *self.created_kv.lock().unwrap() = Some(id.clone());
            Ok(id)
        }
        async fn vectorize_exists(&self, name: &str) -> Result<bool, CfApiError> {
            self.log("find_vectorize");
            Ok((self.existing_vectorize
                && !self.missing_vectorize.iter().any(|candidate| candidate == name))
                || self
                    .created_vectorize
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|candidate| candidate == name))
        }
        async fn vectorize_dimensions(&self, name: &str) -> Result<u32, CfApiError> {
            self.size_of(name).ok_or_else(|| CfApiError::Other("scripted: size unknown".into()))
        }
        async fn delete_vectorize(&self, name: &str) -> Result<(), CfApiError> {
            self.log(format!("delete_vectorize:{name}"));
            Ok(())
        }
        async fn create_vectorize(
            &self,
            name: &str,
            dimensions: u32,
            metric: &str,
        ) -> Result<(), CfApiError> {
            self.log(format!("create_vectorize:{name}:{dimensions}:{metric}"));
            self.created_vectorize
                .lock()
                .unwrap()
                .push(name.to_string());
            Ok(())
        }
        async fn vectorize_vector_count(&self, name: &str) -> Result<Option<u64>, CfApiError> {
            Ok(Some(if self.populated_vectorize.iter().any(|n| n == name) { 12 } else { 0 }))
        }
        async fn vectorize_metadata_indexes(&self, name: &str) -> Result<Vec<String>, CfApiError> {
            if self.metadata_list_fails {
                return Err(CfApiError::Other("scripted metadata list failure".into()));
            }
            if self.entries().iter().any(|l| l.starts_with("create_metadata_index:")) {
                let mut delay = self.metadata_index_delay.lock().unwrap();
                if *delay > 0 {
                    *delay -= 1;
                    return Ok(Vec::new());
                }
                self.log("metadata_index_listed");
            }
            let prefix = format!("{name}:");
            Ok(self.metadata_indexes.lock().unwrap().iter()
                .filter_map(|e| e.strip_prefix(&prefix).map(str::to_string))
                .collect())
        }
        async fn create_vectorize_metadata_index(
            &self,
            name: &str,
            property: &str,
            index_type: &str,
        ) -> Result<(), CfApiError> {
            self.log(format!("create_metadata_index:{name}:{property}:{index_type}"));
            self.metadata_indexes.lock().unwrap().push(format!("{name}:{property}"));
            if self.metadata_create_fails {
                return Err(CfApiError::Other("scripted: already asked for".into()));
            }
            Ok(())
        }
        async fn upload_assets(&self, script: &str) -> Result<String, CfApiError> {
            self.log(format!("upload_assets:{script}"));
            Ok("jwt-completion".into())
        }
        async fn deploy_worker(
            &self,
            script: &str,
            metadata: &serde_json::Value,
        ) -> Result<(), CfApiError> {
            self.log(format!(
                "deploy:{script}:{}",
                metadata["bindings"].as_array().unwrap().len()
            ));
            *self.last_deploy_metadata.lock().unwrap() = Some(metadata.clone());
            Ok(())
        }
        async fn get_script_bindings(
            &self,
            script: &str,
        ) -> Result<Vec<serde_json::Value>, CfApiError> {
            self.log(format!("get_script_bindings:{script}"));
            Ok(self.script_bindings.clone())
        }
        async fn set_cron(&self, _script: &str, crons: &[String]) -> Result<(), CfApiError> {
            self.log(format!("set_cron:{}", crons.join(",")));
            Ok(())
        }
        async fn enable_script_subdomain(&self, script: &str) -> Result<(), CfApiError> {
            self.log(format!("enable_subdomain:{script}"));
            Ok(())
        }
        async fn health_ok(&self, _url: &str, _token: &str) -> Result<bool, CfApiError> {
            if let Some(scripted) = self.scripted_probe() {
                return scripted;
            }
            let mut stale = self.stale_polls.lock().unwrap();
            if *stale > 0 && self.stale_wrong_size.is_none() {
                *stale -= 1;
            } else if *stale > 0 || self.bound_index_wrong_size().is_some() {
                return Ok(false);
            }
            self.log("health_ok");
            Ok(true)
        }
        async fn wrong_index_size(&self, _url: &str, _token: &str) -> Result<Option<u32>, CfApiError> {
            let mut stale = self.stale_polls.lock().unwrap();
            if *stale > 0 {
                *stale -= 1;
                return Ok(self.stale_wrong_size);
            }
            Ok(self.bound_index_wrong_size())
        }
        async fn sign_in_answer(&self, _url: &str) -> Option<SignInAnswer> {
            self.log("tokens");
            let mut silent = self.silent_answers.lock().unwrap();
            if *silent > 0 {
                *silent -= 1;
                return None;
            }
            let mut old = self.other_answers.lock().unwrap();
            let version = if *old > 0 {
                *old -= 1;
                self.other_version.clone()
            } else {
                Some(test_manifest().product_version)
            };
            Some(SignInAnswer { tokens: self.tokens_on, version: version.filter(|_| !self.tokens_on) })
        }
        async fn put_secret(
            &self,
            script: &str,
            name: &str,
            text: &str,
        ) -> Result<(), CfApiError> {
            self.log(format!("put_secret:{script}:{name}:{text}"));
            Ok(())
        }
        async fn sleep(&self, _duration: Duration) {}
    }

    #[tokio::test]
    async fn fresh_account_provisions_everything() {
        let fake = Fake::default();
        let outcome = provision(&&fake, &test_manifest(), "My Account", "pw-123456789012", |_| {})
            .await
            .unwrap();
        assert_eq!(
            outcome.worker_url,
            "https://brainlocker.my-account.workers.dev"
        );
        assert_eq!(outcome.mcp_url, format!("{}/mcp", outcome.worker_url));
        let log = fake.entries();
        assert!(log.contains(&"register_subdomain:my-account".to_string()));
        assert!(log.contains(&"create_d1:brainlocker-db".to_string()));
        assert!(log.contains(&"create_kv:brainlocker-oauth".to_string()));
        assert!(log.contains(&"create_vectorize:brainlocker-vectors:384:cosine".to_string()));
        let at = |e: &str| log.iter().position(|l| l == e).unwrap();
        assert!(
            at("create_metadata_index:brainlocker-vectors:workspace_id:string")
                > at("create_vectorize:brainlocker-vectors:384:cosine")
        );
        // 5 fixed bindings + 1 var
        assert!(log.contains(&"deploy:brainlocker:6".to_string()));
        assert!(log.contains(
            &"set_cron:0 1 * * *,30 * * * *,45 1 * * *,15 2 * * SUN".to_string()
        ));
        // Asked in public, and nothing signed in with a token it does not have.
        assert_eq!(log.last().map(String::as_str), Some("tokens"));
        assert_eq!(*fake.probe_calls.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn rerun_is_stopped_before_redeploying_an_existing_brain() {
        let fake = Fake {
            existing_subdomain: Some("already-there".into()),
            existing_workers: vec!["brainlocker".into()],
            existing_d1: Some("d1-existing".into()),
            existing_kv: Some("kv-existing".into()),
            existing_vectorize: true,
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1-existing" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors" }),
            ],
            ..Default::default()
        };
        let guard = preflight_account(
            &&fake,
            &test_manifest(),
            &test_brain_indexes(),
            &CreatedResources::default(),
        )
            .await
            .unwrap();
        assert_eq!(
            guard,
            ProvisionPreflight::ExistingBrain {
                url: "https://brainlocker.already-there.workers.dev".into()
            }
        );
        let log = fake.entries();
        for read in [
            "get_subdomain",
            "list_workers",
            "find_d1",
            "find_kv",
            "find_vectorize",
            "get_script_bindings:brainlocker",
        ] {
            assert!(
                log.contains(&read.to_string()),
                "preflight skipped the {read} ownership check: {log:?}"
            );
        }
        assert!(
            !log.iter().any(|entry| {
                entry.starts_with("create_")
                    || entry.starts_with("register_subdomain")
                    || entry.starts_with("upload_assets")
                    || entry.starts_with("deploy:")
                    || entry.starts_with("set_cron")
                    || entry.starts_with("enable_subdomain")
            }),
            "the guard must return before every mutation: {log:?}"
        );
    }

    #[tokio::test]
    async fn a_brain_on_a_migrated_index_preflights_as_existing() {
        let fake = Fake {
            existing_subdomain: Some("already-there".into()),
            existing_workers: vec!["brainlocker".into()],
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1-existing" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors-768" }),
            ],
            ..Default::default()
        };

        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::ExistingBrain {
                url: "https://brainlocker.already-there.workers.dev".into()
            },
            "a migrated brain must not be downgraded to a web-app name conflict"
        );
    }

    #[tokio::test]
    async fn retry_accepts_the_d1_created_earlier_in_the_same_session() {
        let fake = Fake {
            kv_create_failures: Mutex::new(1),
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut created = CreatedResources::default();

        let first_error = provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(matches!(
            first_error,
            ProvisionError::Api(CfApiError::Other(_))
        ));
        assert!(created.owns_d1("brainlocker-db", "d1-uuid-new"));

        assert_eq!(
            preflight_account(&&fake, &manifest, &test_brain_indexes(), &created)
                .await
                .unwrap(),
            ProvisionPreflight::Clear,
            "the exact D1 this session created must not lock out its retry"
        );

        provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut created,
            |_| {},
        )
        .await
        .expect("the retry proceeds past the guard and finishes provisioning");
        assert_eq!(
            fake.entries()
                .iter()
                .filter(|entry| entry.as_str() == "create_d1:brainlocker-db")
                .count(),
            1,
            "the retry must reuse only the D1 whose ID was recorded"
        );
    }

    #[tokio::test]
    async fn another_session_still_refuses_the_same_d1_residue() {
        let fake = Fake {
            kv_create_failures: Mutex::new(1),
            ..Default::default()
        };
        let manifest = test_manifest();
        let mut first_session = CreatedResources::default();
        let _ = provision_recording(
            &&fake,
            &manifest,
            "Account",
            "pw-123456789012",
            &mut first_session,
            |_| {},
        )
        .await;

        assert_eq!(
            preflight_account(
                &&fake,
                &manifest,
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            },
            "an unproven fixed-name D1 remains fail-closed in another session"
        );
    }

    #[tokio::test]
    async fn a_worker_name_without_brain_bindings_is_a_web_app_conflict() {
        let fake = Fake {
            existing_subdomain: Some("account-name".into()),
            existing_workers: vec!["brainlocker".into()],
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "other" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "unrelated-index" }),
            ],
            ..Default::default()
        };

        assert_eq!(
            preflight_account(
                &&fake,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::WebApp
            },
            "a conventional script name is never ownership proof"
        );
        assert!(!fake.entries().iter().any(|entry| entry.starts_with("deploy:")));
    }

    #[tokio::test]
    async fn fixed_storage_and_search_names_report_plain_language_categories() {
        let d1 = Fake {
            existing_d1: Some("unowned-d1".into()),
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&d1,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );

        let kv = Fake {
            existing_kv: Some("unowned-kv".into()),
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&kv,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::MemoryStorage
            }
        );

        let vectorize = Fake {
            existing_vectorize: true,
            ..Default::default()
        };
        assert_eq!(
            preflight_account(
                &&vectorize,
                &test_manifest(),
                &test_brain_indexes(),
                &CreatedResources::default(),
            )
            .await
            .unwrap(),
            ProvisionPreflight::NameConflict {
                kind: ResourceKind::SmartSearch
            }
        );
    }

    #[tokio::test]
    async fn taken_subdomain_retries_with_suffix() {
        let fake = Fake {
            subdomain_rejections: Mutex::new(1),
            ..Default::default()
        };
        provision(&&fake, &test_manifest(), "Taken Name", "pw-123456789012", |_| {})
            .await
            .unwrap();
        let log = fake.entries();
        assert!(log.contains(&"register_subdomain_rejected:taken-name".to_string()));
        assert!(log
            .iter()
            .any(|l| l.starts_with("register_subdomain:taken-name-")));
    }

    /// A new address takes a while to answer. Setup waits, and stops waiting.
    #[tokio::test]
    async fn setup_waits_for_the_new_worker_to_answer_and_then_gives_up() {
        let slow = Fake { silent_answers: Mutex::new(3), ..Default::default() };
        provision(&&slow, &test_manifest(), "acct", "pw-123456789012", |_| {}).await.unwrap();
        assert_eq!(slow.entries().iter().filter(|e| *e == "tokens").count(), 4);

        let silent = Fake { silent_answers: Mutex::new(u32::MAX), ..Default::default() };
        let err = provision(&&silent, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap_err();
        assert!(matches!(err, ProvisionError::HealthCheckFailed), "{err:?}");
        assert_eq!(
            silent.entries().iter().filter(|e| *e == "tokens").count(),
            HEALTH_ATTEMPTS as usize
        );
    }

    /// A Worker that says tokens still work is not the one just deployed.
    #[tokio::test]
    async fn setup_does_not_accept_a_worker_that_still_takes_tokens() {
        let fake = Fake { tokens_on: true, ..Default::default() };
        let err = provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |_| {})
            .await
            .unwrap_err();
        assert!(matches!(err, ProvisionError::HealthCheckFailed), "{err:?}");
    }

    /// The Worker went up and never answered: the same session may deploy over
    /// it, because nobody has seen its code. Any other session may not.
    #[tokio::test]
    async fn only_the_session_that_made_an_unfinished_worker_may_deploy_over_it() {
        let manifest = test_manifest();
        let mut created = CreatedResources::default();
        let first = Fake { silent_answers: Mutex::new(u32::MAX), ..Default::default() };
        provision_recording(&&first, &manifest, "acct", "code-one", &mut created, |_| {})
            .await
            .unwrap_err();

        let after = Fake {
            existing_subdomain: Some("acct".into()),
            existing_workers: vec!["brainlocker".into()],
            existing_d1: Some("d1-uuid-new".into()),
            existing_kv: Some("kv-id-new".into()),
            existing_vectorize: true,
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1-uuid-new" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors" }),
            ],
            ..Default::default()
        };
        let indexes = test_brain_indexes();
        assert_eq!(
            preflight_account(&&after, &manifest, &indexes, &created).await.unwrap(),
            ProvisionPreflight::Clear
        );
        assert_eq!(
            preflight_account(&&after, &manifest, &indexes, &CreatedResources::default())
                .await
                .unwrap(),
            ProvisionPreflight::ExistingBrain { url: "https://brainlocker.acct.workers.dev".into() }
        );
    }

    #[tokio::test]
    async fn progress_events_cover_all_steps() {
        let fake = Fake::default();
        let events = Mutex::new(Vec::new());
        provision(&&fake, &test_manifest(), "acct", "pw-123456789012", |e| {
            events.lock().unwrap().push((e.step, e.status));
        })
        .await
        .unwrap();
        let events = events.into_inner().unwrap();
        for step in [Step::Space, Step::Memory, Step::Recall, Step::Finish] {
            assert!(events.contains(&(step, StepStatus::Running)));
            assert!(events.contains(&(step, StepStatus::Done)));
        }
    }

    #[test]
    fn metadata_has_exact_binding_shape() {
        let m = test_manifest();
        let meta = build_worker_metadata(&m, "d1-uuid", "kv-id", "secret-pw", "jwt-1");
        assert_eq!(meta["main_module"], "worker.js");
        assert_eq!(meta["compatibility_date"], "2026-06-17");
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["name"], "DB");
        assert_eq!(find("d1")["database_id"], "d1-uuid");
        assert_eq!(find("vectorize")["index_name"], "brainlocker-vectors");
        assert_eq!(find("kv_namespace")["namespace_id"], "kv-id");
        assert_eq!(find("ai")["name"], "AI");
        let secrets: Vec<_> = bindings.iter().filter(|b| b["type"] == "secret_text").collect();
        assert_eq!(secrets.len(), 1, "a new install gets its setup code and no AUTH_TOKEN");
        assert_eq!(secrets[0]["name"], "SETUP_CODE");
        assert_eq!(secrets[0]["text"], "secret-pw");
        assert_eq!(find("plain_text")["name"], "VECTORIZE_GRACE_MS");
        assert_eq!(meta["assets"]["jwt"], "jwt-1");
        // An address can hold a search, a tag or a project's name.
        assert_eq!(meta["observability"]["redact_query_string"], true);
        let update = build_update_metadata(&m, "d1-uuid", "kv-id", "jwt-1", "brainlocker-vectors");
        assert_eq!(update["observability"], meta["observability"]);
    }

    #[tokio::test]
    async fn update_reuses_deployed_bindings_and_preserves_secret() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "real-d1-id" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "real-kv-id" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors" }),
                serde_json::json!({ "type": "secret_text", "name": "AUTH_TOKEN" }),
            ],
            existing_vectorize: true,
            // A brain in use: its index holds vectors, so not even a metadata index is added.
            populated_vectorize: vec!["brainlocker-vectors".into()],
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        assert!(log.contains(&"get_script_bindings:brainlocker".to_string()));
        // Never re-created the resources that already exist.
        assert!(!log.iter().any(|l| l.starts_with("create_")));

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        // Reused the real binding IDs from the deployed script.
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["database_id"], "real-d1-id");
        assert_eq!(find("kv_namespace")["namespace_id"], "real-kv-id");
        // Password preserved, not re-sent.
        assert!(!bindings.iter().any(|b| b["type"] == "secret_text"));
        assert_eq!(meta["keep_bindings"], serde_json::json!(["secret_text", "secret_key"]));
    }

    /// A brain moved to another reading by an embedding migration must stay
    /// there across "update your brain". Before this, a routine update passed
    /// the shipped index and keep_bindings preserved only secrets, so every
    /// migrated brain was silently rebound to the 384-dimension index while KV
    /// still named the migrated model.
    #[tokio::test]
    async fn update_keeps_a_migrated_index_bound() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "real-d1-id" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "real-kv-id" }),
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors-1024" }),
            ],
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "brainlocker-vectors-1024");
        assert!(!fake.entries().iter().any(|l| l.starts_with("create_vectorize")));
    }

    /// The bound index can be gone (finish_embedding_migration deleted it and a
    /// redeploy was rolled back). Then the shipped index is the only safe
    /// target: recreating the suffixed name at the shipped size would produce
    /// an index whose name promises one dimension count and holds another.
    #[tokio::test]
    async fn update_falls_back_to_the_shipped_index_when_the_bound_one_is_gone() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors-1024" }),
            ],
            existing_vectorize: true,
            missing_vectorize: vec!["brainlocker-vectors-1024".into()],
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "brainlocker-vectors");
    }

    /// An install from before this search model is bound to the plain-named index.
    /// An update leaves it there, still full, until the owner rebuilds. If that index
    /// is gone, the new one is created at the new size, never the plain name again.
    /// The first is a finished update that asks for a rebuild, not a failed one,
    /// also when the version being replaced answers the poll.
    #[tokio::test]
    async fn an_update_leaves_an_older_install_on_its_own_index() {
        let manifest = crate::worker_bundle::manifest();
        let old = manifest.vectorize_base_name.clone();
        let new = manifest.vectorize_name.clone();
        for (gone, expected, stale, token) in [
            (vec![new.clone()], &old, 0, Some("stored-token")),
            (vec![new.clone()], &old, 1, Some("stored-token")),
            (vec![new.clone()], &old, 0, None),
            (vec![new.clone(), old.clone()], &new, 0, Some("stored-token")),
            (vec![new.clone(), old.clone()], &new, 0, None),
        ] {
            let fake = Fake {
                script_bindings: vec![
                    serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": old }),
                ],
                existing_vectorize: true,
                missing_vectorize: gone,
                index_dimensions: vec![(old.clone(), 384)],
                worker_dimensions: Some(manifest.vectorize_dimensions),
                stale_polls: Mutex::new(stale),
                other_answers: Mutex::new(u32::MAX),
                other_version: Some(manifest.product_version.clone()),
                ..Default::default()
            };
            let needs_rebuild = update_worker(
                &&fake,
                manifest,
                "https://brainlocker.acme.workers.dev",
                token,
                VectorizeTarget::shipped(manifest),
                |_| {},
            )
            .await
            .unwrap();
            let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
            let bindings = meta["bindings"].as_array().unwrap();
            let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
            assert_eq!(vectorize["index_name"], **expected);
            assert_eq!(needs_rebuild, expected == &old, "stale polls: {stale}, token: {token:?}");
            let create = format!("create_vectorize:{new}:{}:cosine", manifest.vectorize_dimensions);
            assert_eq!(fake.entries().contains(&create), expected == &new);
        }
    }

    /// An index that is broken for another reason is still a failed update.
    #[tokio::test]
    async fn an_update_whose_index_stays_broken_still_fails() {
        let manifest = crate::worker_bundle::manifest();
        let fake = Fake { existing_vectorize: true, health_failures: Mutex::new(u32::MAX), ..Default::default() };
        let result = update_worker(
            &&fake,
            manifest,
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget::shipped(manifest),
            |_| {},
        )
        .await;
        assert!(matches!(result, Err(ProvisionError::HealthCheckFailed)));
    }

    /// A brain with an old size stored in its settings expects 384 until the
    /// rebuild writes the new one, so the redeploy onto the new index must get
    /// through its health check for that write to happen at all.
    #[tokio::test]
    async fn a_migration_deploy_gets_past_a_stored_old_size() {
        let manifest = crate::worker_bundle::manifest();
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": manifest.vectorize_base_name }),
            ],
            index_dimensions: vec![(manifest.vectorize_base_name.clone(), 384)],
            worker_dimensions: Some(384),
            ..Default::default()
        };
        update_worker(
            &&fake,
            manifest,
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget { name: &manifest.vectorize_name, dimensions: manifest.vectorize_dimensions, keep_live_index: false },
            |_| {},
        )
        .await
        .unwrap();
    }

    /// The usual rebuild starts from an updated install that already reports a wrong
    /// size. An answer from before the redeploy must not pass for the new one, or the
    /// first batches go into the old index.
    #[tokio::test]
    async fn a_migration_deploy_waits_out_the_version_still_on_the_old_index() {
        let manifest = crate::worker_bundle::manifest();
        for worker_dimensions in [manifest.vectorize_dimensions, 384] {
            let fake = Fake {
                script_bindings: vec![
                    serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": manifest.vectorize_base_name }),
                ],
                index_dimensions: vec![(manifest.vectorize_base_name.clone(), 384)],
                worker_dimensions: Some(worker_dimensions),
                stale_polls: Mutex::new(2),
                stale_wrong_size: Some(384),
                ..Default::default()
            };
            update_worker(
                &&fake,
                manifest,
                "https://brainlocker.acme.workers.dev",
                Some("stored-token"),
                VectorizeTarget { name: &manifest.vectorize_name, dimensions: manifest.vectorize_dimensions, keep_live_index: false },
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(*fake.stale_polls.lock().unwrap(), 0, "both old answers were waited out");
            assert_eq!(*fake.probe_calls.lock().unwrap(), 3);
        }
    }

    /// A migration is the one deploy whose job is to change the binding.
    #[tokio::test]
    async fn a_migration_deploy_moves_the_binding_off_the_live_index() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors" }),
            ],
            existing_vectorize: false,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget { name: "brainlocker-vectors-768", dimensions: 768, keep_live_index: false },
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "brainlocker-vectors-768");
        assert!(fake.entries().contains(&"create_vectorize:brainlocker-vectors-768:768:cosine".to_string()));
        assert!(fake.entries().contains(&"create_metadata_index:brainlocker-vectors-768:workspace_id:string".to_string()));
    }

    /// The workspace_id metadata index (#394) only filters vectors written after it
    /// exists, so an update adds it to an empty index and never to a populated one.
    async fn routine_update(fake: &Fake) {
        update_worker(
            &fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget { name: "brainlocker-vectors", dimensions: 384, keep_live_index: false },
            |_| {},
        )
        .await
        .unwrap();
    }
    fn created_metadata_index(fake: &Fake) -> bool {
        fake.entries().iter().any(|l| l.starts_with("create_metadata_index:"))
    }

    #[tokio::test]
    async fn an_update_adds_the_metadata_index_to_an_empty_index() {
        let fake = Fake { existing_vectorize: true, ..Default::default() };
        routine_update(&fake).await;
        assert!(fake.entries().contains(&"create_metadata_index:brainlocker-vectors:workspace_id:string".to_string()));
    }

    #[tokio::test]
    async fn an_update_leaves_a_populated_index_without_the_metadata_index_alone() {
        let fake = Fake {
            existing_vectorize: true,
            populated_vectorize: vec!["brainlocker-vectors".into()],
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(!created_metadata_index(&fake));
    }

    #[tokio::test]
    async fn an_update_does_not_recreate_an_existing_metadata_index() {
        let fake = Fake {
            existing_vectorize: true,
            metadata_indexes: Mutex::new(vec!["brainlocker-vectors:workspace_id".into()]),
            ..Default::default()
        };
        routine_update(&fake).await;
        assert!(!created_metadata_index(&fake));
    }

    #[tokio::test]
    async fn an_update_still_deploys_when_the_metadata_index_check_fails() {
        let fake = Fake { existing_vectorize: true, metadata_list_fails: true, ..Default::default() };
        routine_update(&fake).await;
        assert!(fake.last_deploy_metadata.lock().unwrap().is_some());
    }

    /// A first setup that created the index but stopped before its metadata index
    /// gets it on the retry, because the index is still empty.
    #[tokio::test]
    async fn a_retried_setup_adds_the_metadata_index_to_its_empty_index() {
        let fake = Fake { existing_vectorize: true, ..Default::default() };
        provision(&&fake, &test_manifest(), "My Account", "pw-123456789012", |_| {}).await.unwrap();
        assert!(!fake.entries().iter().any(|l| l.starts_with("create_vectorize")));
        assert!(fake.entries().contains(&"create_metadata_index:brainlocker-vectors:workspace_id:string".to_string()));
    }

    /// Vectors written before the metadata index is ready are never found by a
    /// filtered search, so nothing may be deployed until Cloudflare lists it.
    #[tokio::test]
    async fn setup_and_updates_deploy_only_once_the_metadata_index_is_listed() {
        let listed_before_deploy = |fake: &Fake| {
            let log = fake.entries();
            let at = |what: &str| log.iter().position(|l| l.starts_with(what));
            assert!(at("metadata_index_listed").unwrap() < at("deploy:").unwrap(), "{log:?}");
        };
        let fake = Fake { metadata_index_delay: Mutex::new(18), ..Default::default() };
        provision(&&fake, &test_manifest(), "My Account", "pw-123456789012", |_| {}).await.unwrap();
        listed_before_deploy(&fake);

        // A retry, where Cloudflare refuses the second request for the same one.
        let fake = Fake {
            existing_vectorize: true,
            metadata_index_delay: Mutex::new(18),
            metadata_create_fails: true,
            ..Default::default()
        };
        routine_update(&fake).await;
        listed_before_deploy(&fake);
    }

    #[tokio::test]
    async fn a_metadata_index_that_never_gets_ready_stops_before_the_deploy() {
        for existing_vectorize in [false, true] {
            let fake = Fake { existing_vectorize, metadata_index_delay: Mutex::new(u32::MAX), ..Default::default() };
            let made = provision(&&fake, &test_manifest(), "My Account", "pw-123456789012", |_| {}).await;
            assert!(matches!(made, Err(ProvisionError::SearchIndexNotReady)));
            let updated = update_worker(
                &&fake,
                &test_manifest(),
                "https://brainlocker.acme.workers.dev",
                Some("stored-token"),
                VectorizeTarget { name: "brainlocker-vectors-768", dimensions: 768, keep_live_index: false },
                |_| {},
            )
            .await;
            assert!(matches!(updated, Err(ProvisionError::SearchIndexNotReady)));
            assert!(fake.last_deploy_metadata.lock().unwrap().is_none());
        }
    }

    /// The inversion guard's other half. An update polls with the password the
    /// app already had, so a refusal means the redeploy dropped the secret and
    /// waiting cannot help — it fails on the first refusal, and names the
    /// password rather than the health check, because the honest answer is what
    /// stops someone from retrying an update that can only fail again.
    #[tokio::test]
    async fn update_fails_fast_when_the_preserved_password_is_refused() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
            tokens_on: true,
            ..Default::default()
        };
        let err = update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("stored-token"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::WorkerAuthRejected),
            "expected WorkerAuthRejected, got {err:?}"
        );
        assert_eq!(
            *fake.probe_calls.lock().unwrap(),
            1,
            "terminal on the first refusal: retrying an update whose secret was \
             dropped only delays telling the user"
        );
    }

    /// With tokens off the update runs on the Cloudflare sign-in alone, whether
    /// this computer holds no token or one that no longer opens anything.
    #[tokio::test]
    async fn an_update_needs_no_token_once_tokens_are_off() {
        for (token, probes) in [(None, 0), (Some("stored-token"), 1)] {
            let fake = Fake {
                health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
                existing_vectorize: true,
                ..Default::default()
            };
            update_worker(
                &&fake,
                &test_manifest(),
                "https://brainlocker.acme.workers.dev",
                token,
                VectorizeTarget::shipped(&test_manifest()),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(*fake.probe_calls.lock().unwrap(), probes);
            assert!(fake.last_deploy_metadata.lock().unwrap().is_some());
        }
    }

    /// The version being replaced also answers, so only the one just uploaded
    /// ends the wait, and one that never shows up is a failure.
    #[tokio::test]
    async fn an_update_without_a_token_waits_for_the_version_it_uploaded() {
        for (token, other_version) in [(None, None), (Some("stored-token"), Some("0.0.9.2.0.0".to_string()))] {
            for (other_answers, finishes) in [(3, true), (u32::MAX, false)] {
                let fake = Fake {
                    health_unauthorized: Mutex::new(HEALTH_ATTEMPTS + 5),
                    existing_vectorize: true,
                    other_answers: Mutex::new(other_answers),
                    other_version: other_version.clone(),
                    ..Default::default()
                };
                let result = update_worker(
                    &&fake,
                    &test_manifest(),
                    "https://brainlocker.acme.workers.dev",
                    token,
                    VectorizeTarget::shipped(&test_manifest()),
                    |_| {},
                )
                .await;
                let asked = fake.entries().iter().filter(|e| *e == "tokens").count();
                if finishes {
                    result.unwrap();
                    assert_eq!(asked, 4);
                } else {
                    assert!(matches!(result.unwrap_err(), ProvisionError::HealthCheckFailed));
                    assert_eq!(asked, HEALTH_ATTEMPTS as usize);
                }
            }
        }
    }

    /// #257 — the update deploys to the script named by the address it was
    /// given, never to the one in the bundled manifest.
    ///
    /// Deploys are a `PUT`. Taking the name from the manifest meant a brain
    /// connected as `my-brain.acme.workers.dev` was "updated" by writing the
    /// bundle to a script called `brainlocker` in that account: creating a
    /// Worker the user never asked for, or silently overwriting an unrelated one
    /// that happened to hold the name.
    #[tokio::test]
    async fn update_targets_the_script_named_by_the_address() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://my-brain.acme.workers.dev",
            Some("tok"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        for expected in [
            "get_script_bindings:my-brain",
            "upload_assets:my-brain",
            "enable_subdomain:my-brain",
        ] {
            assert!(
                log.contains(&expected.to_string()),
                "expected {expected} in {log:?}"
            );
        }
        assert!(
            log.iter().any(|l| l.starts_with("deploy:my-brain:")),
            "the bundle must be deployed to my-brain: {log:?}"
        );

        // And the manifest's name was never touched. Checked per call rather than
        // as a substring search, because the Vectorize index is legitimately
        // named `brainlocker-vectors`.
        for forbidden in [
            "get_script_bindings:brainlocker",
            "upload_assets:brainlocker",
            "enable_subdomain:brainlocker",
            "deploy:brainlocker",
        ] {
            assert!(
                !log.iter().any(|l| l.starts_with(forbidden)),
                "the update reached for the manifest name: {forbidden} in {log:?}"
            );
        }
    }

    /// #248 — a migration redeploy binds the index it is moving *to*, and creates
    /// that one if it is missing.
    ///
    /// The step used to check the manifest's index. On a migration that is exactly
    /// backwards: it would recreate the index being abandoned and never create the
    /// one the binding is about to point at, leaving the brain reading an index
    /// that does not exist.
    #[tokio::test]
    async fn a_migration_redeploy_binds_and_creates_the_target_index() {
        let fake = Fake {
            script_bindings: vec![
                serde_json::json!({ "type": "d1", "name": "DB", "database_id": "d1" }),
                serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "kv" }),
            ],
            // The target does not exist yet — this is the first move to it.
            existing_vectorize: false,
            ..Default::default()
        };
        update_worker(
            &&fake,
            &test_manifest(),
            "https://brainlocker.acme.workers.dev",
            Some("tok"),
            VectorizeTarget { name: "brainlocker-vectors-768", dimensions: 768, keep_live_index: false },
            |_| {},
        )
        .await
        .unwrap();

        let log = fake.entries();
        assert!(
            log.contains(&"create_vectorize:brainlocker-vectors-768:768:cosine".to_string()),
            "must create the target index at its own size: {log:?}"
        );
        assert!(
            !log.iter().any(|l| l.starts_with("create_vectorize:brainlocker-vectors:")),
            "must not recreate the index being abandoned: {log:?}"
        );

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "brainlocker-vectors-768");

        // Updating an existing install has to re-register the whole schedule set.
        // A user who installed before the integration sync got its own trigger
        // only picks it up here, and only if every entry is sent.
        assert!(
            log.contains(
                &"set_cron:0 1 * * *,30 * * * *,45 1 * * *,15 2 * * SUN".to_string()
            ),
            "update must set every schedule the manifest carries: {log:?}"
        );
    }

    /// A routine update must keep binding what the build ships with, or every
    /// update would quietly move users between indexes.
    #[tokio::test]
    async fn a_routine_update_binds_the_shipped_index() {
        let manifest = test_manifest();
        let fake = Fake { existing_vectorize: true, ..Default::default() };
        update_worker(
            &&fake,
            &manifest,
            "https://brainlocker.acme.workers.dev",
            Some("tok"),
            VectorizeTarget::shipped(&manifest),
            |_| {},
        )
        .await
        .unwrap();

        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let vectorize = bindings.iter().find(|b| b["type"] == "vectorize").unwrap();
        assert_eq!(vectorize["index_name"], "brainlocker-vectors");
    }

    /// A brain on its own domain has no script name to derive, so the update
    /// refuses *before* touching the account rather than guessing one.
    #[tokio::test]
    async fn update_refuses_an_address_with_no_derivable_script() {
        let fake = Fake::default();
        let err = update_worker(
            &&fake,
            &test_manifest(),
            "https://brain.example.com",
            Some("tok"),
            VectorizeTarget::shipped(&test_manifest()),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(
            matches!(err, ProvisionError::NotAWorkersDevAddress),
            "expected NotAWorkersDevAddress, got {err:?}"
        );
        assert!(
            fake.entries().is_empty(),
            "a refused update must not call Cloudflare at all: {:?}",
            fake.entries()
        );
    }

    #[tokio::test]
    async fn update_falls_back_when_bindings_absent() {
        // An older deployment whose settings don't expose the ids → find-or-create.
        let fake = Fake {
            script_bindings: vec![],
            existing_d1: Some("found-d1".into()),
            existing_kv: Some("found-kv".into()),
            existing_vectorize: true,
            ..Default::default()
        };
        update_worker(&&fake, &test_manifest(), "https://x.acme.workers.dev", Some("tok"), VectorizeTarget::shipped(&test_manifest()),
            |_| {})
            .await
            .unwrap();
        let meta = fake.last_deploy_metadata.lock().unwrap().clone().unwrap();
        let bindings = meta["bindings"].as_array().unwrap();
        let find = |ty: &str| bindings.iter().find(|b| b["type"] == ty).unwrap();
        assert_eq!(find("d1")["database_id"], "found-d1");
        assert_eq!(find("kv_namespace")["namespace_id"], "found-kv");
    }

    /// What actually crosses the IPC boundary. `installer/src/main.ts` keys the
    /// progress checklist by these exact strings.
    ///
    /// Renaming a variant or dropping the `rename_all` is a silent break: Rust
    /// stays happy, the front end still compiles, and the only symptom is a
    /// progress screen that never moves.
    #[test]
    fn the_step_ids_on_the_wire_are_the_ones_the_screens_key_on() {
        assert_eq!(
            serde_json::to_value(StepEvent {
                step: Step::Space,
                status: StepStatus::Running,
            })
            .unwrap(),
            serde_json::json!({ "step": "space", "status": "running" }),
            "the whole event shape, field names included"
        );

        for (step, id) in [
            (Step::Space, "space"),
            (Step::Memory, "memory"),
            (Step::Recall, "recall"),
            (Step::Finish, "finish"),
        ] {
            let event = StepEvent { step, status: StepStatus::Done };
            assert_eq!(
                serde_json::to_value(&event).unwrap()["step"],
                serde_json::json!(id),
                "{step:?} must reach the front end as {id:?}"
            );
        }

        for (status, id) in [
            (StepStatus::Running, "running"),
            (StepStatus::Done, "done"),
            (StepStatus::Error, "error"),
        ] {
            let event = StepEvent { step: Step::Space, status };
            assert_eq!(
                serde_json::to_value(&event).unwrap()["status"],
                serde_json::json!(id),
                "{status:?} must reach the front end as {id:?}"
            );
        }
    }

    #[test]
    fn slugify_handles_awkward_names() {
        assert_eq!(slugify_subdomain("My Account"), "my-account");
        assert_eq!(slugify_subdomain("rahil@example.com's Account"), "rahil-example-com-s-account");
        assert_eq!(slugify_subdomain("---"), "brainlocker");
        assert_eq!(slugify_subdomain(""), "brainlocker");
        assert!(slugify_subdomain(&"x".repeat(100)).len() <= 40);
    }
}
