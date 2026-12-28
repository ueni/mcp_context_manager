//! Native MCP transport and process lifecycle.

mod registry;
mod web_ui;

#[doc(hidden)]
pub use registry::ProjectRegistry;

use std::{
    env,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::{HeaderMap, Request, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use context_core::{
    ContextAdminRequest, ContextLookupRequest, ContextMemoryRequest, ContextPackRejectionClass,
    ContextPackRequest, ResultReferenceRequest, classify_context_pack_rejection,
    static_resource_text, unloaded_admin_response,
};
use rmcp::{
    ErrorData as McpError, RoleServer, ServerHandler, ServiceExt,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{
        Implementation, ListResourceTemplatesResult, ListResourcesResult, PaginatedRequestParams,
        ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, Resource,
        ResourceContents, ResourceTemplate, ServerCapabilities, ServerConfig,
    },
    service::RequestContext,
    tool, tool_handler, tool_router,
    transport::{
        stdio,
        streamable_http_server::{
            StreamableHttpServerConfig, StreamableHttpService,
            session::{
                SessionId, SessionManager,
                local::{LocalSessionManager, SessionConfig},
            },
        },
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

pub const SERVER_NAME: &str = "mcp-context-manager";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
const MCP_SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

type NativeMcpService = StreamableHttpService<ContextServer, LocalSessionManager>;

#[derive(Clone)]
pub struct ContextServer {
    registry: Arc<ProjectRegistry>,
    tool_router: ToolRouter<Self>,
}

impl ContextServer {
    pub fn new(registry: Arc<ProjectRegistry>) -> Self {
        Self {
            registry,
            tool_router: Self::tool_router(),
        }
    }
}

#[derive(Clone)]
struct HttpState {
    registry: Arc<ProjectRegistry>,
    security: Arc<HttpSecurity>,
    mcp_sessions: Arc<LocalSessionManager>,
    web_ui: bool,
    loopback: bool,
}

#[derive(Debug)]
struct HttpSecurity {
    bearer_token: Option<String>,
    allowed_hosts: Vec<String>,
    allowed_origins: Vec<String>,
    protected_resource: Option<ProtectedResourceConfig>,
}

#[derive(Debug)]
struct ProtectedResourceConfig {
    resource: String,
    metadata_url: String,
    authorization_servers: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ReferenceQuery {
    project_id: Option<String>,
    root_uri: Option<String>,
}

#[tool_router]
impl ContextServer {
    #[tool(
        description = "Check whether the native MCP process is responsive. Use this only for transport/readiness diagnosis; it returns `ok` and does not inspect or load a repository project."
    )]
    fn health(&self) -> String {
        "ok".to_owned()
    }

    #[tool(
        description = "Build the primary compact, cited context_pack.v2 for a repository task. Call this first for coding, review, debugging, tests, documentation, security, or general repository questions. Pass the exact task in `prompt`, set `client_profile`, include known `changed_files`/`focus_paths`, and select a project with `project_id` or `root_uri` when needed. For iterative turns, opt in with one stable `memory_session`; the project-local continuation automatically reuses the previous valid pack unless explicit `base_pack` or `known_evidence` delta state overrides it. The bounded response contains evidence cards, one top-level reuse diagnostic, and may return a local `more` reference for deferred details."
    )]
    async fn context_pack(
        &self,
        Parameters(request): Parameters<ContextPackRequest>,
    ) -> Result<String, String> {
        let encoded = run_context_pack_request(&self.registry, request).await?;
        String::from_utf8(encoded).map_err(|error| error.to_string())
    }

    #[tool(
        description = "Perform bounded targeted follow-up after context_pack. Choose `mode` for search, snippet, tree, symbols, references, impact, related_symbols, test_owners, chunk, explain_cache, wiki_search, or wiki_get; provide repository-relative paths and selectors only. Use this to resolve specific files, symbols, callers, tests, or omitted evidence without broad repository reads."
    )]
    fn context_lookup(
        &self,
        Parameters(mut request): Parameters<ContextLookupRequest>,
    ) -> Result<String, String> {
        if request.mode == "wiki_search" {
            return serde_json::to_string(
                &self
                    .registry
                    .shared_wiki_search(&request)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string());
        }
        let engine = self
            .registry
            .engine_for(request.project_id.as_deref(), request.root_uri.as_deref())
            .map_err(|error| error.to_string())?;
        request.project_id = Some(engine.project_id().to_owned());
        request.root_uri = None;
        let encoded = engine
            .context_lookup(&request)
            .map_err(|error| error.to_string())?;
        String::from_utf8(encoded).map_err(|error| error.to_string())
    }

    #[tool(
        description = "Read or update structured, non-secret repository memory. Use wiki_upsert/wiki_consolidate with the typed wiki payload for cited revisioned agent knowledge. Use the explicit memory modes for durable facts, summaries, decisions, validation results, or compaction; never store raw prompts, model responses, credentials, private conversation text, or host-absolute paths. Select the intended project explicitly when multiple projects are configured."
    )]
    fn context_memory(
        &self,
        Parameters(mut request): Parameters<ContextMemoryRequest>,
    ) -> Result<String, String> {
        let engine = self
            .registry
            .engine_for(request.project_id.as_deref(), request.root_uri.as_deref())
            .map_err(|error| error.to_string())?;
        request.project_id = Some(engine.project_id().to_owned());
        request.root_uri = None;
        let encoded = engine
            .context_memory(&request)
            .map_err(|error| error.to_string())?;
        String::from_utf8(encoded).map_err(|error| error.to_string())
    }

    #[tool(
        description = "Resolve a durable wiki/wiki_source reference object or a `ctxref-*` deferred result returned by context_pack or another tool. Supply the reference id (and expected hash when provided); resolution enforces project boundary, expiry, and content-integrity checks. Use before relying on omitted raw evidence for destructive edits, security conclusions, release claims, or other high-confidence decisions."
    )]
    fn result_reference_resolve(
        &self,
        Parameters(request): Parameters<ResultReferenceRequest>,
    ) -> Result<String, String> {
        let encoded = self
            .registry
            .result_reference_resolve(&request)
            .map_err(|error| error.to_string())?;
        String::from_utf8(encoded).map_err(|error| error.to_string())
    }

    #[tool(
        description = "Operate and inspect bounded generated server state. Use mode=wiki for status, refresh, history_deepen and ingest_submit/ingest_claim/ingest_status/ingest_retry/ingest_import/ingest_fail; the optional companion performs network/PDF work. Select `mode` for projects, health, index refresh/status, cache stats/prune/warmup, global monitor_usage, budgets/contracts, metrics and measurement matrices, benchmarks, state browser, quality evaluation, cache planning, instructions, resource proxy, or schema minification. Read-only global/project-list and monitor actions avoid loading a project where possible; mutation modes affect generated MCP state only, never repository source files."
    )]
    async fn context_admin(
        &self,
        Parameters(mut request): Parameters<ContextAdminRequest>,
    ) -> Result<String, String> {
        if request.mode == "monitor_usage" {
            return serde_json::to_string(
                &self
                    .registry
                    .bounded_monitor_usage(&request)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string());
        }
        if request.mode == "projects" {
            return serde_json::to_string(
                &self
                    .registry
                    .projects_payload(request.max_entries)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string());
        }
        if request.mode == "active_projects" {
            return serde_json::to_string(
                &self
                    .registry
                    .active_projects_payload(request.max_entries)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string());
        }
        if request.mode == "cached_projects" {
            return serde_json::to_string(
                &self
                    .registry
                    .cached_projects_payload(request.max_entries)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string());
        }
        if request.mode == "warmup" {
            let encoded = self
                .registry
                .context_admin_warmup_bounded(request.clone())
                .await
                .map_err(|error| error.to_string())?;
            return attach_runtime_status(encoded, &self.registry, &request.mode);
        }
        if is_read_only_admin_mode(&request.mode) {
            let (project_id, engine, known) = self
                .registry
                .cached_engine_for(request.project_id.as_deref(), request.root_uri.as_deref())
                .map_err(|error| error.to_string())?;
            request.project_id = Some(project_id);
            request.root_uri = None;
            let encoded = match engine {
                Some(engine) => engine.context_admin(&request).await,
                None => unloaded_admin_response(
                    &request,
                    request.project_id.as_deref().unwrap_or_default(),
                    if known { "unloaded" } else { "unknown_project" },
                ),
            }
            .map_err(|error| error.to_string())?;
            return attach_runtime_status(encoded, &self.registry, &request.mode);
        }
        let engine = self
            .registry
            .engine_for(request.project_id.as_deref(), request.root_uri.as_deref())
            .map_err(|error| error.to_string())?;
        request.project_id = Some(engine.project_id().to_owned());
        request.root_uri = None;
        let encoded = engine
            .context_admin(&request)
            .await
            .map_err(|error| error.to_string())?;
        attach_runtime_status(encoded, &self.registry, &request.mode)
    }
}

fn attach_runtime_status(
    encoded: Vec<u8>,
    registry: &ProjectRegistry,
    mode: &str,
) -> Result<String, String> {
    let mut value: Value = serde_json::from_slice(&encoded).map_err(|error| error.to_string())?;
    if matches!(mode, "health" | "metrics" | "measurement_report" | "warmup")
        && let Some(object) = value.as_object_mut()
    {
        object.insert("runtime".to_owned(), registry.runtime_status());
    }
    serde_json::to_string(&value).map_err(|error| error.to_string())
}

