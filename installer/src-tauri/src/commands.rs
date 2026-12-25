//! Tauri commands — the only bridge between the webview UI and the Rust core.
//! Tokens and passwords flow IN through here (user input / OS keychain) but
//! never back out to the webview; the UI only ever receives URLs, booleans,
//! account names, and progress events.
use crate::cf::api::CfClient;
use crate::cf::backend::{DryRunBackend, LiveBackend};
use crate::cf::discover;
use crate::cf::oauth::{self, Tokens};
use crate::cf::provision::{self, ProvisionError, ProvisionOutcome};
use crate::cf::types::{Account, CfApiError};
use crate::app_menus::AppMenus;
use crate::i18n::{self, AppLocale, Key, Locale};
use crate::worker_url::subdomain_of;
use crate::{cli_config, cli_install, hook_install, mcp_config, node_launcher, node_runtime, secure_store, setup_code, windows, worker_bundle};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

/// In-memory state for the setup flow. Dropped when the process exits;
/// nothing here is persisted except through `secure_store` on success.
pub struct SetupSession {
    pub dry_run: bool,
    tokens: Mutex<Option<Tokens>>,
    accounts: Mutex<Vec<Account>>,
    outcome: Mutex<Option<ProvisionOutcome>>,
    /// Set when the main window should boot straight into the Worker-update
    /// flow instead of the normal setup flow.
    pending_worker_update: Mutex<bool>,
    /// Set when the main window should boot into the "Lost access?" flow.
    /// Mirrors `pending_worker_update` exactly, including being read before any
    /// keychain access: see [`get_app_state`].
    pending_lost_access: Mutex<bool>,
    /// Set at launch when the brain refused the password this computer has
    /// stored, which means it was changed somewhere else. The window then asks
    /// for the new one instead of opening a dashboard that only 401s.
    stale_password: Mutex<bool>,
    /// Set when this Brain Locker signs nobody in with a token: at launch, or
    /// when setup or a connection here found it so. The dashboard then opens in
    /// the normal browser, and whatever needs a token says so instead of failing.
    tokens_off: Mutex<bool>,
    /// Account id + workers.dev subdomain from the most recent scan, held until
    /// a brain is actually connected. Non-secret, but pointless — and possibly
    /// wrong — to persist for a scan the user abandoned.
    cf_hints: Mutex<Option<(String, String)>>,
    /// Fixed-name resources created by this process, scoped to their Cloudflare
    /// account. This is the in-session retry bridge for a provision that failed
    /// part way; it is never persisted and cannot authorize residue from another
    /// app session. Forgotten once setup succeeds or a setup code was shown, so
    /// nothing here can deploy over a Brain Locker somebody may have signed in to.
    created_resources: Mutex<HashMap<String, provision::CreatedResources>>,
    /// Demo mode's stand-in for the outstanding-index note. Dry-run must never
    /// reach the keychain — every read there can raise an OS password prompt,
    /// which is #252 all over again — so the demo keeps its note in memory and
    /// the flow stays exercisable end to end.
    demo_previous_index: Mutex<Option<String>>,
}

impl SetupSession {
    pub fn new(dry_run: bool) -> Self {
        Self {
            dry_run,
            tokens: Mutex::new(None),
            accounts: Mutex::new(Vec::new()),
            outcome: Mutex::new(None),
            pending_worker_update: Mutex::new(false),
            pending_lost_access: Mutex::new(false),
            stale_password: Mutex::new(false),
            tokens_off: Mutex::new(false),
            cf_hints: Mutex::new(None),
            created_resources: Mutex::new(HashMap::new()),
            demo_previous_index: Mutex::new(None),
        }
    }

    fn reset(&self) {
        *self.tokens.lock().unwrap() = None;
        self.accounts.lock().unwrap().clear();
        *self.outcome.lock().unwrap() = None;
        *self.pending_worker_update.lock().unwrap() = false;
        *self.pending_lost_access.lock().unwrap() = false;
        *self.stale_password.lock().unwrap() = false;
        *self.tokens_off.lock().unwrap() = false;
        *self.cf_hints.lock().unwrap() = None;
        self.created_resources.lock().unwrap().clear();
        *self.demo_previous_index.lock().unwrap() = None;
    }
}

fn locale_of(app: &AppHandle) -> Locale {
    app.try_state::<AppLocale>()
        .map(|l| l.get())
        .unwrap_or(Locale::En)
}

fn user_err(locale: Locale, key: Key) -> String {
    i18n::t(locale, key).to_string()
}

/// Errors from `start_provisioning` preserve the command's existing string
/// shape for precondition/authentication failures while adding machine-readable
/// objects for outcomes that need a different screen or recovery path.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub enum StartProvisioningError {
    Message(String),
    Structured(ProvisioningErrorPayload),
}

/// Errors from `connect_existing` keep legacy paths as strings while giving
/// credential failures stable keys for the member-token recovery branch.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub enum ConnectExistingError {
    Message(String),
    Credential {
        #[serde(rename = "errorKey")]
        error_key: &'static str,
        message: String,
    },
}

impl From<String> for ConnectExistingError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

fn credential_error(locale: Locale, key: Key) -> ConnectExistingError {
    let error_key = match key {
        Key::ErrorWrongPassword => "ErrorWrongPassword",
        Key::ErrorEmptyPassword => "ErrorEmptyPassword",
        _ => unreachable!("credential_error only accepts credential keys"),
    };
    ConnectExistingError::Credential {
        error_key,
        message: user_err(locale, key),
    }
}

impl From<String> for StartProvisioningError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

/// Tagged provisioning error contract consumed by the webview.
///
/// New journal-aware stages can be added as variants without changing existing
/// fields or collapsing them back into an ambiguous display string.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ProvisioningErrorPayload {
    ExistingBrainFound {
        #[serde(rename = "errorKey")]
        error_key: &'static str,
        message: String,
        url: String,
    },
    ResourceNameConflict {
        #[serde(rename = "errorKey")]
        error_key: &'static str,
        message: String,
        #[serde(rename = "resourceKind")]
        resource_kind: provision::ResourceKind,
    },
    ProvisioningFailed {
        #[serde(rename = "errorKey")]
        error_key: &'static str,
        message: String,
    },
}

fn existing_brain_error(locale: Locale, url: String) -> StartProvisioningError {
    StartProvisioningError::Structured(ProvisioningErrorPayload::ExistingBrainFound {
        error_key: "GuardExistingBrain",
        message: user_err(locale, Key::GuardExistingBrain),
        url,
    })
}

fn resource_conflict_error(
    locale: Locale,
    resource_kind: provision::ResourceKind,
) -> StartProvisioningError {
    let resource_key = match resource_kind {
        provision::ResourceKind::MemoryStorage => Key::ResourceKindMemoryStorage,
        provision::ResourceKind::SmartSearch => Key::ResourceKindSmartSearch,
        provision::ResourceKind::WebApp => Key::ResourceKindWebApp,
    };
    let message = i18n::t_fmt(
        locale,
        Key::GuardNameConflict,
        &[("kind", i18n::t(locale, resource_key))],
    );
    StartProvisioningError::Structured(ProvisioningErrorPayload::ResourceNameConflict {
        error_key: "GuardNameConflict",
        message,
        resource_kind,
    })
}

fn provisioning_failed_error(locale: Locale) -> StartProvisioningError {
    StartProvisioningError::Structured(ProvisioningErrorPayload::ProvisioningFailed {
        error_key: "ErrorProvisioningDetail",
        message: user_err(locale, Key::ErrorProvisioningDetail),
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    pub mode: &'static str,
    pub dry_run: bool,
}

#[tauri::command]
pub fn get_app_state(session: State<'_, SetupSession>) -> AppState {
    AppState {
        mode: app_mode(&session),
        dry_run: session.dry_run,
    }
}

/// Which screen the main window opens on.
///
/// Split out of the command so it can be *run* by a test rather than described
/// by one. A Tauri `State` cannot be constructed in a unit test, and the property
/// this function has to hold — that a demo launch performs zero keychain reads —
/// is only observable by calling the thing that does the work. The source-scanning
/// guard that used to stand in for that ordered three flag names against
/// `load_setup` and said nothing at all about the `dry_run` term, so swapping
/// `!session.dry_run && load_setup().is_some()` for
/// `load_setup().is_some() && !session.dry_run` passed it — and that swap is #252
/// exactly: `&&` short-circuits left to right, so the second form reads the
/// keychain on every demo launch.
fn app_mode(session: &SetupSession) -> &'static str {
    // Dry-run is checked before the keychain read so demo mode never touches
    // secure storage (each read can raise a macOS permission prompt for
    // unsigned dev builds, which would block the setup UI's first paint).
    //
    // Every in-memory flag has to be tested before that read for the same
    // reason, which is why these two modes sit up here with the Worker
    // update rather than beside the branch they most resemble. A demo run
    // reaching `load_setup()` at all is the bug — see #252.
    if *session.pending_lost_access.lock().unwrap() {
        "lost-access"
    } else if *session.stale_password.lock().unwrap() {
        "stale-password"
    } else if *session.pending_worker_update.lock().unwrap() {
        "worker-update"
    } else if !session.dry_run && secure_store::load_setup().is_some() {
        "wrapper"
    } else {
        "setup"
    }
}

#[tauri::command]
pub async fn connect_cloudflare(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<Vec<Account>, String> {
    if session.dry_run {
        let accounts = vec![Account {
            id: "dry-run-account".into(),
            name: "Demo Space".into(),
        }];
        *session.accounts.lock().unwrap() = accounts.clone();
        return Ok(accounts);
    }

    let locale = locale_of(&app);
    let opener_app = app.clone();
    let tokens = oauth::run_login_flow(locale, move |url| {
        let _ = opener_app.opener().open_url(url, None::<&str>);
    })
    .await
    .map_err(|e| {
        log::warn!("oauth flow failed: {e}");
        e.to_string()
    })?;

    let locale = locale_of(&app);
    let accounts = CfClient::list_accounts(&tokens.access_token)
        .await
        .map_err(|e| {
            log::warn!("account listing failed: {e}");
            user_err(locale, Key::ErrorCfAccountListFailed)
        })?;
    if accounts.is_empty() {
        return Err(user_err(locale, Key::ErrorCfNoAccount));
    }

    *session.tokens.lock().unwrap() = Some(tokens);
    *session.accounts.lock().unwrap() = accounts.clone();
    Ok(accounts)
}

/// Looks through a Cloudflare account for Workers that answer like a Second
/// Brain, so the user does not have to find and type their own address.
///
/// Requires a prior [`connect_cloudflare`]. Every probe is unauthenticated —
/// the user's password is not involved and is not asked for until they have
/// picked an address. An empty list is a normal outcome, not an error: it means
/// the account holds no recognisable brain, and the UI falls back to manual
/// entry.
#[tauri::command]
pub async fn discover_brains(
    account_id: String,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<Vec<discover::Candidate>, String> {
    let locale = locale_of(&app);

    if session.dry_run {
        return Ok(vec![discover::Candidate {
            name: "brainlocker".into(),
            url: "https://brainlocker.demo.workers.dev".into(),
        }]);
    }

    // Guards against a UI that forgot to sign in, and against an account id the
    // session never saw — the same check start_provisioning makes.
    if !session
        .accounts
        .lock()
        .unwrap()
        .iter()
        .any(|a| a.id == account_id)
    {
        return Err(user_err(locale, Key::ErrorCfSignInFirst));
    }

    let mut tokens = session
        .tokens
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| user_err(locale, Key::ErrorCfSignInFirst))?;
    if tokens.expires_at <= std::time::Instant::now() {
        tokens = oauth::refresh(&tokens).await.map_err(|e| {
            log::warn!("proactive token refresh failed: {e}");
            user_err(locale, Key::ErrorCfSignInExpired)
        })?;
        *session.tokens.lock().unwrap() = Some(tokens.clone());
    }

    let client = CfClient::new(tokens.access_token.clone(), account_id.clone());

    let manifest = worker_bundle::manifest();
    let known_brain_indexes = brain_index_names();
    let found = discover::discover_in_account(
        &client,
        &manifest.script_name,
        &known_brain_indexes,
    )
    .await
    .map_err(|e| match e {
        // No workers.dev subdomain means no address to construct, which is a
        // different problem from "found nothing" and gets its own message.
        discover::DiscoverFailure::NoSubdomain => user_err(locale, Key::ErrorCfNoSubdomain),
        discover::DiscoverFailure::Api(err) => {
            log::warn!("brain discovery failed: {err}");
            user_err(locale, Key::ErrorCfDiscoverFailed)
        }
    })?;

    // Held in memory, not written yet. Persisting at scan time would leave a
    // Cloudflare account id in the keychain for someone who signed in, saw
    // nothing, and quit — and would record *this* account even if the user went
    // on to connect a brain living in a different one. connect_existing writes
    // it once a brain is actually connected.
    *session.cf_hints.lock().unwrap() = Some((account_id, found.subdomain.clone()));

    Ok(found.brains)
}

/// A Brain Locker that was just created, and the one-time code that opens its
/// setup page. The code is made here, sent with the deploy and handed to the one
/// screen that shows it: it is not stored, not logged and not in any address.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshSetup {
    #[serde(flatten)]
    outcome: ProvisionOutcome,
    #[serde(flatten)]
    setup: NewSetupCode,
    /// Said beside the code instead of failing: an error here would lose it.
    warning: Option<String>,
}

#[tauri::command]
pub async fn start_provisioning(
    account_id: String,
    // The wizard's personal/team fork. Provisioning is identical either way;
    // this only decides what gets recorded alongside the credentials.
    team_mode: Option<bool>,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<FreshSetup, StartProvisioningError> {
    let locale = locale_of(&app);
    // New on every attempt. A code from one that failed was never shown to
    // anybody, and this one replaces it.
    let code = setup_code::generate();
    let manifest = worker_bundle::manifest();

    let progress_app = app.clone();
    let progress = move |event: provision::StepEvent| {
        let _ = progress_app.emit("setup-progress", &event);
    };

    let outcome = if session.dry_run {
        provision::provision(&DryRunBackend, manifest, "Demo Space", &code, progress)
            .await
            .map_err(|e| {
                log::warn!("dry-run provision failed: {e}");
                provisioning_failed_error(locale)
            })?
    } else {
        let account_name = session
            .accounts
            .lock()
            .unwrap()
            .iter()
            .find(|a| a.id == account_id)
            .map(|a| a.name.clone())
            .ok_or_else(|| user_err(locale, Key::ErrorCfSignInFirst))?;
        let mut tokens = session
            .tokens
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| user_err(locale, Key::ErrorCfSignInFirst))?;

        // Refresh proactively if the access token already aged out (the user
        // may have sat on another screen for a while).
        if tokens.expires_at <= std::time::Instant::now() {
            tokens = oauth::refresh(&tokens).await.map_err(|e| {
                log::warn!("proactive token refresh failed: {e}");
                user_err(locale, Key::ErrorCfSignInExpired)
            })?;
            *session.tokens.lock().unwrap() = Some(tokens.clone());
        }

        // One transparent refresh+retry on auth expiry. A successful create is
        // recorded before the pipeline can fail, so the next preflight may
        // admit only this session's exact residue; unrecorded same-name objects
        // remain conflicts.
        let known_brain_indexes = brain_index_names();
        let mut created = session
            .created_resources
            .lock()
            .unwrap()
            .get(&account_id)
            .cloned()
            .unwrap_or_default();
        let mut attempt = 0;
        loop {
            attempt += 1;
            let backend = LiveBackend {
                client: CfClient::new(tokens.access_token.clone(), account_id.clone()),
            };

            // Release-blocking ownership guard. Keep this immediately before
            // `provision`: every call above is authentication/session setup and
            // every operation below may mutate the selected account.
            let preflight = match provision::preflight_account(
                &backend,
                manifest,
                &known_brain_indexes,
                &created,
            )
            .await
            {
                Ok(preflight) => preflight,
                Err(CfApiError::Unauthorized) if attempt == 1 => {
                    tokens = oauth::refresh(&tokens).await.map_err(|e| {
                        log::warn!("token refresh failed: {e}");
                        user_err(locale, Key::ErrorCfSignInExpired)
                    })?;
                    *session.tokens.lock().unwrap() = Some(tokens.clone());
                    continue;
                }
                Err(e) => {
                    log::warn!("provisioning preflight failed: {e}");
                    return Err(provisioning_failed_error(locale));
                }
            };
            match preflight {
                provision::ProvisionPreflight::Clear => {}
                provision::ProvisionPreflight::ExistingBrain { url } => {
                    return Err(existing_brain_error(locale, url));
                }
                provision::ProvisionPreflight::NameConflict { kind } => {
                    return Err(resource_conflict_error(locale, kind));
                }
            }

            let progress_app = app.clone();
            let progress = move |event: provision::StepEvent| {
                let _ = progress_app.emit("setup-progress", &event);
            };
            let result = provision::provision_recording(
                &backend,
                manifest,
                &account_name,
                &code,
                &mut created,
                progress,
            )
            .await;
            session
                .created_resources
                .lock()
                .unwrap()
                .insert(account_id.clone(), created.clone());
            match result {
                Ok(outcome) => break outcome,
                Err(ProvisionError::Api(CfApiError::Unauthorized)) if attempt == 1 => {
                    tokens = oauth::refresh(&tokens).await.map_err(|e| {
                        log::warn!("token refresh failed: {e}");
                        user_err(locale, Key::ErrorCfSignInExpired)
                    })?;
                    *session.tokens.lock().unwrap() = Some(tokens.clone());
                }
                Err(ProvisionError::SearchIndexNotReady) => {
                    log::warn!("provisioning stopped: the search index filter is not listed yet");
                    return Err(StartProvisioningError::Structured(ProvisioningErrorPayload::ProvisioningFailed {
                        error_key: "ErrorSearchIndexNotReady",
                        message: user_err(locale, Key::ErrorSearchIndexNotReady),
                    }));
                }
                Err(e) => {
                    log::warn!("provisioning failed: {e}");
                    return Err(provisioning_failed_error(locale));
                }
            }
        }
    };

    session.created_resources.lock().unwrap().remove(&account_id);

    let mut warning = None;
    if !session.dry_run {
        // The wizard's choice lands beside the address it describes: without it
        // the Connection window would silently show the wrong surface.
        // connect_existing deliberately never writes this key: a connected
        // brain's mode is unknown.
        let mode = if team_mode.unwrap_or(false) {
            secure_store::MODE_TEAM
        } else {
            secure_store::MODE_PERSONAL
        };
        if let Err(e) = secure_store::save_setup(&outcome.worker_url, None)
            .and_then(|()| secure_store::save_team_mode(mode))
        {
            log::error!("secure store save failed: {e}");
            warning = Some(user_err(locale, Key::ErrorSecureStoreSetup));
        }
    }
    *session.tokens_off.lock().unwrap() = true;
    *session.outcome.lock().unwrap() = Some(outcome.clone());
    // The demo's own address: the stand-in one does not resolve.
    let base = if session.dry_run { crate::demo_brain::base_url() } else { outcome.worker_url.clone() };
    Ok(FreshSetup { outcome, setup: NewSetupCode::at(&base, code), warning })
}

/// Turns whatever the user pasted into a canonical `https://host` origin:
/// tolerates a missing scheme, trailing slashes, and pasted sub-paths
/// (e.g. their /mcp connector link or a dashboard page).
fn normalize_worker_url(input: &str, locale: Locale) -> Result<String, String> {
    let bad = || user_err(locale, Key::ErrorBadUrl);
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(bad());
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme).map_err(|_| bad())?;
    if parsed.scheme() == "http" {
        return Err(user_err(locale, Key::ErrorNeedsHttps));
    }
    if parsed.scheme() != "https" {
        return Err(bad());
    }
    // No legitimate Worker address carries credentials — this also catches
    // scheme-ish junk like "mailto:a@b.c" being read as user@host.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(bad());
    }
    let host = parsed.host_str().ok_or_else(bad)?;
    let origin = match parsed.port() {
        Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
        None => format!("{}://{host}", parsed.scheme()),
    };
    Ok(origin)
}

