//! The two `provision::Backend` implementations: the real Cloudflare client
//! and a dry-run stand-in (BRAINLOCKER_DRY_RUN=1) that exercises the whole
//! UI without an account, network, or side effects.

use super::api::{self, CfClient, SignInAnswer};
use super::provision::Backend;
use super::types::CfApiError;
use crate::worker_bundle;
use std::sync::Mutex;
use std::time::Duration;

pub struct LiveBackend {
    pub client: CfClient,
}

impl Backend for LiveBackend {
    async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError> {
        self.client.get_account_subdomain().await
    }
    async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError> {
        self.client.register_account_subdomain(name).await
    }
    async fn list_workers(&self) -> Result<Vec<String>, CfApiError> {
        self.client.list_workers().await
    }
    async fn find_d1(&self, name: &str) -> Result<Option<String>, CfApiError> {
        self.client.find_d1(name).await
    }
    async fn create_d1(&self, name: &str) -> Result<String, CfApiError> {
        self.client.create_d1(name).await
    }
    async fn find_kv(&self, title: &str) -> Result<Option<String>, CfApiError> {
        self.client.find_kv(title).await
    }
    async fn create_kv(&self, title: &str) -> Result<String, CfApiError> {
        self.client.create_kv(title).await
    }
    async fn vectorize_exists(&self, name: &str) -> Result<bool, CfApiError> {
        self.client.vectorize_exists(name).await
    }
    async fn vectorize_dimensions(&self, name: &str) -> Result<u32, CfApiError> {
        Ok(self.client.vectorize_config(name).await?.dimensions)
    }
    async fn delete_vectorize(&self, name: &str) -> Result<(), CfApiError> {
        self.client.delete_vectorize(name).await
    }
    async fn create_vectorize(
        &self,
        name: &str,
        dimensions: u32,
        metric: &str,
    ) -> Result<(), CfApiError> {
        self.client.create_vectorize(name, dimensions, metric).await
    }
    async fn vectorize_vector_count(&self, name: &str) -> Result<Option<u64>, CfApiError> {
        Ok(self.client.vectorize_info(name).await?.vector_count)
    }
    async fn vectorize_metadata_indexes(&self, name: &str) -> Result<Vec<String>, CfApiError> {
        self.client.vectorize_metadata_indexes(name).await
    }
    async fn create_vectorize_metadata_index(
        &self,
        name: &str,
        property: &str,
        index_type: &str,
    ) -> Result<(), CfApiError> {
        self.client.create_vectorize_metadata_index(name, property, index_type).await
    }
    async fn upload_assets(&self, script: &str) -> Result<String, CfApiError> {
        let files = worker_bundle::asset_files();
        self.client.upload_assets(script, &files).await
    }
    async fn deploy_worker(
        &self,
        script: &str,
        metadata: &serde_json::Value,
    ) -> Result<(), CfApiError> {
        self.client
            .deploy_worker(script, metadata, worker_bundle::worker_script())
            .await
    }
    async fn set_cron(&self, script: &str, crons: &[String]) -> Result<(), CfApiError> {
        self.client.set_cron(script, crons).await
    }
    async fn enable_script_subdomain(&self, script: &str) -> Result<(), CfApiError> {
        self.client.enable_script_subdomain(script).await
    }
    async fn put_secret(&self, script: &str, name: &str, text: &str) -> Result<(), CfApiError> {
        self.client.put_secret(script, name, text).await
    }
    async fn health_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError> {
        api::worker_health_ok(worker_url, auth_token).await
    }
    async fn wrong_index_size(&self, worker_url: &str, auth_token: &str) -> Result<Option<u32>, CfApiError> {
        api::worker_wrong_index_size(worker_url, auth_token).await
    }
    async fn sign_in_answer(&self, worker_url: &str) -> Option<SignInAnswer> {
        api::sign_in_answer(worker_url).await
    }
    async fn get_script_bindings(
        &self,
        script: &str,
    ) -> Result<Vec<serde_json::Value>, CfApiError> {
        self.client.get_script_bindings(script).await
    }
    async fn sleep(&self, duration: Duration) {
        tokio::time::sleep(duration).await;
    }
}

/// Answers everything successfully after a short pause, so the setup flow can
/// be demoed end-to-end. Never touches the network or the keychain.
pub struct DryRunBackend;