fn is_read_only_admin_mode(mode: &str) -> bool {
    matches!(
        mode,
        "metrics" | "measurement_matrix" | "measurement_report"
    )
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for ContextServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(
            ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .build(),
        )
        .with_server_info(Implementation::new(SERVER_NAME, SERVER_VERSION))
        .with_instructions("Native context manager with clean-break context_pack.v2")
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        Ok(ListResourcesResult::with_all_items(advertised_resources()))
    }

    async fn list_resource_templates(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, McpError> {
        Ok(ListResourceTemplatesResult::with_all_items(vec![
            ResourceTemplate::new("repo://file/{path}", "Repository file")
                .with_mime_type("text/plain"),
            ResourceTemplate::new("repo://tree/{path}", "Repository tree")
                .with_mime_type("application/json"),
            ResourceTemplate::new("repo://context/{reference_id}", "Deferred context")
                .with_mime_type("application/json"),
            ResourceTemplate::new(
                "repo://project/{project_id}/file/{path}",
                "Project repository file",
            )
            .with_mime_type("text/plain"),
        ]))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        let text = self
            .read_resource_text(&request.uri)
            .map_err(|error| McpError::invalid_params(error.to_string(), None))?;
        Ok(ReadResourceResult::new(vec![ResourceContents::text(text, request.uri)]).into())
    }
}

#[cfg(test)]
const ADVERTISED_RESOURCE_URIS: [&str; 4] = [
    "repo://summary",
    "repo://tree/.",
    "repo://metrics",
    "repo://instructions/context-pack",
];

fn advertised_resources() -> Vec<Resource> {
    vec![
        Resource::new("repo://summary", "Repository summary").with_mime_type("application/json"),
        Resource::new("repo://tree/.", "Repository tree").with_mime_type("application/json"),
        Resource::new("repo://metrics", "Repository metrics").with_mime_type("application/json"),
        Resource::new("repo://instructions/context-pack", "MCP-first instructions")
            .with_mime_type("application/json"),
    ]
}

impl ContextServer {
    fn read_resource_text(&self, uri: &str) -> Result<String, String> {
        if let Some(text) = static_resource_text(uri).map_err(|error| error.to_string())? {
            return Ok(text);
        }
        self.registry
            .engine_for(project_id_from_resource(uri), None)
            .map_err(|error| error.to_string())?
            .resource_text(uri)
            .map_err(|error| error.to_string())
    }
}

const LICENCE_NOTICES: &str = include_str!(concat!(env!("OUT_DIR"), "/THIRD-PARTY.txt"));
const LICENCE_NOTICES_JSON: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/THIRD-PARTY.json"));

pub async fn run_from_env() -> Result<()> {
    let mut args = env::args().skip(1);
    let mut transport = env::var("MCP_TRANSPORT").unwrap_or_else(|_| "stdio".to_owned());

    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--version" | "-V" => {
                println!("{SERVER_NAME} {SERVER_VERSION}");
                return Ok(());
            }
            "--licenses" => {
                if LICENCE_NOTICES.is_empty() {
                    println!("Licence notices are only part of release builds.");
                } else {
                    print!("{LICENCE_NOTICES}");
                }
                return Ok(());
            }
            "--transport" => {
                transport = args.next().context("--transport requires a value")?;
            }
            other => bail!("unknown argument: {other}"),
        }
    }

    let root = env::var_os("REPO_PATH")
        .map(PathBuf::from)
        .map_or_else(env::current_dir, Ok)
        .context("resolve repository root")?;
    let mut state = env::var_os("MCP_CONTEXT_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join(".mcp-context-manager"));
    if !state.is_absolute() {
        state = root.join(state);
    }
    let registry =
        Arc::new(ProjectRegistry::from_env(root, state).context("build native project registry")?);

    match transport.as_str() {
        "stdio" => run_stdio(registry).await,
        "streamable-http" | "http" => run_http(registry).await,
        other => bail!("unsupported MCP transport: {other}"),
    }
}

async fn run_stdio(registry: Arc<ProjectRegistry>) -> Result<()> {
    let service = ContextServer::new(Arc::clone(&registry))
        .serve(stdio())
        .await?;
    registry.start_post_readiness_warmup();
    service.waiting().await?;
    Ok(())
}

async fn run_http(registry: Arc<ProjectRegistry>) -> Result<()> {
    let port = env::var("PORT")
        .unwrap_or_else(|_| "8000".to_owned())
        .parse::<u16>()
        .context("PORT must be a valid TCP port")?;
    let host = env::var("HOST").unwrap_or_else(|_| "127.0.0.1".to_owned());
    let address: SocketAddr = format!("{host}:{port}")
        .parse()
        .context("HOST and PORT must form a valid socket address")?;
    let web_ui = env::var("MCP_HTTP_WEB_UI").as_deref() == Ok("1");
    let security = Arc::new(HttpSecurity::from_env(&host, port, web_ui)?);

    let cancellation = CancellationToken::new();
    let mut local_sessions = LocalSessionManager::default();
    let mut session_config = SessionConfig::default();
    session_config.keep_alive = Some(MCP_SESSION_IDLE_TIMEOUT);
    local_sessions.session_config = session_config;
    let session_manager = Arc::new(local_sessions);
    let mcp_config = StreamableHttpServerConfig::default()
        .with_json_response(true)
        .with_sse_keep_alive(None)
        .with_allowed_hosts(security.allowed_hosts.clone())
        .with_allowed_origins(security.allowed_origins.clone())
        .with_cancellation_token(cancellation.child_token());
    let mcp_registry = Arc::clone(&registry);
    let mcp: NativeMcpService = StreamableHttpService::new(
        move || Ok(ContextServer::new(Arc::clone(&mcp_registry))),
        Arc::clone(&session_manager),
        mcp_config,
    );
    let state = HttpState {
        registry: Arc::clone(&registry),
        security: Arc::clone(&security),
        mcp_sessions: Arc::clone(&session_manager),
        web_ui,
        loopback: address.ip().is_loopback(),
    };
    let app = Router::new()
        .route("/", get(root))
        .route("/healthz", get(healthz))
        .route("/mcp/healthz", get(healthz))
        .route(
            "/.well-known/oauth-protected-resource",
            get(protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(protected_resource_metadata),
        )
        .route("/v1/mcp/tools", get(mcp_tools_http))
        .route("/v1/context/pack", post(context_pack_http))
        .route("/v1/context/references/{reference_id}", get(reference_http))
        .route_service("/mcp", mcp);
    let app = if state.web_ui {
        web_ui::routes(app)
    } else {
        app
    };
    let app = app
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(state, validate_http_request));
    let listener = tokio::net::TcpListener::bind(address).await?;
    registry.start_post_readiness_warmup();

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(cancellation))
        .await?;
    Ok(())
}

async fn root() -> &'static str {
    SERVER_NAME
}

async fn healthz() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "ok": true,
        "server": SERVER_NAME,
        "version": SERVER_VERSION,
        "native": true
    }))
}

async fn mcp_tools_http() -> Json<Value> {
    let tools = [
        "context_pack",
        "context_lookup",
        "context_memory",
        "context_admin",
        "health",
        "result_reference_resolve",
    ];
    Json(json!({
        "schema": "context_http.mcp_tools.v1",
        "mcp_endpoint": "/mcp",
        "tool_count": tools.len(),
        "tools": tools,
        "descriptions": {
            "health": "Check transport readiness without loading a repository project.",
            "context_pack": "Primary compact cited repository context for coding, review, debugging, tests, documentation, and security tasks.",
            "context_lookup": "Bounded targeted follow-up for repository search, snippets, trees, symbols, relationships, tests, chunks, and references.",
            "context_memory": "Structured non-secret repository facts, summaries, decisions, validation, and compaction.",
            "context_admin": "Bounded project, index, cache, monitor, contract, metric, benchmark, quality, and generated-state operations.",
            "result_reference_resolve": "Boundary-, expiry-, and hash-checked resolution of deferred ctxref evidence."
        },
    }))
}

async fn protected_resource_metadata(State(state): State<HttpState>) -> Response {
    let Some(config) = state.security.protected_resource.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    Json(json!({
        "resource": config.resource,
        "authorization_servers": config.authorization_servers,
        "bearer_methods_supported": ["header"],
    }))
    .into_response()
}

/// `context_pack` body with the REST-only alias `task` for `prompt`.
struct RestContextPackRequest(ContextPackRequest);

impl<'de> serde::Deserialize<'de> for RestContextPackRequest {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut object = serde_json::Map::deserialize(deserializer)?;
        if !object.contains_key("prompt")
            && let Some(task) = object.remove("task")
        {
            object.insert("prompt".to_owned(), task);
        }
        ContextPackRequest::deserialize(Value::Object(object))
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

async fn context_pack_http(
    State(state): State<HttpState>,
    payload: Result<Json<RestContextPackRequest>, JsonRejection>,
) -> Response {
    context_pack_http_response(&state.registry, payload).await
}

async fn context_pack_http_response(
    registry: &Arc<ProjectRegistry>,
    payload: Result<Json<RestContextPackRequest>, JsonRejection>,
) -> Response {
    let request = match payload {
        Ok(Json(RestContextPackRequest(request))) => request,
        Err(JsonRejection::JsonDataError(error)) => {
            registry.record_context_pack_rejection(ContextPackRejectionClass::Schema);
            return rest_error(StatusCode::BAD_REQUEST, &error.body_text());
        }
        Err(error) => return error.into_response(),
    };
    match run_context_pack_request(registry, request).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(bytes))
            .expect("valid REST response"),
        Err(error) => rest_error(context_pack_http_error_status(&error), &error),
    }
}