/// The "Already have a Brain Locker?" path: validate the address + password
/// against the live Worker, then save them — no Cloudflare sign-in, no
/// provisioning, nothing in the user's account is touched.
///
/// One that signs nobody in with a token needs only its address: whatever was
/// typed as a password would open nothing, so it is neither sent nor kept.
#[tauri::command]
pub async fn connect_existing(
    address: String,
    password: String,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<ProvisionOutcome, ConnectExistingError> {
    let locale = locale_of(&app);
    let worker_url = normalize_worker_url(&address, locale)?;
    let password = password.trim().to_string();
    let tokens_off = if session.dry_run {
        crate::cf::api::tokens_are_off(&crate::demo_brain::base_url()).await
    } else {
        crate::cf::api::tokens_are_off(&worker_url).await
    };
    if password.is_empty() && !tokens_off {
        return Err(credential_error(locale, Key::ErrorEmptyPassword));
    }

    if !session.dry_run && !tokens_off {
        use crate::cf::api::{probe_worker, WorkerProbe};
        match probe_worker(&worker_url, &password).await {
            Ok(WorkerProbe::Valid) => {}
            Ok(WorkerProbe::WrongPassword) => {
                return Err(credential_error(locale, Key::ErrorWrongPassword));
            }
            Ok(WorkerProbe::NotABrain) => {
                return Err(user_err(locale, Key::ErrorNotABrain).into());
            }
            Err(e) => {
                log::warn!("existing-brain probe failed: {e}");
                return Err(user_err(locale, Key::ErrorCantReach).into());
            }
        }
    }
    if !session.dry_run {
        let token = (!tokens_off).then_some(password.as_str());
        secure_store::save_setup(&worker_url, token).map_err(|e| {
            log::error!("secure store save failed: {e}");
            user_err(locale, Key::ErrorSecureStoreConnect)
        })?;

        // Only now, and only if this brain came from a scan of that account. A
        // failure is not worth surfacing: it costs a lookup later, nothing more.
        let hints = session.cf_hints.lock().unwrap().clone();
        if let Some((account_id, subdomain)) = hints {
            if worker_url.contains(&format!(".{subdomain}.workers.dev")) {
                if let Err(e) = secure_store::save_cf_hints(&account_id, &subdomain) {
                    log::warn!("could not save Cloudflare hints: {e}");
                }
            }
        }
    }

    // This *is* the answer to "your password was changed on another computer"
    // (#235 §5): the stale-password screen's first offer is to enter the new one,
    // and it arrives here. Leaving the flag set means `get_app_state` keeps
    // returning `"stale-password"` after the fix has landed, so the next
    // `begin_worker_update` — or the next launch, before the health check has had
    // a chance to disagree — tells the user again that their password was changed
    // elsewhere, about a password that now works. Only a restart cleared it.
    *session.stale_password.lock().unwrap() = false;
    *session.tokens_off.lock().unwrap() = tokens_off;

    let outcome = ProvisionOutcome {
        mcp_url: format!("{worker_url}/mcp"),
        worker_url,
    };
    *session.outcome.lock().unwrap() = Some(outcome.clone());
    Ok(outcome)
}

fn details_from_anywhere(session: &SetupSession) -> Option<ProvisionOutcome> {
    if let Some(outcome) = session.outcome.lock().unwrap().clone() {
        return Some(outcome);
    }
    secure_store::load_setup().map(|info| ProvisionOutcome {
        mcp_url: format!("{}/mcp", info.worker_url.trim_end_matches('/')),
        worker_url: info.worker_url,
    })
}

/// What the Connections window renders, plus whether this brain was set up for
/// a team — the team card is gated on it. A separate response rather than
/// `ProvisionOutcome`: the mode is read from secure storage at read time and
/// provisioning itself knows nothing about it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionDetailsResponse {
    pub worker_url: String,
    pub mcp_url: String,
    /// True only when setup provisioned in team mode. Absent/unknown reads as
    /// false — brains connected without provisioning are personal by default.
    pub team_mode: bool,
    /// This Brain Locker signs nobody in with a token, so the window sends
    /// whatever needs one to the dashboard in the browser.
    pub tokens_off: bool,
}

/// Records the personal/team choice for an ALREADY-CONNECTED brain. The new-
/// brain path writes this inside start_provisioning; connect_existing
/// deliberately does not (a connected brain's mode is unknown), so the wizard
/// asks afterwards and lands here. Cosmetic by design: the v3 Worker
/// provisions tenancy server-side on its own, this only decides what the
/// Connection window tells the owner.
#[tauri::command]
pub fn set_team_mode(
    team_mode: bool,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    // Dry-run never writes secure storage (#252).
    if session.dry_run {
        return Ok(());
    }
    let mode = if team_mode {
        secure_store::MODE_TEAM
    } else {
        secure_store::MODE_PERSONAL
    };
    secure_store::save_team_mode(mode).map_err(|e| {
        log::error!("secure store save failed: {e}");
        user_err(locale_of(&app), Key::ErrorSecureStoreSetup)
    })
}

#[tauri::command]
pub fn get_connection_details(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<ConnectionDetailsResponse, String> {
    let outcome = details_from_anywhere(&session)
        .ok_or_else(|| user_err(locale_of(&app), Key::ErrorSetupNotFinished))?;
    // Dry-run never reads secure storage (#252): a demo brain is personal.
    let team_mode = !session.dry_run && secure_store::is_team_mode();
    Ok(ConnectionDetailsResponse {
        worker_url: outcome.worker_url,
        mcp_url: outcome.mcp_url,
        team_mode,
        tokens_off: *session.tokens_off.lock().unwrap(),
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub claude_code: bool,
    pub cursor: bool,
    pub devin: bool,
    pub codex: bool,
    pub opencode: bool,
    /// A `node` new enough for the session hooks resolves in the user's login
    /// shell. Without one, the first Connect with automatic saving on
    /// downloads a private copy ([`node_runtime`]).
    pub node_available: bool,
    /// Size of that one-time download in MB, for the note under the checkbox.
    /// `None` when a usable runtime is already there or this platform has none.
    pub node_download_mb: Option<u64>,
    /// Set when there is no usable `node` and the private one cannot be set up
    /// here (a system that is too old, or a runtime that was tried and does not
    /// run). The checkbox is turned off and says why; nothing is downloaded.
    pub node_blocked: Option<node_runtime::CantRun>,
}

/// Demo-only switch that shows the private Node.js download on a machine that
/// has Node: Connect plays a simulated download and writes nothing. Ignored
/// outside dry-run.
fn demo_hides_node(dry_run: bool) -> bool {
    dry_run && std::env::var_os("BRAINLOCKER_DEMO_NO_NODE").is_some()
}

/// Demo-only: pretend this Mac is too old for the private Node.js, to show the
/// note under the checkbox. Ignored outside dry-run.
fn demo_old_mac(dry_run: bool) -> bool {
    dry_run && std::env::var_os("BRAINLOCKER_DEMO_OLD_MAC").is_some()
}

/// Demo-only: the hooks result a dry-run Connect reports, by its serialized
/// name (`runtimeOffline`, `needsAttention`, ...), so every message can be
/// looked at. Ignored outside dry-run.
fn demo_hooks_outcome(dry_run: bool) -> Option<HooksOutcome> {
    if !dry_run {
        return None;
    }
    let name = std::env::var("BRAINLOCKER_DEMO_HOOKS").ok()?;
    serde_json::from_value(serde_json::Value::String(name)).ok()
}

/// The download note is only worth showing when Connect would download.
fn download_mb_if_needed(system_usable: bool, private_installed: bool, blocked: bool) -> Option<u64> {
    if system_usable || private_installed || blocked {
        None
    } else {
        node_runtime::download_megabytes()
    }
}

#[tauri::command]
pub async fn detect_tools(session: State<'_, SetupSession>) -> Result<ToolStatus, String> {
    let hide_node = demo_hides_node(session.dry_run);
    let old_mac = demo_old_mac(session.dry_run);
    // Resolving `node` goes through a login shell; keep it off the main thread.
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let home = dirs::home_dir().unwrap_or_default();
        let node_available = !hide_node && node_runtime::system_is_usable(node_runtime::system_node_major());
        let root = node_runtime::runtime_root();
        let private_installed = !hide_node && root.as_deref().is_some_and(|r| node_runtime::installed(r).is_some());
        let blocked = if node_available || private_installed {
            None
        } else if old_mac {
            Some(node_runtime::CantRun::MacTooOld)
        } else {
            root.as_deref().and_then(|r| node_runtime::cant_run_here(&node_runtime::Machine::current(), r))
        };
        ToolStatus {
            claude_code: mcp_config::detect(mcp_config::Tool::ClaudeCode, &home),
            cursor: mcp_config::detect(mcp_config::Tool::Cursor, &home),
            devin: mcp_config::detect(mcp_config::Tool::Devin, &home),
            codex: mcp_config::detect(mcp_config::Tool::Codex, &home),
            opencode: mcp_config::detect(mcp_config::Tool::OpenCode, &home),
            node_available,
            node_download_mb: download_mb_if_needed(node_available, private_installed, blocked.is_some()),
            node_blocked: blocked,
        }
    })
    .await
    .unwrap_or(ToolStatus {
        claude_code: false,
        cursor: false,
        devin: false,
        codex: false,
        opencode: false,
        node_available: false,
        node_download_mb: None,
        node_blocked: None,
    }))
}

/// What happened to the session hooks on a Connect. MCP itself either worked
/// (this is returned) or failed (the command returns an error).
///
/// The failures are told apart by whether trying again can help, because the
/// message under the row says so: [`RuntimeOffline`](Self::RuntimeOffline) and
/// [`Failed`](Self::Failed) are worth another click; the rest are not, and say
/// what is true instead.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HooksOutcome {
    /// The "Save my sessions automatically" box was not checked.
    NotRequested,
    Installed,
    /// MCP is connected, but the one-time Node.js download did not get
    /// through (offline, a proxy, a stalled connection). Connect again retries.
    RuntimeOffline,
    /// MCP is connected, but this Mac is too old for the Node.js the hooks
    /// need (macOS 13.5 or later). Nothing was downloaded.
    RuntimeNeedsNewerMac,
    /// The same for Linux (an older C library).
    RuntimeNeedsNewerLinux,
    /// MCP is connected, but the Node.js the hooks need cannot run on this
    /// computer: it failed its checksum or did not start. Not fetched again.
    RuntimeCantRun,
    /// MCP is connected, but the hook installer did not finish (a timeout, a
    /// full disk). Connect again may work.
    Failed,
    /// MCP is connected, but a settings file the hooks must change is one the
    /// app will not touch (a Claude Code settings file with comments in it, a
    /// credentials file that is damaged or unreadable). It was left as it is,
    /// and Connect again would stop at the same place.
    NeedsAttention,
    /// This computer's shared settings file belongs to a different Second
    /// Brain, so the hooks were not set up rather than repoint it.
    OtherBrain,
    /// MCP is connected, but no key for scripts is saved on this computer yet,
    /// and the hooks do nothing without one. Nothing was installed.
    NeedsKey,
}

impl HooksOutcome {
    /// A failed [`node_runtime::ensure`], as the person is told about it.
    fn from_runtime_failure(failure: node_runtime::Failure) -> Self {
        use node_runtime::{CantRun, Failure};
        match failure {
            Failure::Offline => HooksOutcome::RuntimeOffline,
            Failure::CantRun(CantRun::MacTooOld) => HooksOutcome::RuntimeNeedsNewerMac,
            Failure::CantRun(CantRun::LinuxTooOld) => HooksOutcome::RuntimeNeedsNewerLinux,
            Failure::CantRun(CantRun::Other) => HooksOutcome::RuntimeCantRun,
            Failure::Other => HooksOutcome::Failed,
        }
    }

    /// A shared credentials file that could not be checked or written.
    fn from_config_error(e: &cli_config::CliConfigError) -> Self {
        match e {
            cli_config::CliConfigError::Malformed | cli_config::CliConfigError::Unreadable(_) => {
                HooksOutcome::NeedsAttention
            }
            cli_config::CliConfigError::Io(_) => HooksOutcome::Failed,
        }
    }
}

/// Progress of the one-time Node.js download, for the row being connected.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeProgress {
    pub tool: String,
    pub received: u64,
    pub total: u64,
}

const RUNTIME_PROGRESS_EVENT: &str = "hooks-runtime-progress";

/// Emits download progress, at most once per percent, so the webview is not
/// flooded with an event per network chunk.
fn progress_emitter(app: AppHandle, tool: String) -> impl FnMut(u64, u64) + Send {
    let mut last_percent = u64::MAX;
    move |received, total| {
        let percent = (received * 100).checked_div(total).unwrap_or(0);
        if percent != last_percent {
            last_percent = percent;
            let _ = app.emit(
                RUNTIME_PROGRESS_EVENT,
                RuntimeProgress { tool: tool.clone(), received, total },
            );
        }
    }
}

/// Demo mode: the download the person would see, at a believable pace,
/// without touching the network or the disk.
async fn simulate_runtime_download(app: &AppHandle, tool: &str) {
    let total = node_runtime::current_dist().map_or(60_000_000, |d| d.size);
    let mut emit = progress_emitter(app.clone(), tool.to_string());
    const STEPS: u64 = 60;
    for step in 0..=STEPS {
        emit(total * step / STEPS, total);
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectToolResult {
    pub hooks: HooksOutcome,
}

/// How long `codex mcp add` may run. It writes the config first and then, for
/// a server that supports OAuth (ours does), opens the browser to sign in and
/// waits. The sign-in is a bonus: Codex asks again on first use if it is
/// stopped here, and the entry is already written.
const CODEX_ADD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

fn connect_codex(home: &std::path::Path, mcp_url: &str) -> Result<(), mcp_config::McpConfigError> {
    let config = mcp_config::codex_home(home).join("config.toml");
    // `codex mcp add` is preferred: it also starts Codex's sign-in. Whatever
    // it does, the file is checked afterwards and corrected if the entry is
    // missing or points somewhere else.
    mcp_config::connect_codex(&config, mcp_url, || {
        if !cli_config::resolves("codex") {
            return;
        }
        match cli_config::login_shell_output_timeout(&mcp_config::codex_add_script(mcp_url), CODEX_ADD_TIMEOUT) {
            Ok(Some(out)) if out.status.success() => {}
            Ok(Some(out)) => log::warn!(
                "codex mcp add exited with {}: {}",
                out.status,
                String::from_utf8_lossy(&out.stderr).trim()
            ),
            Ok(None) => log::info!("codex mcp add still waiting on sign-in; stopped it"),
            Err(e) => log::warn!("could not start codex mcp add: {e}"),
        }
    })
}

/// The node the session hooks are registered with.
enum NodeChoice {
    /// The person's own `node`, new enough. Its absolute path when the login
    /// shell gave one, so the hooks do not depend on the PATH a tool starts
    /// them with; `None` falls back to `node` on PATH.
    System(Option<std::path::PathBuf>),
    /// The app's private copy, downloaded on first use.
    Private(std::path::PathBuf),
}

impl NodeChoice {
    /// What the installer is told to register as `BRAINLOCKER_NODE`. On
    /// Windows that is a path every shell reads as one word, because the
    /// command that starts with it is run by Git Bash, `cmd` or either
    /// PowerShell and a quoted first word is a parse error in PowerShell: the
    /// private runtime goes through the app's `sb-node.exe` launcher and the
    /// person's own `node` through `PATH` unless its path is already one word
    /// (see `node_launcher`). Elsewhere it is the node's own path. Blocking:
    /// it may copy the runtime.
    fn registered(&self) -> Option<std::path::PathBuf> {
        match self {
            NodeChoice::System(path) => node_launcher::system_for_hooks(path.as_deref()),
            NodeChoice::Private(path) => Some(node_launcher::for_hooks(path)),
        }
    }

    /// Only the private copy is something clean-up has to know about.
    fn private(&self) -> Option<&std::path::Path> {
        match self {
            NodeChoice::System(_) => None,
            NodeChoice::Private(path) => Some(path),
        }
    }
}

/// Which node the hooks should run with: the person's own when it is new
/// enough, else the private runtime, downloaded on first use (and refused,
/// without downloading, where it cannot run: see [`node_runtime::ensure_at`]).
async fn hooks_node(app: &AppHandle, tool_id: &str) -> Result<NodeChoice, node_runtime::RuntimeError> {
    let system = tauri::async_runtime::spawn_blocking(node_runtime::system_node).await.unwrap_or(None);
    if let Some(node) = system.filter(|n| node_runtime::system_is_usable(Some(n.major))) {
        return Ok(NodeChoice::System(node.path));
    }
    node_runtime::ensure(progress_emitter(app.clone(), tool_id.to_string()))
        .await
        .map(NodeChoice::Private)
}

/// Whether to delete old runtime versions after a hooks Connect: only when it
/// finished, and only when it also wrote down which node it used. Clean-up
/// works from that record, so a Connect that could not update it never
/// triggers a deletion.
fn should_clean_up_runtime(outcome: HooksOutcome, recorded: bool) -> bool {
    outcome == HooksOutcome::Installed && recorded
}

/// Picks (or downloads) the node for the hooks, then installs the tool's
/// session hooks from the bundled copy. They read the key for scripts the
/// person saved in the shared file ([`save_script_key`]); without one there is
/// nothing to install yet. The key never goes onto a command line, into the
/// log, or back to the webview.
///
/// The download happens here, before [`hook_install::install`] takes its
/// lock, so another tool's Connect is never stuck behind it.
async fn install_hooks(app: &AppHandle, tool: mcp_config::Tool, tool_id: &str, home: std::path::PathBuf) -> HooksOutcome {
    // The stored connection (keychain) and the shared file, read off the
    // async runtime. The file is checked before any download: a computer that
    // saves to another brain gets no hooks from this Connect, so it downloads
    // nothing either.
    let check_home = home.clone();
    let checked = tauri::async_runtime::spawn_blocking(move || {
        let info = secure_store::load_setup()?;
        Some(match cli_config::names_other_brain(&check_home, &info.worker_url) {
            Ok(true) => Ok(Err(HooksOutcome::OtherBrain)),
            Ok(false) => cli_config::saved_key(&check_home, &info.worker_url)
                .map(|key| key.ok_or(HooksOutcome::NeedsKey)),
            Err(e) => Err(e),
        })
    })
    .await;
    let script_key = match checked {
        Ok(Some(Ok(Ok(key)))) => key,
        Ok(Some(Ok(Err(outcome)))) => {
            log::info!("hook install skipped: {outcome:?}");
            return outcome;
        }
        Ok(Some(Err(e))) => {
            // Damaged or unreadable: left exactly as it is, and no download.
            log::warn!("hook install: credentials file cannot be used: {e}");
            return HooksOutcome::from_config_error(&e);
        }
        Ok(None) => {
            log::warn!("hook install skipped: no stored connection on this computer");
            return HooksOutcome::Failed;
        }
        Err(e) => {
            log::warn!("hook install: check task failed: {e}");
            return HooksOutcome::Failed;
        }
    };
    // Until this Connect has recorded which node it used, no other Connect's
    // clean-up may remove that node (see node_runtime's locks).
    let lease = node_runtime::lease().await;
    let node = match hooks_node(app, tool_id).await {
        Ok(node) => node,
        Err(e) => {
            log::warn!("private Node.js setup failed: {e}");
            return HooksOutcome::from_runtime_failure(e.failure());
        }
    };
    let (outcome, recorded) = tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = hook_install::install(tool, &script_key, node.registered().as_deref()) {
            log::warn!("hook install for {tool:?} failed: {e}");
            let outcome = if e.needs_attention() { HooksOutcome::NeedsAttention } else { HooksOutcome::Failed };
            return (outcome, false);
        }
        let recorded = match node_runtime::runtime_root() {
            Some(root) => match node_runtime::record_hooks(&root, hook_install::folder_for(tool), node.private()) {
                Ok(()) => true,
                Err(e) => {
                    log::warn!("could not record which Node.js the hooks use: {e}");
                    false
                }
            },
            None => false,
        };
        (HooksOutcome::Installed, recorded)
    })
    .await
    .unwrap_or((HooksOutcome::Failed, false));
    drop(lease);
    // Old runtime versions go only once every tool that used one has been
    // re-registered with the current one (see node_runtime's module docs),
    // and only when no other Connect is mid-way.
    if should_clean_up_runtime(outcome, recorded) {
        let _ = tauri::async_runtime::spawn_blocking(|| {
            if let Some(root) = node_runtime::runtime_root() {
                for removed in node_runtime::remove_unused_if_idle(&root) {
                    log::info!("removed unused Node.js runtime {}", removed.display());
                }
            }
        })
        .await;
    }
    outcome
}

#[tauri::command]
pub async fn connect_tool(
    tool: String,
    install_hooks: Option<bool>,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<ConnectToolResult, String> {
    let locale = locale_of(&app);
    let tool_id = tool;
    let tool = mcp_config::Tool::from_id(&tool_id).ok_or_else(|| user_err(locale, Key::ErrorUnknownTool))?;
    let outcome = details_from_anywhere(&session)
        .ok_or_else(|| user_err(locale, Key::ErrorSetupNotFinished))?;
    let home = dirs::home_dir().ok_or_else(|| user_err(locale, Key::ErrorNoHomeFolder))?;
    // Session hooks send conversation text to the brain, so they are only set
    // up when the webview says so (it passes the checkbox, which starts
    // checked). A call that leaves it out gets no hooks.
    let want_hooks = install_hooks.unwrap_or(false);
    if session.dry_run {
        // Demo mode must not touch real tool configs, the credentials file,
        // the hook folder or the runtime folder. It still shows what the
        // person would see, including the one-time download.
        let hooks = if !want_hooks {
            HooksOutcome::NotRequested
        } else if let Some(forced) = demo_hooks_outcome(true) {
            if forced == HooksOutcome::RuntimeOffline {
                simulate_runtime_download(&app, &tool_id).await;
            }
            forced
        } else {
            if demo_hides_node(true) {
                simulate_runtime_download(&app, &tool_id).await;
            }
            HooksOutcome::Installed
        };
        return Ok(ConnectToolResult { hooks });
    }
    let mcp_url = outcome.mcp_url;
    let mcp_home = home.clone();
    let mcp = tauri::async_runtime::spawn_blocking(move || {
        if tool == mcp_config::Tool::Codex {
            connect_codex(&mcp_home, &mcp_url)
        } else {
            mcp_config::connect(tool, &mcp_home, &mcp_url).map(|_| ())
        }
    })
    .await
    .map_err(|e| {
        log::error!("connect_tool task failed: {e}");
        user_err(locale, Key::ErrorMcpConfigFailed)
    })?;
    mcp.map_err(|e| {
        log::warn!("mcp config write failed: {e}");
        user_err(
            locale,
            match e {
                mcp_config::McpConfigError::DevinConfigNotPlainJson => Key::ErrorDevinConfigNotPlainJson,
                mcp_config::McpConfigError::OpenCodeConfigNotPlainJson => Key::ErrorOpenCodeConfigNotPlainJson,
                mcp_config::McpConfigError::CodexConfigNotToml => Key::ErrorCodexConfigNotToml,
                _ => Key::ErrorMcpConfigFailed,
            },
        )
    })?;
    // MCP is connected from here on; a hooks problem is reported beside it.
    let hooks = if want_hooks {
        self::install_hooks(&app, tool, &tool_id, home).await
    } else {
        HooksOutcome::NotRequested
    };
    Ok(ConnectToolResult { hooks })
}

// ── CLI setup ────────────────────────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    /// The `brain` command is already set up: it resolves in the user's shell,
    /// or the app installed it earlier.
    pub installed: bool,
    /// Where the app's own copy is, when that is the only one: the person's
    /// shell does not find it by itself, so the row says where it is.
    pub app_location: Option<String>,
}

