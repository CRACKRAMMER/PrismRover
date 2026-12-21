fn main() {
    let manifest = "../../../products/prism-rover/product.json";
    println!("cargo:rerun-if-changed={manifest}");
    let p: serde_json::Value =
        serde_json::from_slice(&std::fs::read(manifest).expect("product manifest"))
            .expect("invalid product manifest");
    let id = p["productId"].as_str().unwrap();
    let name = p["name"].as_str().unwrap();
    assert!(id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
    assert!(!name.contains(['\n', '\r']));
    let base = id == "prism-rover";
    let host = if base {
        "proverd".into()
    } else {
        format!("{id}-host")
    };
    let engine = if base {
        "rover-engine".into()
    } else {
        format!("{id}-engine")
    };
    let marker = if base { name } else { id };
    let data = id.replace('-', "_").to_uppercase() + "_DATA_DIR";
    for (key, value) in [
        ("PRODUCT_ID", id),
        ("PRODUCT_NAME", name),
        ("PRODUCT_HOST", &host),
        ("PRODUCT_ENGINE", &engine),
        ("PRODUCT_MARKER", marker),
        ("PRODUCT_DATA_ENV", &data),
    ] {
        println!("cargo:rustc-env={key}={value}");
    }
    println!("cargo:rustc-check-cfg=cfg(product_devtools)");
    if p["features"]["codingAgents"] == true || p["features"]["git"] == true {
        println!("cargo:rustc-cfg=product_devtools");
    }
    tauri_build::build()
}