fn context_pack_http_error_status(error: &str) -> StatusCode {
    if error.starts_with("context_pack busy")
        || error.starts_with("context_pack timed out")
        || error.starts_with("context_pack cancellation grace")
        || error.starts_with("context_pack freshness unavailable")
    {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::BAD_REQUEST
    }
}

async fn run_context_pack_request(
    registry: &Arc<ProjectRegistry>,
    request: ContextPackRequest,
) -> Result<Vec<u8>, String> {
    if let Err(error) = request.validate_limits() {
        registry.record_context_pack_rejection(ContextPackRejectionClass::Schema);
        return Err(error.to_string());
    }
    registry
        .context_pack_bounded(request)
        .await
        .map_err(|error| {
            registry.record_context_pack_rejection(classify_context_pack_rejection(&error));
            error.to_string()
        })
}

async fn reference_http(
    State(state): State<HttpState>,
    Path(reference_id): Path<String>,
    Query(query): Query<ReferenceQuery>,
) -> Response {
    let request = ResultReferenceRequest {
        reference_id,
        reference: None,
        expected_hash: String::new(),
        project_id: query.project_id,
        root_uri: query.root_uri,
    };
    match state.registry.result_reference_resolve(&request) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(bytes))
            .expect("valid reference response"),
        Err(error) => rest_error(StatusCode::BAD_REQUEST, &error.to_string()),
    }
}

async fn validate_http_request(
    State(state): State<HttpState>,
    mut request: Request<Body>,
    next: Next,
) -> Response {
    let security = &state.security;
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    if !host.is_some_and(|host| {
        security
            .allowed_hosts
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(host))
    }) {
        return rest_error(StatusCode::FORBIDDEN, "Host is not allowed");
    }
    let mut origins = request.headers().get_all(header::ORIGIN).iter();
    if let Some(origin) = origins.next()
        && (origins.next().is_some()
            || !origin.to_str().is_ok_and(|origin| {
                security
                    .allowed_origins
                    .iter()
                    .any(|allowed| allowed == origin)
            }))
    {
        return rest_error(StatusCode::FORBIDDEN, "Origin is not allowed");
    }
    let path = request.uri().path().to_owned();
    let is_metadata = matches!(
        path.as_str(),
        "/.well-known/oauth-protected-resource" | "/.well-known/oauth-protected-resource/mcp"
    );
    if !state.web_ui
        && (path.starts_with("/ui/") || matches!(path.as_str(), "/v1/diagnostics" | "/v1/update"))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let is_static = state.web_ui && web_ui::asset(&path).is_some();
    if let Some(expected) = security.bearer_token.as_deref()
        && !is_metadata
        && !is_static
    {
        let provided = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
            .map(|(_, token)| token.trim_start())
            .unwrap_or_default();
        if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
            let challenge = format!(
                "Bearer resource_metadata=\"{}\"",
                security
                    .protected_resource
                    .as_ref()
                    .expect("bearer authentication has protected resource metadata")
                    .metadata_url
            );
            return Response::builder()
                .status(StatusCode::UNAUTHORIZED)
                .header(header::WWW_AUTHENTICATE, challenge)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "schema": "context_http.error.v1",
                        "error": "unauthorized",
                        "message": "valid bearer authentication is required",
                    })
                    .to_string(),
                ))
                .expect("valid unauthorized response");
        }
    }

    if path == "/mcp" {
        if request.method() == axum::http::Method::POST {
            if !content_type_is_json(request.headers()) {
                return rest_error(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "Content-Type must be application/json",
                );
            }
            if !accepts_media(request.headers(), "application/json")
                || !accepts_media(request.headers(), "text/event-stream")
            {
                return rest_error(
                    StatusCode::NOT_ACCEPTABLE,
                    "Accept must allow application/json and text/event-stream",
                );
            }
            request.headers_mut().insert(
                header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("application/json"),
            );
            request.headers_mut().insert(
                header::ACCEPT,
                axum::http::HeaderValue::from_static("application/json, text/event-stream"),
            );
        } else if request.method() == axum::http::Method::GET {
            if !accepts_media(request.headers(), "text/event-stream") {
                return rest_error(
                    StatusCode::NOT_ACCEPTABLE,
                    "Accept must allow text/event-stream",
                );
            }
            request.headers_mut().insert(
                header::ACCEPT,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
        }

        if let Some(session_id) = request
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
        {
            if request.method() == axum::http::Method::DELETE {
                let session_id: SessionId = session_id.into();
                match state.mcp_sessions.has_session(&session_id).await {
                    Ok(true) => {}
                    Ok(false) => return StatusCode::NOT_FOUND.into_response(),
                    Err(_) => {
                        return rest_error(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            "failed to check MCP session",
                        );
                    }
                }
            }
        } else if request.method() == axum::http::Method::DELETE {
            return StatusCode::BAD_REQUEST.into_response();
        }
    }

    next.run(request).await
}

fn content_type_is_json(headers: &HeaderMap) -> bool {
    let Some(value) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let mut parts = value.split(';');
    if !parts
        .next()
        .is_some_and(|media_type| media_type.trim().eq_ignore_ascii_case("application/json"))
    {
        return false;
    }
    parts.all(valid_media_parameter)
}

fn accepts_media(headers: &HeaderMap, representation: &str) -> bool {
    let mut best_specificity = None;
    let mut best_quality = 0.0_f32;
    for header_value in headers.get_all(header::ACCEPT) {
        let Ok(header_value) = header_value.to_str() else {
            continue;
        };
        for range in header_value.split(',') {
            let mut parts = range.split(';');
            let Some(media_range) = parts.next().map(str::trim) else {
                continue;
            };
            let Some(specificity) = media_range_specificity(media_range, representation) else {
                continue;
            };
            let mut quality = 1.0_f32;
            let mut valid = true;
            for parameter in parts {
                let parameter = parameter.trim();
                let Some((name, value)) = parameter.split_once('=') else {
                    valid = false;
                    break;
                };
                if name.trim().eq_ignore_ascii_case("q") {
                    quality = match value.trim().parse::<f32>() {
                        Ok(value) if (0.0..=1.0).contains(&value) => value,
                        _ => {
                            valid = false;
                            break;
                        }
                    };
                }
            }
            if !valid {
                continue;
            }
            match best_specificity {
                None => {
                    best_specificity = Some(specificity);
                    best_quality = quality;
                }
                Some(best) if specificity > best => {
                    best_specificity = Some(specificity);
                    best_quality = quality;
                }
                Some(best) if specificity == best => {
                    best_quality = best_quality.max(quality);
                }
                Some(_) => {}
            }
        }
    }
    best_specificity.is_some() && best_quality > 0.0
}

fn media_range_specificity(media_range: &str, representation: &str) -> Option<u8> {
    if media_range.eq_ignore_ascii_case(representation) {
        return Some(2);
    }
    let (range_type, range_subtype) = media_range.split_once('/')?;
    let (representation_type, _) = representation.split_once('/')?;
    if range_type.trim() == "*" && range_subtype.trim() == "*" {
        Some(0)
    } else if range_type.trim().eq_ignore_ascii_case(representation_type)
        && range_subtype.trim() == "*"
    {
        Some(1)
    } else {
        None
    }
}

fn valid_media_parameter(parameter: &str) -> bool {
    parameter
        .trim()
        .split_once('=')
        .is_some_and(|(name, value)| !name.trim().is_empty() && !value.trim().is_empty())
}

fn rest_error(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(json!({
            "schema": "context_http.error.v1",
            "error": if status == StatusCode::BAD_REQUEST {"bad_request"} else {"request_rejected"},
            "message": message,
        })),
    )
        .into_response()
}

fn default_http_origins(port: u16, web_ui: bool) -> Vec<String> {
    let mut origins = vec![
        format!("http://localhost:{port}"),
        format!("http://127.0.0.1:{port}"),
    ];
    // Browsers omit the default HTTP port when serializing Origin.
    if web_ui && port == 80 {
        origins.extend(["http://localhost".to_owned(), "http://127.0.0.1".to_owned()]);
    }
    origins
}

