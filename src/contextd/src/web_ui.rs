use super::{HttpState, SERVER_VERSION};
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
        .route("/ui/app.js", get(static_asset))
        .route("/ui/style.css", get(static_asset))
        .route("/v1/diagnostics", get(diagnostics))
}

pub(super) fn asset(path: &str) -> Option<(&'static str, &'static str)> {
    match path {
        "/ui/" => Some(("text/html; charset=utf-8", include_str!("../ui/index.html"))),
        "/ui/app.js" => Some((
            "text/javascript; charset=utf-8",
            include_str!("../ui/app.js"),
        )),
        "/ui/style.css" => Some(("text/css; charset=utf-8", include_str!("../ui/style.css"))),
        _ => None,
    }
}

async fn static_asset(uri: Uri) -> Response {
    let Some((content_type, body)) = asset(uri.path()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    ([
        (header::CONTENT_TYPE, content_type),
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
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