/// Demo-only: what the CLI row's install ends in, by name (`installed`,
/// `installedHere`, `offline`, `needsNewerMac`, `needsNewerLinux`, `cantRun`,
/// `failed`), so every message can be looked at. Ignored outside dry-run.
fn demo_cli_outcome(name: Option<&str>) -> cli_install::Outcome {
    use cli_install::Outcome;
    match name {
        Some("installedHere") => Outcome::Installed {
            location: "~/Library/Application Support/com.brainlocker.desktop/cli/bin/brain".into(),
            reachable: false,
        },
        Some("offline") => Outcome::Offline,
        Some("needsNewerMac") => Outcome::NeedsNewerMac,
        Some("needsNewerLinux") => Outcome::NeedsNewerLinux,
        Some("cantRun") => Outcome::CantRun,
        Some("failed") => Outcome::Failed,
        _ => Outcome::Installed { location: "~/.local/bin/brain".into(), reachable: true },
    }
}

/// A dry run answers with the demo outcome and never calls `real`: no
/// download, no npm, no file written. Otherwise `real` is the install.
async fn install_cli_or_demo<F, Fut>(dry_run: bool, demo: Option<String>, real: F) -> cli_install::Outcome
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = cli_install::Outcome>,
{
    if dry_run {
        return demo_cli_outcome(demo.as_deref());
    }
    real().await
}

/// Resolved through the user's login shell so a GUI-app PATH doesn't hide it.
/// A dry run reports nothing installed, so the install states can be seen.
#[tauri::command]
pub async fn detect_cli(session: State<'_, SetupSession>) -> Result<CliStatus, String> {
    if session.dry_run {
        return Ok(CliStatus { installed: false, app_location: None });
    }
    // Shelling out can take a beat; keep it off the main thread.
    Ok(tauri::async_runtime::spawn_blocking(|| {
        let own = cli_install::Layout::current().and_then(|layout| cli_install::app_launcher(&layout));
        let on_path = cli_config::cli_installed();
        CliStatus {
            installed: on_path || own.is_some(),
            app_location: own.filter(|_| !on_path).map(|p| p.display().to_string()),
        }
    })
    .await
    .unwrap_or(CliStatus { installed: false, app_location: None }))
}

/// What saving a key for scripts did with the shared config file.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SaveKey {
    /// The file now names this Brain Locker, with the pasted key.
    Written,
    /// That was not a key for scripts, so nothing was written.
    NotAKey,
    /// The file names a different Brain Locker and was left as it was. The
    /// webview asks the person, then calls again with `force`. Only the other
    /// brain's host is carried, never its key.
    OtherBrain { host: String },
}

/// Demo-only switch that shows the "different Brain Locker" question on the key
/// row. Ignored outside dry-run.
fn demo_cli_other_brain(dry_run: bool) -> bool {
    dry_run && std::env::var_os("BRAINLOCKER_DEMO_CLI_OTHER_BRAIN").is_some()
}

/// Whether this computer has a key for scripts saved for this Brain Locker.
/// The CLI and the session hooks cannot do anything without one.
#[tauri::command]
pub fn has_script_key(app: AppHandle, session: State<'_, SetupSession>) -> Result<bool, String> {
    if session.dry_run {
        return Ok(true);
    }
    let locale = locale_of(&app);
    let info = secure_store::load_setup().ok_or_else(|| user_err(locale, Key::ErrorSetupNotFinished))?;
    let home = dirs::home_dir().ok_or_else(|| user_err(locale, Key::ErrorNoHomeFolder))?;
    cli_config::saved_key(&home, &info.worker_url).map(|key| key.is_some()).map_err(|e| {
        log::warn!("cli config read failed: {e}");
        user_err(locale, Key::ErrorCliConfigFailed)
    })
}

/// Saves a key for scripts, pasted by the person, into the file the CLI and
/// the session hooks read. The app's own sign-in is never written there: the
/// file is plain text and that opens everything. The key is not logged and
/// does not come back to the webview.
#[tauri::command]
pub fn save_script_key(
    app: AppHandle,
    session: State<'_, SetupSession>,
    key: String,
    force: Option<bool>,
) -> Result<SaveKey, String> {
    let locale = locale_of(&app);
    let force = force.unwrap_or(false);
    let Some(key) = cli_config::parse_script_key(&key) else { return Ok(SaveKey::NotAKey) };
    if session.dry_run {
        if !force && demo_cli_other_brain(true) {
            return Ok(SaveKey::OtherBrain { host: "brainlocker.example.workers.dev".into() });
        }
        return Ok(SaveKey::Written);
    }
    let info = secure_store::load_setup().ok_or_else(|| user_err(locale, Key::ErrorSetupNotFinished))?;
    let home = dirs::home_dir().ok_or_else(|| user_err(locale, Key::ErrorNoHomeFolder))?;
    let written = cli_config::save_script_key(&home, &info.worker_url, key, force).map_err(|e| {
        log::warn!("cli config write failed: {e}");
        user_err(locale, Key::ErrorCliConfigFailed)
    })?;
    Ok(match written {
        cli_config::KeyWrite::Written => SaveKey::Written,
        cli_config::KeyWrite::OtherBrain { host } => {
            log::info!("key not saved yet: config.json points at a different Brain Locker");
            SaveKey::OtherBrain { host }
        }
    })
}

/// Installs the `brain` command into the app's own folder (see
/// [`cli_install`]): with the person's npm when they have a usable one, else
/// with the private Node.js, downloaded once. The config is already written
/// by now, so a failure leaves the connection details saved and the app
/// working. The auth token is not involved at all.
#[tauri::command]
pub async fn install_cli(app: AppHandle) -> cli_install::Outcome {
    let dry_run = app.state::<SetupSession>().dry_run;
    let demo = std::env::var("BRAINLOCKER_DEMO_CLI").ok();
    if dry_run && std::env::var_os("BRAINLOCKER_DEMO_NO_NODE").is_some() && demo_cli_outcome(demo.as_deref()).is_installed() {
        simulate_runtime_download(&app, "cli").await;
    }
    install_cli_or_demo(dry_run, demo, || async {
        let emit = progress_emitter(app.clone(), "cli".to_string());
        let setup = tauri::async_runtime::spawn_blocking(cli_setup).await.ok().flatten();
        match setup {
            Some(setup) => cli_install::install(&setup, emit).await,
            None => cli_install::Outcome::Failed,
        }
    })
    .await
}

/// Everything [`cli_install::install`] depends on, from this computer.
/// Blocking: it asks the login shell what it has.
fn cli_setup() -> Option<cli_install::Setup> {
    Some(cli_install::Setup {
        home: dirs::home_dir()?,
        layout: cli_install::Layout::current()?,
        runtime_root: node_runtime::runtime_root()?,
        source: node_runtime::current_dist().map(|d| d.source()),
        client: node_runtime::http_client().ok()?,
        machine: node_runtime::Machine::current(),
        system: cli_install::system_toolchain(),
        login_path: cli_install::login_path(),
        parent_env: std::env::vars_os().collect(),
    })
}

#[tauri::command]
pub fn copy_text(text: String, app: AppHandle) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|_| user_err(locale_of(&app), Key::ErrorClipboardFailed))
}

/// The only places the webview may open: what the UI links to, nothing else.
fn may_open(url: &str) -> bool {
    // This one page exactly. A prefix would let in every repository whose name starts the same way.
    url == "https://github.com/hodylabs/brainlocker"
        || [
            "https://chatgpt.com/",
            "https://claude.ai/",
            "https://github.com/rahilp/",
            "https://community.obsidian.md/",
            "obsidian://",
            "mailto:",
        ]
        .iter()
        .any(|allowed| url.starts_with(allowed))
}

/// Opens a URL in the default browser (or the Obsidian app for `obsidian://`).
#[tauri::command]
pub fn open_external(url: String, app: AppHandle) -> Result<(), String> {
    if !may_open(&url) {
        return Err(user_err(locale_of(&app), Key::ErrorLinkNotAllowed));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| user_err(locale_of(&app), Key::ErrorOpenBrowserFailed))
}

// ── Guided integrations (extension / Obsidian / Notion) ───────────────────────

/// Obsidian's per-user config lists the user's vaults; its presence (or the
/// installed app on macOS) means Obsidian has run here. Best-effort only.
#[tauri::command]
pub fn detect_obsidian() -> bool {
    let home = dirs::home_dir().unwrap_or_default();
    #[cfg(target_os = "macos")]
    let candidates = [
        home.join("Library/Application Support/obsidian/obsidian.json"),
        std::path::PathBuf::from("/Applications/Obsidian.app"),
    ];
    #[cfg(target_os = "windows")]
    let candidates = [dirs::config_dir()
        .unwrap_or_default()
        .join("obsidian")
        .join("obsidian.json")];
    #[cfg(all(unix, not(target_os = "macos")))]
    let candidates = [home.join(".config/obsidian/obsidian.json")];
    candidates.iter().any(|p| p.exists())
}

/// Mirrors the worker's `GET /integrations` entry shape. The token is never
/// part of it — status only.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationStatus {
    pub provider: String,
    pub name: String,
    pub connected: bool,
    /// Settings-UI grouping id (knowledge / calendar / email). Used to group the
    /// desktop list the same way the dashboard groups its own.
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub last_synced_at: Option<i64>,
    #[serde(default)]
    pub item_count: Option<i64>,
}

/// Reads connection status for every integration from the user's own Worker.
#[tauri::command]
pub async fn integration_status(app: AppHandle) -> Result<Vec<IntegrationStatus>, String> {
    let (worker_url, token, locale) = settings_target(&app)?;
    if app.state::<SetupSession>().dry_run {
        let demo = |provider: &str, name: &str, category: &str, connected: bool| IntegrationStatus {
            provider: provider.into(),
            name: name.into(),
            connected,
            category: Some(category.into()),
            workspace_name: None,
            last_synced_at: None,
            item_count: None,
        };
        return Ok(vec![
            demo("notion", "Notion", "knowledge", false),
            demo("calendar-google", "Google Calendar", "calendar", true),
            demo("calendar-outlook", "Outlook Calendar", "calendar", false),
            demo("calendar-icloud", "iCloud Calendar", "calendar", false),
            demo("email-gmail", "Gmail", "email", true),
            demo("email-icloud", "iCloud Mail", "email", false),
        ]);
    }
    let worker = worker_url.trim_end_matches('/');
    let resp = reqwest::Client::new()
        .get(format!("{worker}/integrations"))
        .bearer_auth(&token)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| {
            log::warn!("integrations fetch failed: {e}");
            user_err(locale, Key::ErrorReachBrain)
        })?;
    if !resp.status().is_success() {
        return Err(i18n::t_fmt(
            locale,
            Key::ErrorBrainHttpStatus,
            &[("status", &resp.status().as_u16().to_string())],
        ));
    }
    #[derive(serde::Deserialize)]
    struct Wrapper {
        integrations: Vec<IntegrationStatus>,
    }
    let body: Wrapper = resp
        .json()
        .await
        .map_err(|_| user_err(locale, Key::ErrorBrainUnexpected))?;
    Ok(body.integrations)
}

/// Runs Notion sync to completion against a Worker. The endpoint syncs one
/// bounded batch per call and reports `remaining`, so this loops until it drains
/// (capped so a runaway can't spin forever).
async fn notion_sync(
    worker_url: &str,
    auth_token: &str,
    locale: Locale,
) -> Result<String, String> {
    let worker = worker_url.trim_end_matches('/');
    let client = reqwest::Client::new();
    let mut changed = 0i64;
    for _ in 0..30 {
        let resp = client
            .post(format!("{worker}/integrations/notion/sync"))
            .bearer_auth(auth_token)
            .timeout(std::time::Duration::from_secs(60))
            .send()
            .await
            .map_err(|e| {
                log::warn!("notion sync failed: {e}");
                user_err(locale, Key::ErrorReachBrain)
            })?;
        let ok_status = resp.status().is_success();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !ok_status || body.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            let err = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or(i18n::t(locale, Key::ErrorNotionSyncFailed));
            return Err(err.to_string());
        }
        let field = |k: &str| body.get(k).and_then(|v| v.as_i64()).unwrap_or(0);
        changed += field("created") + field("updated") + field("deleted");
        if field("remaining") <= 0 {
            break;
        }
    }
    Ok(if changed > 0 {
        i18n::t_fmt(
            locale,
            Key::ErrorNotionSynced,
            &[("count", &changed.to_string())],
        )
    } else {
        user_err(locale, Key::ErrorNotionUpToDate)
    })
}

/// Runs Notion sync to completion.
#[tauri::command]
pub async fn sync_notion(app: AppHandle) -> Result<String, String> {
    let (worker_url, token, locale) = settings_target(&app)?;
    if app.state::<SetupSession>().dry_run {
        return Ok(user_err(locale, Key::ErrorNotionUpToDate));
    }
    notion_sync(&worker_url, &token, locale).await
}

/// Opens the dashboard and drops the user straight into the Integrations panel.
/// If the dashboard is already open, just opens the panel there.
///
/// `async` on purpose: on Windows, `WebviewWindowBuilder::build` deadlocks when
/// called from a synchronous Tauri command (wry#583) — the command holds the
/// WebView2 UI thread that the new window needs to finish creating, so the app
/// goes Not Responding with an unpainted window. Menu/tray paths call the
/// window helpers from the event loop and stay sync.
#[tauri::command]
pub async fn open_dashboard_integrations(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    let locale = locale_of(&app);
    let (worker_url, token) = dashboard_credentials(&session, locale)?;
    let Some(token) = token else { return open_in_browser(&app, &worker_url) };
    windows::open_wrapper_window_integrations(&app, &worker_url, &token)
        .map_err(|_| user_err(locale, Key::OpenDashboardFailed))?;
    close_setup_windows(&app);
    Ok(())
}

/// Where the brain is, and the token that opens it from this computer: `None`
/// when it signs nobody in with one.
fn dashboard_credentials(
    session: &SetupSession,
    locale: Locale,
) -> Result<(String, Option<String>), String> {
    let tokens_off = *session.tokens_off.lock().unwrap();
    if session.dry_run {
        // No keychain read, and no connected-yet check.
        //
        // This used to call details_from_anywhere, which falls back to
        // secure_store::load_setup() when the session has no outcome — so opening
        // the settings window in demo mode raised an OS keychain password prompt.
        // That is the same class of bug as #252, and it is why the window never
        // worked in demo mode: the prompt appeared before any request was made.
        //
        // The check itself does not apply here either. In a real run it asks "is
        // this computer connected to a brain yet?"; in demo mode the local demo
        // brain *is* the brain, always present, so there is nothing to refuse.
        // The local demo brain, not `brainlocker.demo.workers.dev`: that address
        // does not resolve, so every Worker-backed screen failed with "Couldn't
        // reach your Brain Locker". Pointing at a real server on loopback means
        // settings and migration run their actual HTTP paths against real data.
        //
        // The password is asked of the brain rather than written here as a
        // literal, so it is the one the brain answers to.
        Ok((crate::demo_brain::base_url(), (!tokens_off).then(crate::demo_brain::auth_token)))
    } else {
        let info = secure_store::load_setup()
            .ok_or_else(|| user_err(locale, Key::OpenDashboardNotSetup))?;
        Ok((info.worker_url, info.auth_token.filter(|_| !tokens_off)))
    }
}

/// Opens the dashboard wrapper, closing setup/details windows on success.
pub fn open_dashboard_impl(app: &AppHandle, session: &SetupSession) -> Result<(), String> {
    let locale = locale_of(app);
    let (worker_url, token) = dashboard_credentials(session, locale)?;
    let Some(token) = token else {
        clear_pending_lost_access(session);
        return open_in_browser(app, &worker_url);
    };
    windows::open_wrapper_window(app, &worker_url, &token)
        .map_err(|_| user_err(locale, Key::OpenDashboardFailed))?;
    // Reaching the dashboard is how "Lost access?" is abandoned ("Not now" lands
    // exactly here). `app_mode` reads this flag ahead of every other mode, so
    // left set it would open that flow in place of the next thing asked for.
    //
    // `stale_password` is deliberately not cleared here. That flag records
    // something about the brain (the password this computer holds no longer
    // opens it), and walking over to the dashboard does not make it untrue. It is
    // cleared where it is actually resolved: `connect_existing`.
    clear_pending_lost_access(session);
    close_setup_windows(app);
    Ok(())
}

/// Leaves the "Lost access?" flow.
///
/// One function rather than an assignment at each exit, because the flag is read
/// by `app_mode` ahead of every other mode: an exit that forgets to clear it does
/// not fail, it silently redirects the *next* thing the user asks for.
fn clear_pending_lost_access(session: &SetupSession) {
    *session.pending_lost_access.lock().unwrap() = false;
}

fn close_setup_windows(app: &AppHandle) {
    for label in ["main", "details"] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.close();
        }
    }
}

/// IPC entry for opening the dashboard after setup ("Apri il mio Brain Locker").
///
/// Must stay `async`: a sync command runs on the WebView2 UI thread on Windows,
/// and `WebviewWindowBuilder::build` then deadlocks waiting for that same thread
/// (wry#583) — blank window, Not Responding. `open_dashboard_impl` remains sync
/// for menu/tray, which are dispatched from the event loop instead of IPC.
#[tauri::command]
pub async fn open_dashboard(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    open_dashboard_impl(&app, &session)
}

#[tauri::command]
pub fn set_locale(locale: String, app: AppHandle) -> Result<(), String> {
    let current_locale = locale_of(&app);
    let locale =
        Locale::parse(&locale).ok_or_else(|| user_err(current_locale, Key::ErrorInvalidLocale))?;
    if let Ok(config) = app.path().app_config_dir() {
        let _ = i18n::write_stored_locale(&config, locale);
    }
    if let Some(state) = app.try_state::<AppLocale>() {
        state.set(locale);
    }
    if let Some(menus) = app.try_state::<AppMenus>() {
        menus.apply_locale(&app, locale);
        menus.rebuild_tray_menu(&app).map_err(|e| e.to_string())?;
    }
    // Push the new language into an already-open dashboard window. Without this,
    // changing Language in Settings left the brain webview on the old locale
    // until the window was destroyed and recreated.
    if let Ok((worker_url, _)) = dashboard_credentials(&app.state::<SetupSession>(), locale) {
        windows::sync_brain_locale(&app, &worker_url, locale, true);
    }
    Ok(())
}

/// Opens the native Connections window. `async` so IPC creation cannot deadlock
/// WebView2 on Windows the way a sync command + `WebviewWindowBuilder::build`
/// does (wry#583); menu/tray keep calling `windows::open_details_window` sync.
#[tauri::command]
pub async fn open_details_window(app: AppHandle) {
    windows::open_details_window(&app);
}

// ── Worker update ────────────────────────────────────────────────────────────

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WorkerUpdateInfo {
    pub deployed_version: Option<String>,
    pub available_version: String,
    /// This update crosses a major version boundary (e.g. 3.7 -> 4.0), which is
    /// when a "what's new" block is worth showing.
    pub crosses_major: bool,
    /// This computer's identity is the brain's OWNER, not merely permitted to
    /// run the update (`update_prompt_is_offerable`'s legacy-Worker exception
    /// also returns true for a member on a pre-`owner`-key Worker). "What's
    /// new in 4.0" names what changed for the brain the person owns, so it is
    /// owner-only, strictly narrower than who may click the update button.
    pub is_owner: bool,
}

/// Whether this computer's identity is the brain's owner. A solo install has
/// no one else on it, so its holder is the owner by definition and no request
/// is made. A team brain asks `/team/me` via the same probe the update-offer
/// gate uses, but reads only `owner`, not the offer gate's broader
/// "owner or legacy" allowance.
async fn is_worker_update_owner(worker_url: &str, auth_token: &str) -> bool {
    if !secure_store::is_team_mode() {
        return true;
    }
    fetch_connection_role(worker_url, auth_token).await.owner
}

/// What the one authenticated request the app makes at launch found out.
enum LaunchCheck {
    /// Nothing worth interrupting the user for: up to date, unknown, offline,
    /// on a custom domain, in dry-run, or not set up.
    Nothing,
    Update(WorkerUpdateInfo),
    /// The brain refused the password this computer has stored, which means it
    /// was changed somewhere else (#235 §5). Until now this was discarded, and
    /// the user got a dashboard that silently 401ed with no route back except
    /// Disconnect.
    StalePassword,
    /// The brain refused it because it no longer signs anybody in with a token.
    /// Nobody changed a password, so nothing may say so.
    TokensOff(String),
}