impl HttpSecurity {
    fn from_env(host: &str, port: u16, web_ui: bool) -> Result<Self> {
        let configured_hosts = split_csv_env("MCP_HTTP_ALLOWED_HOSTS");
        let allowed_hosts = if configured_hosts.is_empty() {
            let mut hosts = vec![
                "localhost".to_owned(),
                format!("localhost:{port}"),
                "127.0.0.1".to_owned(),
                format!("127.0.0.1:{port}"),
                "[::1]".to_owned(),
                format!("[::1]:{port}"),
            ];
            if host != "0.0.0.0" && host != "::" {
                hosts.push(host.to_owned());
                hosts.push(format!("{host}:{port}"));
            }
            hosts
        } else {
            configured_hosts
        };
        let configured_origins = split_csv_env("MCP_HTTP_ALLOWED_ORIGINS");
        let allowed_origins = if configured_origins.is_empty() {
            default_http_origins(port, web_ui)
        } else {
            configured_origins
        };
        let bearer_token = env::var("MCP_HTTP_BEARER_TOKEN")
            .ok()
            .filter(|token| !token.trim().is_empty());
        let configured_public_base = env::var("MCP_HTTP_PUBLIC_BASE_URL")
            .ok()
            .filter(|value| !value.trim().is_empty());
        let public_base_url = match configured_public_base.as_deref() {
            Some(value) => Some(
                validate_absolute_url(value, true, true)
                    .context("MCP_HTTP_PUBLIC_BASE_URL must be a valid public origin")?,
            ),
            None if bearer_token.is_some() => {
                bail!("MCP_HTTP_PUBLIC_BASE_URL is required when MCP_HTTP_BEARER_TOKEN is set")
            }
            None => None,
        };
        let authorization_servers = split_csv_env("MCP_HTTP_AUTHORIZATION_SERVERS");
        let protected_resource = if bearer_token.is_some() {
            if authorization_servers.is_empty() {
                bail!(
                    "MCP_HTTP_AUTHORIZATION_SERVERS is required when MCP_HTTP_BEARER_TOKEN is set"
                );
            }
            let authorization_servers = authorization_servers
                .into_iter()
                .map(|value| {
                    validate_absolute_url(&value, false, false)
                        .context("MCP_HTTP_AUTHORIZATION_SERVERS contains an invalid URL")
                })
                .collect::<Result<Vec<_>>>()?;
            Some(ProtectedResourceConfig {
                resource: format!(
                    "{}/mcp",
                    public_base_url
                        .as_deref()
                        .expect("bearer authentication requires a public base URL")
                ),
                metadata_url: format!(
                    "{}/.well-known/oauth-protected-resource/mcp",
                    public_base_url
                        .as_deref()
                        .expect("bearer authentication requires a public base URL")
                ),
                authorization_servers,
            })
        } else {
            None
        };
        Ok(Self {
            bearer_token,
            allowed_hosts,
            allowed_origins,
            protected_resource,
        })
    }
}

fn validate_absolute_url(
    value: &str,
    origin_only: bool,
    allow_loopback_http: bool,
) -> Result<String> {
    let value = value.trim();
    let uri = value
        .parse::<axum::http::Uri>()
        .context("URL is not a valid absolute URI")?;
    let scheme = uri.scheme_str().context("URL must include a scheme")?;
    if !matches!(scheme, "http" | "https") {
        bail!("URL scheme must be https (or http for loopback development)");
    }
    let authority = uri.authority().context("URL must include an authority")?;
    if authority.as_str().contains('@') {
        bail!("URL must not contain user information");
    }
    if scheme == "http" && !(allow_loopback_http && is_loopback_host(authority.host())) {
        bail!("URL must use https");
    }
    if uri.query().is_some() {
        bail!("URL must not contain a query");
    }
    if origin_only && !matches!(uri.path(), "" | "/") {
        bail!("public base URL must not contain a path");
    }
    Ok(if origin_only {
        value.trim_end_matches('/').to_owned()
    } else {
        value.to_owned()
    })
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
        .is_ok_and(|address| address.is_loopback())
}

fn split_csv_env(name: &str) -> Vec<String> {
    env::var(name)
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .collect()
}

fn constant_time_eq(expected: &[u8], provided: &[u8]) -> bool {
    let length = expected.len().max(provided.len());
    let mut difference = expected.len() ^ provided.len();
    for index in 0..length {
        difference |= usize::from(expected.get(index).copied().unwrap_or_default())
            ^ usize::from(provided.get(index).copied().unwrap_or_default());
    }
    difference == 0
}

#[cfg(unix)]
async fn shutdown_signal(cancellation: CancellationToken) {
    use tokio::signal::unix::{SignalKind, signal};

    if let Ok(mut terminate) = signal(SignalKind::terminate()) {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    } else {
        let _ = tokio::signal::ctrl_c().await;
    }
    cancellation.cancel();
}

#[cfg(not(unix))]
async fn shutdown_signal(cancellation: CancellationToken) {
    let _ = tokio::signal::ctrl_c().await;
    cancellation.cancel();
}

