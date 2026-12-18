use std::process::Command;

fn main() {
    println!("cargo::rerun-if-changed=../host/package.json");
    let version = Command::new("node")
        .args(["-p", "require('../host/package.json').version"])
        .output()
        .expect("read the host version");
    assert!(version.status.success());
    println!(
        "cargo::rustc-env=CLANKERBOX_VERSION={}",
        str::from_utf8(&version.stdout).unwrap().trim()
    );
}