/// Every secret write a dry run has made, as `(script, name)` pairs.
///
/// [`DryRunBackend`] is a unit struct constructed inline at every call site
/// (`&DryRunBackend`), so there is nowhere on the value to hang a record, and
/// giving it state would mean editing every caller to make one test possible. A
/// module static is the cheap way to make "the rotation really did reach the
/// backend" observable — the same shape as `secure_store`'s read counter.
///
/// The secret's text is deliberately not kept. Nothing here has a reason to hold
/// the user's new password after the call returns, and a demo password is still
/// a password.
static DRY_RUN_SECRET_PUTS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// Test-only view of the secret writes a dry run has made.
#[cfg(test)]
pub mod probe {
    pub fn secret_puts() -> Vec<(String, String)> {
        super::DRY_RUN_SECRET_PUTS.lock().unwrap().clone()
    }
    pub fn reset_secret_puts() {
        super::DRY_RUN_SECRET_PUTS.lock().unwrap().clear();
    }
}

impl DryRunBackend {
    /// The pacing that makes a demo look like work being done.
    ///
    /// Zero under test. It is a UI affordance and nothing asserts on it, while a
    /// suite that sleeps through it holds every dry-run path open for a second
    /// at a time — long enough for a process-global counter (`secure_store`'s
    /// read probe) to pick up whatever else the suite is doing and report it
    /// against the path being measured.
    async fn pause(&self) {
        let delay = if cfg!(test) {
            Duration::ZERO
        } else {
            Duration::from_millis(450)
        };
        tokio::time::sleep(delay).await;
    }
}