/// The launch-time probe. One authenticated `GET /health`, and both facts come
/// out of it — the deployed version, and whether this computer's password still
/// opens the brain at all.
async fn launch_check(dry_run: bool) -> LaunchCheck {
    if dry_run {
        return LaunchCheck::Nothing;
    }
    let Some(info) = secure_store::load_setup() else {
        return LaunchCheck::Nothing;
    };

    // The request is made before the workers.dev check, not after.
    //
    // The custom-domain early-out exists because such a brain cannot be updated
    // from here — but it can certainly have had its password changed on another
    // computer, and its owner deserves the same screen. The cost is one GET at
    // launch for custom-domain users, who previously skipped it.
    let Some(token) = info.auth_token else {
        return LaunchCheck::TokensOff(info.worker_url);
    };
    let deployed = match crate::cf::api::worker_version(&info.worker_url, &token).await {
        Ok(version) => version,
        // The brain refused this computer's password — a password problem, not
        // a Cloudflare one. `Unauthorized` here would mean the *Cloudflare* API
        // rejected the request, which is an `Err(e)` like any other.
        Err(CfApiError::WorkerAuthRejected) => {
            return if crate::cf::api::tokens_are_off(&info.worker_url).await {
                LaunchCheck::TokensOff(info.worker_url)
            } else {
                LaunchCheck::StalePassword
            };
        }
        // Offline, or a brain having a moment. Neither is a password problem, and
        // telling someone their password changed because their wifi dropped is
        // worse than saying nothing at all.
        Err(e) => {
            log::debug!("launch health check could not reach the brain: {e}");
            return LaunchCheck::Nothing;
        }
    };

    if subdomain_of(&info.worker_url).is_none() {
        return LaunchCheck::Nothing;
    }
    let bundled = worker_bundle::manifest().product_version.clone();
    if crate::version::is_behind(deployed.as_deref(), &bundled) {
        let crosses_major = crate::version::crosses_major(deployed.as_deref(), &bundled);
        let is_owner = is_worker_update_owner(&info.worker_url, &token).await;
        LaunchCheck::Update(WorkerUpdateInfo {
            deployed_version: deployed,
            available_version: bundled,
            crosses_major,
            is_owner,
        })
    } else {
        LaunchCheck::Nothing
    }
}

/// The version a Brain Locker runs, when it says: to a token, or to anybody
/// once it signs nobody in with one.
async fn running_version(worker_url: &str, token: Option<&str>) -> Option<String> {
    if let Some(token) = token {
        if let Ok(Some(version)) = crate::cf::api::worker_version(worker_url, token).await {
            return Some(version);
        }
    }
    crate::cf::api::sign_in_answer(worker_url).await?.version
}

/// Asked right before a deploy: the window that offered it may have been open
/// since before a newer version went out.
async fn refuse_downgrade(worker_url: &str, token: Option<&str>, locale: Locale) -> Result<(), String> {
    let running = running_version(worker_url, token).await;
    if crate::version::is_ahead(running.as_deref(), &worker_bundle::manifest().product_version) {
        return Err(user_err(locale, Key::ErrorNewerThanApp));
    }
    Ok(())
}

/// What to offer once tokens are off. A version that is not told is offered
/// with no `deployed_version`: nobody can say whether it is behind.
fn update_without_token(deployed: Option<String>, bundled: &str) -> Option<WorkerUpdateInfo> {
    if deployed.is_some() && !crate::version::is_behind(deployed.as_deref(), bundled) {
        return None;
    }
    Some(WorkerUpdateInfo {
        crosses_major: crate::version::crosses_major(deployed.as_deref(), bundled),
        deployed_version: deployed,
        available_version: bundled.to_string(),
        is_owner: false,
    })
}

/// Core check, usable outside a command context (the launch-time offer). None
/// when up to date, on a custom domain, in dry-run, or not set up.
async fn compute_worker_update(dry_run: bool) -> Option<WorkerUpdateInfo> {
    match launch_check(dry_run).await {
        LaunchCheck::Update(info) => Some(info),
        LaunchCheck::TokensOff(url) if subdomain_of(&url).is_some() => {
            update_without_token(running_version(&url, None).await, &worker_bundle::manifest().product_version)
        }
        LaunchCheck::Nothing | LaunchCheck::StalePassword | LaunchCheck::TokensOff(_) => None,
    }
}

/// Checks whether the deployed Worker is behind the version this app bundles.
#[tauri::command]
pub async fn worker_update_available(
    session: State<'_, SetupSession>,
) -> Result<Option<WorkerUpdateInfo>, String> {
    Ok(compute_worker_update(session.dry_run).await)
}

/// The just-updated brain's actual trash retention, for the Done screen's
/// major-version line (UX-D.1). `None` on any failure - the caller falls back
/// to the shipped default rather than leaving the sentence half-true. Uses
/// `settings_target`, so it reads the local demo brain in dry-run the same
/// way the Advanced Settings window does.
#[tauri::command]
pub async fn worker_update_trash_retention_days(app: AppHandle) -> Option<i64> {
    let (url, token, _locale) = settings_target(&app).ok()?;
    let resp = reqwest::Client::new()
        .get(format!("{}/config", url.trim_end_matches('/')))
        .bearer_auth(&token)
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    #[derive(serde::Deserialize)]
    struct Wrapper {
        config: std::collections::HashMap<String, serde_json::Value>,
    }
    let body: Wrapper = resp.json().await.ok()?;
    body.config.get("TRASH_RETENTION_DAYS")?.as_i64()
}

/// Whether the Worker-update prompt is this user's to see.
///
/// Pure, so the rule is testable without a keychain or a network — the two
/// facts it needs are gathered by [`worker_update_is_offerable`] below.
///
/// The prompt leads to `start_worker_update`, which resolves the hosting
/// account by matching the brain's workers.dev subdomain against the signed-in
/// Cloudflare session and answers `ErrorWrongCfAccount` to anyone else. So the
/// question is not "may this person administer the brain" — a team admin may,
/// and still cannot do this — it is "does this person hold the Cloudflare
/// account the Worker is deployed into". Only `owner` answers that.
///
/// A one-person brain is exempt and asks nothing: its owner is whoever holds
/// the token, there is nobody else on it to mislead, and a Worker old enough to
/// be behind may well predate `/team/me` entirely.
///
/// A LEGACY Worker — one that answered but predates the `owner` key — is the
/// third case, and it is offered the prompt. On its own, `probe.owner` is a
/// deadlock: this app self-updates from GitHub Releases and the Worker can only
/// be updated FROM this app, so a brain deployed before the key would never be
/// offered the update that adds the key. The prompt still dead-ends at
/// `ErrorWrongCfAccount` for anyone who does not hold the hosting account, so
/// the allowance costs a member one dismissible dialog until the owner updates
/// once — and after that one update this arm is unreachable forever.
fn update_prompt_is_offerable(team_brain: bool, probe: &ConnectionRoleProbe) -> bool {
    if !team_brain {
        return true;
    }
    // Not `role == "admin"`, and not "could not tell" either. Least privilege:
    // being wrong this way costs an owner one click in the tray window; being
    // wrong the other way nags every member on every launch, forever, for an
    // action that cannot succeed.
    //
    // `legacy_worker` is the one documented exception, and it is NOT "could not
    // tell": it is a brain that answered and whose answer is missing the key.
    // A probe that failed leaves both of these false.
    probe.owner || probe.legacy_worker
}

/// The two facts [`update_prompt_is_offerable`] needs, gathered.
///
/// A solo install makes no request at all, so its launch is what it always was.
async fn worker_update_is_offerable() -> bool {
    if !secure_store::is_team_mode() {
        return true;
    }
    let Some(secure_store::SetupInfo { worker_url, auth_token: Some(token) }) =
        secure_store::load_setup()
    else {
        return false;
    };
    let probe = fetch_connection_role(&worker_url, &token).await;
    update_prompt_is_offerable(true, &probe)
}

/// Launch-time check on the brain this computer is connected to.
///
/// Two outcomes are worth interrupting for: the Worker is behind the bundled
/// version (ask, with a native dialog), or the stored password no longer opens
/// the brain (#235 §5 — show the screen that asks for the new one).
pub fn check_brain_at_launch(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let locale = locale_of(&app);
        let dry_run = app.state::<SetupSession>().dry_run;
        let update = match launch_check(dry_run).await {
            LaunchCheck::Nothing => return,
            LaunchCheck::StalePassword => {
                show_stale_password(&app);
                return;
            }
            LaunchCheck::TokensOff(worker_url) => {
                show_in_browser_instead(&app, &worker_url);
                return;
            }
            LaunchCheck::Update(update) => update,
        };
        // After the stale-password arm, deliberately: a password changed on
        // another computer is a real problem and it is the member's own to
        // fix, so that screen reaches everyone. This one does not.
        if !worker_update_is_offerable().await {
            log::info!(
                "the deployed Worker is behind, but this computer's token does not own the \
                 deployment — no update prompt"
            );
            return;
        }
        let message = i18n::t_fmt(
            locale,
            Key::WorkerUpdateMessage,
            &[("version", &update.available_version)],
        );
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .message(message)
            .title(i18n::t(locale, Key::WorkerUpdateTitle))
            .kind(tauri_plugin_dialog::MessageDialogKind::Info)
            .buttons(tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(
                i18n::t(locale, Key::AppUpdateNow).to_string(),
                i18n::t(locale, Key::AppUpdateLater).to_string(),
            ))
            .show(move |accepted| {
                let _ = tx.send(accepted);
            });
        if rx.await.unwrap_or(false) {
            *app.state::<SetupSession>().pending_worker_update.lock().unwrap() = true;
            let _ = windows::open_setup_window(&app);
        }
    });
}

/// Routes a launch that found a dead password to the screen that asks for the
/// new one.
///
/// In place of the wrapper window, not beside it. The dashboard behind it can
/// only 401, and leaving it up would mean explaining the problem through a broken
/// page — which until now was the entire experience of having your password
/// changed on another computer: a silently failing window and no route back
/// except Disconnect.
fn show_stale_password(app: &AppHandle) {
    *app.state::<SetupSession>().stale_password.lock().unwrap() = true;
    if let Some(window) = app.get_webview_window("brain") {
        let _ = window.close();
    }
    let _ = windows::open_setup_window(app);
}

/// The dashboard moves to the normal browser, where a passkey or a sign-in
/// service works; this app's window could only sign in with the token.
///
/// The details window opens before the dashboard window closes, so the app is
/// never left without a window.
pub fn show_in_browser_instead(app: &AppHandle, worker_url: &str) {
    *app.state::<SetupSession>().tokens_off.lock().unwrap() = true;
    let _ = windows::open_details_window(app);
    if let Some(window) = app.get_webview_window("brain") {
        let _ = window.close();
    }
    if let Err(e) = open_in_browser(app, worker_url) {
        log::warn!("could not open the dashboard in the browser: {e}");
    }
}

/// Puts the main window into Worker-update mode and shows it. Called from the
/// launch-time prompt and the Connection details button.
///
/// `async` so the IPC handler does not run `WebviewWindowBuilder::build` on the
/// WebView2 UI thread (wry#583).
#[tauri::command]
pub async fn begin_worker_update(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    *session.pending_worker_update.lock().unwrap() = true;
    windows::open_setup_window(&app)
        .map_err(|_| user_err(locale_of(&app), Key::ErrorOpenWindowFailed))
}

/// What the window shows after an update. `needs_rebuild`: everything works, but
/// search by meaning is off until the owner rebuilds the search data.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerUpdateOutcome {
    #[serde(flatten)]
    outcome: ProvisionOutcome,
    needs_rebuild: bool,
}

/// Runs the preserve-everything redeploy. Requires a prior `connect_cloudflare`
/// (so the session holds a Cloudflare token + account list). Resolves the
/// account that hosts the Worker by matching its workers.dev subdomain.
#[tauri::command]
pub async fn start_worker_update(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<WorkerUpdateOutcome, String> {
    let locale = locale_of(&app);
    let manifest = worker_bundle::manifest();

    let progress_app = app.clone();
    let progress = move |event: provision::StepEvent| {
        let _ = progress_app.emit("setup-progress", &event);
    };

    if session.dry_run {
        let outcome = ProvisionOutcome {
            worker_url: "https://brainlocker.demo.workers.dev".into(),
            mcp_url: "https://brainlocker.demo.workers.dev/mcp".into(),
        };
        let needs_rebuild = provision::update_worker(
            &DryRunBackend,
            manifest,
            &outcome.worker_url,
            // Not the literal "demo": an update's health poll is made with the
            // password the app already holds, or with none after a demo setup.
            // A 401 there is terminal (it means a redeploy dropped the secret).
            dashboard_credentials(&session, locale)?.1.as_deref(),
            provision::VectorizeTarget::shipped(manifest),
            progress,
        )
            .await
            .map_err(|e| {
                log::warn!("dry-run worker update failed: {e}");
                user_err(locale, Key::ErrorFriendlyRetry)
            })?;
        *session.pending_worker_update.lock().unwrap() = false;
        return Ok(WorkerUpdateOutcome { outcome, needs_rebuild });
    }

    let info = secure_store::load_setup().ok_or_else(|| user_err(locale, Key::ErrorComputerNotSetup))?;

    refuse_downgrade(&info.worker_url, info.auth_token.as_deref(), locale).await?;

    // Resolving which Cloudflare account holds this brain used to be written out
    // here as well as in `cloudflare_client_for_brain`. It now has a third caller
    // (`new_setup_code`), and three copies of "match the address's subdomain
    // against every signed-in account" is three places for #257 to come back.
    let backend = LiveBackend {
        client: cloudflare_client_for_brain(&info.worker_url, &session, locale).await?,
    };
    // A routine update stays on whatever index this build ships with. Only an
    // embedding migration moves it, and that goes through its own command.
    let needs_rebuild = provision::update_worker(
        &backend,
        manifest,
        &info.worker_url,
        info.auth_token.as_deref(),
        provision::VectorizeTarget::shipped(manifest),
        progress,
    )
        .await
        .map_err(|e| {
            log::warn!("worker update failed: {e}");
            match e {
                // Permanent, so "try again" would be a lie. Reachable only if the
                // subdomain check above is ever removed — the message is right
                // either way.
                ProvisionError::NotAWorkersDevAddress => user_err(locale, Key::ErrorCustomDomain),
                ProvisionError::SearchIndexNotReady => user_err(locale, Key::ErrorSearchIndexNotReady),
                // The updated brain refused the password this computer kept.
                // "Nothing is lost, try again" would be the one thing worse than
                // silence here: the likeliest cause is a password changed on
                // another device, and retrying an update cannot fix that.
                ProvisionError::WorkerAuthRejected => {
                    user_err(locale, Key::ErrorBrainRefusedPassword)
                }
                _ => user_err(locale, Key::ErrorFriendlyRetry),
            }
        })?;

    // The last screen says where a rebuild is done, and that depends on how it is now, not when the app started.
    if crate::cf::api::tokens_are_off(&info.worker_url).await {
        *session.tokens_off.lock().unwrap() = true;
    }
    *session.pending_worker_update.lock().unwrap() = false;
    let outcome = ProvisionOutcome {
        mcp_url: format!("{}/mcp", info.worker_url.trim_end_matches('/')),
        worker_url: info.worker_url,
    };
    Ok(WorkerUpdateOutcome { outcome, needs_rebuild })
}

// ── Lost access ──────────────────────────────────────────────────────────────

/// A new one-time setup code, and the page it is typed into.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSetupCode {
    pub code: String,
    pub setup_url: String,
}

impl NewSetupCode {
    fn at(worker_url: &str, code: String) -> Self {
        Self { code, setup_url: format!("{}/setup", worker_url.trim_end_matches('/')) }
    }
}

/// Puts the main window into the "Lost access?" flow and shows it.
///
/// `async` for the same Windows WebView2 IPC deadlock as `open_dashboard`.
#[tauri::command]
pub async fn begin_lost_access(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    *session.pending_lost_access.lock().unwrap() = true;
    windows::open_setup_window(&app)
        .map_err(|_| user_err(locale_of(&app), Key::ErrorOpenWindowFailed))
}

/// Writes a fresh `SETUP_CODE` on the Brain Locker's Worker, so its owner can
/// open `/setup` and make a new passkey.
///
/// `SETUP_CODE` and never `AUTH_TOKEN`. Changing `AUTH_TOKEN` gives nobody
/// their way back in once tokens are off, and it ends every session and
/// connection made with the old one.
///
/// A failure is harmless whichever side of the write it is on: a code nobody
/// saw opens nothing for anybody, and trying again writes another.
#[tauri::command]
pub async fn new_setup_code(
    address: String,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<NewSetupCode, String> {
    let locale = locale_of(&app);
    if session.dry_run {
        return demo_setup_code(&session, locale).await;
    }
    // Refuses http, like every address typed into this app.
    let worker_url = normalize_worker_url(&address, locale)?;
    let script = crate::worker_url::script_of(&worker_url)
        .ok_or_else(|| user_err(locale, Key::ErrorSetupCodeCustomDomain))?;
    confirm_target_is_a_brain(&worker_url, &session, locale).await?;
    // Before anything is written: on a Worker from before the setup page, the
    // code would be saved and open nothing.
    match crate::cf::api::has_setup_page(&worker_url).await {
        Ok(true) => {}
        Ok(false) => return Err(user_err(locale, Key::ErrorSetupPageMissing)),
        Err(e) => {
            log::warn!("could not ask for the setup page: {e}");
            return Err(user_err(locale, Key::ErrorReachBrain));
        }
    }
    let client = cloudflare_client_for_brain(&worker_url, &session, locale).await?;
    let made = save_setup_code(&LiveBackend { client }, &script, &worker_url, locale).await?;
    // Somebody is about to see this one, so no setup may deploy over it any more.
    session.created_resources.lock().unwrap().clear();
    Ok(made)
}

/// The demo half of [`new_setup_code`]: the same write against the demo
/// backend, and no secure storage. The stand-in address names the script,
/// because loopback has none.
async fn demo_setup_code(session: &SetupSession, locale: Locale) -> Result<NewSetupCode, String> {
    let (demo_url, _) = dashboard_credentials(session, locale)?;
    save_setup_code(&DryRunBackend, "brainlocker", &demo_url, locale).await
}

/// The write itself. The code goes into the request and back to the one screen
/// that shows it: not into the address, and not into the log.
async fn save_setup_code<B: provision::Backend>(
    backend: &B,
    script: &str,
    worker_url: &str,
    locale: Locale,
) -> Result<NewSetupCode, String> {
    let code = setup_code::generate();
    backend.put_secret(script, "SETUP_CODE", &code).await.map_err(|e| {
        log::warn!("could not save a setup code: {}", for_log(&e));
        user_err(
            locale,
            match e {
                CfApiError::Unauthorized => Key::ErrorCfSignInExpired,
                _ => Key::ErrorSetupCodeNotSaved,
            },
        )
    })?;
    Ok(NewSetupCode::at(worker_url, code))
}

/// Opens the setup page in the normal browser, where passkeys work. Takes the
/// address of the Brain Locker and adds the path itself, so this cannot be
/// used to open anything else on it.
#[tauri::command]
pub fn open_setup_page(
    address: String,
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    let locale = locale_of(&app);
    let base = if session.dry_run {
        dashboard_credentials(&session, locale)?.0
    } else {
        normalize_worker_url(&address, locale)?
    };
    open_in_browser(&app, &format!("{}/setup", base.trim_end_matches('/')))
}

/// The person's normal browser, never one of this app's own windows.
fn open_in_browser(app: &AppHandle, url: &str) -> Result<(), String> {
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| user_err(locale_of(app), Key::ErrorOpenBrowserFailed))
}

/// How much of a failure a log line is allowed to carry.
///
/// `CfApiError::Http` holds up to 600 characters of whatever Cloudflare returned
/// when the body would not parse, and `{e}` on a `ProvisionError` renders all of
/// it. A failed write is exactly the moment a user is likeliest to be asked
/// for their log, so one failure pasting most of an edge error page — request
/// ids, ray ids, whatever else the response echoed — into it is both unreadable
/// and more than they meant to share.
const LOG_DETAIL_MAX: usize = 160;

/// Trims a diagnostic to [`LOG_DETAIL_MAX`] characters, on a character boundary,
/// and says how much it dropped so a truncated line is never mistaken for the
/// whole story.
fn for_log(detail: impl std::fmt::Display) -> String {
    let text = detail.to_string();
    match text.char_indices().nth(LOG_DETAIL_MAX) {
        None => text,
        Some((cut, _)) => {
            let dropped = text.chars().count() - LOG_DETAIL_MAX;
            format!("{}… (+{dropped} more characters)", &text[..cut])
        }
    }
}

/// Every Vectorize index name a brain built by this app could legitimately be
/// bound to.
///
/// Not only the current one: a locker that has not been rebuilt since the search
/// model changed is still on an older name, and must not be told it is not one.
fn brain_index_names() -> Vec<String> {
    crate::migration::known_index_names(&worker_bundle::manifest().vectorize_base_name)
}

