use super::{HttpState, LICENCE_NOTICES, LICENCE_NOTICES_JSON, SERVER_VERSION};
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{fs::File, io::Read, path::Path};

pub(super) fn routes(router: Router<HttpState>) -> Router<HttpState> {
    router
        .route("/ui/", get(static_asset))
        .route("/ui/{file}", get(static_asset))
        .route("/v1/diagnostics", get(diagnostics))
        .route("/v1/update", post(request_update))
}

pub(super) fn asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    macro_rules! embedded {
        ($file:literal, $mime:literal) => {
            Some((
                $mime,
                include_bytes!(concat!("../web/dist/", $file)).as_slice(),
            ))
        };
    }
    match path {
        "/ui/" | "/ui/index.html" => embedded!("index.html", "text/html; charset=utf-8"),
        "/ui/app.js" => embedded!("app.js", "text/javascript; charset=utf-8"),
        "/ui/theme.js" => embedded!("theme.js", "text/javascript; charset=utf-8"),
        "/ui/index.css" => embedded!("index.css", "text/css; charset=utf-8"),
        "/ui/bundled-packages.json" => embedded!("bundled-packages.json", "application/json"),
        "/ui/THIRD-PARTY.txt" => Some(("text/plain; charset=utf-8", LICENCE_NOTICES.as_bytes())),
        "/ui/THIRD-PARTY.json" => Some(("application/json", LICENCE_NOTICES_JSON)),
        "/ui/ibm-plex-mono-latin-400-normal.woff2" => {
            embedded!("ibm-plex-mono-latin-400-normal.woff2", "font/woff2")
        }
        "/ui/ibm-plex-sans-latin-400-normal.woff2" => {
            embedded!("ibm-plex-sans-latin-400-normal.woff2", "font/woff2")
        }
        "/ui/ibm-plex-sans-latin-600-normal.woff2" => {
            embedded!("ibm-plex-sans-latin-600-normal.woff2", "font/woff2")
        }
        _ => None,
    }
}

async fn static_asset(uri: Uri) -> Response {
    // Keep the notice URLs classified as static even when a Cargo build
    // has no notices, so the operator can detect their absence before sign-in.
    let Some((content_type, body)) = asset(uri.path()).filter(|(_, body)| !body.is_empty()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // The pinned React Aria version inserts two constant interaction stylesheets.
    // Their exact hashes permit these rules on desktop and mobile browsers.
    ([
        (header::CONTENT_TYPE, content_type),
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; script-src 'self'; style-src 'self' 'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o=' 'sha256-gYiS/BvZvRcK27JIXTuwhZ3hs2+VJ1X+2gUlE+farlg='; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::CACHE_CONTROL, "no-cache"),
    ], body).into_response()
}

async fn diagnostics(State(state): State<HttpState>) -> Json<Value> {
    let mut result = state.registry.configuration_diagnostics();
    result["schema"] = json!("context_http.diagnostics.v1");
    result["version"] = json!(SERVER_VERSION);
    result["transport"] = json!("streamable-http");
    result["bind_loopback"] = json!(state.loopback);
    result["authentication"] = json!(state.security.bearer_token.is_some());
    result["update"] = json!(update_status(state.registry.state_root()));
    Json(result)
}

const UPDATE_STATUS: &str = "context_update.status.v1.json";
const UPDATE_REQUEST: &str = "context_update.request";

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct UpdateStatus {
    installed: Option<String>,
    latest: Option<String>,
    time: u64,
    state: String,
    mode: String,
    reason: String,
}

fn version_parts(value: &str) -> Option<[u64; 3]> {
    if value.len() > 32 {
        return None;
    }
    value
        .split('.')
        .map(|part| {
            if part.is_empty()
                || !part.bytes().all(|byte| byte.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
            {
                return None;
            }
            part.parse().ok()
        })
        .collect::<Option<Vec<_>>>()?
        .try_into()
        .ok()
}

fn update_status(root: &Path) -> Option<UpdateStatus> {
    let path = root.join(UPDATE_STATUS);
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(4097)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 4096 {
        return None;
    }
    let status: UpdateStatus = serde_json::from_slice(&bytes).ok()?;
    let installed = status.installed.as_deref().and_then(version_parts);
    let latest = status.latest.as_deref().and_then(version_parts);
    if (status.installed.is_none() || installed.is_some())
        && (status.latest.is_none() || latest.is_some())
        && matches!(status.mode.as_str(), "manual" | "auto")
        && matches!(
            status.reason.as_str(),
            "none"
                | "major"
                | "check_failed"
                | "verification_failed"
                | "replacement_failed"
                | "restart_failed"
                | "unhealthy"
        )
        && match status.state.as_str() {
            "available" | "updating" => installed.zip(latest).is_some_and(|(old, new)| old < new),
            "updated" => installed.is_some() && installed == latest,
            "current" => installed.zip(latest).is_some_and(|(old, new)| old >= new),
            "failed" => true,
            _ => false,
        }
    {
        Some(status)
    } else {
        None
    }
}

async fn request_update(State(state): State<HttpState>) -> Response {
    let root = state.registry.state_root();
    if !root.join("context_update.mode").is_file()
        || !update_status(root)
            .is_some_and(|status| status.state == "available" && status.reason != "major")
    {
        return StatusCode::CONFLICT.into_response();
    }
    match File::create_new(root.join(UPDATE_REQUEST)) {
        Ok(_) => (StatusCode::ACCEPTED, Json(json!({}))).into_response(),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            StatusCode::CONFLICT.into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
