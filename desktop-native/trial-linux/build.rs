fn main() {
    // Chromium's library lies beside the program, wherever both are.
    println!("cargo::rustc-link-arg-bins=-Wl,-rpath,$ORIGIN");
}
