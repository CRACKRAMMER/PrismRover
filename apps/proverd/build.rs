fn main() {
    println!("cargo:rerun-if-env-changed=ROVER_BUILD");
    println!("cargo:rerun-if-env-changed=PROVER_COMMIT");
    println!("cargo:rerun-if-env-changed=PROVER_PRODUCT_JSON");
}
