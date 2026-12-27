use context_core::{ProjectEngine, WikiHub, resolve_archived_wiki_reference};
use context_store::StateStore;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, sync::Arc};
use tempfile::tempdir;

fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[test]
fn source_resolution_reports_default_line_window() {
    let fixture = tempdir().unwrap();
    let store = StateStore::open(fixture.path()).unwrap();
    let text = (1..=100)
        .map(|line| format!("line {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    let hash = hash(&text);
    store
        .put_json(
            &format!("wiki:source_revision:many-lines:{hash}"),
            &json!({"source_id":"many-lines","sha256":hash,"text":text}),
        )
        .unwrap();
    let resolve = |reference| -> Value {
        serde_json::from_slice(&resolve_archived_wiki_reference(&store, &reference, "").unwrap())
            .unwrap()
    };
    let default = resolve(json!({"kind":"wiki_source","source_id":"many-lines","sha256":hash}));
    assert_eq!(default["excerpt"].as_str().unwrap().lines().count(), 80);
    assert_eq!(default["truncated"], true);
    let explicit = resolve(
        json!({"kind":"wiki_source","source_id":"many-lines","sha256":hash,"start_line":1,"end_line":80}),
    );
    assert_eq!(explicit["excerpt"], default["excerpt"]);
    assert_eq!(explicit["truncated"], false);
    let final_window = resolve(
        json!({"kind":"wiki_source","source_id":"many-lines","sha256":hash,"start_line":21}),
    );
    assert_eq!(
        final_window["excerpt"].as_str().unwrap().lines().count(),
        80
    );
    assert_eq!(final_window["truncated"], false);
}

fn publish_policy(engine: &ProjectEngine, page_id: &str, path: &str) {
    let index = engine.index();
    let (text, _) = index.file_content(path, 4096).unwrap();
    let request = serde_json::from_value(json!({"mode":"wiki_upsert","wiki":{
        "page_id":page_id,"title":"Policy","summary":"Policy revision",
        "claims":[{"text":"Policy revision","status":"verified","citations":[{"source_id":"policy"}]}],
        "sources":[{"id":"policy","kind":"markdown","path":path,"sha256":hash(&text),"fingerprint":index.snapshot_fingerprint(path)}]
    }})).unwrap();
    engine.context_memory(&request).unwrap();
}

#[test]
fn markdown_citation_resolves_dot_relative_path() {
    let fixture = tempdir().unwrap();
    let root = fixture.path().join("repo");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("policy.md"), "Policy token=secretone\n").unwrap();
    let engine =
        ProjectEngine::build_with_state(&root, fixture.path().join("state"), "alpha").unwrap();
    let hub = Arc::new(WikiHub::new().unwrap());
    engine.attach_wiki_hub(Arc::clone(&hub)).unwrap();
    hub.refresh("alpha", 1).unwrap();
    publish_policy(&engine, "policy", "./policy.md");

    let request = serde_json::from_value(json!({"mode":"wiki_get","path":"policy"})).unwrap();
    let page: Value = serde_json::from_slice(&engine.context_lookup(&request).unwrap()).unwrap();
    let reference = &page["citation_references"][0]["reference"];
    let request = serde_json::from_value(json!({"reference":reference})).unwrap();
    let source: Value =
        serde_json::from_slice(&engine.result_reference_resolve(&request).unwrap()).unwrap();
    assert_eq!(source["status"], "resolved");
    assert_eq!(source["source"]["path"], "policy.md");
    assert_eq!(source["excerpt"], "Policy token=[REDACTED]");
}

#[tokio::test]
async fn markdown_citations_preserve_each_fingerprint_for_identical_redactions() {
    let fixture = tempdir().unwrap();
    let root = fixture.path().join("repo");
    let state = fixture.path().join("state");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("policy.md");
    fs::write(&path, "Policy token=secretone\n").unwrap();
    let hub = Arc::new(WikiHub::new().unwrap());
    let engine = ProjectEngine::build_with_state(&root, &state, "alpha").unwrap();
    engine.attach_wiki_hub(Arc::clone(&hub)).unwrap();
    hub.refresh("alpha", 1).unwrap();
    let first_fingerprint = engine.index().snapshot_fingerprint("policy.md").unwrap();
    publish_policy(&engine, "first-policy", "policy.md");
    let refresh_index = serde_json::from_value(json!({"mode":"index_refresh"})).unwrap();
    fs::write(&path, "Policy token=secrettwo\n").unwrap();
    engine.context_admin(&refresh_index).await.unwrap();
    hub.refresh("alpha", 1).unwrap();
    let second_fingerprint = engine.index().snapshot_fingerprint("policy.md").unwrap();
    assert_ne!(first_fingerprint, second_fingerprint);
    publish_policy(&engine, "second-policy", "policy.md");

    // Both citations remain resolvable even after the current source points
    // at a different archive revision.
    fs::write(&path, "Different policy text\n").unwrap();
    engine.context_admin(&refresh_index).await.unwrap();
    hub.refresh("alpha", 1).unwrap();
    let archive_hash = hash("Policy token=[REDACTED]\n");
    for page_id in ["first-policy", "second-policy"] {
        let request = serde_json::from_value(json!({"mode":"wiki_get","path":page_id})).unwrap();
        let page: Value =
            serde_json::from_slice(&engine.context_lookup(&request).unwrap()).unwrap();
        let reference = &page["citation_references"][0]["reference"];
        assert_eq!(reference["sha256"], archive_hash);
        let request = serde_json::from_value(json!({"reference":reference})).unwrap();
        let source: Value =
            serde_json::from_slice(&engine.result_reference_resolve(&request).unwrap()).unwrap();
        assert_eq!(source["status"], "resolved");
        assert_eq!(source["excerpt"], "Policy token=[REDACTED]");
        assert_eq!(source["source"]["fingerprint"], first_fingerprint);
    }
}