/// Confirms the Worker at `worker_url` really is a Brain Locker, from its
/// Cloudflare bindings rather than from anything it says over HTTP.
///
/// This is the #247 rule, and "Lost access?" needs it more sharply than
/// discovery did. The user can type an address there, and the Cloudflare account
/// match cannot catch a typo that lands on a *different Worker of their own*:
/// that script is in the right account, so the only thing left to check is what
/// it is. Getting it wrong would write a secret onto an unrelated Worker.
///
/// Bindings and not a probe, for the reason `cf/discover.rs` sets out at length:
/// a Worker authors every byte of its own HTTP responses and can forge whatever
/// a probe looks for, but it cannot forge account state.
async fn confirm_target_is_a_brain(
    worker_url: &str,
    session: &SetupSession,
    locale: Locale,
) -> Result<(), String> {
    use provision::Backend;

    let script = crate::worker_url::script_of(worker_url)
        .ok_or_else(|| user_err(locale, Key::ErrorCustomDomain))?;

    let bindings = if session.dry_run {
        DryRunBackend.get_script_bindings(&script).await
    } else {
        cloudflare_client_for_brain(worker_url, session, locale)
            .await?
            .get_script_bindings(&script)
            .await
    }
    .map_err(|e| {
        // A script that does not exist answers the same way as one that cannot
        // be read. Both mean "there is no brain of yours at that address", which
        // is what the user needs to know and can act on.
        log::warn!("could not read the bindings for {script}: {e}");
        user_err(locale, Key::ErrorNotABrain)
    })?;

    bindings_are_a_brains(&bindings, locale)
}

/// The #247 decision itself, over bindings that have already been read.
///
/// Split from the fetch above so a test can drive the refusal: every backend
/// reachable from a test answers `get_script_bindings` with a brain's bindings.
fn bindings_are_a_brains(bindings: &[serde_json::Value], locale: Locale) -> Result<(), String> {
    discover::bindings_look_like_a_brain(bindings, &brain_index_names())
        .then_some(())
        .ok_or_else(|| user_err(locale, Key::ErrorNotABrain))
}

/// Revokes every access an AI tool was granted through `/oauth/authorize`.
///
/// Those tools hold access of their own, validated against KV, so nothing else
/// this app does closes it.
///
/// The Worker's `{ ok, revoked, failed }` is passed straight through: `failed` is
/// the case this control exists for, and summarising it away would hide a tool
/// that kept its access.
#[tauri::command]
pub async fn disconnect_ai_tools(app: AppHandle) -> Result<serde_json::Value, String> {
    let (worker_url, token, locale) = settings_target(&app)?;
    revoke_all_tools(&worker_url, &token, locale).await
}

/// The request [`disconnect_ai_tools`] makes, split out so it can be driven by a
/// test — the command takes an `AppHandle`, which no unit test can construct, and
/// this is the whole of what it does.
///
/// `bearer_auth` is not decoration. `/oauth/revoke-all` is guarded like every
/// other route on the brain, so without the brain's password the Worker answers
/// 401 and the button reports a failure for a door it never asked to close. It
/// fails safe, which is why it had no test and why it is the last thing here
/// nothing was watching.
async fn revoke_all_tools(
    worker_url: &str,
    token: &str,
    locale: Locale,
) -> Result<serde_json::Value, String> {
    let resp = reqwest::Client::new()
        .post(format!("{}/oauth/revoke-all", worker_url.trim_end_matches('/')))
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| {
            log::warn!("revoke-all failed: {e}");
            user_err(locale, Key::ErrorReachBrain)
        })?;
    if !resp.status().is_success() {
        return Err(i18n::t_fmt(
            locale,
            Key::ErrorBrainHttpStatus,
            &[("status", &resp.status().as_u16().to_string())],
        ));
    }
    resp.json()
        .await
        .map_err(|_| user_err(locale, Key::ErrorBrainUnexpected))
}

/// Signs this computer out: forgets the saved address + password and returns
/// to the setup flow. The Brain Locker itself (and every other device) is
/// untouched. Confirmation happens in the UI before this is invoked.
///
/// `async` because `perform_logout` may open the setup window via
/// `WebviewWindowBuilder::build` when `main` is gone (wry#583).
#[tauri::command]
pub async fn logout(app: AppHandle, session: State<'_, SetupSession>) -> Result<(), String> {
    session.reset();
    perform_logout(&app);
    Ok(())
}

/// Shared by the `logout` command and the app-menu item (which confirms via a
/// native dialog and has no `State` handle).
pub fn perform_logout(app: &AppHandle) {
    secure_store::clear_setup();
    if let Some(session) = app.try_state::<SetupSession>() {
        session.reset();
    }
    // The wrapper injected the dashboard session into the webview's
    // localStorage — wipe that store too, then close wrapper windows.
    if let Some(w) = app.get_webview_window("brain") {
        let _ = w.clear_all_browsing_data();
        let _ = w.close();
    }
    if let Some(w) = app.get_webview_window("details") {
        let _ = w.close();
    }
    let _ = windows::open_setup_window(app);
}

// ── Advanced Settings (#246) ───────────────────────────────────────────────────
//
// Every mutating command returns the freshly re-read view rather than echoing
// what was requested. The Worker clamps and invariant-checks at resolve time,
// so what it stored may differ from what was asked for — rendering from the
// request would show the user a state their brain is not actually in.

/// Resolves the brain to talk to, going through the same session-aware helper
/// the dashboard commands use.
///
/// Deliberately NOT `secure_store::load_setup()` directly: that ignores
/// dry-run, so it both breaks demoing the panel on a configured machine and
/// raises a Keychain prompt for a value dry-run would discard — the bug fixed
/// for launch in #252, which is easy to reintroduce one command at a time.
/// Resolves the Cloudflare account that holds this brain, refreshing the sign-in
/// if it aged out.
///
/// Shared by the worker update and the embedding migration: both need to act on
/// the account the brain actually lives in, matched by the subdomain in its
/// stored address rather than assumed.
async fn cloudflare_client_for_brain(
    worker_url: &str,
    session: &SetupSession,
    locale: Locale,
) -> Result<CfClient, String> {
    let expected_sub = crate::worker_url::subdomain_of(worker_url)
        .ok_or_else(|| user_err(locale, Key::ErrorCustomDomain))?;

    let mut tokens = session
        .tokens
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| user_err(locale, Key::ErrorCfSignInFirst))?;
    if tokens.expires_at <= std::time::Instant::now() {
        tokens = oauth::refresh(&tokens).await.map_err(|e| {
            log::warn!("token refresh failed: {e}");
            user_err(locale, Key::ErrorCfSignInExpired)
        })?;
        *session.tokens.lock().unwrap() = Some(tokens.clone());
    }

    let accounts = session.accounts.lock().unwrap().clone();
    for account in &accounts {
        let client = CfClient::new(tokens.access_token.clone(), account.id.clone());
        if let Ok(Some(sub)) = client.get_account_subdomain().await {
            if sub == expected_sub {
                return Ok(client);
            }
        }
    }
    Err(user_err(locale, Key::ErrorWrongCfAccount))
}

/// Whether a rebuild is due and what it would involve. Shown before anything is
/// created.
#[tauri::command]
pub async fn migration_estimate(
    app: AppHandle,
) -> Result<crate::migration::MigrationEstimate, String> {
    let (url, token, locale) = settings_target(&app)?;
    let manifest = worker_bundle::manifest();
    crate::migration::fetch_estimate(&url, &token, manifest.vectorize_dimensions, locale).await
}

/// Where an interrupted rebuild got to, so the app can offer to resume rather
/// than start again.
#[tauri::command]
pub async fn migration_status(app: AppHandle) -> Result<serde_json::Value, String> {
    let (url, token, locale) = settings_target(&app)?;
    crate::migration::fetch_status(&url, &token, locale).await
}

/// Moves the brain onto this build's search model: create the index it will use,
/// redeploy the binding at it, then record the model.
///
/// Nothing is destroyed here. The previous index is left in place and populated,
/// so every failure before [`finish_embedding_migration`] can be retried.
///
/// The order matters. The config write happens *after* the redeploy, because
/// config lives in KV and takes effect on the very next request: writing it first
/// would leave the Worker embedding at the new size against the old index, which
/// fails every capture on upsert. Reversing them narrows that window to the gap
/// between a successful deploy and one KV write. It cannot be closed entirely
/// without the dual-binding scheme #248 defers, and the rebuild that follows
/// leaves recall incomplete anyway — which the UI says plainly.
#[tauri::command]
pub async fn begin_embedding_migration(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    let locale = locale_of(&app);
    let manifest = worker_bundle::manifest();

    let model = crate::migration::SEARCH_MODEL;
    let target_index = &manifest.vectorize_name;
    let dimensions = manifest.vectorize_dimensions;

    let (worker_url, auth_token, _) = settings_target(&app)?;

    let progress_app = app.clone();
    let progress = move |event: provision::StepEvent| {
        let _ = progress_app.emit("setup-progress", &event);
    };

    if session.dry_run {
        // What the demo brain is on NOW, before the switch, for the same reason the
        // live path reads the script binding first: afterwards it reports the new
        // index as current.
        let current_index = demo_index(&worker_url, &auth_token, locale).await?;

        // The demo brain runs on a loopback address, which has no script or
        // subdomain to derive — `update_worker` would refuse it before doing
        // anything. The `.demo.workers.dev` stand-in exercises the same code path,
        // and `DryRunBackend::health_ok` resolves it back to the brain on
        // loopback, so the health poll is a real request against a real server
        // while the deploy stays a no-op.
        provision::update_worker(
            &DryRunBackend,
            manifest,
            "https://brainlocker.demo.workers.dev",
            // The live password, for the same reason as `start_worker_update`'s
            // dry-run branch: the health poll is authenticated.
            Some(&auth_token),
            provision::VectorizeTarget { name: target_index, dimensions, keep_live_index: false },
            progress,
        )
        .await
        .map_err(|e| {
            log::warn!("dry-run migration redeploy failed: {e}");
            user_err(locale, Key::ErrorFriendlyRetry)
        })?;
        // In the same order as the live path below, so demo mode actually moves
        // the model. Without this the demo rebuild runs at the old model, the
        // old index stays "live", and the final free-up step is unreachable —
        // which would leave the most consequential screen untested.
        crate::migration::patch_embedding_model(&worker_url, &auth_token, model, locale).await?;
        // In memory, never the keychain — see demo_previous_index.
        if current_index != target_index {
            *session.demo_previous_index.lock().unwrap() = Some(current_index.to_string());
        }
        return crate::migration::reset(&worker_url, &auth_token, locale).await;
    }

    // Tokens may have been turned off since this window opened. The redeploy would still go through on the
    // Cloudflare sign-in, and then the model could not be saved nor the rebuild started.
    if crate::cf::api::tokens_are_off(&worker_url).await {
        *session.tokens_off.lock().unwrap() = true;
        return Err(user_err(locale, Key::ErrorTokensOff));
    }
    refuse_downgrade(&worker_url, Some(&auth_token), locale).await?;
    let client = cloudflare_client_for_brain(&worker_url, &session, locale).await?;

    // What the brain reads right now, taken from the live binding rather than
    // derived from an assumed size. Recorded BEFORE the switch, because
    // afterwards the brain reports the new index as current and this name is the
    // only thing that identifies what may later be freed. Written first so it
    // survives a redeploy that fails half-way.
    if let Some(script) = crate::worker_url::script_of(&worker_url) {
        if let Ok(bindings) = client.get_script_bindings(&script).await {
            if let Some(current) = provision::binding_field(&bindings, "vectorize", "index_name") {
                if current != target_index {
                    if let Err(e) = secure_store::save_previous_index(current) {
                        log::warn!("could not record the outgoing index: {e}");
                    }
                }
            }
        }
    }

    let backend = LiveBackend { client };

    // Creating the index is idempotent and non-destructive, and update_worker
    // creates the target if it is missing — so a retry after a failed deploy
    // costs nothing.
    provision::update_worker(
        &backend,
        manifest,
        &worker_url,
        Some(&auth_token),
        provision::VectorizeTarget { name: target_index, dimensions, keep_live_index: false },
        progress,
    )
    .await
    .map_err(|e| {
        log::warn!("migration redeploy failed: {e}");
        match e {
            ProvisionError::NotAWorkersDevAddress => user_err(locale, Key::ErrorCustomDomain),
            ProvisionError::SearchIndexNotReady => user_err(locale, Key::ErrorSearchIndexNotReady),
            _ => user_err(locale, Key::ErrorFriendlyRetry),
        }
    })?;

    // Past this point the brain is already reading the new index, so a failure is
    // not "nothing happened". Search stays incomplete until the rebuild runs, and
    // the message has to say so — retrying is safe and idempotent, but walking
    // away is not.
    let half_switched = |_e: String| user_err(locale, Key::ErrorMigrationHalfSwitched);

    crate::migration::patch_embedding_model(&worker_url, &auth_token, model, locale)
        .await
        .map_err(half_switched)?;

    // Any ledger from a previous target is meaningless against this one.
    crate::migration::reset(&worker_url, &auth_token, locale)
        .await
        .map_err(half_switched)
}

/// The index the demo brain is on. It has no Cloudflare binding to read, so this
/// follows from what it reports; the live paths never derive a name.
async fn demo_index(
    worker_url: &str,
    auth_token: &str,
    locale: Locale,
) -> Result<&'static str, String> {
    let manifest = worker_bundle::manifest();
    let estimate = crate::migration::fetch_estimate(
        worker_url,
        auth_token,
        manifest.vectorize_dimensions,
        locale,
    )
    .await?;
    Ok(crate::migration::index_name_for(manifest, estimate.up_to_date))
}

/// Abandons an unfinished rebuild so the next one starts from the beginning.
///
/// The escape hatch for a rebuild that keeps stalling on the same entry: without
/// it, a user whose cursor sits on a permanently failing memory has no way out.
/// Rebuilding is idempotent, so this costs model calls and cannot corrupt
/// anything.
#[tauri::command]
pub async fn migration_reset(app: AppHandle) -> Result<(), String> {
    let (url, token, locale) = settings_target(&app)?;
    crate::migration::reset(&url, &token, locale).await
}

/// One re-embed batch. The window loops on this until `done`, and stops if
/// `stalled` — the day's model allowance is spent and the cursor is kept.
#[tauri::command]
pub async fn migration_step(app: AppHandle) -> Result<crate::migration::BatchProgress, String> {
    let (url, token, locale) = settings_target(&app)?;
    crate::migration::run_batch(&url, &token, locale).await
}

/// Whether an index is left over from a migration, and can be freed.
///
/// The window asks this rather than tracking sizes itself: the name comes from
/// what Cloudflare reported as bound before the switch, so nothing is derived
/// from an assumed dimension count and nothing lives in browser storage that a
/// reset could lose.
#[tauri::command]
pub fn outstanding_old_index(session: State<'_, SetupSession>) -> Option<String> {
    previous_index_for(&session)
}

/// Split out of the command so it can be tested: a Tauri `State` cannot be
/// constructed in a unit test, and the property that matters here — that demo
/// mode performs no keychain read — is only observable by calling it.
fn previous_index_for(session: &SetupSession) -> Option<String> {
    if session.dry_run {
        // Checked before the keychain read, exactly as get_app_state does: a read
        // here raises an OS password prompt on unsigned dev builds, and demo mode
        // must never do that.
        return session.demo_previous_index.lock().unwrap().clone();
    }
    secure_store::load_previous_index()
}

/// Whether `old_index` may be deleted, given the index the brain is bound to.
/// Not knowing what is bound is a refusal.
fn may_free(old_index: &str, bound: Option<&str>) -> Result<(), Key> {
    match bound {
        None => Err(Key::ErrorFriendlyRetry),
        Some(live) if live == old_index => Err(Key::ErrorCannotDeleteLiveIndex),
        Some(_) => Ok(()),
    }
}

/// Deletes the superseded index. The one irreversible step, so the window
/// confirms it separately and only after a rebuild has finished.
///
/// Takes no argument on purpose. An earlier shape had the window pass the size it
/// thought it was moving from, which put the name of something irreversibly
/// deletable in the hands of browser storage.
#[tauri::command]
pub async fn finish_embedding_migration(
    app: AppHandle,
    session: State<'_, SetupSession>,
) -> Result<(), String> {
    let locale = locale_of(&app);
    let (worker_url, auth_token, _) = settings_target(&app)?;

    let old_index = if session.dry_run {
        session.demo_previous_index.lock().unwrap().clone()
    } else {
        secure_store::load_previous_index()
    }
    .ok_or_else(|| user_err(locale, Key::ErrorNoOldIndexToFree))?;

    // Through the Backend trait rather than the client directly, so demo mode
    // exercises the same code path instead of returning early past it.
    use provision::Backend;
    let failed = |e: CfApiError| {
        log::warn!("could not free the old index: {e}");
        user_err(locale, Key::ErrorFriendlyRetry)
    };

    // Refuse to delete the index the brain is reading. The recorded name is
    // trustworthy, but a redeploy could have been rolled back since, and the cost
    // of being wrong here is unrecoverable. So the live index is the one
    // Cloudflare reports as bound, and not being able to read it is a refusal.
    if session.dry_run {
        may_free(&old_index, Some(demo_index(&worker_url, &auth_token, locale).await?))
            .map_err(|key| user_err(locale, key))?;
        DryRunBackend
            .delete_vectorize(&old_index)
            .await
            .map_err(failed)?;
    } else {
        let script = crate::worker_url::script_of(&worker_url)
            .ok_or_else(|| user_err(locale, Key::ErrorCustomDomain))?;
        let backend = LiveBackend {
            client: cloudflare_client_for_brain(&worker_url, &session, locale).await?,
        };
        let bindings = backend.get_script_bindings(&script).await.map_err(failed)?;
        may_free(&old_index, provision::binding_field(&bindings, "vectorize", "index_name"))
            .map_err(|key| user_err(locale, key))?;
        backend.delete_vectorize(&old_index).await.map_err(failed)?;
    }

    // Only after the delete succeeded. Clearing it first would silently orphan
    // the index with nothing left pointing at it.
    if session.dry_run {
        *session.demo_previous_index.lock().unwrap() = None;
    } else {
        secure_store::clear_previous_index();
    }
    Ok(())
}

/// The brain and its token, for everything that cannot be done without one. With
/// tokens off this is the single place that says where to go instead, so the
/// menu, the tray and every window say the same sentence.
fn settings_target(app: &AppHandle) -> Result<(String, String, Locale), String> {
    let locale = locale_of(app);
    let session = app.state::<SetupSession>();
    let (url, token) = dashboard_credentials(&session, locale)?;
    let token = token.ok_or_else(|| user_err(locale, Key::ErrorTokensOff))?;
    Ok((url, token, locale))
}

/// What `GET /team/me` says about the token this machine is set up with.
///
/// Two fields and no verdict: the rules that turn this into a role live in
/// `installer/src/connection-role.ts`, in one place, so the setup flow and the
/// Connection details window cannot drift apart about the same person.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct ConnectionRoleProbe {
    /// `profile.role` — "admin" or "member", or absent if it could not be read.
    pub role: Option<String>,
    /// `profile.owner` — true only for the identity holding this deployment's
    /// AUTH_TOKEN. `role` cannot say this: src/lib/tenancy.ts hashes AUTH_TOKEN
    /// into a users row with role 'admin', so the owner and a promoted
    /// colleague are the same value there.
    pub owner: bool,
    /// Whether `/team/me` answered with a profile that carried NO `owner` key —
    /// a Worker deployed before the key existed, positively identified as such.
    ///
    /// Not the same fact as `owner: false`, and not the same fact as a probe
    /// that failed. It licenses exactly one thing, the Worker update, because
    /// that update is the only way OUT of this state; see
    /// [`update_prompt_is_offerable`].
    #[serde(rename = "legacyWorker")]
    pub legacy_worker: bool,
}

/// How long to wait before answering without the brain.
///
/// Shorter than `migration::TIMEOUT` on purpose: this one runs while a window
/// is drawing itself, and the answer it is waiting for only decides which of
/// two paragraphs to show.
const ROLE_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

/// Asks the brain who is holding this token. **Never fails.**
///
/// Every way of not getting an answer — a Worker too old to serve the route, a
/// 401 from a revoked token, an unreachable brain, a body that will not parse —
/// returns the default, which `roleFromProbe` reads as "member". Returning a
/// `Result` here would push that decision onto every caller, and the one thing
/// this must not do is claim more than it knows: over-claiming is the sentence
/// the whole change exists to delete.
///
/// Split out from the command so a test can drive it — the command takes an
/// `AppHandle` and nothing in this crate can build one.
pub async fn fetch_connection_role(worker_url: &str, auth_token: &str) -> ConnectionRoleProbe {
    let none = ConnectionRoleProbe::default();
    let url = format!("{}/team/me", worker_url.trim_end_matches('/'));
    let resp = match reqwest::Client::new()
        .get(url)
        .bearer_auth(auth_token)
        .timeout(ROLE_PROBE_TIMEOUT)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            log::warn!("/team/me answered {} — claiming nothing about this token", r.status());
            return none;
        }
        Err(e) => {
            log::warn!("could not ask who holds this token: {e}");
            return none;
        }
    };
    let body: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            log::warn!("/team/me was not the expected shape: {e}");
            return none;
        }
    };
    role_probe_from_body(&body)
}