fn project_id_from_resource(uri: &str) -> Option<&str> {
    uri.strip_prefix("repo://project/")
        .and_then(|rest| rest.split_once('/'))
        .map(|(project_id, _)| project_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use std::time::Instant;

    #[test]
    fn web_ui_default_port_origins() {
        let origins = default_http_origins(80, true);
        assert!(origins.contains(&"http://localhost".to_owned()));
        assert!(origins.contains(&"http://127.0.0.1".to_owned()));
        assert!(origins.contains(&"http://127.0.0.1:80".to_owned()));
        assert_eq!(
            default_http_origins(80, false),
            ["http://localhost:80", "http://127.0.0.1:80"]
        );
        assert_eq!(
            default_http_origins(8765, true),
            ["http://localhost:8765", "http://127.0.0.1:8765"]
        );
    }

    #[test]
    fn freshness_unavailable_is_a_retryable_http_error() {
        assert_eq!(
            context_pack_http_error_status(
                "context_pack freshness unavailable; retry after repository stabilization or warmup"
            ),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    async fn rest_body(body: String) -> Result<Json<RestContextPackRequest>, JsonRejection> {
        use axum::extract::FromRequest;
        let request = Request::post("/v1/context/pack")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .expect("REST request");
        Json::from_request(request, &()).await
    }

    #[tokio::test]
    async fn context_pack_rest_body_is_typed_and_bounded() {
        let accepted = |body: Value| async move {
            rest_body(body.to_string())
                .await
                .map(|Json(request)| request.0.prompt)
        };
        assert_eq!(accepted(json!({"prompt": "a"})).await.unwrap(), "a");
        assert_eq!(accepted(json!({"task": "b"})).await.unwrap(), "b");
        for body in [
            json!(["a"]),
            json!("a"),
            json!({}),
            json!({"prompt": "a", "task": "b"}),
            json!({"prompt": "a", "unknown": 1}),
            json!({"prompt": 1}),
        ] {
            assert!(matches!(
                accepted(body).await,
                Err(JsonRejection::JsonDataError(_))
            ));
        }
        let oversized = accepted(json!({"prompt": "a".repeat(3 * 1024 * 1024)})).await;
        assert_eq!(
            oversized.unwrap_err().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );

        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("README.md"), "# fixture\n").expect("project marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let response =
            context_pack_http_response(&registry, rest_body("[]".to_owned()).await).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes();
        let body: Value = serde_json::from_slice(&body).expect("REST error JSON");
        assert_eq!(body["schema"], "context_http.error.v1");
    }

    #[tokio::test]
    async fn context_pack_prompt_validation_has_mcp_rest_parity() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("README.md"), "# prompt fixture\n")
            .expect("project marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let server = ContextServer::new(Arc::clone(&registry));

        for prompt in ["", " \t\r\n"] {
            let request: ContextPackRequest =
                serde_json::from_value(json!({"prompt": prompt})).expect("MCP request");
            let mcp_error = server
                .context_pack(Parameters(request))
                .await
                .expect_err("MCP must reject an empty prompt");
            assert_eq!(mcp_error, "prompt is required");

            let response = context_pack_http_response(
                &registry,
                rest_body(json!({"prompt": prompt}).to_string()).await,
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let body = response
                .into_body()
                .collect()
                .await
                .expect("REST error body")
                .to_bytes();
            let body: Value = serde_json::from_slice(&body).expect("REST error JSON");
            assert_eq!(body["message"], mcp_error);
        }

        // Complete initial wiki ingestion before comparing the two transport responses.
        let engine = registry.default_engine().expect("constructed engine");
        let refresh: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "wiki", "action": "refresh"}))
                .expect("wiki refresh request");
        engine.context_admin(&refresh).await.expect("wiki refresh");

        let prompt = "Review prompt validation";
        let request: ContextPackRequest =
            serde_json::from_value(json!({"prompt": prompt})).expect("valid MCP request");
        let mcp: Value = serde_json::from_str(
            &server
                .context_pack(Parameters(request))
                .await
                .expect("valid MCP response"),
        )
        .expect("MCP context_pack.v2 JSON");
        assert_eq!(mcp["v"], 2);

        let response = context_pack_http_response(
            &registry,
            rest_body(json!({"prompt": prompt}).to_string()).await,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = response
            .into_body()
            .collect()
            .await
            .expect("REST context_pack body")
            .to_bytes();
        let rest: Value = serde_json::from_slice(&body).expect("REST context_pack.v2 JSON");
        assert_eq!(rest, mcp);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn bounded_context_pack_keeps_single_worker_runtime_responsive() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        for file in 0..300 {
            let mut source = String::new();
            for line in 0..80 {
                source.push_str(&format!("fn fixture_{file}_{line}() {{}}\n"));
            }
            std::fs::write(root.path().join(format!("fixture-{file}.rs")), source)
                .expect("source fixture");
        }
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let request: ContextPackRequest = serde_json::from_value(json!({
            "prompt": "find fixture implementation",
            "max_items": 4
        }))
        .expect("pack request");
        let pack_registry = Arc::clone(&registry);
        let pack = tokio::spawn(async move { pack_registry.context_pack_bounded(request).await });

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if registry.blocking_snapshot().1 > 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blocking job starts");
        tokio::time::timeout(
            Duration::from_millis(100),
            tokio::time::sleep(Duration::from_millis(5)),
        )
        .await
        .expect("runtime ticker remains responsive");
        assert_eq!(ContextServer::new(Arc::clone(&registry)).health(), "ok");

        let response = tokio::time::timeout(Duration::from_secs(20), pack)
            .await
            .expect("bounded pack deadline")
            .expect("pack task")
            .expect("context pack");
        assert!(!response.is_empty());
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn expired_blocking_job_cooperatively_releases_permit() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        for file in 0..500 {
            let source = (0..120)
                .map(|line| format!("fn timeout_fixture_{file}_{line}() {{}}\n"))
                .collect::<String>();
            std::fs::write(root.path().join(format!("timeout-{file}.rs")), source)
                .expect("source fixture");
        }
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry")
            .with_blocking_configuration(
                1,
                Duration::from_millis(20),
                Duration::from_millis(15),
            ),
        );
        let request: ContextPackRequest = serde_json::from_value(json!({
            "prompt": "find timeout fixture",
            "max_items": 4
        }))
        .expect("pack request");

        let error = registry
            .context_pack_bounded(request)
            .await
            .expect_err("request must expire before the large cold build completes")
            .to_string();
        assert!(
            error.starts_with("context_pack timed out")
                || error.starts_with("context_pack cancellation grace")
        );
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let (_, active, queued, _, timeouts) = registry.blocking_snapshot();
                if active == 0 && queued == 0 && timeouts == 1 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cancelled job returns counters and permit to baseline");
    }

    fn bounded_fixture_registry(
        files: usize,
        timeout: Duration,
        grace: Duration,
        limit: usize,
    ) -> (tempfile::TempDir, tempfile::TempDir, Arc<ProjectRegistry>) {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        for file in 0..files {
            std::fs::write(
                root.path().join(format!("source-{file}.rs")),
                format!("fn bounded_fixture_{file}() {{}}\n"),
            )
            .expect("source");
        }
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry")
            .with_blocking_configuration(limit, timeout, grace),
        );
        (root, state, registry)
    }

    fn bounded_request(prompt: &str) -> ContextPackRequest {
        serde_json::from_value(json!({"prompt": prompt, "max_items": 2})).expect("pack request")
    }

    fn test_mcp_service(
        registry: Arc<ProjectRegistry>,
        idle_timeout: Duration,
    ) -> (NativeMcpService, Arc<LocalSessionManager>) {
        let mut sessions = LocalSessionManager::default();
        sessions.session_config.keep_alive = Some(idle_timeout);
        let sessions = Arc::new(sessions);
        let service = StreamableHttpService::new(
            move || Ok(ContextServer::new(Arc::clone(&registry))),
            Arc::clone(&sessions),
            StreamableHttpServerConfig::default()
                .with_json_response(true)
                .with_sse_keep_alive(None),
        );
        (service, sessions)
    }

    async fn test_mcp_post(
        service: NativeMcpService,
        message: Value,
        version: &str,
        session: Option<&str>,
    ) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut request = Request::post("/mcp")
            .header(header::HOST, "localhost")
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONTENT_TYPE, "application/json")
            .header("MCP-Protocol-Version", version);
        if let Some(session) = session {
            request = request.header("Mcp-Session-Id", session);
        }
        if version == "2026-07-28" {
            request = request.header("Mcp-Method", message["method"].as_str().unwrap());
            if let Some(name) = message["params"]["name"].as_str() {
                request = request.header("Mcp-Name", name);
            }
        }
        let response = tower::ServiceExt::oneshot(
            service,
            request
                .body(Body::from(message.to_string()))
                .expect("MCP request"),
        )
        .await
        .expect("MCP response");
        let (parts, body) = response.into_parts();
        let body = body.collect().await.expect("response body").to_bytes();
        (parts.status, parts.headers, body.to_vec())
    }

    fn sessionless_pack() -> Value {
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {
                "name": "context_pack",
                "arguments": {"prompt": "find bounded fixture"},
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientInfo": {"name": "test", "version": "1"},
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }
        })
    }

    #[tokio::test]
    async fn sessionless_mcp_obeys_concurrency_limit_and_deadline() {
        let (_root, _state, registry) =
            bounded_fixture_registry(1, Duration::from_millis(200), Duration::from_millis(50), 1);
        registry.default_engine().expect("prebuilt engine");
        let (service, _) = test_mcp_service(Arc::clone(&registry), MCP_SESSION_IDLE_TIMEOUT);
        let permit = registry.hold_blocking_permit().await;
        let (status, headers, body) =
            test_mcp_post(service.clone(), sessionless_pack(), "2026-07-28", None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!headers.contains_key("mcp-session-id"));
        let response: Value = serde_json::from_slice(&body).expect("MCP JSON");
        assert_eq!(response["result"]["isError"], true);
        assert!(
            response["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .starts_with("context_pack busy")
        );
        assert_eq!(registry.blocking_snapshot().1, 0);
        drop(permit);

        registry.set_blocking_hook(Arc::new(|control| {
            loop {
                control.check()?;
                std::thread::sleep(Duration::from_millis(1));
            }
        }));
        let (status, _, body) =
            test_mcp_post(service, sessionless_pack(), "2026-07-28", None).await;
        assert_eq!(status, StatusCode::OK);
        let response: Value = serde_json::from_slice(&body).expect("MCP JSON");
        assert_eq!(response["result"]["isError"], true);
        let error = response["result"]["content"][0]["text"].as_str().unwrap();
        assert!(
            error.starts_with("context_pack timed out")
                || error.starts_with("context_pack cancellation grace"),
            "{error}"
        );
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
    }

    #[tokio::test]
    async fn sessionless_mcp_selects_each_project_independently() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        let alternate = tempfile::tempdir().expect("alternate project");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        std::fs::write(root.path().join("source-0.rs"), "fn bounded_fixture() {}\n")
            .expect("default source");
        std::fs::write(alternate.path().join("Cargo.toml"), "[workspace]\n")
            .expect("alternate project marker");
        std::fs::write(
            alternate.path().join("alternate.rs"),
            "fn alternate_fixture() {}\n",
        )
        .expect("alternate source");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                vec![root.path().to_owned(), alternate.path().to_owned()],
                Vec::new(),
            )
            .expect("registry"),
        );
        let (service, _) = test_mcp_service(registry, MCP_SESSION_IDLE_TIMEOUT);
        let mut message = sessionless_pack();
        message["params"]["arguments"] = json!({
            "prompt": "find alternate_fixture",
            "root_uri": url::Url::from_directory_path(alternate.path()).expect("root URI").as_str(),
            "focus_paths": ["alternate.rs"],
        });
        let (status, _, body) = test_mcp_post(service.clone(), message, "2026-07-28", None).await;
        assert_eq!(status, StatusCode::OK);
        let response: Value = serde_json::from_slice(&body).expect("MCP JSON");
        assert_ne!(response["result"]["isError"], true, "{response}");
        let pack: Value = serde_json::from_str(
            response["result"]["content"][0]["text"]
                .as_str()
                .expect("pack text"),
        )
        .expect("pack JSON");
        assert_eq!(pack["v"], 2);
        assert_eq!(pack["paths"], json!(["alternate.rs"]));

        let mut message = sessionless_pack();
        message["params"]["arguments"]["focus_paths"] = json!(["source-0.rs"]);
        let (status, _, body) = test_mcp_post(service, message, "2026-07-28", None).await;
        assert_eq!(status, StatusCode::OK);
        let response: Value = serde_json::from_slice(&body).expect("MCP JSON");
        assert_ne!(response["result"]["isError"], true, "{response}");
        let pack: Value = serde_json::from_str(
            response["result"]["content"][0]["text"]
                .as_str()
                .expect("pack text"),
        )
        .expect("pack JSON");
        assert_eq!(pack["paths"], json!(["source-0.rs"]));
    }

    #[tokio::test(start_paused = true)]
    async fn legacy_mcp_sessions_expire_after_idle_timeout() {
        assert_eq!(MCP_SESSION_IDLE_TIMEOUT, Duration::from_secs(30 * 60));
        let (_root, _state, registry) =
            bounded_fixture_registry(1, Duration::from_secs(5), Duration::from_millis(50), 1);
        // Exercise the same session manager with a short idle timeout.
        let (service, sessions) = test_mcp_service(registry, Duration::from_millis(300));
        for version in ["2025-03-26", "2025-06-18", "2025-11-25"] {
            let (status, headers, _) = test_mcp_post(
                service.clone(),
                json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                    "protocolVersion":version,"capabilities":{},"clientInfo":{"name":"test","version":"1"}
                }}),
                version, None,
            ).await;
            assert_eq!(status, StatusCode::OK);
            let session = headers["mcp-session-id"].to_str().unwrap();
            let (status, _, _) = test_mcp_post(
                service.clone(),
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                version,
                Some(session),
            )
            .await;
            assert_eq!(status, StatusCode::ACCEPTED);
            let (status, _, _) = test_mcp_post(
                service.clone(),
                json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
                version,
                Some(session),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let session_id: SessionId = session.to_owned().into();
            tokio::time::advance(Duration::from_millis(100)).await;
            assert!(
                sessions
                    .has_session(&session_id)
                    .await
                    .expect("session lookup before timeout")
            );
            let (status, _, _) = test_mcp_post(
                service.clone(),
                json!({"jsonrpc":"2.0","id":3,"method":"tools/list"}),
                version,
                Some(session),
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            let idle_since = tokio::time::Instant::now();
            tokio::time::timeout(Duration::from_secs(3), async {
                while sessions
                    .has_session(&session_id)
                    .await
                    .expect("session lookup")
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("idle session expires");
            assert!(idle_since.elapsed() >= Duration::from_millis(300));
            let (status, _, _) = test_mcp_post(
                service.clone(),
                json!({"jsonrpc":"2.0","id":4,"method":"tools/list"}),
                version,
                Some(session),
            )
            .await;
            assert_eq!(status, StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn queue_deadline_is_stable_before_server_budget() {
        let (_root, _state, registry) =
            bounded_fixture_registry(1, Duration::from_millis(100), Duration::from_millis(25), 1);
        let permit = registry.hold_blocking_permit().await;
        let started = Instant::now();
        let error = registry
            .context_pack_bounded(bounded_request("queued timeout"))
            .await
            .expect_err("queue must time out")
            .to_string();
        let elapsed = started.elapsed();
        drop(permit);
        assert!(error.starts_with("context_pack busy"));
        assert!(elapsed >= Duration::from_millis(50));
        assert!(elapsed < Duration::from_millis(100));
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_queue_waiter_never_starts_or_owns_singleflight() {
        let (_root, _state, registry) =
            bounded_fixture_registry(10, Duration::from_secs(10), Duration::from_millis(100), 1);
        let permit = registry.hold_blocking_permit().await;
        let waiting_registry = Arc::clone(&registry);
        let waiter = tokio::spawn(async move {
            waiting_registry
                .context_pack_bounded(bounded_request("cancelled waiter"))
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while registry.blocking_snapshot().2 == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("waiter queued");
        waiter.abort();
        let _ = waiter.await;
        drop(permit);
        tokio::task::yield_now().await;
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 0);
        assert_eq!(registry.runtime_status()["blocking"]["cancellations"], 1);
        assert_eq!(registry.blocking_snapshot().2, 0);

        registry
            .context_pack_bounded(bounded_request("surviving waiter"))
            .await
            .expect("surviving request");
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn public_bounded_path_limits_jobs_and_singleflights_cold_engine() {
        let (_root, _state, registry) =
            bounded_fixture_registry(200, Duration::from_secs(10), Duration::from_millis(100), 2);
        let first_registry = Arc::clone(&registry);
        let second_registry = Arc::clone(&registry);
        let first = tokio::spawn(async move {
            first_registry
                .context_pack_bounded(bounded_request("same cold project one"))
                .await
        });
        let second = tokio::spawn(async move {
            second_registry
                .context_pack_bounded(bounded_request("same cold project two"))
                .await
        });
        first.await.expect("first task").expect("first pack");
        second.await.expect("second task").expect("second pack");
        let status = registry.runtime_status();
        assert_eq!(status["blocking"]["engine_builds"], 1);
        assert!(
            status["blocking"]["active_peak"]
                .as_u64()
                .unwrap_or_default()
                <= 2
        );
        assert_eq!(status["blocking"]["active"], 0);
        assert_eq!(status["blocking"]["queued"], 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn post_readiness_warmup_reports_lifecycle_to_ready() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let (_root, _state, registry) =
            bounded_fixture_registry(20, Duration::from_secs(10), Duration::from_millis(100), 1);
        let permit = registry.hold_blocking_permit().await;
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let hook_entered = Arc::clone(&entered);
        let hook_release = Arc::clone(&release);
        registry.set_blocking_hook(Arc::new(move |_| {
            hook_entered.store(true, Ordering::Release);
            while !hook_release.load(Ordering::Acquire) {
                std::thread::yield_now();
            }
            Ok(())
        }));
        registry.start_post_readiness_warmup();
        assert_eq!(registry.runtime_status()["warmup"]["state"], "queued");
        tokio::task::yield_now().await;
        assert_eq!(registry.runtime_status()["warmup"]["state"], "queued");
        drop(permit);
        tokio::time::timeout(Duration::from_secs(10), async {
            while !entered.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("warmup enters build");
        assert_eq!(registry.runtime_status()["warmup"]["state"], "building");
        release.store(true, Ordering::Release);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                match registry.runtime_status()["warmup"]["state"].as_str() {
                    Some("ready") => break,
                    Some("failed") => panic!("warmup failed"),
                    _ => tokio::task::yield_now().await,
                }
            }
        })
        .await
        .expect("warmup reaches ready");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn post_readiness_warmup_reports_failed_state() {
        let (_root, _state, registry) =
            bounded_fixture_registry(20, Duration::from_secs(10), Duration::from_millis(100), 1);
        registry.set_blocking_hook(Arc::new(|_| {
            Err(anyhow::anyhow!("controlled warmup failure"))
        }));
        registry.start_post_readiness_warmup();
        tokio::time::timeout(Duration::from_secs(10), async {
            while registry.runtime_status()["warmup"]["state"] != "failed" {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("warmup reaches failed");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn public_metrics_cover_bounded_phases_without_request_or_path_content() {
        let (root, _state, registry) =
            bounded_fixture_registry(20, Duration::from_secs(10), Duration::from_millis(100), 2);
        let prompt = "private prompt sentinel must not enter metrics";
        registry
            .context_pack_bounded(bounded_request(prompt))
            .await
            .expect("bounded pack");
        let server = ContextServer::new(Arc::clone(&registry));
        let request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "metrics"})).expect("metrics request");
        let response = server
            .context_admin(Parameters(request))
            .await
            .expect("metrics response");
        let metrics: Value = serde_json::from_str(&response).expect("metrics JSON");
        for field in [
            "queue_wait_micros_total",
            "engine_load_micros_total",
            "pack_micros_total",
            "total_micros",
            "post_timeout_micros_total",
            "deadline_remaining_ms_last",
            "cancellations",
            "timeouts",
            "queued",
            "singleflight_waiters",
        ] {
            assert!(
                metrics["runtime"]["blocking"][field].as_u64().is_some(),
                "{field}"
            );
        }
        for field in [
            "signature_scan",
            "refresh",
            "index_state_io",
            "retrieval",
            "serialization",
        ] {
            assert!(
                metrics["index_freshness"]["phase_micros"][field]
                    .as_u64()
                    .is_some(),
                "{field}"
            );
        }
        assert!(!response.contains(prompt));
        assert!(!response.contains(root.path().to_string_lossy().as_ref()));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn manual_warmup_queue_obeys_the_server_deadline_without_starting_repository_work() {
        let (_root, _state, registry) =
            bounded_fixture_registry(1, Duration::from_millis(100), Duration::from_millis(25), 1);
        let permit = registry.hold_blocking_permit().await;
        let server = ContextServer::new(Arc::clone(&registry));
        let request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "warmup"})).expect("warmup request");
        let started = Instant::now();
        let error = server
            .context_admin(Parameters(request))
            .await
            .expect_err("queued warmup must expire before repository work starts");
        let elapsed = started.elapsed();
        drop(permit);

        assert!(error.starts_with("context_admin warmup busy"));
        assert!(elapsed >= Duration::from_millis(50));
        assert!(elapsed < Duration::from_millis(100));
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 0);
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn manual_warmup_uses_bounded_executor_and_keeps_async_runtime_responsive() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let (_root, _state, registry) =
            bounded_fixture_registry(20, Duration::from_secs(5), Duration::from_millis(100), 1);
        let server = ContextServer::new(Arc::clone(&registry));
        let request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "warmup"})).expect("warmup request");
        // Complete the cold warmup before timing the controlled executor phase.
        let response = server
            .context_admin(Parameters(request.clone()))
            .await
            .expect("cold warmup response");
        let response: Value = serde_json::from_str(&response).expect("cold warmup JSON");
        assert_eq!(response["schema"], "context_index.warmup.v1");
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 1);
        assert_eq!(registry.runtime_status()["blocking"]["completed"], 1);
        let permit = registry.hold_blocking_permit().await;
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let hook_entered = Arc::clone(&entered);
        let hook_release = Arc::clone(&release);
        registry.set_blocking_hook(Arc::new(move |control| {
            hook_entered.store(true, Ordering::Release);
            while !hook_release.load(Ordering::Acquire) {
                control.check()?;
                std::thread::yield_now();
            }
            Ok(())
        }));

        let warmup = tokio::spawn(async move { server.context_admin(Parameters(request)).await });
        tokio::time::timeout(Duration::from_secs(1), async {
            while registry.blocking_snapshot().2 == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("manual warmup queues behind the shared permit");
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 1);
        assert_eq!(registry.runtime_status()["blocking"]["completed"], 1);
        assert_eq!(registry.blocking_snapshot().0, 0);
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert!(!entered.load(Ordering::Acquire));

        tokio::time::timeout(
            Duration::from_millis(100),
            tokio::time::sleep(Duration::from_millis(5)),
        )
        .await
        .expect("ticker remains responsive while warmup is queued");
        drop(permit);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !entered.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("manual warmup enters blocking executor");
        assert_eq!(registry.runtime_status()["blocking"]["active"], 1);

        tokio::time::timeout(
            Duration::from_millis(100),
            tokio::time::sleep(Duration::from_millis(5)),
        )
        .await
        .expect("ticker remains responsive while warmup repository work is stalled");
        release.store(true, Ordering::Release);
        let response = warmup.await.expect("warmup task").expect("warmup response");
        let response: Value = serde_json::from_str(&response).expect("warmup JSON");
        assert_eq!(response["schema"], "context_index.warmup.v1");
        assert_eq!(registry.runtime_status()["blocking"]["engine_builds"], 1);
        assert_eq!(registry.runtime_status()["blocking"]["completed"], 2);
        assert_eq!(registry.blocking_snapshot().0, 1);
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn controlled_stalled_job_leaves_ticker_health_and_lightweight_mcp_responsive() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let (_root, _state, registry) =
            bounded_fixture_registry(10, Duration::from_secs(5), Duration::from_millis(100), 1);
        registry.default_engine().expect("prebuilt engine");
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let hook_entered = Arc::clone(&entered);
        let hook_release = Arc::clone(&release);
        registry.set_blocking_hook(Arc::new(move |control| {
            hook_entered.store(true, Ordering::Release);
            while !hook_release.load(Ordering::Acquire) {
                control.check()?;
                std::thread::yield_now();
            }
            Ok(())
        }));
        let pack_registry = Arc::clone(&registry);
        let pack = tokio::spawn(async move {
            pack_registry
                .context_pack_bounded(bounded_request("stalled build"))
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while !entered.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("stalled phase entered");

        tokio::time::timeout(
            Duration::from_millis(100),
            tokio::time::sleep(Duration::from_millis(5)),
        )
        .await
        .expect("ticker responsive");
        let server = ContextServer::new(Arc::clone(&registry));
        assert_eq!(server.health(), "ok");
        let metrics: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "metrics"})).expect("metrics request");
        tokio::time::timeout(
            Duration::from_millis(100),
            server.context_admin(Parameters(metrics)),
        )
        .await
        .expect("lightweight MCP responsive")
        .expect("metrics response");

        release.store(true, Ordering::Release);
        pack.await.expect("pack task").expect("pack response");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn running_cancellation_stops_by_grace_without_late_persistent_commits() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let (_root, _state, registry) =
            bounded_fixture_registry(20, Duration::from_secs(2), Duration::from_secs(1), 1);
        registry.default_engine().expect("prebuilt engine");
        let entered = Arc::new(AtomicBool::new(false));
        let hook_entered = Arc::clone(&entered);
        registry.set_blocking_hook(Arc::new(move |control| {
            hook_entered.store(true, Ordering::Release);
            loop {
                control.check()?;
                std::thread::yield_now();
            }
        }));
        let pack_registry = Arc::clone(&registry);
        let pack = tokio::spawn(async move {
            pack_registry
                .context_pack_bounded(bounded_request("cancel running job"))
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while !entered.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("running phase entered");
        let engine = registry.default_engine().expect("constructed engine");
        let generation = engine.index().stats().refresh_signature.clone();
        let pack_rows = engine.store().iter_json("pack:").expect("pack rows").len();
        let error = pack
            .await
            .expect("pack task")
            .expect_err("running job must cancel")
            .to_string();
        assert!(error.starts_with("context_pack timed out"));
        assert_eq!(registry.blocking_snapshot().0, 1);
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
        assert_eq!(engine.index().stats().refresh_signature, generation);
        assert_eq!(
            engine.store().iter_json("pack:").expect("pack rows").len(),
            pack_rows
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancellation_grace_expiry_waits_for_permit_and_counter_teardown() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let (_root, _state, registry) =
            bounded_fixture_registry(5, Duration::from_millis(120), Duration::from_millis(40), 1);
        let engine = registry.default_engine().expect("prebuilt engine");
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let hook_entered = Arc::clone(&entered);
        let hook_release = Arc::clone(&release);
        registry.set_blocking_hook(Arc::new(move |_| {
            hook_entered.store(true, Ordering::Release);
            let safety_deadline = Instant::now() + Duration::from_secs(2);
            while !hook_release.load(Ordering::Acquire) && Instant::now() < safety_deadline {
                std::thread::yield_now();
            }
            Ok(())
        }));
        let pack_registry = Arc::clone(&registry);
        let pack = tokio::spawn(async move {
            pack_registry
                .context_pack_bounded(bounded_request("non-cooperative phase"))
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), async {
            while !entered.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blocking hook entered");
        let cancellation_started = Instant::now();
        let generation = engine.index().stats().refresh_signature.clone();
        let pack_rows = engine.store().iter_json("pack:").expect("pack rows").len();
        tokio::time::sleep(Duration::from_millis(220)).await;
        assert!(
            !pack.is_finished(),
            "request returned while the live blocking job still owned capacity"
        );
        assert_eq!(registry.blocking_snapshot().0, 0);
        assert_eq!(registry.blocking_snapshot().1, 1);
        assert_eq!(
            engine.store().iter_json("pack:").expect("pack rows").len(),
            pack_rows
        );

        release.store(true, Ordering::Release);
        let error = tokio::time::timeout(Duration::from_secs(1), pack)
            .await
            .expect("attached job returns after release")
            .expect("pack task")
            .expect_err("grace expiry must fail")
            .to_string();
        assert!(error.starts_with("context_pack cancellation grace expired"));
        assert!(cancellation_started.elapsed() < Duration::from_secs(1));
        assert_eq!(registry.blocking_snapshot().0, 1);
        assert_eq!(registry.blocking_snapshot().1, 0);
        assert_eq!(registry.blocking_snapshot().2, 0);
        assert_eq!(engine.index().stats().refresh_signature, generation);
        assert_eq!(
            engine.store().iter_json("pack:").expect("pack rows").len(),
            pack_rows
        );
    }

    #[tokio::test]
    async fn metrics_admin_returns_an_unloaded_snapshot_without_constructing_an_engine() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let server = ContextServer::new(registry);
        let active_request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "active_projects"}))
                .expect("active projects request");
        let active: Value = serde_json::from_str(
            &server
                .context_admin(Parameters(active_request))
                .await
                .expect("active projects response"),
        )
        .expect("active projects JSON");
        assert_eq!(active["schema"], "context_projects.active.v1");
        assert_eq!(active["count"], 0);
        let cached_request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "cached_projects"}))
                .expect("cached projects request");
        let cached: Value = serde_json::from_str(
            &server
                .context_admin(Parameters(cached_request))
                .await
                .expect("cached projects response"),
        )
        .expect("cached projects JSON");
        assert_eq!(cached["schema"], "context_projects.cached.v1");
        let monitor_request: ContextAdminRequest = serde_json::from_value(json!({
            "mode": "monitor_usage",
            "action": "enable"
        }))
        .expect("monitor request");
        let monitor: Value = serde_json::from_str(
            &server
                .context_admin(Parameters(monitor_request))
                .await
                .expect("monitor response"),
        )
        .expect("monitor JSON");
        assert_eq!(monitor["enabled"], true);
        let active_after: Value = serde_json::from_str(
            &server
                .context_admin(Parameters(
                    serde_json::from_value(json!({"mode": "active_projects"}))
                        .expect("active request"),
                ))
                .await
                .expect("active response"),
        )
        .expect("active JSON");
        assert_eq!(active_after["count"], 0);
        let request: ContextAdminRequest =
            serde_json::from_value(json!({"mode": "measurement_report"})).expect("metrics request");

        let response: Value = serde_json::from_str(
            &server
                .context_admin(Parameters(request))
                .await
                .expect("metrics response"),
        )
        .expect("metrics JSON");
        assert_eq!(response["metrics"]["background"]["status"], "unloaded");
    }

    #[tokio::test]
    async fn project_catalogue_admin_modes_honor_max_entries() {
        let root = tempfile::tempdir().expect("workspace root");
        let state = tempfile::tempdir().expect("state root");
        for name in ["alpha", "beta"] {
            let project = root.path().join(name);
            std::fs::create_dir_all(&project).expect("project directory");
            std::fs::write(project.join("Cargo.toml"), "[workspace]\n").expect("project marker");
        }
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                vec![root.path().to_owned()],
                Vec::new(),
            )
            .expect("registry"),
        );
        let discovered = registry.projects_payload(100).expect("discover projects");
        for project_id in discovered["projects"]
            .as_array()
            .expect("project rows")
            .iter()
            .filter_map(|project| project["project_id"].as_str())
        {
            drop(
                registry
                    .engine_for(Some(project_id), None)
                    .expect("resident project engine"),
            );
        }
        let server = ContextServer::new(Arc::clone(&registry));

        for mode in ["projects", "active_projects", "cached_projects"] {
            let request: ContextAdminRequest = serde_json::from_value(json!({
                "mode": mode,
                "max_entries": 1
            }))
            .expect("catalogue request");
            let response: Value = serde_json::from_str(
                &server
                    .context_admin(Parameters(request))
                    .await
                    .expect("catalogue response"),
            )
            .expect("catalogue JSON");
            assert_eq!(response["projects"].as_array().map(Vec::len), Some(1));
            assert_eq!(response["count"], 1);
            assert_eq!(response["total_count"], 2);
            assert_eq!(response["returned_count"], 1);
            assert_eq!(response["omitted_count"], 1);
            assert_eq!(response["truncated"], true);
        }

        for mode in ["projects", "active_projects", "cached_projects"] {
            let request: ContextAdminRequest = serde_json::from_value(json!({"mode": mode}))
                .expect("catalogue request without max_entries");
            assert_eq!(request.max_entries, 20);
            let response: Value = serde_json::from_str(
                &server
                    .context_admin(Parameters(request))
                    .await
                    .expect("default-bounded catalogue response"),
            )
            .expect("catalogue JSON");
            assert_eq!(response["projects"].as_array().map(Vec::len), Some(2));
            assert_eq!(response["count"], 2);
            assert_eq!(response["total_count"], 2);
            assert_eq!(response["returned_count"], 2);
            assert_eq!(response["omitted_count"], 0);
            assert_eq!(response["max_entries"], 20);
            assert_eq!(response["truncated"], false);
        }

        for invalid in [0, 1001] {
            let request: ContextAdminRequest = serde_json::from_value(json!({
                "mode": "projects",
                "max_entries": invalid
            }))
            .expect("invalid catalogue request");
            let error = server
                .context_admin(Parameters(request))
                .await
                .expect_err("invalid cap must fail");
            assert_eq!(error, "max_entries must be in 1..=1000");
        }
    }

    #[tokio::test]
    async fn monitor_report_caps_inline_output_and_resolves_complete_report() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        std::fs::write(
            root.path().join("lib.rs"),
            "fn bounded_monitor_fixture() {}\n",
        )
        .expect("fixture source");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        registry
            .monitor_usage("enable", None)
            .expect("enable monitor");
        let engine = registry.engine_for(None, None).expect("default engine");
        engine
            .context_pack_generate(
                &serde_json::from_value(json!({
                    "prompt": "bounded monitor fixture",
                    "focus_paths": ["lib.rs"],
                }))
                .expect("pack request"),
            )
            .await
            .expect("record monitored request");
        let server = ContextServer::new(registry);
        let response = server
            .context_admin(Parameters(
                serde_json::from_value(json!({
                    "mode": "monitor_usage",
                    "action": "report",
                    "max_entries": 1,
                    "max_output_chars": 1000,
                }))
                .expect("monitor request"),
            ))
            .await
            .expect("monitor response");
        assert!(response.len() <= 1_000 + context_core::MONITOR_REPORT_METADATA_ALLOWANCE_CHARS);
        let response: Value = serde_json::from_str(&response).expect("monitor JSON");
        assert_eq!(response["schema"], "context_monitor_usage.report.v4");
        assert_eq!(response["truncation"]["truncated"], true);
        let reference = response
            .pointer("/truncation/retrieval/reference")
            .cloned()
            .expect("overflow reference");
        let resolved = server
            .result_reference_resolve(Parameters(ResultReferenceRequest {
                reference_id: String::new(),
                reference: Some(reference),
                expected_hash: String::new(),
                project_id: None,
                root_uri: None,
            }))
            .expect("resolved reference");
        let resolved: Value = serde_json::from_str(&resolved).expect("resolved JSON");
        assert_eq!(resolved["status"], "resolved");
        assert_eq!(
            resolved["content"]["schema"],
            "context_monitor_usage.report.v3"
        );
    }

    #[tokio::test]
    async fn context_pack_rejections_are_counted_by_class_without_retaining_values() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("project marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        registry
            .monitor_usage("enable", None)
            .expect("enable usage monitor");
        let server = ContextServer::new(Arc::clone(&registry));

        for request in [
            json!({
                "prompt": "private schema prompt",
                "max_items": 99,
            }),
            json!({
                "prompt": "private root prompt",
                "root_uri": "file:///private/repository",
            }),
            json!({
                "prompt": "private project prompt",
                "project_id": "private-project-identifier",
            }),
        ] {
            let request =
                serde_json::from_value::<ContextPackRequest>(request).expect("context request");
            assert!(server.context_pack(Parameters(request)).await.is_err());
        }

        let report = registry
            .monitor_usage("report", None)
            .expect("usage report");
        let classes = &report["rejection_buckets"][0]["error_classes"];
        assert_eq!(classes["schema"], 1);
        assert_eq!(classes["root_policy"], 1);
        assert_eq!(classes["project_selection"], 1);
        assert_eq!(classes["internal"], 0);
        let encoded = report.to_string();
        assert!(!encoded.contains("private schema prompt"));
        assert!(!encoded.contains("private root prompt"));
        assert!(!encoded.contains("private/repository"));
        assert!(!encoded.contains("private-project-identifier"));
    }

    #[test]
    fn every_mcp_tool_has_an_agent_usable_description() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let server = ContextServer::new(registry);
        let tools = server.tool_router.list_all();

        assert_eq!(tools.len(), 6);
        for tool in tools {
            let description = tool.description.as_deref().unwrap_or_default();
            assert!(
                description.len() >= 100,
                "{} description is not agent-usable: {description}",
                tool.name
            );
        }
    }

    #[test]
    fn context_admin_tool_schema_enumerates_contract_profiles() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("marker");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let server = ContextServer::new(registry);
        let tool = server
            .tool_router
            .list_all()
            .into_iter()
            .find(|tool| tool.name == "context_admin")
            .expect("context_admin tool");
        let schema = Value::Object(tool.input_schema.as_ref().clone());

        assert_eq!(
            schema.pointer("/$defs/ContractProfile/enum"),
            Some(&json!(["compact", "verbose"]))
        );
        assert_eq!(
            schema.pointer("/properties/contract_profile/$ref"),
            Some(&json!("#/$defs/ContractProfile"))
        );
        assert_eq!(
            schema.pointer("/properties/contract_profile/default"),
            Some(&json!("compact"))
        );
    }

    #[test]
    fn every_advertised_resource_is_readable() {
        let root = tempfile::tempdir().expect("repository root");
        let state = tempfile::tempdir().expect("state root");
        std::fs::write(root.path().join("Cargo.toml"), "[workspace]\n").expect("marker");
        std::fs::write(root.path().join("README.md"), "# resource fixture\n").expect("readme");
        let registry = Arc::new(
            ProjectRegistry::new(
                root.path().to_owned(),
                state.path().to_owned(),
                Vec::new(),
                Vec::new(),
            )
            .expect("registry"),
        );
        let server = ContextServer::new(Arc::clone(&registry));

        let instructions = server
            .read_resource_text("repo://instructions/context-pack")
            .expect("static instructions");
        assert!(instructions.contains("context_pack"));
        assert_eq!(
            registry.active_projects_payload(100).expect("active")["count"],
            0
        );
        assert!(
            server
                .read_resource_text("repo://instructions/codex-context-pack")
                .is_err(),
            "the renamed instruction URI must not remain readable"
        );
        for uri in ADVERTISED_RESOURCE_URIS {
            let text = server.read_resource_text(uri).expect(uri);
            assert!(!text.is_empty(), "empty advertised resource: {uri}");
            serde_json::from_str::<Value>(&text).expect("advertised JSON resource");
        }
    }

    #[test]
    fn media_negotiation_is_case_insensitive_and_honors_quality_zero() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            "Application/JSON ; charset=utf-8"
                .parse()
                .expect("content type"),
        );
        headers.insert(
            header::ACCEPT,
            "Application/JSON; q=1, Text/Event-Stream ;q=0.5"
                .parse()
                .expect("accept"),
        );
        assert!(content_type_is_json(&headers));
        assert!(accepts_media(&headers, "application/json"));
        assert!(accepts_media(&headers, "text/event-stream"));

        headers.insert(
            header::ACCEPT,
            "*/*;q=1, application/json;q=0, text/event-stream;q=1"
                .parse()
                .expect("accept"),
        );
        assert!(!accepts_media(&headers, "application/json"));
        assert!(accepts_media(&headers, "text/event-stream"));
    }

    #[test]
    fn configured_urls_require_https_except_for_loopback() {
        assert_eq!(
            validate_absolute_url("https://context.example/", true, true).expect("HTTPS origin"),
            "https://context.example"
        );
        assert!(validate_absolute_url("http://context.example", true, true).is_err());
        assert!(validate_absolute_url("http://127.0.0.1:8000", true, true).is_ok());
        assert!(validate_absolute_url("http://LOCALHOST:8000", true, true).is_ok());
        assert!(validate_absolute_url("http://127.0.0.2:8000", true, true).is_ok());
        assert!(validate_absolute_url("http://[::1]:8000", true, true).is_ok());
        assert!(validate_absolute_url("http://[2001:db8::1]:8000", true, true).is_err());
        assert!(validate_absolute_url("https://context.example/base", true, true).is_err());
        assert!(validate_absolute_url("http://localhost:9000", false, false).is_err());
        assert_eq!(
            validate_absolute_url("https://auth.example/", false, false)
                .expect("authorization server URL"),
            "https://auth.example/"
        );
    }
}
