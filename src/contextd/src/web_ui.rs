use super::{HttpState, LICENCE_NOTICES, LICENCE_NOTICES_JSON, SERVER_VERSION};
use axum::{
    Json, Router,
    extract::State,
    http::{StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::{Value, json};

pub(super) fn routes(router: Router<HttpState>) -> Router<HttpState> {
    router
        .route("/ui/", get(static_asset))
        .route("/ui/{file}", get(static_asset))
        .route("/v1/diagnostics", get(diagnostics))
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
    Json(result)
}