/// The parse, split from the request so a test can hand it a body no brain this
/// app talks to would send.
///
/// A 200 is not a promise about shape. `as_bool() == Some(true)` rather than
/// truthiness: a body carrying `owner: "yes"` or `owner: 1` is unexpected, and
/// an unexpected body must not promote anyone. Same for `role`, which is only
/// taken when it is genuinely a string.
/// The absent `owner` key is read separately from an unreadable one. A body
/// carrying `owner: "yes"` has the key and cannot be trusted, so it claims
/// nothing at all; a body with no `owner` key AND a role it did manage to state
/// is a Worker from before the key existed, which is a different fact and the
/// one that opens the update.
fn role_probe_from_body(body: &serde_json::Value) -> ConnectionRoleProbe {
    let profile = body.get("profile").filter(|p| p.is_object());
    let role = profile
        .and_then(|p| p.get("role"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    ConnectionRoleProbe {
        legacy_worker: role.is_some()
            && profile.is_some_and(|p| p.get("owner").is_none()),
        owner: body["profile"]["owner"].as_bool() == Some(true),
        role,
    }
}

/// The Connection details window asking who it is rendering for.
///
/// The webview never handles the token — it stays in this process — so this is
/// the only way that window can know, and until it existed the window said
/// "You're signed in as this brain's owner-admin" to every member who opened it.
///
/// Only ever called on a brain this machine recorded as a team brain; a solo
/// install makes no request at all.
#[tauri::command]
pub async fn connection_role(app: AppHandle) -> Result<ConnectionRoleProbe, String> {
    let (url, token, _locale) = settings_target(&app)?;
    Ok(fetch_connection_role(&url, &token).await)
}

#[tauri::command]
pub async fn get_brain_settings(app: AppHandle) -> Result<crate::settings::SettingsView, String> {
    let (url, token, locale) = settings_target(&app)?;
    crate::settings::fetch_settings(&url, &token, locale).await
}

/// Commits staged changes from the Advanced Settings window.
///
/// Replaces the earlier save-on-change commands: settings that alter how recall
/// behaves should not be written the instant a radio is clicked, because a
/// mis-click silently retunes the user's brain with no way back.
#[tauri::command]
pub async fn save_brain_settings(
    app: AppHandle,
    levels: Vec<(String, String)>,
    resets: Vec<String>,
    model: Option<String>,
    insight_model: Option<String>,
) -> Result<crate::settings::SettingsView, String> {
    let (url, token, locale) = settings_target(&app)?;
    crate::settings::apply_settings(&url, &token, &levels, &resets, model, insight_model, locale).await?;
    crate::settings::fetch_settings(&url, &token, locale).await
}

/// Opens Advanced Settings. `async` for the same Windows WebView2 IPC deadlock
/// as `open_dashboard` (wry#583); menu/tray call `windows::open_settings_window`
/// sync from the event loop.
#[tauri::command]
pub async fn open_settings_window(app: AppHandle) {
    crate::windows::open_settings_window(&app);
}

#[cfg(test)]
mod tests {
    use super::{
        app_mode, bindings_are_a_brains, brain_index_names, clear_pending_lost_access,
        cloudflare_client_for_brain, confirm_target_is_a_brain, credential_error,
        dashboard_credentials, demo_index, demo_setup_code, existing_brain_error,
        fetch_connection_role, for_log, may_free, normalize_worker_url,
        previous_index_for, provisioning_failed_error, refuse_downgrade, resource_conflict_error, revoke_all_tools,
        role_probe_from_body, update_prompt_is_offerable, update_without_token, ConnectExistingError,
        ConnectionRoleProbe, FreshSetup, NewSetupCode, ProvisioningErrorPayload, SetupSession,
        StartProvisioningError,
        LOG_DETAIL_MAX,
    };
    use crate::cf::oauth::Tokens;
    use crate::cf::provision::ProvisionOutcome;
    use crate::cf::types::Account;
    use crate::i18n::{self, Key, Locale};

    /// The body of a top-level `fn`, read from the source *above* the test module.
    ///
    /// Both halves of that sentence are load-bearing, and both were learned by
    /// this repo the expensive way. Reading only the code means a guard can never
    /// be satisfied by the assertion text written to describe it — that has
    /// silently disabled four guards here so far, including one that passed with
    /// the thing it was guarding deleted. And every anchor is `expect`ed rather
    /// than defaulted to "the rest of the file": a scan that fails open finds
    /// whatever it is looking for and reports success.
    fn fn_body<'a>(src: &'a str, signature: &str) -> &'a str {
        let code = &src[..src
            .find("\n#[cfg(test)]\nmod tests {")
            .expect("the test module is the boundary of the scannable source")];
        let start = code
            .find(signature)
            .unwrap_or_else(|| panic!("`{signature}` is not in this file any more"));
        let body = &code[start..];
        let end = body
            .find("\n}\n")
            .unwrap_or_else(|| panic!("`{signature}` has no closing brace in column zero"));
        &body[..end]
    }

    /// Where `needle` appears in `body`, or a failure naming what was being
    /// looked for. Never `unwrap_or(0)`: a missing anchor that sorts first
    /// satisfies every ordering assertion made about it.
    fn at(body: &str, needle: &str) -> usize {
        body.find(needle)
            .unwrap_or_else(|| panic!("`{needle}` is gone from the function this test guards"))
    }

    /// How many keychain reads `run` performed, or `None` when another test
    /// reset the counter mid-sample and the answer is unknowable.
    ///
    /// The counter is process-global and the suite runs in parallel, so a single
    /// sample can pick up someone else's access — or, if they reset in between,
    /// go backwards. The old form of this subtracted regardless, which underflows
    /// on a decrease (a panic in debug) and, with `saturating_sub`, reports the
    /// false zero that would make this whole check pass while the bug was live.
    fn keychain_reads_during(run: impl FnOnce()) -> Option<usize> {
        let before = crate::secure_store::probe::reads();
        run();
        let after = crate::secure_store::probe::reads();
        after.checked_sub(before)
    }

    /// Asserts `run` never touches the keychain, sampling to survive the suite.
    ///
    /// A sample that caught another test's read proves nothing either way — but a
    /// path that reads the keychain contaminates *every* sample, so one clean
    /// sample is the proof and repeated dirty ones are the failure.
    fn assert_never_reads_the_keychain(what: &str, mut run: impl FnMut()) {
        // Reset once, outside the sampling loop: the counter is a `usize` that
        // nothing else zeroes, and every reader here tolerates a decrease.
        crate::secure_store::probe::reset();
        let mut dirty = Vec::new();
        let mut inconclusive = 0;
        for _ in 0..8 {
            match keychain_reads_during(&mut run) {
                Some(0) => return,
                Some(n) => dirty.push(n),
                None => inconclusive += 1,
            }
        }
        panic!(
            "no sample of {what} came back clean (reads: {dirty:?}, {inconclusive} \
             inconclusive) — a keychain read here is the OS password prompt users \
             see, raised before the setup UI's first paint"
        );
    }

    #[test]
    fn normalizes_pasted_addresses() {
        for input in [
            "https://brainlocker.demo.workers.dev",
            "brainlocker.demo.workers.dev",
            "https://brainlocker.demo.workers.dev/",
            "  brainlocker.demo.workers.dev/mcp  ",
            "https://brainlocker.demo.workers.dev/graph?tab=all",
        ] {
            assert_eq!(
                normalize_worker_url(input, Locale::En).unwrap(),
                "https://brainlocker.demo.workers.dev",
                "input: {input:?}"
            );
        }
    }

    #[test]
    fn rejects_garbage_urls() {
        for input in ["", "not a url", "ftp://bad.scheme"] {
            assert!(normalize_worker_url(input, Locale::En).is_err(), "input: {input:?}");
        }
    }

    #[test]
    fn rejects_http_with_the_scheme_specific_error() {
        for input in [
            "http://brainlocker.demo.workers.dev",
            "HTTP://brainlocker.demo.workers.dev/mcp",
            "http://localhost:8787/mcp",
        ] {
            assert_eq!(
                normalize_worker_url(input, Locale::En).unwrap_err(),
                i18n::t(Locale::En, Key::ErrorNeedsHttps),
                "input: {input:?}"
            );
        }
    }

    #[test]
    fn provisioning_errors_have_stable_machine_readable_shapes() {
        let existing = serde_json::to_value(existing_brain_error(
            Locale::En,
            "https://brainlocker.example.workers.dev".into(),
        ))
        .unwrap();
        assert_eq!(existing["kind"], "existingBrainFound");
        assert_eq!(existing["errorKey"], "GuardExistingBrain");
        assert_eq!(
            existing["url"],
            "https://brainlocker.example.workers.dev"
        );
        assert!(existing["message"].is_string());

        let conflict = serde_json::to_value(resource_conflict_error(
            Locale::En,
            crate::cf::provision::ResourceKind::MemoryStorage,
        ))
        .unwrap();
        assert_eq!(conflict["kind"], "resourceNameConflict");
        assert_eq!(conflict["errorKey"], "GuardNameConflict");
        assert_eq!(conflict["resourceKind"], "memoryStorage");
        assert!(conflict["message"].is_string());

        let failed = serde_json::to_value(provisioning_failed_error(Locale::En)).unwrap();
        assert_eq!(failed["kind"], "provisioningFailed");
        assert_eq!(failed["errorKey"], "ErrorProvisioningDetail");
        assert!(failed["message"].is_string());
        assert!(failed.get("detail").is_none());

        // Precondition/auth failures retain the command's pre-existing string
        // payload, so introducing the structured variants is not a global break.
        assert_eq!(
            serde_json::to_value(StartProvisioningError::Message("plain".into())).unwrap(),
            "plain"
        );

        let _shape_is_public: Option<ProvisioningErrorPayload> = None;
    }

    #[test]
    fn connect_existing_credential_errors_have_stable_machine_readable_shapes() {
        for (locale, key, expected_error_key) in [
            (Locale::En, Key::ErrorEmptyPassword, "ErrorEmptyPassword"),
            (Locale::En, Key::ErrorWrongPassword, "ErrorWrongPassword"),
            (Locale::It, Key::ErrorEmptyPassword, "ErrorEmptyPassword"),
            (Locale::It, Key::ErrorWrongPassword, "ErrorWrongPassword"),
        ] {
            let value = serde_json::to_value(credential_error(locale, key)).unwrap();
            let object = value.as_object().expect("credential error is an object");
            assert_eq!(object.len(), 2, "the credential wire shape changed: {value}");
            assert_eq!(value["errorKey"], expected_error_key);
            assert_eq!(value["message"], i18n::t(locale, key));
        }

        assert_eq!(
            serde_json::to_value(ConnectExistingError::Message("plain".into())).unwrap(),
            "plain",
            "non-credential connect errors retain their legacy string shape"
        );

        let src = include_str!("commands.rs");
        let body = fn_body(src, "pub async fn connect_existing(");
        for key in ["Key::ErrorEmptyPassword", "Key::ErrorWrongPassword"] {
            assert!(
                body.contains(&format!("credential_error(locale, {key})")),
                "connect_existing no longer returns a structured error for {key}"
            );
        }
    }

    #[test]
    fn credential_copy_is_pinned_in_both_rust_locales() {
        let catalog = include_str!("i18n.rs");
        for (key, message) in [
            (
                "ErrorEmptyPassword",
                "Enter the Brain Locker password or the team sign-in token from your invitation.",
            ),
            (
                "ErrorWrongPassword",
                "That password or team sign-in token does not work for this Brain Locker. Check the invitation or password and try again.",
            ),
            (
                "ErrorEmptyPassword",
                "Inserisci la password del Brain Locker oppure il token di accesso del team presente nel tuo invito.",
            ),
            (
                "ErrorWrongPassword",
                "Questa password o questo token di accesso del team non funziona per questo Brain Locker. Controlla l'invito o la password e riprova.",
            ),
        ] {
            assert!(
                catalog.contains(message),
                "the pinned EN/IT {key} copy changed or disappeared: {message:?}"
            );
        }
    }

    #[test]
    fn provisioning_preflight_is_after_auth_and_immediately_before_mutation() {
        let src = include_str!("commands.rs");
        let body = fn_body(src, "pub async fn start_provisioning(");
        let preflight = at(body, "provision::preflight_account");
        assert!(
            preflight > at(body, "let account_name = session"),
            "the account must be authenticated before its resources are inspected"
        );
        assert!(
            preflight > at(body, "if tokens.expires_at"),
            "an expired token must be refreshed before the ownership preflight"
        );
        assert!(
            preflight < at(body, "provision::provision_recording("),
            "the ownership preflight must run before the first mutating pipeline"
        );
    }

    #[test]
    fn an_invalid_locale_uses_the_localized_error_key() {
        let src = include_str!("commands.rs");
        let body = fn_body(src, "pub fn set_locale(");
        assert!(
            body.contains("Key::ErrorInvalidLocale"),
            "set_locale must localize invalid locale errors"
        );
        assert!(
            !body.contains("\"Invalid locale\""),
            "set_locale must not expose a raw hardcoded error"
        );
    }

    #[test]
    fn rejects_junk() {
        for input in ["", "   ", "not a url at all!", "ftp://x.dev", "mailto:a@b.c"] {
            assert!(
                normalize_worker_url(input, Locale::En).is_err(),
                "input: {input:?}"
            );
        }
    }

    /// #252 fixed launch raising a Keychain prompt in dry-run. Every command
    /// that resolves a brain must go through dashboard_credentials for the same
    /// reason — bypassing it reintroduces the bug one command at a time.
    #[test]
    fn settings_commands_resolve_credentials_through_the_session_helper() {
        let src = include_str!("commands.rs");
        let start = src.find("fn settings_target").expect("settings_target");
        let end = src[start..].find("\n}").expect("end of fn") + start;
        let body = &src[start..end];
        assert!(
            body.contains("dashboard_credentials"),
            "settings_target must use dashboard_credentials so dry-run is honoured"
        );
        assert!(
            !body.contains("secure_store::load_setup"),
            "settings_target must not read secure_store directly — it ignores dry-run and prompts the Keychain"
        );
    }

    /// Demo mode is pointed at the local demo brain, not at
    /// `brainlocker.demo.workers.dev` — that address does not resolve, so every
    /// Worker-backed screen failed before anything could be demonstrated.
    /// Demo mode performs zero keychain reads.
    ///
    /// Counted rather than grepped. Two separate paths have now reached the
    /// keychain in dry-run: `outstanding_old_index` read the note unconditionally,
    /// and `dashboard_credentials` called `details_from_anywhere`, which falls
    /// back to `secure_store::load_setup()` — so merely opening the settings
    /// window raised an OS password prompt before any request was made. That
    /// second one is why the window never worked in demo mode at all.
    ///
    /// A source scan cannot express the real rule, which is "not inside the
    /// dry-run branch" rather than "the function mentions dry_run" — a guard I
    /// wrote that way passed while the bug was reintroduced. The prompt itself is
    /// an OS dialog no unit test can see, but the read that causes it is
    /// countable, so this counts.
    #[test]
    fn demo_mode_never_reads_the_keychain() {
        // A brain of its own. The token assertion below is about what a demo
        // session is handed, not about what some other test happened to leave the
        // process-wide brain answering to.
        let _brain = crate::demo_brain::scoped_brain();
        let session = SetupSession::new(true);
        *session.outcome.lock().unwrap() = Some(ProvisionOutcome {
            worker_url: "https://brainlocker.demo.workers.dev".into(),
            mcp_url: "https://brainlocker.demo.workers.dev/mcp".into(),
        });

        assert_never_reads_the_keychain("dashboard_credentials in demo mode", || {
            let _ = dashboard_credentials(&session, Locale::En);
        });
        let (url, token) = dashboard_credentials(&session, Locale::En).expect("demo credentials");
        assert!(url.starts_with("http://127.0.0.1:"), "demo must use the local brain: {url}");
        assert_eq!(token.as_deref(), Some("demo"));

        // A demo setup leaves tokens off, and still nothing is read.
        *session.tokens_off.lock().unwrap() = true;
        assert_never_reads_the_keychain("a demo without a token", || {
            assert_eq!(dashboard_credentials(&session, Locale::En).unwrap().1, None);
        });

        // The outstanding-index note is the other path that reached the keychain.
        assert_never_reads_the_keychain("the outstanding-index note in demo mode", || {
            let _ = previous_index_for(&session);
        });

        // And with no session outcome either: the fallback is exactly where the
        // keychain read used to hide.
        let fresh = SetupSession::new(true);
        assert_never_reads_the_keychain("an unconnected demo session", || {
            let _ = dashboard_credentials(&fresh, Locale::En);
        });
    }

    // ── Which index a migration leaves behind ────────────────────────────────

    /// The old index is what may be freed, and once the switch is made the new one
    /// is what must not be.
    #[tokio::test]
    async fn the_demo_moves_from_the_old_index_to_the_new_one() {
        let manifest = crate::worker_bundle::manifest();
        let brain = crate::demo_brain::scoped_brain();
        let url = brain.base_url();
        let index = || demo_index(url, "demo", Locale::En);
        assert_eq!(index().await.unwrap(), manifest.vectorize_base_name);
        crate::migration::patch_embedding_model(
            url,
            "demo",
            crate::migration::SEARCH_MODEL,
            Locale::En,
        )
        .await
        .unwrap();
        assert_eq!(index().await.unwrap(), manifest.vectorize_name);
    }

    /// Freeing is irreversible, so the guard reads the real binding before the
    /// delete and never a name derived from the model.
    #[test]
    fn the_live_index_is_read_from_cloudflare_before_anything_is_deleted() {
        let src = include_str!("commands.rs");
        let start = src.find("pub async fn finish_embedding_migration(").expect("the command");
        let body = &src[start..start + src[start..].find("\n}\n").expect("its end")];
        let live = &body[body.find("    } else {\n        let script").expect("the live branch")..];
        let read = live.find("get_script_bindings(").expect("reads the binding");
        let guard = live.find("may_free(").expect("checks it");
        let delete = live.find("delete_vectorize(").expect("then deletes");
        assert!(read < guard && guard < delete);

        assert!(may_free("old", Some("new")).is_ok());
        assert!(matches!(may_free("old", Some("old")), Err(Key::ErrorCannotDeleteLiveIndex)));
        assert!(matches!(may_free("old", None), Err(Key::ErrorFriendlyRetry)));
    }

    /// A failed write is the moment a user is likeliest to be asked for their
    /// log, and `CfApiError::Http` carries up to 600 characters of whatever
    /// Cloudflare returned when the body would not parse. One failure used to put
    /// most of an edge error page into the log — unreadable, and more than anyone
    /// meant to share.
    #[test]
    fn a_logged_failure_is_bounded_and_says_when_it_was_cut() {
        let short = "Cloudflare sign-in expired";
        assert_eq!(for_log(short), short, "a short detail is left alone");

        let long = "x".repeat(600);
        let logged = for_log(&long);
        assert!(
            logged.chars().count() < long.chars().count(),
            "a 600-character response body reached the log intact"
        );
        assert!(
            logged.starts_with(&"x".repeat(LOG_DETAIL_MAX)),
            "the kept part must be the beginning, where the useful diagnostic is"
        );
        assert!(
            logged.contains("+440 more"),
            "a truncated line that does not say it was truncated reads as the whole \
             story: {logged}"
        );

        // Cut on a character boundary, not a byte one — Cloudflare's messages are
        // UTF-8 and slicing one in half panics.
        let multibyte = "é".repeat(600);
        assert!(for_log(&multibyte).starts_with(&"é".repeat(LOG_DETAIL_MAX)));
    }

    /// Who is holding the token this machine is set up with — asked of the
    /// brain, because nothing local can answer it.
    ///
    /// The Connection details window used to hardcode "owner". Every team member
    /// who opened it read "You're signed in as this brain's owner-admin" and was
    /// offered a password change that walks them through a Cloudflare sign-in
    /// and a new password before failing with ErrorWrongCfAccount. The webview
    /// never handles the token — it stays here — so the window could not ask
    /// until this command existed.
    ///
    /// `owner`, not `role`: src/lib/tenancy.ts hashes AUTH_TOKEN into a users
    /// row with role 'admin', so the person who created the brain and a
    /// colleague they promoted are indistinguishable by role alone.
    #[tokio::test]
    async fn connection_role_reads_what_the_brain_says_about_this_token() {
        let brain = crate::demo_brain::scoped_brain();
        const PASSWORD: &str = "the-password-this-role-probe-test-sets";
        crate::demo_brain::rotate_to(PASSWORD);

        let probe = fetch_connection_role(brain.base_url(), PASSWORD).await;
        assert_eq!(probe.role.as_deref(), Some("admin"), "the profile role is read");
        assert!(probe.owner, "the AUTH_TOKEN holder owns the deployment");
        assert!(
            !probe.legacy_worker,
            "a brain serving the current /team/me is not a legacy Worker"
        );
    }

    /// Least privilege, on every way of not getting an answer. Each of these
    /// must reach `{ role: None, owner: false }`, which `roleFromProbe` in
    /// installer/src/connection-role.ts turns into "member" — because the
    /// failure this whole change exists to fix is the app claiming MORE than it
    /// knows, and a probe that cannot be completed knows nothing.
    #[tokio::test]
    async fn a_probe_that_cannot_be_answered_claims_nothing() {
        let brain = crate::demo_brain::scoped_brain();
        const PASSWORD: &str = "the-password-this-least-privilege-test-sets";
        crate::demo_brain::rotate_to(PASSWORD);

        // A 401: the wrong token, which is what a member holding a token this
        // brain has revoked would get.
        let refused = fetch_connection_role(brain.base_url(), "not-the-password").await;
        assert_eq!(refused, ConnectionRoleProbe::default(), "a 401 must not claim ownership");

        // Nothing listening at all. Port 1 is reserved and never bound.
        let unreachable = fetch_connection_role("http://127.0.0.1:1", PASSWORD).await;
        assert_eq!(unreachable, ConnectionRoleProbe::default());

        // A route that is not there — a Worker too old to serve /team/me, which
        // is the ordinary state for anyone who updated the app first.
        let old = fetch_connection_role(&format!("{}/nope", brain.base_url()), PASSWORD).await;
        assert_eq!(old, ConnectionRoleProbe::default());
    }

    /// Who the launch-time Worker-update prompt is for.
    ///
    /// `check_for_updates` self-updates the DESKTOP app from GitHub Releases
    /// with no Cloudflare involvement — correct, and it must keep working for
    /// everyone. The consequence is that a team member's BUNDLED Worker version
    /// races ahead of the team's DEPLOYED one purely by their keeping the app
    /// current, `is_behind` goes true on every launch, and they were shown an
    /// OK/Cancel dialog offering an update that resolves the hosting account by
    /// matching the brain's workers.dev subdomain — and so dead-ends at
    /// ErrorWrongCfAccount for anyone but the owner. Indefinitely, and
    /// *because* they kept their app up to date.
    ///
    /// Owner, not admin: a promoted team admin has no more access to that
    /// Cloudflare account than a member does.
    #[test]
    fn the_worker_update_prompt_is_the_owners_alone() {
        let member =
            ConnectionRoleProbe { role: Some("member".into()), owner: false, legacy_worker: false };
        let promoted =
            ConnectionRoleProbe { role: Some("admin".into()), owner: false, legacy_worker: false };
        let owner =
            ConnectionRoleProbe { role: Some("admin".into()), owner: true, legacy_worker: false };

        assert!(update_prompt_is_offerable(true, &owner), "the owner still gets asked");
        assert!(!update_prompt_is_offerable(true, &member), "a member must not be nagged");
        assert!(
            !update_prompt_is_offerable(true, &promoted),
            "a promoted admin has no Cloudflare account here either"
        );

        // Least privilege: a brain that could not be asked is not a brain that
        // said yes. The cost of being wrong this way is an owner who clicks
        // Update in the tray window instead; the cost of the other way is the
        // bug above.
        assert!(
            !update_prompt_is_offerable(true, &ConnectionRoleProbe::default()),
            "an unanswerable probe must suppress the prompt, not raise it"
        );

        // And a one-person brain is unchanged in every case — including the
        // unanswerable one. There is nobody on it to mislead, its owner is
        // whoever holds the token by construction, and a Worker too old to
        // answer /team/me is exactly the Worker most likely to be behind.
        for probe in [ConnectionRoleProbe::default(), member.clone(), owner.clone()] {
            assert!(update_prompt_is_offerable(false, &probe), "a solo install must not change");
        }
    }

    /// The deadlock the gate above creates on its own, and the one exception.
    ///
    /// This app self-updates from GitHub Releases with no Cloudflare
    /// involvement, and the deployed Worker can only be updated FROM this app.
    /// So the app is always AHEAD of the deployment, never behind it — and on a
    /// brain whose Worker predates the `owner` key that closes a circle:
    /// `/team/me` answers without `owner`, so nothing establishes the role, so
    /// least privilege suppresses the update prompt, so the Worker that would
    /// add `owner` is never deployed. The way out was gated on a capability
    /// only the version you are trying to reach reports.
    ///
    /// A Worker that ANSWERED and simply predates the key therefore opens this
    /// one prompt. A probe that could not be answered does not, and that is the
    /// whole distinction: `legacy_worker` is a positive identification, not a
    /// shrug. Accepting it costs a member one dismissible dialog until the
    /// owner updates once — `start_worker_update` still refuses anyone who does
    /// not hold the hosting account — and the arm is unreachable after that.
    #[test]
    fn a_worker_too_old_to_say_who_is_asking_can_still_be_updated() {
        let legacy = ConnectionRoleProbe {
            role: Some("admin".into()),
            owner: false,
            legacy_worker: true,
        };
        assert!(
            update_prompt_is_offerable(true, &legacy),
            "a brain deployed before the owner key could never be offered the update that adds it"
        );

        // And the exception is exactly one state wide. A probe that failed
        // leaves `legacy_worker` false and is still suppressed — an absent
        // answer is not an old answer.
        assert!(!update_prompt_is_offerable(true, &ConnectionRoleProbe::default()));
        assert!(!update_prompt_is_offerable(
            true,
            &ConnectionRoleProbe { role: Some("member".into()), owner: false, legacy_worker: false }
        ));
    }

    /// The flag has to survive the hop into the webview under the name the
    /// webview reads.
    ///
    /// This struct is `snake_case` and the TypeScript that narrows it is
    /// `camelCase`, so the rename is the only thing joining them — and dropping
    /// it fails silently and in exactly the worst way: `legacyWorker` would be
    /// `undefined` in the details window, every legacy brain would look like a
    /// probe that failed, and the tray window's Update button — the surface an
    /// owner actually opens — would be deadlocked again with every test still
    /// green.
    #[test]
    fn the_details_window_reads_the_flag_this_struct_writes() {
        let json = serde_json::to_value(ConnectionRoleProbe {
            role: Some("admin".into()),
            owner: false,
            legacy_worker: true,
        })
        .expect("the probe serialises");
        assert_eq!(
            json.get("legacyWorker"),
            Some(&serde_json::json!(true)),
            "the details window reads `legacyWorker`; this is what it gets: {json}"
        );

        let ts = include_str!("../../src/connection-role.ts");
        assert!(
            ts.contains("?.legacyWorker === true"),
            "installer/src/connection-role.ts must narrow the same key, strictly"
        );
    }

    /// Which bodies are a legacy Worker, and which are merely unreadable.
    ///
    /// The line is the KEY's presence, not the value's truth. `owner: "yes"`
    /// has the key and cannot be trusted, so it claims nothing; a body with no
    /// `owner` at all, alongside a role it did state, is a Worker from before
    /// the key existed. Collapsing those two would hand the update prompt to
    /// anyone who can put a surprising body in front of this app.
    #[test]
    fn only_an_absent_owner_key_counts_as_a_legacy_worker() {
        use serde_json::json;

        // The shape src/routes/admin.ts sent before `owner` existed.
        for body in [
            json!({ "ok": true, "profile": { "userId": "usr-1", "role": "admin" } }),
            json!({ "ok": true, "profile": { "userId": "usr-2", "role": "member" } }),
        ] {
            let probe = role_probe_from_body(&body);
            assert!(probe.legacy_worker, "{body} is a Worker from before the owner key");
            assert!(!probe.owner, "and it still claims no ownership");
            assert!(update_prompt_is_offerable(true, &probe));
        }

        // Everything else. None of these is a legacy Worker: either the key is
        // present (and unusable), or nothing was established at all.
        for body in [
            json!({}),
            json!(null),
            json!("not an object"),
            json!({ "ok": true, "profile": {} }),
            json!({ "ok": true, "profile": "admin" }),
            json!({ "ok": true, "profile": { "role": 42 } }),
            json!({ "ok": true, "profile": { "owner": {} } }),
            json!({ "ok": true, "profile": { "role": "member", "owner": "yes" } }),
            json!({ "ok": true, "profile": { "role": "admin", "owner": 1 } }),
            json!({ "ok": true, "profile": { "role": "admin", "owner": null } }),
            json!({ "ok": true, "profile": { "role": "member", "owner": false } }),
            json!({ "ok": true, "profile": { "role": "admin", "owner": true } }),
            json!({ "ok": false, "error": "Unauthorized" }),
        ] {
            assert!(
                !role_probe_from_body(&body).legacy_worker,
                "{body} was read as a Worker predating the owner key"
            );
        }
    }

    /// The prompt is gated; the stale-password screen is not.
    ///
    /// A member's password going stale is genuinely theirs to fix, and routing
    /// them to it needs no Cloudflare account. Gating both behind one check is
    /// the easy mistake here, so it is asserted on the source: the scan runs
    /// over the function body only, so this test's own text cannot satisfy it.
    #[test]
    fn a_dead_password_still_reaches_everyone() {
        let src = include_str!("commands.rs");
        let code = &src[..src
            .find("\n#[cfg(test)]\nmod tests {")
            .expect("the test module is the boundary of the scannable source")];
        let start = code.find("pub fn check_brain_at_launch").expect("check_brain_at_launch");
        let body = &code[start..];
        let body = &body[..body.find("\n}\n").expect("end of fn")];

        let stale = body.find("StalePassword").expect("the stale-password arm");
        let gate = body.find("worker_update_is_offerable").expect("the update gate");
        assert!(
            stale < gate,
            "the stale-password arm must return before the ownership gate — a member \
             whose password was changed elsewhere has a real problem that is theirs to fix"
        );
        let stale_arm = &body[stale..gate];
        assert!(
            !stale_arm.contains("worker_update_is_offerable"),
            "the stale-password screen must not be gated on owning the deployment"
        );
    }

    /// A 200 is not a promise about shape.
    ///
    /// Every one of these is a body some Worker could send — an older one, a
    /// proxy's error page rendered as JSON, a field that changed type — and none
    /// of them is a reason to tell the person in front of the app that they own
    /// this deployment. `owner: "yes"` is the one that matters: it is truthy,
    /// and the natural way to write this check would take it.
    #[test]
    fn an_unexpected_body_promotes_nobody() {
        use serde_json::json;
        for body in [
            json!({}),
            json!(null),
            json!({ "ok": true, "profile": {} }),
            json!({ "ok": true, "profile": { "role": "member" } }),
            json!({ "ok": true, "profile": { "role": "member", "owner": "yes" } }),
            json!({ "ok": true, "profile": { "role": "admin", "owner": 1 } }),
            json!({ "ok": true, "profile": { "role": "admin", "owner": "true" } }),
            json!({ "ok": true, "profile": { "owner": {} } }),
            json!({ "ok": false, "error": "Unauthorized" }),
        ] {
            assert!(
                !role_probe_from_body(&body).owner,
                "{body} was read as ownership"
            );
        }

        // A role that is not a string is no role at all, rather than a stringified one.
        assert_eq!(role_probe_from_body(&json!({ "profile": { "role": 42 } })).role, None);

        // And the shape src/routes/admin.ts actually sends still reads.
        let real = role_probe_from_body(&json!({
            "ok": true,
            "profile": { "userId": "usr-1", "role": "admin", "owner": true }
        }));
        assert_eq!(real.role.as_deref(), Some("admin"));
        assert!(real.owner);
        assert!(!real.legacy_worker, "a body carrying the key is not a legacy Worker");
    }

    /// Every in-memory mode is decided before secure storage is consulted.
    ///
    /// The rule this protects is not a style preference. `&&` and `else if` are
    /// short-circuiting, so a term evaluated before `load_setup()` is a term that
    /// costs no keychain read, and one evaluated after it is a term that costs an
    /// OS password prompt on an unsigned dev build — raised before the setup UI's
    /// first paint. That is #252, and demo mode, which must never see a prompt,
    /// reaches this function on every launch.
    ///
    /// The previous version of this test ordered three flag *names* against
    /// `load_setup` in the source, and never constrained the `dry_run` term at
    /// all — so rewriting `!session.dry_run && load_setup().is_some()` as
    /// `load_setup().is_some() && !session.dry_run` passed it while reintroducing
    /// the exact bug the last release fixed. `app_mode` was split out of the
    /// command so the counter can answer instead of a substring search: the
    /// prompt is an OS dialog no test can see, but the read that causes it is
    /// countable.
    #[test]
    fn every_in_memory_mode_is_decided_before_the_keychain_is_touched() {
        // The plain demo launch: no flags, nothing stored, and the `dry_run` term
        // is the only thing standing between it and the keychain.
        let demo = SetupSession::new(true);
        assert_never_reads_the_keychain("a demo launch deciding its mode", || {
            assert_eq!(app_mode(&demo), "setup");
        });

        // And each in-memory mode, on a *real* session, where the flag is the only
        // thing standing between it and the keychain. A mode moved below the
        // `load_setup()` branch still returns the right string — it just charges
        // the user a password prompt to get there, which no assertion on the
        // returned mode can see.
        fn flag_of<'a>(session: &'a SetupSession, mode: &str) -> &'a std::sync::Mutex<bool> {
            match mode {
                "lost-access" => &session.pending_lost_access,
                "stale-password" => &session.stale_password,
                "worker-update" => &session.pending_worker_update,
                other => panic!("no in-memory flag selects {other}"),
            }
        }
        for mode in ["lost-access", "stale-password", "worker-update"] {
            let live = SetupSession::new(false);
            *flag_of(&live, mode).lock().unwrap() = true;
            assert_never_reads_the_keychain(mode, || {
                assert_eq!(app_mode(&live), mode);
            });
        }
    }

    // ── The doors, the guards, and the order they run in ─────────────────────

    /// The address was typed or picked, so it is confirmed to be a brain from
    /// Cloudflare's own record of the account before a secret is written to it.
    ///
    /// The Cloudflare account match cannot catch a typo that lands on a *different
    /// Worker of the user's own* — that script is in the right account, so the only
    /// thing left to check is what it is. Getting it wrong writes a secret onto an
    /// unrelated Worker.
    #[tokio::test]
    async fn an_address_with_no_script_to_name_is_refused_before_any_secret_is_written() {
        let session = SetupSession::new(true);

        assert_eq!(
            confirm_target_is_a_brain("https://brain.example.com", &session, Locale::En)
                .await
                .unwrap_err(),
            i18n::t(Locale::En, Key::ErrorCustomDomain),
            "a custom domain yields no script name, and #257 says the script name \
             comes from the address or not at all"
        );

        // A real workers.dev address goes on to read the account's bindings.
        confirm_target_is_a_brain("https://brainlocker.demo.workers.dev", &session, Locale::En)
            .await
            .expect("the demo account's bindings look like a brain");
    }

    /// …and a Worker that is not a brain is refused, however right its account is.
    ///
    /// The negative half of the test above, and the half that was missing. Both
    /// cases it covered — a custom domain, and the app's own brain — are decided
    /// before this check or by it saying yes, so replacing the decision itself
    /// with `Ok(())` left all 237 tests green while removing the only thing
    /// standing between a mistyped address and someone else's Worker.
    ///
    /// The account match cannot help here, which is the whole point: every script
    /// listed below is in the user's *own* Cloudflare account, reached at their
    /// own `workers.dev` subdomain, and a typo of one letter in a script
    /// name is how a user lands on one. Accepted, the flow writes a secret onto
    /// something the user never named.
    ///
    /// Driven through `bindings_are_a_brains` rather than
    /// `confirm_target_is_a_brain` because there is no backend a test can reach
    /// that answers with anything but a brain's bindings — the wire between the
    /// two is asserted at the bottom.
    #[test]
    fn a_worker_that_is_not_a_brain_is_refused_however_right_its_account_is() {
        let vectorize = |index: &str| {
            serde_json::json!({ "type": "vectorize", "name": "VECTORIZE", "index_name": index })
        };
        let d1 = || serde_json::json!({ "type": "d1", "name": "DB", "database_id": "abc" });
        let kv = || serde_json::json!({ "type": "kv_namespace", "name": "OAUTH_KV" });
        let a_brains_index = brain_index_names()
            .first()
            .expect("this build knows what index its own brains are on")
            .clone();

        for (what, bindings) in [
            ("a Worker with no bindings at all", vec![]),
            ("their own API, with a database and no vector index", vec![d1(), kv()]),
            (
                "their own search Worker, on an index of its own",
                vec![d1(), vectorize("acme-docs-vectors")],
            ),
            (
                "a brain's index name with no database behind it",
                vec![vectorize(&a_brains_index), kv()],
            ),
            (
                "a database and a vector index that is not one a brain uses",
                vec![d1(), vectorize("brainlocker-vectors-backup")],
            ),
        ] {
            assert_eq!(
                bindings_are_a_brains(&bindings, Locale::En).unwrap_err(),
                i18n::t(Locale::En, Key::ErrorNotABrain),
                "{what} was accepted as a brain, so a typo writes a secret onto it."
            );
        }

        // …and every index one of this build's own brains could legitimately be
        // on is accepted, including the ones an embedding migration moved it to.
        // Refusing those tells a user who changed how their brain reads that
        // their own brain is not a brain.
        for name in brain_index_names() {
            assert!(
                bindings_are_a_brains(&[d1(), vectorize(&name), kv()], Locale::En).is_ok(),
                "{name} is an index this app's own brains are on, and it was refused"
            );
        }

        // The wire. The decision is only worth pinning while the command that
        // reads the bindings still ends in it, and that is exactly what a test
        // driving the decision directly cannot see.
        let src = include_str!("commands.rs");
        let body = fn_body(src, "async fn confirm_target_is_a_brain(");
        assert!(
            at(body, "get_script_bindings") < at(body, "bindings_are_a_brains(&bindings, locale)"),
            "the brain check no longer decides on the bindings it just read"
        );
        assert!(
            !body.contains("\n    Ok(())"),
            "confirm_target_is_a_brain reports success without consulting anything \
             — which is the mutation this whole test exists for"
        );
    }

    /// Windows report: "Apri il mio Brain Locker" after setup opened a blank
    /// Not Responding window. Root cause is wry#583 — `WebviewWindowBuilder::build`
    /// deadlocks when called from a synchronous Tauri command on the WebView2 UI
    /// thread. Menu/tray stay sync because they are not IPC.
    ///
    /// Source-scanned: there is no GUI in this suite, only the absence of a hang
    /// to preserve. `fn_body` panics if a signature regresses to `pub fn`.
    #[test]
    fn ipc_window_openers_are_async_to_avoid_webview2_deadlock() {
        let src = include_str!("commands.rs");
        for (signature, must_call) in [
            (
                "pub async fn open_dashboard(",
                "open_dashboard_impl",
            ),
            (
                "pub async fn open_dashboard_integrations(",
                "windows::open_wrapper_window_integrations",
            ),
            (
                "pub async fn open_details_window(",
                "windows::open_details_window",
            ),
            (
                "pub async fn open_settings_window(",
                "windows::open_settings_window",
            ),
            (
                "pub async fn begin_worker_update(",
                "windows::open_setup_window",
            ),
            (
                "pub async fn begin_lost_access(",
                "windows::open_setup_window",
            ),
            (
                "pub async fn logout(",
                "perform_logout",
            ),
        ] {
            let body = fn_body(src, signature);
            assert!(
                body.contains(must_call),
                "{signature} no longer opens its window via `{must_call}`"
            );
        }
        // A sync twin left beside the async IPC entry would reintroduce the hang
        // for any caller that picked the wrong name. `fn_body` already requires
        // the async signatures; also refuse a non-async `open_dashboard(` command.
        let code = &src[..src
            .find("\n#[cfg(test)]\nmod tests {")
            .expect("the test module is the boundary of the scannable source")];
        for sync_name in [
            "open_dashboard",
            "open_dashboard_integrations",
            "open_details_window",
            "open_settings_window",
            "begin_worker_update",
            "begin_lost_access",
            "logout",
        ] {
            assert!(
                !code.contains(&format!("pub fn {sync_name}(")),
                "{sync_name} must not regain a sync IPC signature (WebView2 deadlock on Windows)"
            );
        }

        // Any other sync #[tauri::command] that reaches a window opener is the
        // same footgun — scan the whole file rather than maintaining a name list.
        let opener_needles = [
            "windows::open_setup_window",
            "windows::open_wrapper_window",
            "windows::open_wrapper_window_integrations",
            "windows::open_details_window",
            "windows::open_settings_window",
            "crate::windows::open_settings_window",
            "WebviewWindowBuilder",
            "open_dashboard_impl",
            "perform_logout",
        ];
        let mut search = code;
        let mut sync_offenders: Vec<String> = Vec::new();
        while let Some(attr_at) = search.find("#[tauri::command]") {
            let after_attr = &search[attr_at + "#[tauri::command]".len()..];
            let trimmed = after_attr.trim_start();
            if trimmed.starts_with("pub async fn ") {
                search = &after_attr[1..];
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("pub fn ") {
                let name_end = rest.find('(').unwrap_or(0);
                let name = &rest[..name_end];
                let body = fn_body(src, &format!("pub fn {name}("));
                if opener_needles.iter().any(|n| body.contains(n)) {
                    sync_offenders.push(name.to_string());
                }
                search = &after_attr[1..];
                continue;
            }
            search = &after_attr[1..];
        }
        assert!(
            sync_offenders.is_empty(),
            "sync #[tauri::command] still reach window openers (WebView2 deadlock): {sync_offenders:?}"
        );
    }

    /// Fixing a stale password has to *fix* it.
    ///
    /// "Not now" opens the dashboard, which closes the setup window. The flag
    /// must go with it: `app_mode` reads it ahead of every other mode.
    #[test]
    fn walking_away_from_lost_access_does_not_wedge_the_next_flow() {
        let session = SetupSession::new(true);
        *session.pending_lost_access.lock().unwrap() = true;
        assert_eq!(app_mode(&session), "lost-access");
        clear_pending_lost_access(&session);
        assert_eq!(app_mode(&session), "setup");

        let src = include_str!("commands.rs");
        let body = fn_body(src, "pub fn open_dashboard_impl(");
        assert!(at(body, "clear_pending_lost_access") < at(body, "close_setup_windows"));
    }

    /// The code is written under `SETUP_CODE`, is long enough for the Worker to
    /// accept (it ignores one under 32 characters), stays out of the address,
    /// and leaves the brain's password working. No keychain read in a demo.
    #[tokio::test]
    async fn a_setup_code_is_written_as_setup_code_and_the_password_still_works() {
        let brain = crate::demo_brain::scoped_brain();
        let session = SetupSession::new(true);
        let before = crate::demo_brain::auth_token();
        let first = demo_setup_code(&session, Locale::En).await.unwrap();
        let second = demo_setup_code(&session, Locale::En).await.unwrap();
        assert!(first.code.len() >= 32, "{}", first.code.len());
        assert_ne!(first.code, second.code);
        assert_eq!(first.setup_url, format!("{}/setup", brain.base_url()));
        assert!(crate::cf::backend::probe::secret_puts()
            .contains(&("brainlocker".to_string(), "SETUP_CODE".to_string())));
        assert_eq!(crate::demo_brain::auth_token(), before);
        assert!(!crate::cf::api::tokens_are_off(brain.base_url()).await);
    }

    /// The trap: a new `AUTH_TOKEN` lets nobody back in and cuts off everything
    /// made with the old one. Nothing in this app writes one.
    #[test]
    fn nothing_writes_auth_token_onto_a_brain_that_exists() {
        for (file, src) in [
            ("commands.rs", include_str!("commands.rs")),
            ("cf/provision.rs", include_str!("cf/provision.rs")),
            ("migration.rs", include_str!("migration.rs")),
        ] {
            let code = src.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
            for call in code.split(".put_secret(").skip(1) {
                let args = &call[..call.find(')').expect("the call closes")];
                assert!(args.contains("\"SETUP_CODE\""), "{file}: put_secret({args})");
            }
        }
    }

    /// The page is asked for before the write, and the brain is confirmed
    /// before either.
    #[test]
    fn a_setup_code_is_only_written_once_the_brain_can_use_it() {
        let body = fn_body(include_str!("commands.rs"), "pub async fn new_setup_code(");
        assert!(at(body, "confirm_target_is_a_brain") < at(body, "has_setup_page"));
        assert!(at(body, "has_setup_page") < at(body, "save_setup_code(&LiveBackend"));
    }

    /// `stale_password` is set at launch when the brain refuses the password this
    /// computer holds, and `connect_existing` is the screen's first offer — enter
    /// the new one. Nothing cleared the flag, so after a successful reconnection
    /// `app_mode` still returned `"stale-password"` and the next
    /// `begin_worker_update` told the user again that their password had been
    /// changed elsewhere, about a password that now works.
    ///
    /// Source-scanned because `connect_existing` takes an `AppHandle` and probes a
    /// live Worker; what is checkable is that the clear happens on the success
    /// path — after the probe and the store write, not before them.
    #[test]
    fn a_reconnection_clears_the_password_changed_elsewhere_flag() {
        let src = include_str!("commands.rs");
        let body = fn_body(src, "pub async fn connect_existing(");
        let cleared = at(body, "stale_password");
        assert!(
            at(body, "probe_worker") < cleared && at(body, "secure_store::save_setup") < cleared,
            "the flag is cleared before the new password has been shown to work, so \
             a wrong one would silently dismiss the screen that was asking for it"
        );
        assert!(
            cleared < at(body, "*session.outcome.lock()"),
            "the flag must be cleared on the way out of the success path"
        );
    }

    /// Resolving which Cloudflare account holds a brain was written out twice —
    /// once in `start_worker_update` and once in `cloudflare_client_for_brain`.
    /// "Lost access?" is the third caller, so the copy went. This pins the errors the
    /// shared helper raises and the order it raises them in, which is what
    /// `start_worker_update` used to do inline.
    ///
    /// Every case here returns before any network call: a custom domain and a
    /// missing sign-in are refused up front, and an empty account list never
    /// enters the loop.
    #[tokio::test]
    async fn the_shared_account_lookup_refuses_in_the_same_order_the_inline_copy_did() {
        let session = SetupSession::new(false);

        assert_eq!(
            cloudflare_client_for_brain("https://brain.example.com", &session, Locale::En)
                .await
                .map(|_| ())
                .unwrap_err(),
            i18n::t(Locale::En, Key::ErrorCustomDomain),
            "a custom domain yields no subdomain to match, and retrying cannot help"
        );

        assert_eq!(
            cloudflare_client_for_brain(
                "https://brainlocker.acme.workers.dev",
                &session,
                Locale::En
            )
            .await
            .map(|_| ())
            .unwrap_err(),
            i18n::t(Locale::En, Key::ErrorCfSignInFirst),
            "no Cloudflare session yet"
        );

        *session.tokens.lock().unwrap() = Some(Tokens {
            access_token: "cf-access-token".into(),
            refresh_token: None,
            expires_at: std::time::Instant::now() + std::time::Duration::from_secs(3600),
        });
        session.accounts.lock().unwrap().push(Account {
            id: "acct-1".into(),
            name: "Some other space".into(),
        });
        // The account list is scanned, nothing matches `acme`, and the message
        // names the real problem rather than a generic failure.
        //
        // Left un-run against the network deliberately: with one account this
        // would make a live request, so the assertion below is the empty-list
        // case, which is the same branch.
        session.accounts.lock().unwrap().clear();
        assert_eq!(
            cloudflare_client_for_brain(
                "https://brainlocker.acme.workers.dev",
                &session,
                Locale::En
            )
            .await
            .map(|_| ())
            .unwrap_err(),
            i18n::t(Locale::En, Key::ErrorWrongCfAccount),
        );
    }

    /// …and that `start_worker_update` actually calls it. The behavioural test
    /// above pins the helper; this pins that the inline copy is gone, because a
    /// second copy left behind would keep passing every test while quietly
    /// drifting.
    #[test]
    fn the_worker_update_resolves_its_account_through_the_shared_helper() {
        let src = include_str!("commands.rs");
        let start = src.find("pub async fn start_worker_update").expect("the command");
        let body = &src[start..];
        let body = &body[..body.find("\n}\n").expect("end of fn")];

        assert!(
            body.contains("cloudflare_client_for_brain"),
            "start_worker_update must resolve its account through the shared helper"
        );
        assert!(
            !body.contains("get_account_subdomain"),
            "start_worker_update still enumerates accounts itself — that is the \
             copy the shared helper was meant to remove"
        );
    }

    #[test]
    fn without_a_token_an_update_is_offered_when_behind_or_unknown_and_never_when_current() {
        let bundled = "0.1.0.4.2.4";
        let behind = update_without_token(Some("0.1.0.4.2.3".into()), bundled).expect("behind");
        assert_eq!(behind.deployed_version.as_deref(), Some("0.1.0.4.2.3"));
        assert!(update_without_token(None, bundled).expect("unknown").deployed_version.is_none());
        for current in [bundled, "0.2.0.4.2.4"] {
            assert!(update_without_token(Some(current.into()), bundled).is_none(), "{current}");
        }
    }

    /// The bundled Worker must not replace a newer one, whoever asks for it.
    #[test]
    fn both_redeploys_refuse_a_newer_worker_before_they_deploy() {
        let src = include_str!("commands.rs");
        for command in ["pub async fn start_worker_update", "pub async fn begin_embedding_migration"] {
            let body = &src[src.find(command).expect("the command")..];
            let guard = body.find("refuse_downgrade(").expect("the guard");
            assert!(guard < body.find("cloudflare_client_for_brain(").expect("the sign-in"), "{command}");
        }
    }

    /// Without a token the model switch must stop before it records or deploys
    /// anything, also when tokens went off while its window was open. And an
    /// update looks again, so its last screen names a way that works.
    #[test]
    fn a_model_switch_stops_before_it_starts_once_tokens_are_off() {
        let src = include_str!("commands.rs");
        let body = |command: &str| {
            let body = &src[src.find(command).expect("the command")..];
            &body[..body.find("\n}\n").expect("end of fn")]
        };
        let switch = body("pub async fn begin_embedding_migration");
        let at = |needle: &str| switch.find(needle).unwrap_or_else(|| panic!("{needle}"));
        assert!(at("settings_target(&app)?") < at("provision::update_worker("));
        assert!(at("tokens_are_off(&worker_url)") < at("save_previous_index("));
        assert!(at("Key::ErrorTokensOff") < at("cloudflare_client_for_brain("));

        let update = body("pub async fn start_worker_update");
        let looked = update.find("tokens_are_off(&info.worker_url)").expect("the second look");
        assert!(update.rfind("provision::update_worker(").unwrap() < looked);
    }

    #[tokio::test]
    async fn only_a_worker_that_says_it_is_newer_is_refused() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        std::thread::spawn(move || loop {
            let Ok(req) = server.recv() else { return };
            let body = match req.url() {
                "/newer/sign-in/options" => r#"{"tokens":false,"version":"999.0.0.4.2.4"}"#,
                "/behind/sign-in/options" => r#"{"tokens":false,"version":"0.0.1.4.2.4"}"#,
                "/untold/sign-in/options" => r#"{"tokens":false}"#,
                "/token/health" => r#"{"ok":true,"product_version":"999.0.0.4.2.4"}"#,
                // Its health does not say, as when it answers 503.
                "/silent/sign-in/options" => r#"{"tokens":false,"version":"999.0.0.4.2.4"}"#,
                _ => "{}",
            };
            let _ = req.respond(tiny_http::Response::from_string(body));
        });
        let base = format!("http://127.0.0.1:{port}");
        assert!(refuse_downgrade(&format!("{base}/newer"), None, Locale::En).await.is_err());
        assert!(refuse_downgrade(&format!("{base}/token"), Some("t"), Locale::En).await.is_err());
        assert!(refuse_downgrade(&format!("{base}/silent"), Some("t"), Locale::En).await.is_err());
        for path in ["behind", "untold"] {
            assert!(refuse_downgrade(&format!("{base}/{path}"), None, Locale::En).await.is_ok(), "{path}");
        }
    }

    /// Disconnecting the AI tools: the one action whose whole value is that its
    /// report can be believed, and the one command in this module that had no
    /// test of any kind.
    ///
    /// Nothing else this app does reaches these tools (they hold tokens of their
    /// own, validated against KV), which is why what it reports is the
    /// only evidence the user gets that a door was closed.
    #[tokio::test]
    async fn disconnecting_ai_tools_sends_the_password_and_passes_the_count_through() {
        let brain = crate::demo_brain::scoped_brain();
        const PASSWORD: &str = "the-password-this-revoke-test-sets";
        crate::demo_brain::rotate_to(PASSWORD);

        let body = revoke_all_tools(brain.base_url(), PASSWORD, Locale::En)
            .await
            .expect("the brain's own password opens the route that closes the tools");
        assert_eq!(body["ok"], true);
        assert_eq!(
            body["revoked"], 3,
            "the Worker's own count, passed through rather than summarised: it is \
             what tells the user how many tools were holding access"
        );
        assert_eq!(
            body["failed"], 0,
            "`failed` is the case this control exists for — a tool that kept its \
             access — so it has to survive the trip to the screen"
        );

        // Pressing it a second time reports nothing left, rather than closing the
        // same two again. The pass-through is only worth anything if the number
        // moves.
        let again = revoke_all_tools(brain.base_url(), PASSWORD, Locale::En)
            .await
            .expect("nothing left to close is still a success");
        assert_eq!(again["revoked"], 0);

        // The brain's password is what makes the request. Without it this route
        // 401s like every other, and the user is shown a failure for a door that
        // was never even asked to close — which fails safe, and is why nothing
        // noticed the token was gone.
        let refused = revoke_all_tools(brain.base_url(), "not-this-brains-password", Locale::En)
            .await
            .expect_err("a brain must not revoke anything for a password it refuses");
        assert_eq!(
            refused,
            i18n::t(Locale::En, Key::ErrorBrainHttpStatus),
            "a backend status is logged internally; the UI receives only its stable localized key"
        );
        assert!(!refused.contains("401"), "leaked a raw status code: {refused}");

        // …and a brain that could not be reached at all says something else
        // again, because the two send the user to different places.
        assert_eq!(
            revoke_all_tools("http://127.0.0.1:1", PASSWORD, Locale::En)
                .await
                .unwrap_err(),
            i18n::t(Locale::En, Key::ErrorReachBrain),
        );
    }

    #[test]
    fn dashboard_credentials_dry_run_uses_the_local_demo_brain() {
        let _brain = crate::demo_brain::scoped_brain();
        let session = SetupSession::new(true);
        *session.outcome.lock().unwrap() = Some(ProvisionOutcome {
            worker_url: "https://brainlocker.demo.workers.dev".into(),
            mcp_url: "https://brainlocker.demo.workers.dev/mcp".into(),
        });
        let (url, token) = dashboard_credentials(&session, Locale::En).unwrap();
        assert_eq!(url, crate::demo_brain::base_url());
        assert!(url.starts_with("http://127.0.0.1:"), "got {url}");
        assert_eq!(token.as_deref(), Some("demo"));
    }

    /// What the webview reads after a setup, and what may not hold the code.
    #[test]
    fn a_fresh_setup_hands_its_code_to_the_screen_and_to_nothing_else() {
        let outcome = ProvisionOutcome {
            worker_url: "https://b.acme.workers.dev".into(),
            mcp_url: "https://b.acme.workers.dev/mcp".into(),
        };
        let fresh = FreshSetup {
            setup: NewSetupCode::at(&outcome.worker_url, "the-code".into()),
            outcome,
            warning: None,
        };
        assert_eq!(
            serde_json::to_value(fresh).unwrap(),
            serde_json::json!({
                "workerUrl": "https://b.acme.workers.dev",
                "mcpUrl": "https://b.acme.workers.dev/mcp",
                "code": "the-code",
                "setupUrl": "https://b.acme.workers.dev/setup",
                "warning": null,
            })
        );

        let body = fn_body(include_str!("commands.rs"), "pub async fn start_provisioning(");
        assert!(body.contains("save_setup(&outcome.worker_url, None)"));
        for line in body.lines().filter(|l| l.contains("log::") || l.contains(".emit(")) {
            assert!(!line.contains("code"), "{line}");
        }
        assert!(
            at(body, "created_resources.lock().unwrap().remove(") < at(body, "Ok(FreshSetup"),
            "a finished setup must not be one a later run may deploy over"
        );
    }
}