/// The address of the demo brain a dry run's health check should actually talk
/// to, or `None` when nothing is listening at `worker_url` and the check has to
/// be waved through.
///
/// Two addresses reach the same server, and both have to be recognised:
///
/// * **Loopback.** `dashboard_credentials` hands every Worker-backed screen
///   `http://127.0.0.1:PORT` in dry-run, because that is where the demo brain is
///   and a screen pointed anywhere else has nothing to read.
/// * **`*.demo.workers.dev`.** The stand-in address, used wherever a real
///   workers.dev *shape* is required. `update_worker`
///   derives the Worker's script name from the address it is given, #257, and
///   non-negotiable — and loopback has no script label at all, so a dry-run
///   update has no choice but to pass the stand-in. `DryRunBackend::get_account_subdomain`
///   answers `"demo"`, so this is exactly the set of addresses a dry run invents.
///
/// Anything else has no server behind it and gets the unconditional pass below.
///
/// Do not simplify this back to `Ok(true)`. A setup or an update is only done
/// once the Worker answers; against a backend that says yes without asking
/// anyone, that gate passes trivially and demo mode proves the opposite of what
/// it is run to prove, which is how the last arc shipped five bugs past 170 unit
/// tests.
fn demo_health_target(worker_url: &str) -> Option<String> {
    let parsed = url::Url::parse(worker_url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "127.0.0.1" || host == "localhost" || host == "[::1]" || host == "::1" {
        return Some(worker_url.to_string());
    }
    if host.ends_with(".demo.workers.dev") {
        return Some(crate::demo_brain::base_url());
    }
    None
}

impl Backend for DryRunBackend {
    async fn get_account_subdomain(&self) -> Result<Option<String>, CfApiError> {
        self.pause().await;
        Ok(Some("demo".into()))
    }
    async fn register_account_subdomain(&self, name: &str) -> Result<String, CfApiError> {
        self.pause().await;
        Ok(name.to_string())
    }
    async fn list_workers(&self) -> Result<Vec<String>, CfApiError> {
        self.pause().await;
        Ok(Vec::new())
    }
    async fn find_d1(&self, _name: &str) -> Result<Option<String>, CfApiError> {
        self.pause().await;
        Ok(None)
    }
    async fn create_d1(&self, _name: &str) -> Result<String, CfApiError> {
        self.pause().await;
        Ok("00000000-0000-0000-0000-000000000000".into())
    }
    async fn find_kv(&self, _title: &str) -> Result<Option<String>, CfApiError> {
        Ok(None)
    }
    async fn create_kv(&self, _title: &str) -> Result<String, CfApiError> {
        self.pause().await;
        Ok("dryrun-kv".into())
    }
    async fn vectorize_exists(&self, _name: &str) -> Result<bool, CfApiError> {
        Ok(false)
    }
    async fn create_vectorize(
        &self,
        _name: &str,
        _dimensions: u32,
        _metric: &str,
    ) -> Result<(), CfApiError> {
        self.pause().await;
        Ok(())
    }
    async fn vectorize_dimensions(&self, _name: &str) -> Result<u32, CfApiError> {
        Ok(worker_bundle::manifest().vectorize_dimensions)
    }
    async fn delete_vectorize(&self, _name: &str) -> Result<(), CfApiError> {
        self.pause().await;
        Ok(())
    }
    async fn vectorize_vector_count(&self, _name: &str) -> Result<Option<u64>, CfApiError> {
        Ok(Some(0))
    }
    async fn vectorize_metadata_indexes(&self, _name: &str) -> Result<Vec<String>, CfApiError> {
        Ok(vec!["workspace_id".into()])
    }
    async fn create_vectorize_metadata_index(
        &self,
        _name: &str,
        _property: &str,
        _index_type: &str,
    ) -> Result<(), CfApiError> {
        self.pause().await;
        Ok(())
    }
    async fn upload_assets(&self, _script: &str) -> Result<String, CfApiError> {
        self.pause().await;
        Ok("dryrun-jwt".into())
    }
    /// A fresh deploy carries a `SETUP_CODE` and no `AUTH_TOKEN`, so the demo
    /// brain stops taking tokens the way a real new Worker never starts to. An
    /// *update* carries no secret and changes nothing.
    async fn deploy_worker(
        &self,
        _script: &str,
        metadata: &serde_json::Value,
    ) -> Result<(), CfApiError> {
        self.pause().await;
        let fresh = metadata["bindings"].as_array().is_some_and(|bindings| {
            bindings.iter().any(|b| b["type"] == "secret_text" && b["name"] == "SETUP_CODE")
        });
        if fresh {
            crate::demo_brain::deployed_without_token();
        }
        Ok(())
    }
    async fn set_cron(&self, _script: &str, _crons: &[String]) -> Result<(), CfApiError> {
        Ok(())
    }
    async fn enable_script_subdomain(&self, _script: &str) -> Result<(), CfApiError> {
        self.pause().await;
        Ok(())
    }
    /// Records the write, then makes it true.
    ///
    /// This backend stands in for Cloudflare's control plane and the demo brain
    /// stands in for the Worker, so when the fake control plane sets `AUTH_TOKEN`
    /// the fake Worker has to start honouring it, exactly as a real one would.
    ///
    /// Only `AUTH_TOKEN`. A secret under another name (`SETUP_CODE`, the one the
    /// app writes) is not the brain's password and must not retire it.
    async fn put_secret(&self, script: &str, name: &str, text: &str) -> Result<(), CfApiError> {
        self.pause().await;
        DRY_RUN_SECRET_PUTS
            .lock()
            .unwrap()
            .push((script.to_string(), name.to_string()));
        if name == "AUTH_TOKEN" {
            crate::demo_brain::rotate_to(text);
        }
        Ok(())
    }
    /// Probes the demo brain for real when there is one behind this address; see
    /// [`demo_health_target`] for which addresses those are and why an
    /// unconditional pass is wrong.
    async fn health_ok(&self, worker_url: &str, auth_token: &str) -> Result<bool, CfApiError> {
        self.pause().await;
        match demo_health_target(worker_url) {
            // `worker_health_ok` already maps a 401 to `WorkerAuthRejected`, the
            // same shape the live path has.
            Some(url) => api::worker_health_ok(&url, auth_token).await,
            None => Ok(true),
        }
    }
    async fn wrong_index_size(&self, worker_url: &str, auth_token: &str) -> Result<Option<u32>, CfApiError> {
        match demo_health_target(worker_url) {
            Some(url) => api::worker_wrong_index_size(&url, auth_token).await,
            None => Ok(None),
        }
    }
    /// Asked of the demo brain, like [`Self::health_ok`].
    async fn sign_in_answer(&self, worker_url: &str) -> Option<SignInAnswer> {
        self.pause().await;
        match demo_health_target(worker_url) {
            Some(url) => api::sign_in_answer(&url).await,
            None => Some(SignInAnswer {
                tokens: false,
                version: Some(worker_bundle::manifest().product_version.clone()),
            }),
        }
    }
    async fn get_script_bindings(
        &self,
        _script: &str,
    ) -> Result<Vec<serde_json::Value>, CfApiError> {
        self.pause().await;
        Ok(vec![
            serde_json::json!({ "type": "d1", "name": "DB", "database_id": "dryrun-d1" }),
            serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV", "namespace_id": "dryrun-kv" }),
            // The vectorize binding matters in demo mode too: the embedding
            // migration reads it to show which index is bound, and without it the
            // demo silently falls through to "none".
            serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": "brainlocker-vectors" }),
        ])
    }
    async fn sleep(&self, _duration: Duration) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::demo_brain;

    /// A dry run must not quietly skip a secret write. Demo mode exists to walk
    /// the real flow, so a write that never reached the backend has to look
    /// different from one that did.
    ///
    /// The second half is the wiring that makes the demo real: `AUTH_TOKEN`
    /// retires the old password on the brain that serves `/health`, and a secret
    /// under any other name does not.
    ///
    /// **The brain is bound for this test alone.** It used to rotate the
    /// process-wide one and hand the password straight back, on the grounds that
    /// the window was "two statements with no request in between" — true read
    /// down the page, false under a parallel harness, where three other tests are
    /// reading that same global. At `RUST_TEST_THREADS=64` it failed 10 runs out
    /// of 15, and CI's thread count follows the runner's cores. A scoped brain
    /// removes the shared state instead of narrowing the window, which also frees
    /// the test to settle on a password nothing else uses — the only value that
    /// can *only* have come from this call.
    #[tokio::test]
    async fn dry_run_records_the_secret_write_and_the_demo_brain_starts_enforcing_it() {
        let brain = demo_brain::scoped_brain();
        probe::reset_secret_puts();

        DryRunBackend
            .put_secret("my-brain", "AUTH_TOKEN", "a-password-only-this-test-sets")
            .await
            .unwrap();
        assert_eq!(
            demo_brain::auth_token(),
            "a-password-only-this-test-sets",
            "setting AUTH_TOKEN must move the demo brain onto it"
        );
        // `contains`, not equality. The record is a process-global static and the
        // suite runs in parallel, so pinning the whole vector makes this test
        // fail whenever another one happens to rotate at the same moment — which
        // says nothing about either.
        assert!(
            probe::secret_puts().contains(&("my-brain".to_string(), "AUTH_TOKEN".to_string())),
            "the write must be recorded against the script it targeted: {:?}",
            probe::secret_puts()
        );

        // A secret that is not the brain's password must not retire the one that
        // is.
        DryRunBackend
            .put_secret("my-brain", "SOME_OTHER_SECRET", "not-a-password")
            .await
            .unwrap();
        assert_eq!(
            demo_brain::auth_token(),
            "a-password-only-this-test-sets",
            "a secret under another name is not the brain's password"
        );

        // A dry run has to route the probe at the demo brain rather than answer
        // it from a constant.
        let set = "a-password-only-this-test-sets";
        let url = brain.base_url();
        let accepted = DryRunBackend.health_ok(url, set).await;
        assert!(matches!(accepted, Ok(true)), "the password that was set must open it, got {accepted:?}");
        let refused = DryRunBackend.health_ok(url, "not-the-demo-password").await;
        assert!(
            matches!(refused, Err(CfApiError::WorkerAuthRejected)),
            "setting the secret must retire every other password, got {refused:?}"
        );
    }

    /// Demo setup, end to end against the demo brain: it waits for an address
    /// that is slow to answer, gives up on one that never does, and leaves a
    /// brain no token opens. A scoped brain, so the rest of the suite keeps its own.
    #[tokio::test]
    async fn a_dry_run_setup_waits_for_the_new_brain_and_leaves_tokens_off() {
        for (deploy_after, works) in [(None, true), (Some(5), true), (Some(u64::MAX), false)] {
            let brain = demo_brain::scoped_brain_with(demo_brain::Options {
                deploy_after,
                ..demo_brain::test_options()
            });
            let result = crate::cf::provision::provision(
                &DryRunBackend,
                crate::worker_bundle::manifest(),
                "Demo Space",
                "a-code-only-this-test-sets",
                |_| {},
            )
            .await;
            assert_eq!(result.is_ok(), works, "{deploy_after:?}: {result:?}");
            if works {
                let refused = DryRunBackend.health_ok(brain.base_url(), "demo").await;
                assert!(matches!(refused, Err(CfApiError::WorkerAuthRejected)), "{refused:?}");
            }
        }
    }

    /// The dry-run health check has to be capable of saying no.
    ///
    /// Port 1 has nothing listening, and it is loopback, so this is the shortest
    /// proof that the check makes a real request instead of answering from a
    /// constant.
    #[tokio::test]
    async fn the_dry_run_health_check_fails_when_nothing_is_listening() {
        let result = DryRunBackend.health_ok("http://127.0.0.1:1", "demo").await;
        assert!(
            !matches!(result, Ok(true)),
            "a dry-run health check answered yes for an address with no server \
             behind it: {result:?}"
        );
    }

    /// …and still waves through the addresses no demo server stands behind, so
    /// the flows that invent a plausible remote address keep working offline.
    #[tokio::test]
    async fn an_address_with_no_demo_server_behind_it_still_passes() {
        assert!(matches!(
            DryRunBackend
                .health_ok("https://brainlocker.acme.workers.dev", "demo")
                .await,
            Ok(true)
        ));
        assert!(demo_health_target("https://brainlocker.acme.workers.dev").is_none());
        assert!(demo_health_target("https://brainlocker.demo.workers.dev").is_some());
        assert!(demo_health_target("http://127.0.0.1:8787").is_some());
    }
}
