#![cfg(unix)]

use context_index::{ProjectIndex, validate_relative_path};
use std::{fs, os::unix::fs::symlink};

#[test]
fn path_validation_checks_normalized_separators() {
    assert!(validate_relative_path(r"normal\..\outside").is_err());
    assert!(validate_relative_path(r"\outside").is_err());
    assert_eq!(
        validate_relative_path(r"normal\nested").unwrap(),
        "normal/nested"
    );
}

#[test]
fn tree_rejects_symlinked_parent() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("normal/nested")).unwrap();
    fs::write(root.path().join("normal/nested/file.txt"), "normal").unwrap();
    fs::create_dir(outside.path().join("nested")).unwrap();
    fs::write(outside.path().join("nested/file.txt"), "outside").unwrap();
    symlink(outside.path(), root.path().join("link")).unwrap();
    let index = ProjectIndex::build(root.path()).unwrap();
    let entries = index.tree("normal/nested", 10, 2).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].path, "normal/nested/file.txt");
    assert_eq!(
        index.tree("link/nested", 10, 2).unwrap_err().to_string(),
        "symlink paths are not allowed: link/nested"
    );
    assert!(index.tree("link", 10, 2).is_err());
}

#[test]
fn tree_rejects_space_named_symlink() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("file.txt"), "outside").unwrap();
    symlink(outside.path(), root.path().join(" ")).unwrap();
    let index = ProjectIndex::build(root.path()).unwrap();
    assert_eq!(
        index.tree("./ ", 10, 2).unwrap_err().to_string(),
        "symlink paths are not allowed:  "
    );
}

#[test]
fn refresh_rejects_symlinked_parent() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("file.txt"), "outside").unwrap();
    let index = ProjectIndex::build(root.path()).unwrap();
    symlink(outside.path(), root.path().join("link")).unwrap();
    assert!(
        index
            .refresh_paths_controlled(&["link/file.txt".into()], None)
            .is_err()
    );
}