#[cfg(test)]
mod hooks_tests {
    use super::*;

    /// A dry run answers from the demo switch and never starts the install:
    /// no download, no npm, nothing written.
    #[test]
    fn a_dry_run_cli_install_runs_nothing() {
        use cli_install::Outcome;
        for (name, expected) in [
            (None, true),
            (Some("installedHere"), true),
            (Some("offline"), false),
            (Some("needsNewerMac"), false),
            (Some("needsNewerLinux"), false),
            (Some("cantRun"), false),
            (Some("failed"), false),
            (Some("something unknown"), true),
        ] {
            let ran = std::sync::atomic::AtomicBool::new(false);
            let outcome = tauri::async_runtime::block_on(install_cli_or_demo(true, name.map(String::from), || async {
                ran.store(true, std::sync::atomic::Ordering::SeqCst);
                Outcome::Failed
            }));
            assert!(!ran.load(std::sync::atomic::Ordering::SeqCst), "{name:?}: the install ran in a dry run");
            assert_eq!(outcome.is_installed(), expected, "{name:?}");
        }
        assert_eq!(demo_cli_outcome(Some("offline")), Outcome::Offline);
        assert_eq!(demo_cli_outcome(Some("needsNewerMac")), Outcome::NeedsNewerMac);
        assert_eq!(demo_cli_outcome(Some("needsNewerLinux")), Outcome::NeedsNewerLinux);
        assert_eq!(demo_cli_outcome(Some("cantRun")), Outcome::CantRun);
        assert_eq!(demo_cli_outcome(Some("failed")), Outcome::Failed);
        // Outside a dry run the real install is what answers.
        let real = tauri::async_runtime::block_on(install_cli_or_demo(false, Some("offline".into()), || async { Outcome::Failed }));
        assert_eq!(real, Outcome::Failed);
    }

