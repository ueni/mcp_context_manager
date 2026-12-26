"""Deterministic interleaving of the native wiki worker's completion path."""

from pathlib import Path
import subprocess
import tempfile
import unittest


class WikiRefreshHandoffTests(unittest.TestCase):
    def test_worker_handoff(self):
        source = (Path(__file__).parents[1] / "src/context-core/src/wiki.rs").read_text()
        worker = source.split("pub(crate) fn schedule_refresh(", 1)[1]
        # Execute the real completion path, with a scheduling point immediately
        # after the worker releases ownership. No watcher or timing is involved.
        start = worker.index("if pending_flag.swap(false, Ordering::AcqRel) || pending_history")
        end = worker.index("\n                }\n            })", start)
        completion = worker[start:end].replace(
            "worker_flag.store(false, Ordering::Release);",
            "worker_flag.store(false, Ordering::Release); after_release();",
        )
        harness = r"""
use std::sync::atomic::{AtomicBool, Ordering};

fn finish(
    worker_flag: &AtomicBool,
    pending_flag: &AtomicBool,
    passes: &mut usize,
    mut after_release: impl FnMut(),
) {
    let pending_history = false;
    loop {
        *passes += 1;
        assert!(*passes <= 2, "worker must stop when no work remains");
        if *passes > 1 {
            pending_flag.store(false, Ordering::Release);
        }
        COMPLETION
    }
}

#[test]
fn departing_worker_preserves_new_owners_request() {
    let refreshing = AtomicBool::new(true);
    let pending = AtomicBool::new(false);
    let mut a_passes = 0;
    finish(&refreshing, &pending, &mut a_passes, || {
        // Request 1 starts B, which clears pending and reads the sources.
        pending.store(true, Ordering::Release);
        assert!(!refreshing.swap(true, Ordering::AcqRel));
        pending.store(false, Ordering::Release);
        // A source changes. Request 2 relies on B to do another pass.
        pending.store(true, Ordering::Release);
        assert!(refreshing.swap(true, Ordering::AcqRel));
    });
    assert_eq!(a_passes, 1);
    assert!(refreshing.load(Ordering::Acquire));
    assert!(pending.load(Ordering::Acquire), "A lost B's pending request");

    let mut b_passes = 0;
    finish(&refreshing, &pending, &mut b_passes, || {});
    assert_eq!(b_passes, 2);
    assert!(!refreshing.load(Ordering::Acquire));
    assert!(!pending.load(Ordering::Acquire));
}

#[test]
fn idle_worker_exits_after_one_pass() {
    let refreshing = AtomicBool::new(true);
    let pending = AtomicBool::new(false);
    let mut passes = 0;
    finish(&refreshing, &pending, &mut passes, || {});
    assert_eq!(passes, 1);
    assert!(!refreshing.load(Ordering::Acquire));
}
"""
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "wiki_refresh_handoff"
            subprocess.run(
                ["rustc", "--test", "-o", str(binary), "-"],
                input=harness.replace("COMPLETION", completion),
                text=True,
                check=True,
            )
            subprocess.run([str(binary)], check=True)


if __name__ == "__main__":
    unittest.main()