    /// The webview is told in camelCase, one tagged object per outcome.
    #[test]
    fn cli_outcomes_cross_to_the_webview_as_tagged_camel_case() {
        use cli_install::Outcome;
        let json = |o: &Outcome| serde_json::to_value(o).unwrap();
        assert_eq!(json(&Outcome::NeedsNewerMac), serde_json::json!({"status": "needsNewerMac"}));
        assert_eq!(json(&Outcome::CantRun), serde_json::json!({"status": "cantRun"}));
        assert_eq!(
            json(&Outcome::Installed { location: "/x/brain".into(), reachable: true }),
            serde_json::json!({"status": "installed", "location": "/x/brain", "reachable": true})
        );
    }

    #[test]
    fn hooks_outcomes_say_whether_trying_again_helps() {
        use node_runtime::{CantRun, Failure};
        // Worth another click: offline, or a failure that was not about this computer.
        assert_eq!(HooksOutcome::from_runtime_failure(Failure::Offline), HooksOutcome::RuntimeOffline);
        assert_eq!(HooksOutcome::from_runtime_failure(Failure::Other), HooksOutcome::Failed);
        // Not worth it: each says what is true instead.
        assert_eq!(
            HooksOutcome::from_runtime_failure(Failure::CantRun(CantRun::MacTooOld)),
            HooksOutcome::RuntimeNeedsNewerMac
        );
        assert_eq!(
            HooksOutcome::from_runtime_failure(Failure::CantRun(CantRun::LinuxTooOld)),
            HooksOutcome::RuntimeNeedsNewerLinux
        );
        assert_eq!(
            HooksOutcome::from_runtime_failure(Failure::CantRun(CantRun::Other)),
            HooksOutcome::RuntimeCantRun
        );
        // A damaged or unreadable credentials file is permanent; a failed write is not.
        let unreadable = cli_config::CliConfigError::Unreadable(std::io::Error::other("x"));
        assert_eq!(HooksOutcome::from_config_error(&unreadable), HooksOutcome::NeedsAttention);
        assert_eq!(
            HooksOutcome::from_config_error(&cli_config::CliConfigError::Malformed),
            HooksOutcome::NeedsAttention
        );
        let write = cli_config::CliConfigError::Io(std::io::Error::other("disk full"));
        assert_eq!(HooksOutcome::from_config_error(&write), HooksOutcome::Failed);
    }

    /// The names the webview switches on (installer/src/shared.ts).
    #[test]
    fn hooks_outcomes_serialize_to_the_names_the_webview_uses() {
        let names: Vec<String> = [
            HooksOutcome::NotRequested,
            HooksOutcome::Installed,
            HooksOutcome::RuntimeOffline,
            HooksOutcome::RuntimeNeedsNewerMac,
            HooksOutcome::RuntimeNeedsNewerLinux,
            HooksOutcome::RuntimeCantRun,
            HooksOutcome::Failed,
            HooksOutcome::NeedsAttention,
            HooksOutcome::OtherBrain,
            HooksOutcome::NeedsKey,
        ]
        .iter()
        .map(|o| serde_json::to_value(o).unwrap().as_str().unwrap().to_string())
        .collect();
        assert_eq!(
            names,
            [
                "notRequested",
                "installed",
                "runtimeOffline",
                "runtimeNeedsNewerMac",
                "runtimeNeedsNewerLinux",
                "runtimeCantRun",
                "failed",
                "needsAttention",
                "otherBrain",
                "needsKey",
            ]
        );
        assert_eq!(serde_json::to_value(node_runtime::CantRun::MacTooOld).unwrap(), "macTooOld");
        assert_eq!(serde_json::to_value(node_runtime::CantRun::LinuxTooOld).unwrap(), "linuxTooOld");
        assert_eq!(serde_json::to_value(node_runtime::CantRun::Other).unwrap(), "other");
    }

    /// Old runtime versions are only deleted by a Connect that finished and
    /// wrote down which node it used; a failed record means no deletion.
    #[test]
    fn runtime_clean_up_needs_a_finished_connect_with_a_saved_record() {
        assert!(should_clean_up_runtime(HooksOutcome::Installed, true));
        assert!(!should_clean_up_runtime(HooksOutcome::Installed, false));
        for outcome in [
            HooksOutcome::NotRequested,
            HooksOutcome::RuntimeOffline,
            HooksOutcome::Failed,
            HooksOutcome::NeedsAttention,
            HooksOutcome::OtherBrain,
        ] {
            assert!(!should_clean_up_runtime(outcome, true), "{outcome:?}");
        }
    }

    #[test]
    fn the_download_note_is_only_for_a_download_that_will_happen() {
        assert_eq!(download_mb_if_needed(true, false, false), None);
        assert_eq!(download_mb_if_needed(false, true, false), None);
        assert_eq!(download_mb_if_needed(false, false, true), None, "blocked computers download nothing");
    }

    #[test]
    fn the_hooks_node_is_the_private_one_only_for_the_record() {
        let system = NodeChoice::System(Some("/usr/local/bin/node".into()));
        assert_eq!(system.private(), None);
        let private = NodeChoice::Private("/data/runtime/node-v1/bin/node".into());
        assert_eq!(private.private(), Some(std::path::Path::new("/data/runtime/node-v1/bin/node")));
    }

    /// What the installers are told to register. Off Windows nothing changes:
    /// the person's node by its path (or `node` from PATH when there is none)
    /// and the private runtime by its own path. On Windows the same inputs go
    /// through the launcher rules, which `node_launcher` tests in detail.
    #[cfg(not(windows))]
    #[test]
    fn the_registered_node_is_unchanged_off_windows() {
        let system = NodeChoice::System(Some("/usr/local/bin/node".into()));
        assert_eq!(system.registered(), Some(std::path::PathBuf::from("/usr/local/bin/node")));
        assert_eq!(NodeChoice::System(None).registered(), None);
        let private = NodeChoice::Private("/data/runtime/node-v1/bin/node".into());
        assert_eq!(private.registered(), Some(std::path::PathBuf::from("/data/runtime/node-v1/bin/node")));
    }

    #[test]
    fn the_star_button_opens_this_project_and_nothing_beside_it() {
        assert!(may_open("https://github.com/hodylabs/brainlocker"));
        for other in [
            "https://github.com/hodylabs/brainlocker-other",
            "https://github.com/hodylabs/brainlocker/../other",
            "https://github.com/hodylabs/",
            "https://example.com/",
        ] {
            assert!(!may_open(other), "{other}");
        }
    }
}
